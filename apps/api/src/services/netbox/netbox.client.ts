import { OutboundBlockedError, OutboundNetworkError, getBounded, getOutboundPolicy, patchJson, postJson, type OutboundRequestOptions } from "../../lib/outbound-http.js";
import { env } from "../../env.js";
import type { NetBoxTestResultDto } from "@inv/shared";

/**
 * The NetBox REST client (T3-A).
 *
 * ── Every byte goes through lib/outbound-http.ts ─────────────────────────────
 * Rule `netbox`: allowlist-only (NETBOX_ALLOWED_CIDRS), https unless the lab
 * opt-in is on, every DNS answer checked and the socket pinned, redirects never
 * followed, responses size-capped. The token is attached in `reqOpts` AFTER the
 * URL has passed the guard, and because redirects are never followed there is no
 * step at which the token could be replayed to a different host — the same
 * redirect-stripping guarantee the BMC lane relies on.
 *
 * ── Version honesty ──────────────────────────────────────────────────────────
 * `probe` reads GET /api/status/. RackMap uses only endpoints that exist in both
 * NetBox 3.x and 4.x (dcim/sites, dcim/racks, dcim/devices, dcim/tags,
 * ipam/ip-addresses, ipam/services) and never touches a 4.x-only feature such as
 * config contexts or the jobs queue. A version we cannot read is reported, not
 * guessed: `ok` then depends on `netbox-version`-shaped output, not on "it
 * answered 200", so a login page answering 200 is NOT reported as NetBox.
 *
 * ── Failures are values, not exceptions ──────────────────────────────────────
 * Like the BMC providers, nothing here throws for a property of the remote
 * machine. Each call resolves to ok/error so a sync run can record one failed
 * object and carry on with the next 500. Errors never carry the URL with the
 * token's host in an assertion-visible way and never carry the token.
 */

export interface NetBoxClientConfig {
  baseUrl: string;
  /** Plaintext token, decrypted by the caller for exactly one operation. */
  token: string;
  /** Injectable policy (tests point this at a local fake NetBox). */
  policy?: OutboundRequestOptions["policy"];
}

export interface NetBoxResult<T = unknown> {
  ok: boolean;
  status: number;
  json?: T;
  errorCode?: string;
  reason?: string;
}

/** Normalise "https://x.example/netbox/" → "https://x.example". The API root is appended per call. */
export function normalizeNetBoxBaseUrl(raw: string): string {
  const u = new URL(raw);
  return `${u.protocol}//${u.host}`;
}

function apiPath(path: string): string {
  return `/api/${path.replace(/^\/+/, "")}`;
}

function reqOpts(cfg: NetBoxClientConfig): OutboundRequestOptions {
  const opts: OutboundRequestOptions = {
    rule: "netbox",
    timeoutMs: env.NETBOX_TIMEOUT_MS,
    maxResponseBytes: env.NETBOX_MAX_RESPONSE_BYTES,
    headers: { accept: "application/json", authorization: `Token ${cfg.token}` },
    // The TLS posture comes from the env-derived policy; tests override the whole
    // policy (allowlist + fake DNS), which is the only injection seam.
    policy: cfg.policy ?? getOutboundPolicy("netbox"),
  };
  return opts;
}

function classifyError(err: unknown): { errorCode: string; reason: string } {
  if (err instanceof OutboundBlockedError) return { errorCode: err.code, reason: err.message };
  if (err instanceof OutboundNetworkError) {
    return { errorCode: err.timedOut ? "NETBOX_TIMEOUT" : err.code, reason: err.timedOut ? "The NetBox instance did not answer within the timeout." : "The NetBox instance could not be reached." };
  }
  return { errorCode: "NETBOX_REQUEST_FAILED", reason: "The request to NetBox failed." };
}

async function call(cfg: NetBoxClientConfig, method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<NetBoxResult> {
  const url = normalizeNetBoxBaseUrl(cfg.baseUrl) + apiPath(path);
  let res;
  try {
    const opts = reqOpts(cfg);
    if (method === "GET") res = await getBounded(url, opts);
    else if (method === "POST") res = await postJson(url, JSON.stringify(body ?? {}), opts);
    else res = await patchJson(url, JSON.stringify(body ?? {}), opts);
  } catch (err) {
    return { ok: false, status: 0, ...classifyError(err) };
  }
  if (res.status >= 300 && res.status < 400) {
    return { ok: false, status: res.status, errorCode: "REDIRECT_REFUSED", reason: `NetBox answered with a redirect (HTTP ${res.status}), which RackMap never follows — and never with a token attached.` };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, errorCode: "AUTH_FAILED", reason: `NetBox refused the API token (HTTP ${res.status}).` };
  }
  if (res.status === 404) {
    return { ok: false, status: res.status, errorCode: "NOT_FOUND", reason: `NetBox has no ${path} endpoint (wrong base URL, or an object that no longer exists).` };
  }
  if (res.status < 200 || res.status >= 300) {
    // Validation errors (400) carry the field messages NetBox wants shown.
    let reason = `NetBox answered HTTP ${res.status}.`;
    try {
      const parsed = JSON.parse(res.body) as { detail?: string; [k: string]: unknown };
      if (typeof parsed.detail === "string") reason = parsed.detail.slice(0, 500);
      else reason = `${reason} ${res.body.slice(0, 400)}`;
    } catch {
      /* body was not JSON; the status stands */
    }
    return { ok: false, status: res.status, errorCode: `HTTP_${res.status}`, reason };
  }
  if (method !== "GET" && res.body.trim() === "") return { ok: true, status: res.status, json: undefined };
  try {
    return { ok: true, status: res.status, json: JSON.parse(res.body) };
  } catch {
    return { ok: false, status: res.status, errorCode: "PARSE_UNRECOGNISED", reason: "NetBox answered with something that is not JSON." };
  }
}

/** NetBox envelopes list endpoints in { results: [...] }. */
export interface NetBoxListEnvelope<T> {
  results: T[];
  next?: string | null;
  count?: number;
}

export interface NetBoxClient {
  /** GET /api/status/. Doubles as the "is this really NetBox" probe. */
  probe(): Promise<NetBoxTestResultDto>;
  get<T = unknown>(path: string): Promise<NetBoxResult<T>>;
  /** First result whose `name` matches exactly, or null. Uses ?name= filter. */
  findByName<T = Record<string, unknown>>(path: string, name: string): Promise<NetBoxResult<T | null>>;
  create(path: string, payload: Record<string, unknown>): Promise<NetBoxResult<Record<string, unknown>>>;
  update(path: string, id: number, payload: Record<string, unknown>): Promise<NetBoxResult<Record<string, unknown>>>;
}

export function createNetBoxClient(cfg: NetBoxClientConfig): NetBoxClient {
  return {
    async probe(): Promise<NetBoxTestResultDto> {
      const checkedAt = new Date().toISOString();
      const r = await call(cfg, "GET", "status/");
      const base = { checkedAt, warnings: [] as string[] };
      if (!r.ok) {
        return { ok: false, version: null, errorCode: r.errorCode ?? "UNREACHABLE", reason: r.reason ?? "Unreachable", ...base };
      }
      const j = (r.json ?? {}) as { "netbox-version"?: string; version?: string; devmode?: boolean };
      const version = typeof j["netbox-version"] === "string" ? j["netbox-version"] : typeof j.version === "string" ? j.version : null;
      if (!version) {
        // 200 but nothing shaped like NetBox's status document: a login proxy,
        // a reverse-proxy error page that answers 200. Not NetBox. Say so.
        return { ok: false, version: null, errorCode: "NOT_NETBOX", reason: "The URL answered 200 but did not identify itself as NetBox (no netbox-version in /api/status/).", ...base };
      }
      const major = parseInt(version.split(".")[0] ?? "", 10);
      const warnings: string[] = base.warnings;
      if (Number.isFinite(major) && major < 4) {
        warnings.push("NetBox 3.x detected: RackMap uses only endpoints present in 3.x; no 4.x features are required.");
      }
      return { ok: true, version, errorCode: null, reason: null, ...base, warnings };
    },

    get: <T,>(path: string) => call(cfg, "GET", path) as Promise<NetBoxResult<T>>,

    async findByName<T>(path: string, name: string): Promise<NetBoxResult<T | null>> {
      const r = await call(cfg, "GET", `${path}?name=${encodeURIComponent(name)}`);
      if (!r.ok) return r as NetBoxResult<T | null>;
      const env = r.json as NetBoxListEnvelope<T> | undefined;
      const hits = (env?.results ?? []).filter((row) => (row as { name?: string }).name === name);
      return { ok: true, status: r.status, json: hits.length === 1 ? hits[0]! : null };
    },

    create: (path, payload) => call(cfg, "POST", path, payload) as Promise<NetBoxResult<Record<string, unknown>>>,
    update: (path, id, payload) => call(cfg, "PATCH", `${path}${id}/`, payload) as Promise<NetBoxResult<Record<string, unknown>>>,
  };
}
