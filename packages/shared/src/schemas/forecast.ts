import { z } from "zod";

/**
 * Forecasting contracts (T2-7).
 *
 * The one rule the shape of these types encodes: a numeric `daysRemaining`
 * exists ONLY when `outcome === "projection"`. There is no sentinel for
 * "unknown" (no 0, no 9999) anywhere in this feature, because a number that
 * means nothing is precisely the failure mode this product's docs promise to
 * avoid. Every other outcome — `insufficient_data`, `flat`, `not_filling`,
 * `uncertain`, `no_data`, `normal` — carries `limitation` text instead of a
 * number, and the UI renders that text rather than a dash.
 *
 * `horizonSupported` is separate from `outcome` on purpose. A host three days
 * into a 14-day retention CAN yield a mathematically valid projection; it just
 * cannot support the outlook the page advertises. Suppressing the number would
 * hide useful information; showing it without the caveat would lie. So both are
 * returned and the UI shows the number AND the sentence.
 */

/** Which series a forecast row describes. */
export const FORECAST_KINDS = ["disk", "cpu"] as const;
export const ForecastKindSchema = z.enum(FORECAST_KINDS);
export type ForecastKind = z.infer<typeof ForecastKindSchema>;

/**
 * Every outcome a forecast row can carry, across both kinds. Kept as a
 * plain string array (not a discriminated union) because the API returns disk
 * and cpu rows in one list and the union would be a tax with no payoff; the
 * authoritative definitions are `DiskOutcome` / `LoadOutcome` in
 * apps/api/src/services/forecast/analytics.ts.
 */
export const FORECAST_OUTCOMES = [
  "projection",
  "insufficient_data",
  "flat",
  "not_filling",
  "uncertain",
  "normal",
  "abnormal",
  "no_data",
] as const;
export const ForecastOutcomeSchema = z.enum(FORECAST_OUTCOMES);
export type ForecastOutcome = z.infer<typeof ForecastOutcomeSchema>;

/** Human labels for the outcomes. Used by the list and the detail page alike. */
export const FORECAST_OUTCOME_LABELS: Record<ForecastOutcome, string> = {
  projection: "Projected",
  insufficient_data: "Insufficient data",
  flat: "Not growing",
  not_filling: "Shrinking",
  uncertain: "Too noisy to say",
  normal: "Normal load",
  abnormal: "Abnormal load",
  no_data: "No data yet",
};

/** Outcomes that are a real, actionable prediction. Everything else is not. */
export function isActionableForecast(outcome: string): boolean {
  return outcome === "projection" || outcome === "abnormal";
}

export const ForecastDto = z.object({
  id: z.number().int(),
  serverId: z.number().int(),
  hostname: z.string(),
  ip: z.string(),
  environment: z.string().nullable(),
  kind: ForecastKindSchema,
  /** Mount point for kind="disk"; empty string for kind="cpu". */
  targetKey: z.string(),
  outcome: ForecastOutcomeSchema,
  daysRemaining: z.number().nullable(),
  daysLo: z.number().nullable(),
  daysHi: z.number().nullable(),
  /** Fitted growth/day: percent-of-capacity for disk, load-per-core for cpu. */
  ratePerDay: z.number().nullable(),
  currentPct: z.number().nullable(),
  /**
   * Load rows only: the retained window's TYPICAL (median) load per core, so the
   * UI can show "typical vs current" side by side. `ratePerDay` and `currentPct`
   * both carry the CURRENT value on a cpu row — there is no growth rate to report
   * for load — so without this field the page would print one number twice and
   * have nothing to compare it against.
   */
  typicalPerCore: z.number().nullable(),
  /** Load rows only: robust sigmas the current reading sits from typical. */
  zScore: z.number().nullable(),
  samplesUsed: z.number().int(),
  coveredDays: z.number(),
  horizonSupported: z.boolean(),
  /** Verbatim caveat. The UI shows this; it is not a tooltip nobody opens. */
  limitation: z.string().nullable(),
  computedAt: z.string(),
});
export type ForecastDto = z.infer<typeof ForecastDto>;

export const ForecastListQuery = z.object({
  kind: ForecastKindSchema.optional(),
  outcome: ForecastOutcomeSchema.optional(),
  serverId: z.coerce.number().int().positive().optional(),
  /** Only rows projected to fill within this many days. */
  within: z.coerce.number().int().positive().max(3650).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
export type ForecastListQuery = z.infer<typeof ForecastListQuery>;

/**
 * Retention report shipped with every list response. `configured` is the
 * installed ceiling; `oldest` is the measured truth. They differ on every young
 * install, and the page must quote the measured one.
 */
export const ForecastRetentionDto = z.object({
  configured: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])),
  disk: z.object({ rows: z.number(), oldest: z.string().nullable(), newest: z.string().nullable(), servers: z.number() }),
  load: z.object({ rows: z.number(), oldest: z.string().nullable(), newest: z.string().nullable() }),
});
export type ForecastRetentionDto = z.infer<typeof ForecastRetentionDto>;

export const ForecastListResponse = z.object({
  forecasts: z.array(ForecastDto),
  retention: ForecastRetentionDto,
});
export type ForecastListResponse = z.infer<typeof ForecastListResponse>;

export const RecalculateForecastResponse = z.object({
  serverId: z.number().int(),
  computed: z.number().int(),
  forecasts: z.array(ForecastDto),
});
export type RecalculateForecastResponse = z.infer<typeof RecalculateForecastResponse>;
