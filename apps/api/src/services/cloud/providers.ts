/**
 * Cloud provider inventory adapters.
 *
 * Each provider answers exactly two questions for RackMap:
 *
 *   testConnection(cfg)  → is this credential usable, and can we list instances?
 *   listInstances(cfg)   → the instances that exist right now
 *
 * Nothing else. No start/stop/reboot, no DNS records, no billing. A read-only
 * inventory call is the smallest surface worth having, and it is also what makes
 * a leaked `CLOUD_SYNC` credential uninteresting to an attacker who cannot reach
 * the API anyway.
 *
 * ── Every byte goes through lib/outbound-http.ts ────────────────────────────
 * All HTTP here is `getBounded`/`postJson` under the `cloud` rule. That is the
 * reason this file exists at all instead of using provider SDKs: the SDKs would
 * open their own sockets and skip the module that refuses link-local and cloud
 * METADATA addresses, pins the DNS answer to the address it checked, caps the
 * response body and keeps redirects from being followed. An instance metadata
 * service is precisely what a stolen-but-then-useless credential is after, so
 * the path to it stays blocked even when `endpointOverride` is in play.
 *
 * ── The maturity labels ─────────────────────────────────────────────────────
 * `full` = Hetzner, DigitalOcean, OVH: a single documented REST endpoint, a
 * static token, and an official test vector to check the signing against.
 * `beta` = AWS, GCP: SigV4 and the JWT-bearer grant are implemented and tested
 * against published vectors, but the response shapes are broad (paginated,
 * region-fanned, multiple ENI addresses per instance) and a mis-parse there
 * looks like "instances disappeared" rather than an error. They ship flagged so
 * nobody mistakes an un-exercised adapter for a battle-tested one.
 */
import { getBounded, postJson, type OutboundPolicy } from "../../lib/outbound-http.js";
import { env } from "../../env.js";
import {
  formHeaders,
  gcpFormHeaders,
  gcpJwt,
  gcpTokenBody,
  ovhHeaders,
  signSigV4,
  uriEncode,
} from "./signing.js";
import type { CloudSyncProvider } from "@inv/shared";

/** Per-call seams. `policy` is how the tests reach a loopback stand-in; production
 * passes nothing and the env-derived `cloud` policy applies. */
export interface CloudCallOpts {
  policy?: OutboundPolicy;
  /** Injectable clock, seconds, for the OVH signature. */
  nowSeconds?: number;
}

/** What a provider reports about one instance. Field-poor on purpose. */
export interface CloudInstance {
  /** The provider's own id. THE identity sync keys on. */
  instanceId: string;
  name: string | null;
  /** Public IPv4 if the provider reports one, else the private one. */
  address: string | null;
  /** Raw region/zone string, kept in the server remark, not parsed. */
  region: string | null;
  /** Provider's power/ lifecycle state, e.g. "running", "off". */
  state: string | null;
  /** Short human type/plan label, e.g. "cx22", "s-1vcpu-1gb". */
  instanceType: string | null;
}

export interface CloudProviderAdapter {
  provider: CloudSyncProvider;
  /** Defaults used when the config leaves `regions` empty. */
  defaultRegions: string[];
  /** Which credential keys this dialect needs, for a clear 400 instead of a
   * provider-side 401. */
  requiredCredentialKeys: string[];
  /** Human description of the one call `testConnection` makes, for the UI. */
  describeCall(cred: CredentialBag, region?: string): string;
  testConnection(cred: CredentialBag, region: string | undefined, opts: CloudCallOpts): Promise<TestConnectionResult>;
  /** `region` is undefined/"": the provider's default or all regions. */
  listInstances(cred: CredentialBag, region: string | undefined, opts: CloudCallOpts): Promise<CloudInstance[]>;
  /** Instance ids may be paginated; the adapter is responsible for following
   * every page (and for refusing to do so forever). */
  maxPages?: number;
}

export type CredentialBag = Record<string, string | null>;

export interface TestConnectionResult {
  ok: boolean;
  /** Exactly what was called, e.g. "GET https://api.hetzner.cloud/v1/servers". */
  call: string;
  instancesVisible: number;
  /** Stable machine code: AUTH_FAILED | NOT_FOUND | RATE_LIMITED | … */
  errorCode: string | null;
  /** Safe-to-display reason. Never a response body, never a credential. */
  reason: string | null;
}

/** Credential lookup that tolerates the optional key shapes AWS/GCP use. */
const str = (cred: CredentialBag, ...keys: string[]): string | null => {
  for (const k of keys) {
    const v = cred[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
};

export function missingKeys(cred: CredentialBag, required: string[]): string[] {
  return required.filter((k) => !str(cred, k));
}

/** Maps an HTTP status to a code + operator-facing advice. Bodies are NOT
 * echoed: provider errors have been known to include the request URL, and for
 * some providers that includes a token in a query string. */
export function classifyHttpError(status: number): { errorCode: string; reason: string } {
  if (status === 401 || status === 403) {
    return { errorCode: "AUTH_FAILED", reason: "Provider rejected the credential (expired, revoked or wrong scope)" };
  }
  if (status === 404) return { errorCode: "NOT_FOUND", reason: "Provider endpoint or path not found (wrong region or endpoint?)" };
  if (status === 429) return { errorCode: "RATE_LIMITED", reason: "Provider rate limit hit; try again later" };
  if (status >= 500) return { errorCode: "PROVIDER_ERROR", reason: `Provider returned ${status}` };
  return { errorCode: "HTTP_ERROR", reason: `Provider returned ${status}` };
}

const requestOpts = (opts: CloudCallOpts) => ({
  rule: "cloud" as const,
  timeoutMs: env.CLOUD_SYNC_TIMEOUT_MS,
  maxResponseBytes: env.CLOUD_SYNC_MAX_RESPONSE_BYTES,
  ...(opts.policy ? { policy: opts.policy } : {}),
});

/** Base URL for a dialect: the operator's override when set, else the default. */
function base(override: string | null | undefined, fallback: string): string {
  const raw = (override ?? "").trim();
  return (raw === "" ? fallback : raw).replace(/\/+$/, "");
}

/** Endpoint override travels on the credential bag, not as a call argument, so
 * no adapter can be called with an endpoint that skipped validation. */
const ENDPOINT_KEY = "__endpoint";
export const withEndpoint = (cred: CredentialBag, endpoint: string | null): CredentialBag => ({
  ...cred,
  ...(endpoint ? { [ENDPOINT_KEY]: endpoint } : {}),
});
export const endpointOf = (cred: CredentialBag): string | null => str(cred, ENDPOINT_KEY);

/** JSON GET, refusing a non-JSON or truncated body. */
async function getJson(url: string, headers: Record<string, string>, opts: CloudCallOpts): Promise<unknown> {
  const res = await getBounded(url, { ...requestOpts(opts), headers: { accept: "application/json", ...headers } });
  if (res.status >= 400) {
    const { errorCode, reason } = classifyHttpError(res.status);
    throw new CloudApiError(errorCode, reason, res.status);
  }
  return parseJsonBody(res.body, url);
}

async function postForm(
  url: string,
  body: string,
  headers: Record<string, string>,
  opts: CloudCallOpts,
): Promise<unknown> {
  const res = await postJson(url, body, { ...requestOpts(opts), headers });
  if (res.status >= 400) {
    const { errorCode, reason } = classifyHttpError(res.status);
    throw new CloudApiError(errorCode, reason, res.status);
  }
  return parseJsonBody(res.body, url);
}

function parseJsonBody(body: string, url: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    // Truncated-by-cap and not-JSON look the same from here, and both mean the
    // same to the operator: this response could not be read.
    throw new CloudApiError("BAD_RESPONSE", `Provider response from ${new URL(url).host} was not JSON`, 0);
  }
}

export class CloudApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CloudApiError";
  }
}

/** Dig a string out of a nested object without a cascade of optional casts. */
const pick = (o: unknown, ...path: (string | number)[]): unknown => {
  let cur: unknown = o;
  for (const p of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
};
const asStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);

// ── Hetzner Cloud ────────────────────────────────────────────────────────────
// Docs: https://docs.hetzner.cloud/#servers-list-all-servers
// One paged endpoint, `per_page` up to 100, `page` from 1. Public IPv4 lives at
// public_net.ipv4.ip; private-only servers report public_net.ipv4 = null.
const HETZNER: CloudProviderAdapter = {
  provider: "hetzner",
  defaultRegions: [""], // hetzner.cloud is one endpoint; region is a filter, not a URL
  requiredCredentialKeys: ["token"],
  maxPages: 50,

  // `describeCall` must name the call the adapter ACTUALLY makes, because it is
  // shown to the operator next to the result and because the test asserts on it.
  describeCall(cred) {
    return `GET ${base(endpointOf(cred), "https://api.hetzner.cloud/v1")}/servers?per_page=1`;
  },

  async testConnection(cred, region, opts) {
    const url = `${base(endpointOf(cred), "https://api.hetzner.cloud/v1")}/servers?per_page=1`;
    try {
      const json = (await getJson(url, bearer(cred), opts)) as { servers?: unknown[] };
      return ok("GET", url, Array.isArray(json?.servers) ? Math.min(json.servers.length, 1) : 0);
    } catch (err) {
      return failure("GET", url, err);
    }
  },

  async listInstances(cred, region, opts) {
    const root = base(endpointOf(cred), "https://api.hetzner.cloud/v1");
    const out: CloudInstance[] = [];
    for (let page = 1; page <= this.maxPages!; page += 1) {
      const url = `${root}/servers?per_page=100&page=${page}`;
      const json = (await getJson(url, bearer(cred), opts)) as { servers?: unknown[]; meta?: { pagination?: { next_page?: number | null } } };
      const servers = Array.isArray(json?.servers) ? json.servers : [];
      for (const s of servers) {
        const address =
          asStr(pick(s, "public_net", "ipv4", "ip")) ??
          (Array.isArray(pick(s, "private_net")) ? asStr(pick(s, "private_net", 0, "ip")) : null);
        out.push({
          instanceId: asStr(pick(s, "id")) ?? "",
          name: asStr(pick(s, "name")),
          address,
          region: asStr(pick(s, "datacenter", "region", "name")) ?? (region || null),
          state: asStr(pick(s, "status")),
          instanceType: asStr(pick(s, "server_type", "name")),
        });
      }
      const next = pick(json, "meta", "pagination", "next_page");
      if (typeof next !== "number" || servers.length === 0) break;
    }
    // A region filter, when configured, is applied locally: the hetzner API
    // filters by label, not by region, and silently listing the wrong fleet
    // would be worse than listing nothing.
    return region ? out.filter((i) => i.region === null || i.region === region) : out;
  },
};

const bearer = (cred: CredentialBag): Record<string, string> => {
  const token = str(cred, "token", "apiToken", "accessToken");
  return { authorization: `Bearer ${token ?? ""}` };
};

// ── DigitalOcean ─────────────────────────────────────────────────────────────
// Docs: https://docs.digitalocean.com/reference/api/api-reference/#operation_list_all_droplets
// One endpoint, per_page up to 200, region is a URL query filter.
const DIGITALOCEAN: CloudProviderAdapter = {
  provider: "digitalocean",
  defaultRegions: [""],
  requiredCredentialKeys: ["token"],
  maxPages: 50,

  describeCall(cred, region) {
    return `GET ${base(endpointOf(cred), "https://api.digitalocean.com/v2")}/droplets?per_page=1${region ? `&region=${encodeURIComponent(region)}` : ""}`;
  },

  async testConnection(cred, region, opts) {
    const url = `${base(endpointOf(cred), "https://api.digitalocean.com/v2")}/droplets?per_page=1${region ? `&region=${encodeURIComponent(region)}` : ""}`;
    try {
      const json = (await getJson(url, bearer(cred), opts)) as { droplets?: unknown[] };
      return ok("GET", url, Array.isArray(json?.droplets) ? Math.min(json.droplets.length, 1) : 0);
    } catch (err) {
      return failure("GET", url, err);
    }
  },

  async listInstances(cred, region, opts) {
    const root = base(endpointOf(cred), "https://api.digitalocean.com/v2");
    const out: CloudInstance[] = [];
    for (let page = 1; page <= this.maxPages!; page += 1) {
      const url = `${root}/droplets?per_page=200&page=${page}${region ? `&region=${encodeURIComponent(region)}` : ""}`;
      const json = (await getJson(url, bearer(cred), opts)) as { droplets?: unknown[]; links?: { pages?: { next?: string } } };
      const droplets = Array.isArray(json?.droplets) ? json.droplets : [];
      for (const d of droplets) {
        const v4 = (ip: unknown) => (typeof ip === "string" && ip !== "" ? ip : null);
        const publicIp = v4(pick(d, "networks", 0, "ip_address"));
        // DO returns an array of networks; prefer a public v4, fall back to private.
        const networks = Array.isArray(pick(d, "networks")) ? (pick(d, "networks") as unknown[]) : [];
        const pub = networks.find((n) => pick(n, "type") === "public" && String(pick(n, "ip_address") ?? "").includes("."));
        const priv = networks.find((n) => pick(n, "type") === "private" && String(pick(n, "ip_address") ?? "").includes("."));
        out.push({
          instanceId: asStr(pick(d, "id")) ?? "",
          name: asStr(pick(d, "name")),
          address: v4(pick(pub, "ip_address")) ?? v4(pick(priv, "ip_address")) ?? publicIp,
          region: asStr(pick(d, "region", "slug")) ?? (region || null),
          state: asStr(pick(d, "status")),
          instanceType: asStr(pick(d, "size", "slug")),
        });
      }
      if (!json?.links?.pages?.next || droplets.length === 0) break;
    }
    return out;
  },
};

// ── OVH ──────────────────────────────────────────────────────────────────────
// OVH's API is two-step: /v1/me returns dedicated/cloud project ids, and the
// cloud instances live under a path that embeds the project and zone. The
// signature covers the FULL url, so the URL used to sign must be the URL sent —
// a reason the adapter builds the string once and reuses it.
const OVH: CloudProviderAdapter = {
  provider: "ovh",
  defaultRegions: [""],
  requiredCredentialKeys: ["applicationKey", "applicationSecret", "consumerKey"],
  maxPages: 25,

  // The `/cloud/project` list is the cheapest authenticated call that proves the
  // three-part credential works; instance listing needs a project id first, so
  // the test stops here and reports how many projects were visible.
  describeCall(cred) {
    return `GET ${base(endpointOf(cred), "https://eu.api.ovh.com/1.0")}/cloud/project (signed $1$ SHA1)`;
  },

  async testConnection(cred, region, opts) {
    const root = base(endpointOf(cred), "https://eu.api.ovh.com/1.0");
    const url = `${root}/cloud/project`;
    try {
      const json = (await getJson(url, ovhHeaderFor(cred, "GET", url, "", opts), opts)) as unknown;
      return ok("GET", url, Array.isArray(json) ? json.length : 0);
    } catch (err) {
      return failure("GET", url, err);
    }
  },

  async listInstances(cred, region, opts) {
    const root = base(endpointOf(cred), "https://eu.api.ovh.com/1.0");
    const projects = (await getJson(`${root}/cloud/project`, ovhHeaderFor(cred, "GET", `${root}/cloud/project`, "", opts), opts)) as unknown;
    const out: CloudInstance[] = [];
    for (const projectId of Array.isArray(projects) ? projects.filter((p): p is string => typeof p === "string") : []) {
      // One call per (project, region): OVH instance ids are only unique inside
      // a region, so the adapter prefixes them to keep the sync key stable.
      const instUrl = `${root}/cloud/project/${uriEncode(projectId)}/instance`;
      const list = (await getJson(instUrl, ovhHeaderFor(cred, "GET", instUrl, "", opts), opts)) as unknown;
      for (const inst of Array.isArray(list) ? list : []) {
        const instanceRegion = asStr(pick(inst, "region")) ?? (region || null);
        if (region && instanceRegion && instanceRegion !== region) continue;
        out.push({
          instanceId: `${projectId}:${asStr(pick(inst, "id")) ?? ""}`,
          name: asStr(pick(inst, "name")),
          address: asStr(pick(inst, "ip")) ?? asStr(pick(inst, "ipPublic")),
          region: instanceRegion,
          state: asStr(pick(inst, "status")),
          instanceType: asStr(pick(inst, "type")),
        });
      }
    }
    return out;
  },
};

function ovhHeaderFor(
  cred: CredentialBag,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  body: string,
  opts: CloudCallOpts,
): Record<string, string> {
  const applicationKey = str(cred, "applicationKey") ?? "";
  const applicationSecret = str(cred, "applicationSecret") ?? "";
  const consumerKey = str(cred, "consumerKey") ?? "";
  // OVH rejects a timestamp more than ~10 min from its clock, so an operator with
  // clock skew sees AUTH_FAILED rather than a mystery; tests inject the clock.
  const timeSeconds = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  return ovhHeaders({ applicationKey, applicationSecret, consumerKey, method, url, body, timeSeconds });
}

// ── AWS EC2 (beta) ───────────────────────────────────────────────────────────
// EC2's API is a form-encoded RPC endpoint per region, signed with SigV4.
// Only DescribeInstances is implemented, and pagination via NextToken.
const AWS_DEFAULT_ENDPOINT = (region: string) => `https://ec2.${region || "us-east-1"}.amazonaws.com/`;
const AWS: CloudProviderAdapter = {
  provider: "aws",
  defaultRegions: ["us-east-1"],
  requiredCredentialKeys: ["accessKeyId", "secretAccessKey", "region"],
  maxPages: 20,

  describeCall(cred, region) {
    return `POST ${base(endpointOf(cred), AWS_DEFAULT_ENDPOINT(region || str(cred, "region") || "us-east-1"))} action=DescribeInstances (SigV4, service ec2)`;
  },

  async testConnection(cred, region, opts) {
    const url = base(endpointOf(cred), AWS_DEFAULT_ENDPOINT(region || str(cred, "region") || "us-east-1"));
    try {
      const page = await awsDescribePage(cred, region, opts, null, 5);
      return ok("POST", url, page.instances.length);
    } catch (err) {
      return failure("POST", url, err);
    }
  },

  async listInstances(cred, region, opts) {
    const out: CloudInstance[] = [];
    let token: string | null = null;
    for (let page = 1; page <= this.maxPages!; page += 1) {
      const page_ = await awsDescribePage(cred, region, opts, token);
      for (const i of page_.instances) {
        out.push({
          instanceId: asStr(pick(i, "InstanceId")) ?? "",
          name: tagValue(i, "Name"),
          // A stopped instance has no PublicIpAddress: the private one is the
          // only address worth recording, and `state` says why.
          address: asStr(pick(i, "PublicIpAddress")) ?? asStr(pick(i, "PrivateIpAddress")),
          region: asStr(pick(i, "Placement", "AvailabilityZone"))?.replace(/[a-z]$/, "") ?? (region || null),
          state: asStr(pick(i, "State", "Name")),
          instanceType: asStr(pick(i, "InstanceType")),
        });
      }
      // Terminates on an empty page OR a missing token, so a provider that Never
      // returns NextToken still cannot loop here forever.
      if (page_.instances.length === 0 || page_.nextToken === null) break;
      token = page_.nextToken;
    }
    return out;
  },
};

function tagValue(instance: unknown, key: string): string | null {
  const tags = Array.isArray(pick(instance, "Tags")) ? (pick(instance, "Tags") as unknown[]) : [];
  for (const t of tags) if (pick(t, "Key") === key) return asStr(pick(t, "Value"));
  return null;
}

async function awsSignedPost(
  cred: CredentialBag,
  region: string | undefined,
  form: string,
  opts: CloudCallOpts,
): Promise<unknown> {
  const accessKeyId = str(cred, "accessKeyId") ?? "";
  const secretAccessKey = str(cred, "secretAccessKey") ?? "";
  const resolvedRegion = region || str(cred, "region") || "us-east-1";
  const override = endpointOf(cred);
  const url = override ? `${override}/` : AWS_DEFAULT_ENDPOINT(resolvedRegion);
  const parsed = new URL(url);
  const signed = signSigV4({
    method: "POST",
    host: parsed.host,
    path: parsed.pathname || "/",
    query: parsed.search.replace(/^\?/, ""),
    // Host is added by signSigV4; only content-type is ours to contribute.
    headers: { "content-type": formHeaders["content-type"] },
    body: form,
    region: resolvedRegion,
    service: str(cred, "service") ?? "ec2",
    accessKeyId,
    secretAccessKey,
    sessionToken: str(cred, "sessionToken") ?? undefined,
    ...(opts.nowSeconds ? { amzDate: secondsToAmzDate(opts.nowSeconds) } : {}),
  });
  const res = await postJson(url, form, {
    ...requestOpts(opts),
    headers: signed.headers,
  });
  if (res.status >= 400) {
    const { errorCode, reason } = classifyHttpError(res.status);
    throw new CloudApiError(errorCode, reason, res.status);
  }
  // EC2 answers XML for the query API. Rather than add an XML parser, the adapter
  // extracts only the repeating elements it needs with a scoped regex walk. See
  // `parseEc2Instances` — the alternative (a dependency) is worse.
  return res.body;
}

function secondsToAmzDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/**
 * One `DescribeInstances` page: the instances plus the next-page token, read from
 * THE SAME response. Splitting those across two calls would mean either a
 * duplicate request per page or a stale token, and a stale token silently
 * re-lists page 1 forever.
 */
async function awsDescribePage(
  cred: CredentialBag,
  region: string | undefined,
  opts: CloudCallOpts,
  token: string | null,
  maxResults = 100,
): Promise<{ instances: unknown[]; nextToken: string | null }> {
  const form = `Action=DescribeInstances&Version=2016-11-15&MaxResults=${Math.min(1000, Math.max(1, maxResults))}${
    token ? `&NextToken=${uriEncode(token)}` : ""
  }`;
  const xml = (await awsSignedPost(cred, region, form, opts)) as string;
  return { instances: parseEc2Instances(xml), nextToken: xmlTextWhole(xml, "nextToken") };
}

/** Dig a string out of an EC2 XML body. */
function xmlText(fragment: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(fragment);
  const raw = m?.[1] ?? "";
  return raw === "" ? null : xmlUnescape(raw);
}

/** Same as xmlText but for the single top-level `<nextToken>` element. */
function xmlTextWhole(document: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(document);
  const raw = m?.[1] ?? "";
  return raw === "" ? null : xmlUnescape(raw);
}

function xmlUnescape(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Minimal EC2 XML reader.
 *
 * `DescribeInstances` nests `<instancesSet><item>` blocks; a full XML parser is
 * not worth shipping for five fields per instance, so the fields are read
 * positionally out of each `<item>`. If AWS changes the shape, the visible
 * consequence is FEWER instances plus a bigger `absent` count in the run summary —
 * never an overwrite, because an instance that vanished from the listing is
 * reported as absent and its server row is left alone.
 */
function parseEc2Instances(xml: string): unknown[] {
  const out: unknown[] = [];
  for (const block of xml.match(/<instancesSet>[\s\S]*?<\/instancesSet>/g) ?? []) {
    // Split on `<instanceId>` rather than on `<item>`: `item` nests (tagSet has
    // its own `<item>` elements), and a non-greedy `<item>…</item>` walk stops at
    // the tagSet's closing tag — silently dropping every field AWS puts after
    // tagSet. `instanceId` is a leaf element that appears exactly once per
    // instance, so each split segment is one whole instance whatever the order.
    const segments = block.split(/<instanceId>/).slice(1);
    for (const seg of segments) {
      const item = `<instanceId>${seg}`;
      out.push({
        InstanceId: xmlText(item, "instanceId"),
        InstanceType: xmlText(item, "instanceType"),
        PublicIpAddress: xmlText(item, "ipAddress"),
        PrivateIpAddress: xmlText(item, "privateIpAddress"),
        State: { Name: xmlText(item, "name") },
        Placement: { AvailabilityZone: xmlText(item, "availabilityZone") },
        Tags: xmlTags(item),
      });
    }
  }
  return out;
}

function xmlTags(fragment: string): { Key: string; Value: string }[] {
  const block = /<tagSet>[\s\S]*?<\/tagSet>/.exec(fragment)?.[0];
  if (!block) return [];
  const tags: { Key: string; Value: string }[] = [];
  for (const item of block.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const key = xmlText(item, "key");
    if (key) tags.push({ Key: key, Value: xmlText(item, "value") ?? "" });
  }
  return tags;
}

// ── Google Compute Engine (beta) ─────────────────────────────────────────────
// Service-account JWT -> OAuth2 access token -> aggregated list per project.
const GCP: CloudProviderAdapter = {
  provider: "gcp",
  defaultRegions: [""],
  // `project` is required here (not merely checked at call time) so a missing
  // project is a 400 when the config is saved, not an auth error later.
  requiredCredentialKeys: ["clientEmail", "privateKey", "project"],
  maxPages: 100,

  describeCall(cred, region) {
    const project = str(cred, "project") ?? "<project>";
    const root = base(endpointOf(cred), gcpComputeRoot(cred));
    // `describeCall` names the call listInstances actually makes (aggregated),
    // because the operator sees this string next to the test result.
    return `GET ${root}/projects/${project}/aggregated/instances${region ? ` (region filter ${region})` : ""}`;
  },

  async testConnection(cred, region, opts) {
    void region;
    const project = str(cred, "project");
    const root = base(endpointOf(cred), gcpComputeRoot(cred));
    const url = `${root}/projects/${uriEncode(project ?? "<unset>")}/aggregated/instances?maxResults=1`;
    if (!project) {
      // Refused locally: without a project there is no correct URL to call, and
      // guessing one would report an auth problem where there is a config one.
      return failure("GET", url, new CloudApiError("CONFIG", "gcp credentials need a `project`", 0));
    }
    try {
      const headers = await gcpAuthHeaders(cred, opts);
      const json = (await getJson(url, headers, opts)) as { items?: unknown[] };
      return ok("GET", url, Array.isArray(json?.items) ? json.items.length : 0);
    } catch (err) {
      return failure("GET", url, err);
    }
  },

  async listInstances(cred, region, opts) {
    const project = str(cred, "project");
    if (!project) throw new CloudApiError("CONFIG", "gcp credentials need a `project`", 0);
    const root = base(endpointOf(cred), gcpComputeRoot(cred));
    const headers = await gcpAuthHeaders(cred, opts);
    const out: CloudInstance[] = [];
    let pageToken: string | null = null;
    for (let page = 1; page <= this.maxPages!; page += 1) {
      const url = `${root}/projects/${uriEncode(project)}/aggregated/instances?maxResults=500${pageToken ? `&pageToken=${uriEncode(pageToken)}` : ""}`;
      const json = (await getJson(url, headers, opts)) as { items?: unknown[]; nextPageToken?: string | null };
      const items = Array.isArray(json?.items) ? json.items : [];
      for (const i of items) {
        // GCP lists an instance once per region ("aggregated"), and the address
        // list mixes NAT'd internal and external IPs. External first.
        const accessConfigs = (Array.isArray(pick(i, "networkInterfaces")) ? (pick(i, "networkInterfaces") as unknown[]) : [])
          .flatMap((n) => (Array.isArray(pick(n, "accessConfigs")) ? (pick(n, "accessConfigs") as unknown[]) : []));
        const external = accessConfigs.map((a) => asStr(pick(a, "natIP"))).find((v): v is string => !!v);
        const internal = asStr(pick(i, "networkInterfaces", 0, "networkIP"));
        out.push({
          instanceId: asStr(pick(i, "id")) ?? "",
          name: asStr(pick(i, "name")),
          address: external ?? internal,
          region: asStr(pick(i, "zone"))?.split("/").pop() ?? (region || null),
          state: asStr(pick(i, "status")),
          instanceType: asStr(pick(i, "machineType"))?.split("/").pop() ?? null,
        });
      }
      pageToken = typeof json?.nextPageToken === "string" ? json.nextPageToken : null;
      if (!pageToken || items.length === 0) break;
    }
    return out;
  },
};

/** Compute API root; `apiEndpoint` lets an operator point at a test stand-in. */
function gcpComputeRoot(cred: CredentialBag): string {
  return str(cred, "apiEndpoint") ?? "https://compute.googleapis.com/compute/v1";
}

async function gcpAuthHeaders(cred: CredentialBag, opts: CloudCallOpts): Promise<Record<string, string>> {
  const clientEmail = str(cred, "clientEmail") ?? "";
  const privateKey = str(cred, "privateKey") ?? "";
  const tokenUri = str(cred, "tokenUri") ?? "https://oauth2.googleapis.com/token";
  const scope = str(cred, "scope") ?? "https://www.googleapis.com/auth/compute.readonly";
  const assertion = gcpJwt({
    clientEmail,
    privateKeyPem: privateKey,
    scopes: [scope],
    tokenUri,
    ...(opts.nowSeconds ? { nowSeconds: opts.nowSeconds } : {}),
  });
  const res = await postJson(tokenUri, gcpTokenBody(assertion), {
    ...requestOpts(opts),
    headers: { ...gcpFormHeaders },
  });
  if (res.status >= 400) {
    const { errorCode, reason } = classifyHttpError(res.status);
    throw new CloudApiError(errorCode, reason, res.status);
  }
  let token: string | null = null;
  try {
    token = asStr((JSON.parse(res.body) as { access_token?: unknown }).access_token);
  } catch {
    throw new CloudApiError("BAD_RESPONSE", "Token endpoint returned a non-JSON body", 0);
  }
  if (!token) throw new CloudApiError("AUTH_FAILED", "Token endpoint returned no access_token", 0);
  return { authorization: `Bearer ${token}` };
}

// ── Custom / generic REST ───────────────────────────────────────────────────
// Any inventory API that answers JSON to one GET. The endpoint, the auth
// header and every field path come from the operator's (sealed) credential
// bag — see CUSTOM_SYNC_KEYS in @inv/shared — so a new vendor is a config,
// not a release. Defaults follow the Hetzner wire format, which means the
// smallest working mapping is `{ url, token }` against a Hetzner-shaped API.
// Requests go out through the same `cloud` outbound rule as every other
// dialect (the allowlist still applies); https-ness of `url` is enforced at
// config-write time by validateCustomCredential() in sync.service.ts.

/** The operator's endpoint: a saved `endpointOverride` wins, else the bag's `url`. */
const customUrl = (cred: CredentialBag): string | null => endpointOf(cred) ?? str(cred, "url");

/** `{a.b.0.c}` → walk objects by key and arrays by numeric segment. */
const dig = (o: unknown, path: string): unknown => {
  let cur: unknown = o;
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = /^\d+$/.test(seg)
      ? (Array.isArray(cur) ? (cur as unknown[])[Number(seg)] : undefined)
      : (cur as Record<string, unknown>)[seg];
  }
  return cur;
};

interface CustomMapping {
  url: string;
  itemsPath: string;
  idPath: string;
  namePath: string | null;
  publicIpPath: string | null;
  privateIpPath: string | null;
  statePath: string | null;
  regionPath: string | null;
  typePath: string | null;
  headers: Record<string, string>;
  pageParam: string | null;
  pageSizeParam: string | null;
  pageSize: number;
  pageStart: number;
  regionParam: string | null;
  extraQuery: [string, string][];
}

function customHeaders(cred: CredentialBag): Record<string, string> {
  const token = str(cred, "token");
  const authHeader = str(cred, "authHeader");
  const authValue = str(cred, "authValue");
  const out: Record<string, string> = {};
  if (authHeader) {
    // `{{token}}` interpolates the secret; a template without it is sent
    // verbatim (e.g. a static `Basic …` value the operator pasted).
    out[authHeader] = authValue ? authValue.replace(/\{\{token\}\}/g, token ?? "") : (token ?? "");
  } else if (token) {
    out.authorization = `Bearer ${token}`;
  }
  const extra = str(cred, "headers");
  if (extra) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(extra) as Record<string, unknown>)) {
        if (typeof v === "string" && v !== "") out[k] = v;
      }
    } catch {
      // validateCustomCredential() rejects malformed JSON at save time; a bag
      // value that somehow slipped through must not crash the sync.
    }
  }
  return out;
}

function customMapping(cred: CredentialBag): CustomMapping | null {
  const url = customUrl(cred);
  if (!url) return null;
  const num = (key: string, fallback: number): number => {
    const v = str(cred, key);
    if (!v) return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const pairs = (raw: string | null): [string, string][] =>
    (raw ?? "")
      .split("&")
      .map((p) => p.split("="))
      .filter((kv): kv is [string, string] => typeof kv[0] === "string" && kv[0] !== "" && typeof kv[1] === "string");
  return {
    url,
    itemsPath: str(cred, "itemsPath") ?? "servers",
    idPath: str(cred, "idPath") ?? "id",
    namePath: str(cred, "namePath") ?? "name",
    publicIpPath: str(cred, "publicIpPath"),
    privateIpPath: str(cred, "privateIpPath"),
    statePath: str(cred, "statePath"),
    regionPath: str(cred, "regionPath"),
    typePath: str(cred, "typePath"),
    headers: customHeaders(cred),
    pageParam: str(cred, "pageParam"),
    pageSizeParam: str(cred, "pageSizeParam"),
    pageSize: Math.max(1, Math.min(1000, Math.trunc(num("pageSize", 100)))),
    pageStart: Math.max(0, Math.trunc(num("pageStart", 1))),
    regionParam: str(cred, "regionParam"),
    extraQuery: pairs(str(cred, "extraQuery")),
  };
}

function customPageUrl(m: CustomMapping, page: number, region: string | undefined): string {
  const u = new URL(m.url);
  if (m.pageParam) u.searchParams.set(m.pageParam, String(page));
  if (m.pageSizeParam) u.searchParams.set(m.pageSizeParam, String(m.pageSize));
  if (m.regionParam && (region ?? "") !== "") u.searchParams.set(m.regionParam, region!);
  for (const [k, v] of m.extraQuery) u.searchParams.set(k, v);
  return u.toString();
}

/** The array under itemsPath, or a loud error naming the path — a silent
 * empty sync from a wrong path would look like "the provider has nothing". */
function customItems(json: unknown, m: CustomMapping, url: string): Record<string, unknown>[] {
  const found = dig(json, m.itemsPath);
  if (!Array.isArray(found)) {
    throw new CloudApiError("BAD_RESPONSE", `no array at "${m.itemsPath}" in the response from ${url}`, 200);
  }
  return found.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object");
}

const CUSTOM: CloudProviderAdapter = {
  provider: "custom",
  defaultRegions: [""], // one URL; a regionParam config can list real regions
  // `url` is deliberately NOT here even though it is mandatory: the endpoint
  // may arrive via endpointOverride instead, and createConfig enforces "one
  // of the two" with a clearer message than the generic missing-keys error.
  requiredCredentialKeys: ["token"],
  maxPages: 50,
  describeCall(cred) {
    const url = customUrl(cred);
    if (!url) return "GET (custom sync url not set)";
    const auth = str(cred, "authHeader") ?? (str(cred, "token") ? "Authorization" : "no auth header");
    return `GET ${url} with ${auth}`;
  },
  async testConnection(cred, region, opts) {
    const m = customMapping(cred);
    if (!m) {
      return failure(
        "GET",
        "(no url)",
        new CloudApiError("CONFIG", 'this config has no "url" credential; the adapter cannot be called at all', 0)
      );
    }
    const callUrl = customPageUrl(m, m.pageStart, region);
    try {
      const json = await getJson(callUrl, m.headers, opts);
      return ok("GET", callUrl, customItems(json, m, callUrl).length);
    } catch (e) {
      return failure("GET", callUrl, e);
    }
  },
  async listInstances(cred, region, opts) {
    const m = customMapping(cred);
    if (!m) throw new CloudApiError("CONFIG", 'custom sync config has no "url" credential', 0);
    // Only iterate pages when the operator described pagination; otherwise one
    // request, and paging on the provider remains the provider's business.
    const paginated = m.pageParam !== null || m.pageSizeParam !== null;
    const out: CloudInstance[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < (paginated ? this.maxPages! : 1); i += 1) {
      const page = m.pageStart + i;
      const callUrl = customPageUrl(m, page, region);
      const json = await getJson(callUrl, m.headers, opts);
      const items = customItems(json, m, callUrl);
      let repeated = false;
      for (const item of items) {
        const instanceId = asStr(dig(item, m.idPath));
        if (!instanceId) {
          throw new CloudApiError("BAD_RESPONSE", `an entry at "${m.itemsPath}" has no "${m.idPath}"`, 200);
        }
        // A repeated id is the universal "the endpoint ignored page=N and
        // resent page=1" signal; trusting it would re-read the same page
        // forever.
        if (paginated && seen.has(instanceId)) {
          repeated = true;
          break;
        }
        seen.add(instanceId);
        out.push({
          instanceId,
          name: m.namePath ? asStr(dig(item, m.namePath)) : null,
          address:
            (m.publicIpPath ? asStr(dig(item, m.publicIpPath)) : null) ??
            (m.privateIpPath ? asStr(dig(item, m.privateIpPath)) : null),
          region: m.regionPath ? asStr(dig(item, m.regionPath)) : null,
          state: m.statePath ? asStr(dig(item, m.statePath)) : null,
          instanceType: m.typePath ? asStr(dig(item, m.typePath)) : null,
        });
      }
      if (!paginated || repeated || items.length < m.pageSize) break;
    }
    return out;
  },
};

// ── registry ─────────────────────────────────────────────────────────────────

const ADAPTERS: Partial<Record<CloudSyncProvider, CloudProviderAdapter>> = {
  hetzner: HETZNER,
  digitalocean: DIGITALOCEAN,
  ovh: OVH,
  aws: AWS,
  gcp: GCP,
  custom: CUSTOM,
};

export function getAdapter(provider: string): CloudProviderAdapter {
  const adapter = ADAPTERS[provider as CloudSyncProvider];
  if (!adapter) {
    throw new CloudApiError("UNSUPPORTED_PROVIDER", `Cloud provider "${provider}" has no inventory adapter`, 0);
  }
  return adapter;
}

const ok = (method: string, url: string, instancesVisible: number): TestConnectionResult => ({
  ok: true,
  call: `${method} ${url}`,
  instancesVisible,
  errorCode: null,
  reason: null,
});

const failure = (method: string, url: string, err: unknown): TestConnectionResult => {
  if (err instanceof CloudApiError) {
    return { ok: false, call: `${method} ${url}`, instancesVisible: 0, errorCode: err.code, reason: err.message };
  }
  // OutboundBlockedError / OutboundNetworkError land here. The block message
  // already names the env var that would change the answer and never echoes the
  // URL's userinfo, so it is safe to surface; anything else gets one generic line.
  const code = err instanceof Error && err.name === "OutboundBlockedError" ? "TARGET_BLOCKED" : "NETWORK_ERROR";
  const reason =
    code === "TARGET_BLOCKED" && err instanceof Error
      ? err.message
      : "Could not reach the provider (DNS, TLS or timeout)";
  return { ok: false, call: `${method} ${url}`, instancesVisible: 0, errorCode: code, reason };
};
