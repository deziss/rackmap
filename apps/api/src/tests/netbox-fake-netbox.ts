import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in NetBox for the T3-A tests (the fake-BMC pattern, applied to the
 * publish lane): a REAL `node:http` listener on 127.0.0.1 so every request
 * genuinely passes lib/outbound-http.ts — the allowlist check, the http opt-in,
 * the header attach, the byte cap — none of which a mocked client could prove.
 *
 * It is deliberately tiny but STATEFUL (ids assigned in arrival order, objects
 * stored, GET-by-id served) because the point of these tests is idempotency:
 * the second sync must see the first sync's objects as real remote truth and
 * go all no-op. A canned-response stub cannot show that.
 *
 * The Authorization header is recorded as a boolean/length only — the token
 * must never reach an assertion, snapshot, or failure diff.
 */

export interface FakeNetBoxRequest {
  method: string;
  /** Path with query stripped. */
  path: string;
  query: string;
  hasAuthHeader: boolean;
  authHeaderLength: number;
  body: string;
}

export interface FakeNetBox {
  /** http://127.0.0.1:{port} — plain http, which the test policy allows explicitly. */
  origin: string;
  port: number;
  requests(): FakeNetBoxRequest[];
  /** `METHOD /path[?query]` in arrival order. */
  calls(): string[];
  /** Objects stored per endpoint path, e.g. "/api/dcim/sites/". */
  stored(endpoint: string): Record<string, unknown>[];
  /** Add pre-existing remote objects (a provisioned NetBox). */
  seed(endpoint: string, objects: Record<string, unknown>[]): void;
  setVersion(v: string | null): void;
  /** Make the next write to this endpoint answer with a status (failure drill). */
  failNext(endpoint: string, status: number, body?: unknown): void;
  reset(): void;
  close(): Promise<void>;
}

const ENDPOINTS = [
  "/api/dcim/sites/",
  "/api/dcim/racks/",
  "/api/dcim/devices/",
  "/api/dcim/device-types/",
  "/api/dcim/device-roles/",
  "/api/extras/tags/",
  "/api/ipam/ip-addresses/",
  "/api/ipam/services/",
];

const TOKEN_SHAPE = /^Token [A-Za-z0-9:_-]+$/;

export async function startFakeNetBox(opts: { version?: string | null } = {}): Promise<FakeNetBox> {
  let version: string | null = opts.version === undefined ? "4.0.6" : opts.version;
  const log: FakeNetBoxRequest[] = [];
  const store = new Map<string, Record<string, unknown>[]>();
  const failures: { endpoint: string; status: number; body: unknown }[] = [];
  let nextId = 100;
  for (const e of ENDPOINTS) store.set(e, []);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const authHeader = req.headers["authorization"] ?? "";
      const value = Array.isArray(authHeader) ? authHeader.join(",") : String(authHeader);
      log.push({
        method: req.method ?? "",
        path: url.pathname,
        query: url.search.replace(/^\?/, ""),
        hasAuthHeader: value.length > 0,
        authHeaderLength: value.length,
        body: raw,
      });
      // Like a strict NetBox: any /api/ call (other than status) without a
      // well-shaped token header is refused. Proves the client attaches it.
      if (url.pathname.startsWith("/api/") && url.pathname !== "/api/status/" && !TOKEN_SHAPE.test(value)) {
        return json(res, 403, { detail: "Invalid token" });
      }
      const idMatch = /^\/api\/(?:dcim|ipam|extras)\/[\w-]+\/(\d+)\/$/.exec(url.pathname);
      const collection = idMatch ? url.pathname.slice(0, url.pathname.lastIndexOf("/", url.pathname.length - 2) + 1) : url.pathname;
      const objects = store.get(collection);

      if (url.pathname === "/api/status/") {
        if (version === null) return json(res, 200, { service: "some-other-tool" });
        return json(res, 200, { "netbox-version": version, devmode: false });
      }
      if (!objects) return json(res, 404, { detail: "Not found." });

      if (req.method === "GET" && idMatch) {
        const found = objects.find((o) => o.id === Number(idMatch[1]));
        return found ? json(res, 200, found) : json(res, 404, { detail: "Not found." });
      }
      if (req.method === "GET") {
        let results = objects;
        const nameQ = url.searchParams.get("name");
        if (nameQ !== null) results = objects.filter((o) => o.name === nameQ);
        return json(res, 200, { results, next: null, count: results.length });
      }
      if (req.method === "POST") {
        const failing = failures.findIndex((f) => f.endpoint === collection);
        if (failing >= 0) {
          const f = failures.splice(failing, 1)[0]!;
          return json(res, f.status, f.body);
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return json(res, 400, { detail: "malformed json" });
        }
        if (payload.name !== undefined && collection !== "/api/ipam/services/" && objects.some((o) => o.name === payload.name)) {
          return json(res, 400, { name: ["Unique together constraint failed."] });
        }
        if (payload.address !== undefined && collection === "/api/ipam/ip-addresses/" && objects.some((o) => normAddr(o.address) === normAddr(payload.address))) {
          return json(res, 400, { address: ["Ip address with this Address already exists."] });
        }
        const id = nextId++;
        const obj: Record<string, unknown> = {
          ...payload,
          id,
          url: collection.replace("/api", "") + `${id}/`,
          display: payload.name ?? payload.address ?? String(id),
        };
        objects.push(obj);
        return json(res, 201, obj);
      }
      if (req.method === "PATCH" && idMatch) {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return json(res, 400, { detail: "malformed json" });
        }
        const obj = objects.find((o) => o.id === Number(idMatch[1]));
        if (!obj) return json(res, 404, { detail: "Not found." });
        const failing = failures.findIndex((f) => f.endpoint === collection);
        if (failing >= 0) {
          const f = failures.splice(failing, 1)[0]!;
          return json(res, f.status, f.body);
        }
        // NetBox refuses an address change on an existing ip-address.
        if (collection === "/api/ipam/ip-addresses/" && payload.address !== undefined && normAddr(obj.address) !== normAddr(payload.address)) {
          return json(res, 400, { address: ["Address field cannot be changed."] });
        }
        Object.assign(obj, payload);
        return json(res, 200, obj);
      }
      return json(res, 405, { detail: "Method not allowed." });
    });
  });
  server.keepAliveTimeout = 100;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const fb: FakeNetBox = {
    origin: `http://127.0.0.1:${port}`,
    port,
    requests: () => [...log],
    calls: () => log.map((r) => `${r.method} ${r.path}${r.query ? `?${r.query}` : ""}`),
    stored: (endpoint) => [...(store.get(endpoint) ?? [])],
    seed: (endpoint, objects) => {
      const list = store.get(endpoint);
      if (!list) throw new Error(`unknown endpoint ${endpoint}`);
      for (const o of objects) {
        const id = typeof o.id === "number" ? o.id : nextId++;
        list.push({ url: endpoint.replace("/api", "") + `${id}/`, display: o.name ?? o.address ?? String(id), ...o, id });
      }
    },
    setVersion: (v) => {
      version = v;
    },
    failNext: (endpoint, status, body) => {
      failures.push({ endpoint, status, body: body ?? { detail: "injected failure" } });
    },
    reset: () => {
      log.length = 0;
      for (const e of ENDPOINTS) store.set(e, []);
      failures.length = 0;
      nextId = 100;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
  return fb;
}

function normAddr(a: unknown): string | null {
  if (typeof a !== "string") return null;
  return a.includes("/") ? a : `${a}/32`;
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
