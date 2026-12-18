import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { findSecretKeys, validateRackmapDocument, type RackmapDocument } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { parseRackmapText, YamlParseError, type YamlValue } from "../../lib/rackmap-file.js";

/**
 * Intake + persistence for rackmap.yaml documents (T4-IaC).
 *
 * INTAKE is the single front door every entry point (routes, CLI via routes,
 * tests) passes through, in this order:
 *
 *   1. parse      — the YAML subset parser (syntax + its structural refusals);
 *   2. secrets    — findSecretKeys() BEFORE Zod: a password that accidentally
 *                   landed in the file must be named in the error so it can be
 *                   scrubbed, and it must never reach a Zod issue list, a log,
 *                   or a plan record. Only key paths are reported, never values;
 *   3. schema     — Zod. Unknown TOP-LEVEL keys are a warning (forward compat:
 *                   a v1 API must not reject a file written for v2 that it can
 *                   still serve), while unknown keys INSIDE an object are a
 *                   hard error (silent typo = silently missing field).
 *
 * The result is a normalised RackmapDocument: defaulted, trimmed, and — because
 * the schema rejects secret-looking keys and there is no secret-typed field —
 * provably secret-free before it is ever stored as `planDocument` JSON.
 */

/** Top-level keys a v1 document may carry. Anything else: warned, ignored. */
const TOP_LEVEL_KEYS = new Set(["version", "tags", "locations", "racks", "servers", "services", "maintenanceWindows"]);

export class IacDocumentError extends Error {
  readonly issues: { path: string; message: string }[];
  constructor(message: string, issues: { path: string; message: string }[] = []) {
    super(message);
    this.name = "IacDocumentError";
    this.issues = issues.slice(0, 50); // an issue list is bounded like everything else
  }
}

export interface IntakeResult {
  doc: RackmapDocument;
  /** Non-blocking notes (unknown top-level keys). */
  warnings: string[];
}

/** Accepts the parsed YAML value (or a JSON body) and returns the validated
 * document. Throws IacDocumentError with operator-readable issues. */
export function intakeRackmapValue(value: unknown): IntakeResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new IacDocumentError("rackmap.yaml must be a mapping with a version key", []);
  }
  const warnings: string[] = [];
  for (const k of Object.keys(value)) {
    if (!TOP_LEVEL_KEYS.has(k)) {
      warnings.push(`unknown top-level key "${k}" ignored (what a future version adds must not break a v1 apply)`);
    }
  }

  // Secrets first, on the RAW tree — before defaults or coercion hide them.
  const secretPaths = findSecretKeys(value);
  if (secretPaths.length > 0) {
    throw new IacDocumentError(
      "rackmap.yaml must not contain secrets; connect to the password manager instead and reference nothing (a `credential: vault:<name>` annotation is allowed on servers)",
      secretPaths.map((path) => ({ path, message: "secret-like key is not allowed in an inventory file" })),
    );
  }

  const v = validateRackmapDocument(value);
  if (!v.ok) {
    throw new IacDocumentError("document does not match the rackmap.yaml v1 schema", v.errors);
  }
  return { doc: v.doc, warnings };
}

/** Text in, document out: parser + intake in one call. */
export function intakeRackmapText(text: string, maxBytes: number = env.IAC_MAX_FILE_BYTES): IntakeResult {
  let parsedYaml: YamlValue;
  try {
    parsedYaml = parseRackmapText(text, maxBytes);
  } catch (e) {
    if (e instanceof YamlParseError) {
      throw new IacDocumentError(`YAML error: ${e.message}`, [{ path: `line ${e.line}`, message: e.message }]);
    }
    throw e;
  }
  return intakeRackmapValue(parsedYaml);
}

// ─── Hashing ─────────────────────────────────────────────────────────────────

/** Key-sorted JSON — two documents that MEAN the same thing hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.keys(value as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

export function documentHash(doc: RackmapDocument): string {
  return createHash("sha256").update(canonicalJson(doc)).digest("hex");
}

// ─── Plan records ────────────────────────────────────────────────────────────

export interface SavePlanInput {
  doc: RackmapDocument;
  prune: boolean;
  requestedByEmail: string | null;
}

/** Creates the pending plan row a plan response hands back as `planId`. */
export async function savePlanRecord(input: SavePlanInput): Promise<{ planId: string; documentHash: string; expiresAt: Date }> {
  const planId = randomUUID();
  const hash = documentHash(input.doc);
  const expiresAt = new Date(Date.now() + env.IAC_PLAN_TTL_MINUTES * 60_000);
  const record = await prisma.iacRun.create({
    data: {
      planId,
      kind: "plan",
      status: "pending",
      documentHash: hash,
      planDocument: input.doc as unknown as Prisma.InputJsonValue,
      pruneEnabled: input.prune,
      expiresAt,
      requestedByEmail: input.requestedByEmail,
    },
    select: { planId: true, documentHash: true, expiresAt: true },
  });
  return record;
}

export interface StoredPlan {
  id: number;
  planId: string;
  kind: string;
  status: string;
  documentHash: string;
  planDocument: unknown;
  pruneEnabled: boolean;
  requestedByEmail: string | null;
  expiresAt: Date;
}

export async function loadPlanRecord(planId: string): Promise<StoredPlan | null> {
  return prisma.iacRun.findUnique({
    where: { planId },
    select: {
      id: true, planId: true, kind: true, status: true, documentHash: true,
      planDocument: true, pruneEnabled: true, requestedByEmail: true, expiresAt: true,
    },
  });
}

/**
 * Exactly-once claim: only ONE concurrent apply can move pending → running.
 * Returns the row it claimed, or null when someone else won / the plan is dead.
 * The apply then RE-COMPUTES the plan from `planDocument` against the current
 * world (the stored ops are never trusted as fresh truth).
 */
export async function claimPlanRecord(planId: string): Promise<StoredPlan | null> {
  const now = new Date();
  const claimed = await prisma.iacRun.updateMany({
    where: { planId, kind: "plan", status: "pending", expiresAt: { gt: now } },
    data: { kind: "apply", status: "running", startedAt: now },
  });
  if (claimed.count !== 1) return null;
  return loadPlanRecord(planId);
}

export async function finishRun(
  id: number,
  status: "completed" | "partial" | "failed",
  appliedCounts: object,
  error?: string,
): Promise<void> {
  await prisma.iacRun.update({
    where: { id },
    data: {
      status,
      appliedCounts: appliedCounts as Prisma.InputJsonValue,
      finishedAt: new Date(),
      ...(error ? { error: error.slice(0, 2000) } : {}),
    },
  });
}

/**
 * After a successful apply, every OTHER pending plan for the same document is
 * superseded: it was written against a world this apply just changed, so it
 * must not be blindly applied later. (A plan for a DIFFERENT document stays
 * valid — it will be re-computed at its own apply time anyway.)
 */
export async function supersedePlansFor(documentHashValue: string, exceptPlanId: string): Promise<number> {
  const r = await prisma.iacRun.updateMany({
    where: { kind: "plan", status: "pending", documentHash: documentHashValue, planId: { not: exceptPlanId } },
    data: { status: "superseded", finishedAt: new Date() },
  });
  return r.count;
}

/** Housekeeping: flip expired pending plans. Fire-and-forget from any route. */
export async function prunePlanRecords(): Promise<void> {
  try {
    await prisma.iacRun.updateMany({
      where: { kind: "plan", status: "pending", expiresAt: { lt: new Date() } },
      data: { status: "expired", finishedAt: new Date() },
    });
  } catch {
    // housekeeping never breaks a request
  }
}
