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
  .regex(/^[A-Za-z0-9._@-]+$/, "IPMI usernames may only contain letters, digits, dot, underscore, hyphen and @");

/**
 * Redfish needs a username that is also a legal HTTP basic-auth name; IPMI is
 * stricter still, because the name is passed as one argument to ipmitool. The
 * provider-specific refine keeps an IPMI credential from ever being created
 * with a username the executor would have to quote or sanitise downstream.
 */
export const BmcCredentialCreateInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    provider: BmcProviderSchema,
    /** 0 (default) = provider default port: 443 for Redfish, 623 for IPMI. */
    port: z.number().int().min(0).max(65535).default(0).optional(),
    username: z.string().trim().min(1).max(64),
    /** Plaintext in the request body only; encrypted at rest, never echoed back. */
    password: z.string().min(1).max(512).nullable().optional(),
    tlsMode: BmcTlsModeSchema.nullable().optional(),
    redfishSystemId: z.string().trim().max(120).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.provider !== "ipmi") return;
    const check = BmcIpmiUserSchema.safeParse(v.username);
    if (!check.success) {
      ctx.addIssue({
        code: "custom",
        message: "IPMI usernames may only contain letters, digits, dot, underscore, hyphen and @",
        path: ["username"],
      });
    }
  });
export type BmcCredentialCreateInput = z.infer<typeof BmcCredentialCreateInput>;

/** PATCH body: omitted = unchanged, null = cleared (same convention as servers). */
export const BmcCredentialUpdateInput = BmcCredentialCreateInput.partial();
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
