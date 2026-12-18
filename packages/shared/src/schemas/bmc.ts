import { z } from "zod";

/**
 * Out-of-band management contracts (T2-2: IPMI / Redfish / iLO).
 *
 * ── What "agentless" means here, stated honestly ─────────────────────────────
 * Everything else in RackMap reaches a host over SSH and runs stock tooling that
 * is already installed. This feature does not touch the host OS at all: it talks
 * to the baseboard management controller, a separate microcontroller with its own
 * network port, over IPMI (UDP 623) or Redfish (HTTPS). Nothing is installed on
 * the target, by design and permanently. The honest limitation is the flip side:
 * a BMC gives us CHASSIS-level truth (power state, sensors, the event log) and
 * nothing about the OS. When the host is down that is exactly what is needed, and
 * it is the one thing SSH genuinely cannot provide.
 *
 * ── The `unknown` rule ───────────────────────────────────────────────────────
 * `powerState` has an explicit `unknown` plus `reason`. Vendors spell power
 * states differently and some firmware answers with garbage; RackMap never
 * guesses a power state from a field it did not recognise, because an operator
 * decides whether to hit "power on" based on what this says. Same rule as the
 * forecasting module: absence is an answer, and it is carried as text.
 */

export const BMC_PROVIDERS = ["redfish", "ipmi"] as const;
export const BmcProviderSchema = z.enum(BMC_PROVIDERS);
export type BmcProvider = z.infer<typeof BmcProviderSchema>;

/** Redfish only. `null`/absent = verify the certificate, which is the default. */
export const BMC_TLS_MODES = ["secure", "insecure"] as const;
export const BmcTlsModeSchema = z.enum(BMC_TLS_MODES);
export type BmcTlsMode = z.infer<typeof BmcTlsModeSchema>;

/**
 * The complete set of chassis actions RackMap exposes. `on` and `off` are
 * literal; `cycle` and `reset` are NOT polite — they are a hard power cut and a
 * hardware reset — which is why the API additionally requires an approval for
 * them (see apps/api/src/modules/bmc). Graceful OS-level shutdown is a runbook
 * over SSH, not a BMC job.
 */
export const BMC_POWER_ACTIONS = ["on", "off", "cycle", "reset"] as const;
export const BmcPowerActionSchema = z.enum(BMC_POWER_ACTIONS);
export type BmcPowerAction = z.infer<typeof BmcPowerActionSchema>;

/** Actions that cut power or reset hardware without the OS cooperating. */
export const DESTRUCTIVE_BMC_POWER_ACTIONS: readonly BmcPowerAction[] = ["off", "cycle", "reset"];

export function isDestructiveBmcPowerAction(action: BmcPowerAction): boolean {
  return DESTRUCTIVE_BMC_POWER_ACTIONS.includes(action);
}

/**
 * What the chassis should say a few seconds after it accepted `action`.
 *
 * `cycle` and `reset` both end powered ON (a cycle returns to on; a hardware
 * reset leaves the machine booting, and every vendor reports `on` throughout).
 * A follow-up read that disagrees is reported to the operator, never retried —
 * see the `power()` notes in each provider.
 */
export function expectedPowerStateAfter(action: BmcPowerAction): BmcPowerState {
  return action === "off" ? "off" : "on";
}

export const BMC_POWER_STATES = ["on", "off", "unknown"] as const;
export const BmcPowerStateSchema = z.enum(BMC_POWER_STATES);
export type BmcPowerState = z.infer<typeof BmcPowerStateSchema>;

/** Address a BMC is reached at: bare IPv4/IPv6 literal or hostname, no scheme/port. */
const BmcAddressSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(
    (v) => !/[/?@\s]/.test(v) && !v.includes("://"),
    "Enter a bare IP or hostname (no http://, no port, no path)",
  );

/**
 * An IPMI username has to survive being passed to ipmitool as one argument.
 * ipmitool accepts almost any printable byte, but RackMap restricts the
 * charset: a credential that could inject a command line is not a credential.
 */
const BmcIpmiUserSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  // The leading-hyphen case matters as much as the charset: `-Uadmin` is a valid
  // IPMI username on the BMC but the executor must pass it after `-U`, where
  // ipmitool would read it as another flag. safeUser() in the executor already
  // refuses it, so refusing at write time only moves the refusal to where an
  // operator can still act on it.
  .regex(/^(?!-)[A-Za-z0-9._@-]+$/, "IPMI usernames may only contain letters, digits, dot, underscore, hyphen and @, and may not start with a hyphen");

/** True when `v` is a username the IPMI executor can pass as a single argv word. */
export function isSafeIpmiUsername(v: unknown): boolean {
  return typeof v === "string" && BmcIpmiUserSchema.safeParse(v).success;
}

/**
 * Redfish needs a username that is also a legal HTTP basic-auth name; IPMI is
 * stricter still, because the name is passed as one argument to ipmitool. The
 * provider-specific refine keeps an IPMI credential from ever being created
 * with a username the executor would have to quote or sanitise downstream.
 */
/**
 * The field set, as a plain object schema with NO refinement attached.
 *
 * Zod 4 refuses `.partial()` on an object that carries a refinement, and the PATCH
 * body needs the partial. So the refinements live on the two wrappers below, not
 * on the fields — which also guarantees create and update cannot drift in what they
 * accept, only in whether every field is required.
 */
const BmcCredentialFields = z.object({
  name: z.string().trim().min(1).max(120),
  provider: BmcProviderSchema,
  /** 0 (default) = provider default port: 443 for Redfish, 623 for IPMI. */
  port: z.number().int().min(0).max(65535).default(0).optional(),
  username: z.string().trim().min(1).max(64),
  /** Plaintext in the request body only; encrypted at rest, never echoed back. */
  password: z.string().min(1).max(512).nullable().optional(),
  tlsMode: BmcTlsModeSchema.nullable().optional(),
  redfishSystemId: z.string().trim().max(120).nullable().optional(),
});

/**
 * IPMI is stricter than Redfish about the username, because that username is
 * passed to `ipmitool` as one argv element. Refusing a hostile name at the point
 * of writing means the executor never has to quote, escape or sanitise one
 * downstream — the strongest possible position against argument injection, and
 * the same reasoning as `sanitizeArgument` in lib/ssh-keygen.ts.
 */
function refineIpmiUsername(
  v: { provider?: BmcProvider; username?: string },
  ctx: z.RefinementCtx,
): void {
  if (v.provider !== "ipmi" || typeof v.username !== "string") return;
  if (!BmcIpmiUserSchema.safeParse(v.username).success) {
    ctx.addIssue({
      code: "custom",
      message: "IPMI usernames may only contain letters, digits, dot, underscore, hyphen and @",
      path: ["username"],
    });
  }
}

export const BmcCredentialCreateInput = BmcCredentialFields.superRefine(refineIpmiUsername);
export type BmcCredentialCreateInput = z.infer<typeof BmcCredentialCreateInput>;

/** PATCH body: omitted = unchanged, null = cleared (same convention as servers). */
export const BmcCredentialUpdateInput = BmcCredentialFields.partial().superRefine(refineIpmiUsername);
export type BmcCredentialUpdateInput = z.infer<typeof BmcCredentialUpdateInput>;

/** Response shape. `hasPassword`, never the password — same rule as ServerDto. */
export const BmcCredentialDto = z.object({
  id: z.number().int(),
  name: z.string(),
  provider: BmcProviderSchema,
  port: z.number().int(),
  username: z.string(),
  hasPassword: z.boolean(),
  tlsMode: BmcTlsModeSchema.nullable(),
  redfishSystemId: z.string().nullable(),
  /** How many servers point at this credential (delete guard surfaced in UI). */
  serverCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BmcCredentialDto = z.infer<typeof BmcCredentialDto>;

export const BmcCredentialListResponse = z.object({ items: z.array(BmcCredentialDto) });
export type BmcCredentialListResponse = z.infer<typeof BmcCredentialListResponse>;

/** Attach/detach a BMC on a server. Both null ⇒ out-of-band management off for it. */
export const ServerBmcConfigInput = z.object({
  bmcAddress: BmcAddressSchema.nullable(),
  bmcCredentialId: z.number().int().positive().nullable(),
});
export type ServerBmcConfigInput = z.infer<typeof ServerBmcConfigInput>;

/** One sensor reading from the BMC's health summary. No value ⇒ no claim. */
export const BmcSensorDto = z.object({
  name: z.string(),
  kind: z.enum(["temperature", "fan", "voltage", "power", "other"]),
  status: z.enum(["ok", "warning", "critical", "unknown"]),
  reading: z.number().nullable(),
  unit: z.string().nullable(),
});
export type BmcSensorDto = z.infer<typeof BmcSensorDto>;

/** One System Event Log entry. Timestamps are BMC-clock-quality: treat as rough. */
export const BmcSelEntryDto = z.object({
  id: z.string().nullable(),
  /** ISO timestamp when the source gave one, else the raw text in `raw`. */
  timestamp: z.string().nullable(),
  sensor: z.string().nullable(),
  /** "ok" | "warning" | "critical" | "info" | "unknown" */
  severity: z.enum(["ok", "warning", "critical", "info", "unknown"]),
  message: z.string(),
  raw: z.string().nullable(),
});
export type BmcSelEntryDto = z.infer<typeof BmcSelEntryDto>;

export const BmcStatusDto = z.object({
  serverId: z.number().int(),
  bmcAddress: z.string().nullable(),
  provider: BmcProviderSchema.nullable(),
  reachable: z.boolean(),
  powerState: BmcPowerStateSchema,
  /** Why unreachable/unknown, in one sentence. Shown verbatim. */
  reason: z.string().nullable(),
  powerSupplyState: z.enum(["ok", "warning", "critical", "unknown"]),
  health: z.enum(["ok", "warning", "critical", "unknown"]),
  sensors: z.array(BmcSensorDto),
  /** Machine-readable code (OUTBOUND_BLOCKED, AUTH_FAILED, IPMITOOL_MISSING…). */
  errorCode: z.string().nullable(),
  checkedAt: z.string(),
});
export type BmcStatusDto = z.infer<typeof BmcStatusDto>;

export const BmcPowerInput = z.object({
  action: BmcPowerActionSchema,
  /**
   * Free text recorded in the audit log and required for destructive actions,
   * so a power cut always has a stated reason attached to it forever.
   */
  reason: z.string().trim().max(500).optional(),
});
export type BmcPowerInput = z.infer<typeof BmcPowerInput>;

export const BmcPowerResultDto = z.object({
  serverId: z.number().int(),
  action: BmcPowerActionSchema,
  /** True when the BMC accepted the action *and* the follow-up read agreed. */
  verified: z.boolean(),
  powerStateBefore: BmcPowerStateSchema,
  powerStateAfter: BmcPowerStateSchema,
  reason: z.string().nullable(),
  approvalId: z.number().int().nullable(),
  audited: z.boolean(),
});
export type BmcPowerResultDto = z.infer<typeof BmcPowerResultDto>;

/**
 * The STORED out-of-band wiring for a server — no network, no decryption.
 *
 * The detail page needs this before it shows anything: a server with no BMC is
 * the normal case and must not look broken, and the destructive power buttons need
 * to know which access-request type to offer up front rather than discovering it
 * when the operator already has a dialog open. `approvalTypes` is per action
 * because approvals are per action.
 */
export const ServerBmcConfigDto = z.object({
  serverId: z.number().int(),
  bmcAddress: z.string().nullable(),
  /** True when both an address and a credential are set — i.e. worth probing. */
  configured: z.boolean(),
  credential: z
    .object({
      id: z.number().int(),
      name: z.string(),
      provider: BmcProviderSchema,
      tlsMode: BmcTlsModeSchema.nullable(),
    })
    .nullable(),
  approvalTypes: z.array(z.object({ action: BmcPowerActionSchema, requestType: z.string().nullable() })),
});
export type ServerBmcConfigDto = z.infer<typeof ServerBmcConfigDto>;

export const BmcSelListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type BmcSelListQuery = z.infer<typeof BmcSelListQuery>;

export const BmcSelListResponse = z.object({
  serverId: z.number().int(),
  /** False with `reason` when the BMC is unreachable or ipmitool is absent. */
  ok: z.boolean(),
  reason: z.string().nullable(),
  entries: z.array(BmcSelEntryDto),
  truncated: z.boolean(),
  checkedAt: z.string(),
});
export type BmcSelListResponse = z.infer<typeof BmcSelListResponse>;
