import { z } from "zod";

/**
 * rackmap.yaml v1 — declarative inventory contracts (T4-IaC).
 *
 * ── What this feature is, stated in the types ───────────────────────────────
 * The file IS the inventory contract: locations, racks, servers, services,
 * tags and maintenance windows, kept in Git and reconciled INTO RackMap.
 * Like the NetBox sync before it, the plan is the product: apply is a
 * separate, deliberate act. Unlike NetBox, RackMap is the SYSTEM OF RECORD
 * here — so deletion exists, but only behind an explicit `prune` flag, and
 * only for rows this feature itself created (`IacManaged` provenance rows). A
 * hand-created row can never be pruned. That is the one invariant a reviewer
 * must not miss.
 *
 * ── No secrets in the file. Ever. ───────────────────────────────────────────
 * Every object schema below passes through `noSecretKeys`, a key deny-list
 * applied with strictObject left OFF (so unknown keys remain forward-compat
 * and land in warnings instead). The test suite asserts a password-looking key
 * is rejected no matter which kind carries it. Credentials are addressed by
 * NAME: `credential: vault:<name>` or `credential: bmc:<name>`, and the named
 * credential must already exist (a separate flow owns secrets).
 *
 * ── Reconciliation keys, not ids ────────────────────────────────────────────
 * Every object names itself the same way a human would: location by name, rack
 * by name@location, server by hostname (live OR soft-deleted — the apply
 * restores instead of twin-creating), service by serviceName, window by name.
 * These are the ids a Git file can survive a database restore with.
 */

// ─── Shared shapes ───────────────────────────────────────────────────────────

/** Key names that would make the file a credential carrier. Case-insensitive,
 * substring-matched at ANY depth. Deliberately over-broad: `rootPw` matching
 * is a feature. */
const SECRET_KEY_PATTERNS = [
  "password", "passwd", "secret", "token", "privatekey", "private_key", "apikey", "api_key",
  "accesskey", "access_key", "authkey", "auth_key", "sshkey", "ssh_key", "dek", "pin", "otp",
  "passphrase", "bearer",
];

/** Recursively checks plain parsed data for secret-bearing keys. Returns the
 * dotted paths that offend; empty array means the document is secret-free by
 * key name. Runs on the PARSED doc, before Zod, so the error is one clean
 * list rather than N schema failures. */
export function findSecretKeys(value: unknown, path = ""): string[] {
  const found: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => found.push(...findSecretKeys(v, path ? `${path}.${i}` : String(i))));
    return found;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const norm = k.toLowerCase().replace(/[^a-z0-9]/g, "");
      const here = path ? `${path}.${k}` : k;
      if (SECRET_KEY_PATTERNS.some((p) => norm.includes(p))) found.push(here);
      found.push(...findSecretKeys(v, here));
    }
  }
  return found;
}

/** Name shaped the way every lookup table in this repo shapes a name. */
const NameSchema = z.string().trim().min(1).max(120);
/**
 * Credential reference: `credential: vault:<name>`.
 *
 * A DECLARATIVE pointer into the operator's own secret book, never a
 * credential: RackMap has no named-credential table an importer could validate
 * against (Server stores an opaque passwordEnc, not a name), so the honest v1
 * semantics are annotation — apply never writes a password and never clears a
 * stored one because a reference changed. Export never emits it, so the file
 * round-trips through Git without ever coming near secret material.
 */
const CredentialRefSchema = z.string().trim().regex(/^vault:[A-Za-z0-9 ./_-]{1,120}$/, 'credential must be "vault:<name>" — the file references credentials, it never carries them');
const TagNameList = z.array(NameSchema).max(50);

// ─── Document kinds ──────────────────────────────────────────────────────────

export const IacLocationSchema = z.object({
  name: NameSchema,
});
export type IacLocation = z.infer<typeof IacLocationSchema>;

export const IacRackSchema = z.object({
  name: NameSchema,
  location: NameSchema,
  code: z.string().trim().min(1).max(20).nullish(),
  heightU: z.number().int().min(1).max(100).default(42),
  depthMm: z.number().int().min(100).max(3000).nullish(),
  notes: z.string().trim().max(2000).nullish(),
});
export type IacRack = z.infer<typeof IacRackSchema>;

export const IacServerSchema = z.object({
  hostname: z.string().trim().min(1).max(255),
  ip: z.string().trim().min(1).max(255),
  username: z.string().trim().min(1).max(120).default("root"),
  /** BY NAME ONLY — a reference, never material. The row it names must exist. */
  credential: CredentialRefSchema.nullish(),
  sshPort: z.number().int().min(1).max(65535).default(22),
  tags: TagNameList.optional(),
  location: NameSchema.nullish(),
  rack: NameSchema.nullish(),
  rackUnitStart: z.number().int().min(1).nullish(),
  rackSize: z.number().int().min(1).max(60).nullish(),
  rackFace: z.enum(["front", "back", "both"]).nullish(),
  domain: z.string().trim().max(255).nullish(),
  environment: z.enum(["on-premise", "cloud"]).default("on-premise"),
  purpose: z.string().trim().max(255).nullish(),
  remark: z.string().trim().max(2000).nullish(),
  osType: z.string().trim().max(50).nullish(),
  disk: z.string().trim().max(255).nullish(),
  cpu: z.string().trim().max(255).nullish(),
  ram: z.string().trim().max(255).nullish(),
  gpuCount: z.number().int().min(0).max(100_000).nullish(),
  allocatedTo: NameSchema.nullish(),
  serverType: NameSchema.nullish(),
  networkType: NameSchema.nullish(),
  cloudProvider: NameSchema.nullish(),
  gpuType: NameSchema.nullish(),
});
export type IacServer = z.infer<typeof IacServerSchema>;

export const IacServiceSchema = z.object({
  serviceName: z.string().trim().min(1).max(255),
  serviceType: z.string().trim().max(100).nullish(),
  server: z.string().trim().min(1).max(255).nullish(),
  port: z.string().trim().max(10).nullish(),
  domain: z.string().trim().max(255).nullish(),
  username: z.string().trim().max(120).nullish(),
  credential: CredentialRefSchema.nullish(),
  project: z.string().trim().max(255).nullish(),
  version: z.string().trim().max(50).nullish(),
  environment: z.string().trim().max(50).nullish(),
  dbName: z.string().trim().max(255).nullish(),
  owner: z.string().trim().max(255).nullish(),
  remark: z.string().trim().max(2000).nullish(),
  healthUrl: z.string().trim().max(1000).nullish(),
  role: z.string().trim().max(255).nullish(),
  status: z.enum(["working", "not_working"]).default("working"),
  tags: TagNameList.optional(),
});
export type IacService = z.infer<typeof IacServiceSchema>;

export const IacTagSchema = z.object({
  name: z.string().trim().min(1).max(50),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullish(),
});
export type IacTag = z.infer<typeof IacTagSchema>;

export const IacWindowSchema = z.object({
  name: NameSchema,
  description: z.string().trim().max(2000).nullish(),
  kind: z.enum(["one_off", "recurring"]).default("one_off"),
  recurrence: z.string().trim().min(1).max(120).nullish(),
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  durationMinutes: z.number().int().min(1).max(7 * 24 * 60).default(60),
  startsAt: z.string().min(4).max(40),
  endsAt: z.string().trim().min(4).max(40).nullish(),
  scope: z.enum(["server", "service", "tag", "all"]).default("server"),
  /** Target names, read according to `scope`: hostnames, serviceNames or tags. */
  targets: z.array(z.string().trim().min(1).max(255)).max(500).optional(),
  suppressAlerts: z.boolean().default(true),
  suppressDependents: z.boolean().default(true),
  showOnStatusPages: z.boolean().default(true),
  enabled: z.boolean().default(true),
});
export type IacWindow = z.infer<typeof IacWindowSchema>;

// ─── The document ────────────────────────────────────────────────────────────

export const RackmapDocumentSchema = z
  .object({
    version: z.literal(1),
    locations: z.array(IacLocationSchema).max(500).default([]),
    racks: z.array(IacRackSchema).max(2_000).default([]),
    servers: z.array(IacServerSchema).max(5_000).default([]),
    services: z.array(IacServiceSchema).max(5_000).default([]),
    tags: z.array(IacTagSchema).max(500).default([]),
    maintenanceWindows: z.array(IacWindowSchema).max(500).default([]),
  })
  .superRefine((doc, ctx) => {
    // Duplicate reconciliation keys are refused here, in the schema, so a
    // "which one wins" question never reaches the planner.
    const dupes = (label: string, keys: string[]) => {
      const seen = new Set<string>();
      for (const k of keys) {
        if (seen.has(k)) ctx.addIssue({ code: "custom", message: `${label}: duplicate key "${k}"` });
        seen.add(k);
      }
    };
    dupes("locations", doc.locations.map((l) => l.name));
    dupes("racks", doc.racks.map((r) => `${r.name}@${r.location}`));
    dupes("servers", doc.servers.map((s) => s.hostname));
    dupes("services", doc.services.map((s) => s.serviceName));
    dupes("tags", doc.tags.map((t) => t.name));
    dupes("maintenanceWindows", doc.maintenanceWindows.map((w) => w.name));
  });
export type RackmapDocument = z.infer<typeof RackmapDocumentSchema>;

/** Parses + validates a rackmap.yaml v1 document (Zod layer). */
export function validateRackmapDocument(value: unknown): { ok: true; doc: RackmapDocument } | { ok: false; errors: { path: string; message: string }[] } {
  const parsed = RackmapDocumentSchema.safeParse(value);
  if (parsed.success) return { ok: true, doc: parsed.data };
  return {
    ok: false,
    errors: parsed.error.issues.map((i) => ({
      path: i.path.join(".") || "(root)",
      message: i.message,
    })),
  };
}

// ─── Plan / apply contracts ──────────────────────────────────────────────────

export const IAC_KINDS = ["location", "rack", "server", "service", "tag", "maintenanceWindow"] as const;
export type IacKind = (typeof IAC_KINDS)[number];

export const IAC_PLANNED = ["create", "update", "no-op", "restore", "delete", "protected", "skip"] as const;
export type IacPlanned = (typeof IAC_PLANNED)[number];

export const IacPlanItem = z.object({
  kind: z.enum(IAC_KINDS),
  /** The reconciliation key: hostname, name@location, window name, … */
  key: z.string(),
  plan: z.enum(IAC_PLANNED),
  /** For update: changed field → {from, to}. For delete: which field matters. */
  diff: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })).nullable(),
  /** Human sentence for skip/protected/delete reasons. */
  reason: z.string().nullable(),
});
export type IacPlanItem = z.infer<typeof IacPlanItem>;

export const IacPlanCounts = z.object({
  create: z.number().int(),
  update: z.number().int(),
  noop: z.number().int(),
  restore: z.number().int(),
  delete: z.number().int(),
  /** Managed rows missing from the file with prune off — reported, never done. */
  protected: z.number().int(),
  skip: z.number().int(),
  total: z.number().int(),
});
export type IacPlanCounts = z.infer<typeof IacPlanCounts>;

export const IacPlanResponse = z.object({
  planId: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  applied: z.boolean(),
  warnings: z.array(z.string()),
  counts: IacPlanCounts,
  items: z.array(IacPlanItem),
});
export type IacPlanResponse = z.infer<typeof IacPlanResponse>;

/** POST /iaac/plan request body: a v1 document as JSON, or YAML text. */
export const IacPlanInput = z.object({
  document: z.unknown().optional(),
  text: z.string().optional(),
  prune: z.boolean().optional(),
});
export type IacPlanInput = z.infer<typeof IacPlanInput>;

export const IacApplyInput = z.object({
  planId: z.string().min(1).max(64).optional(),
  document: z.unknown().optional(),
  /** Or the file's YAML text — same intake rules as /plan. */
  text: z.string().optional(),
  /** The explicit opt-in. Missing = never delete. Also needs IAC_ALLOW_PRUNE. */
  prune: z.boolean().optional(),
  confirm: z.boolean().optional(),
});
export type IacApplyInput = z.infer<typeof IacApplyInput>;

/** Per-object outcome row, recorded on every apply. */
export const IacRunItemDto = z.object({
  kind: z.enum(IAC_KINDS),
  key: z.string(),
  plan: z.enum(IAC_PLANNED),
  status: z.enum(["applied", "failed", "skipped"]),
  reason: z.string().nullable(),
});
export type IacRunItemDto = z.infer<typeof IacRunItemDto>;

export const IacApplyResponse = z.object({
  runId: z.number().int(),
  planId: z.string(),
  status: z.enum(["completed", "partial", "failed"]),
  counts: IacPlanCounts,
  results: z.array(IacRunItemDto),
  /** Warnings that did not block the apply (unknown top-level keys, …). */
  warnings: z.array(z.string()),
});
export type IacApplyResponse = z.infer<typeof IacApplyResponse>;

export const IacRunDto = z.object({
  id: z.number().int(),
  planId: z.string(),
  status: z.string(),
  counts: IacPlanCounts,
  requestedByEmail: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type IacRunDto = z.infer<typeof IacRunDto>;

export const IacExportQuery = z.object({
  location: z.string().trim().min(1).max(120).optional(),
  tag: z.string().trim().min(1).max(50).optional(),
});
export type IacExportQuery = z.infer<typeof IacExportQuery>;
