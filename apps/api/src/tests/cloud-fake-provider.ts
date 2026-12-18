import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { execFileSync } from "node:child_process";
import type { OutboundPolicy } from "../lib/outbound-http.js";

/**
 * A stand-in cloud provider API, for the T3-C sync tests.
 *
 * Same reasoning as the fake Redfish BMC: the properties worth testing here are
 * the transport ones — that the request went through `lib/outbound-http.ts`
 * under the `cloud` rule, that the URL the operator typed was actually reached,
 * that a 401 becomes `AUTH_FAILED` rather than a stack trace, and that paging
 * terminates. None of that is observable through a mocked HTTP client.
 *
 * It is HTTPS with a runtime-minted self-signed certificate, because the `cloud`
 * rule refuses plaintext with no env override. The test policy sets
 * `tlsVerify: false`, which the transport honours for `cloud` ONLY when a policy
 * object is injected by the caller — no env var can produce it — so the tests
 * exercise a real TLS handshake while standing in for a private endpoint behind
 * an internal CA.
 */

export const FAKE_CLOUD_HOST = "cloud.test.local";

export interface FakeRequest {
  method: string;
  url: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
}

export type FakeHandler = (req: FakeRequest) =>
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | Promise<{ status?: number; body?: unknown; headers?: Record<string, string> }>;

export interface FakeCloud {
  host: string;
  origin: string;
  /** Every request the fake served, in order — the assertions use this. */
  requests: FakeRequest[];
  close(): Promise<void>;
}

/** Policy that lets a test reach the fake. `allowPrivate` + a pinned resolver +
 * unverified TLS, all three only reachable through injection. */
export function fakeCloudPolicy(): OutboundPolicy {
  return {
    allowPrivate: true,
    allowHttp: false,
    allowlist: [FAKE_CLOUD_HOST],
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    tlsVerify: false,
  };
}

let cachedCert: { key: string; cert: string } | null | undefined;

function fakeCert(): { key: string; cert: string } | null {
  if (cachedCert !== undefined) return cachedCert;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-fake-cloud-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", keyPath, "-out", certPath, "-days", "1",
        "-subj", `/CN=${FAKE_CLOUD_HOST}`,
        "-addext", `subjectAltName=DNS:${FAKE_CLOUD_HOST},DNS:localhost,IP:127.0.0.1`,
      ],
      { stdio: "pipe", timeout: 30_000 },
    );
    cachedCert = { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    return cachedCert;
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    cachedCert = null;
    return null;
  }
}

/** True when openssl is available, so the TLS cases can skip loudly. */
export function fakeCloudCertAvailable(): boolean {
  return fakeCert() !== null;
}

export async function startFakeCloud(handlers: Record<string, FakeHandler>): Promise<FakeCloud> {
  const cert = fakeCert();
  if (!cert) throw new Error("openssl is required to mint the fake cloud provider certificate");
  const requests: FakeRequest[] = [];

  const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "/";
      const parsed = new URL(url, `https://${FAKE_CLOUD_HOST}`);
      const fake: FakeRequest = {
        method: req.method ?? "GET",
        url,
        path: parsed.pathname,
        query: parsed.searchParams,
        headers: Object.fromEntries(
          Object.entries(req.headers).filter((v): v is [string, string] => typeof v[1] === "string"),
        ),
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(fake);
      const handler = handlers[fake.path] ?? handlers["*"];
      void (async () => {
        if (!handler) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `no fake handler for ${fake.path}` } }));
          return;
        }
        try {
          const out = await handler(fake);
          res.writeHead(out.status ?? 200, { "content-type": "application/json", ...out.headers });
          res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? {}));
        } catch (err) {
          res.writeHead(500);
          res.end(String(err));
        }
      })();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    host: FAKE_CLOUD_HOST,
    // The certificate covers this SAN, and the SNI/servername the transport sets
    // is FAKE_CLOUD_HOST (the URL host) — which resolves to 127.0.0.1 via the
    // injected policy. Port is the ephemeral one this listener got.
    origin: `https://${FAKE_CLOUD_HOST}:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
