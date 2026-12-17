import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { writeAudit, type AuditCtx } from "../../lib/audit.js";
import { defaultRuleRows, FILTER_DISCLAIMER, type CompiledRule, compileRules } from "../../lib/command-filter.js";
import { BYPASS_RULE_HINT } from "../../lib/command-filter-rules.js";

/**
 * Command-filter configuration and rule storage.
 *
 * Rules live in the database (not env) because they are policy an operator tunes
 * per fleet, and because a rule change has to be attributable: every write here
 * takes an AuditCtx and produces an event. The env flag
 * (`SSH_COMMAND_FILTER_ENABLED`) is the deployment kill-switch only — turning the
 * feature off is deliberately harder to do quietly per-user than editing a rule,
 * because a filter that can be switched off by the person it constrains is not a
 * control.
 */

export class CommandFilterError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = "command_filter_error",
  ) {
    super(message);
    this.name = "CommandFilterError";
  }
}

export interface RuleDto {
  id: number;
  pattern: string;
  kind: "fixed" | "regex";
  action: "block" | "bypass";
  enabled: boolean;
  adminOnly: boolean;
  description: string | null;
  builtinKey: string | null;
  createdAt: string;
  updatedAt: string;
}

function toRuleDto(row: {
  id: number;
  pattern: string;
  kind: string;
  action: string;
  enabled: boolean;
  adminOnly: boolean;
  description: string | null;
  builtinKey: string | null;
  createdAt: Date;
  updatedAt: Date;
}): RuleDto {
  return {
    id: row.id,
    pattern: row.pattern,
    kind: row.kind === "regex" ? "regex" : "fixed",
    action: row.action === "bypass" ? "bypass" : "block",
    enabled: row.enabled,
    adminOnly: row.adminOnly,
    description: row.description,
    builtinKey: row.builtinKey,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Enabled rules, compiled. Called once per terminal session (not per keystroke) —
 * compiling ~12 regexes per Enter would be wasteful on a paste of fifty lines and
 * there is no requirement that a rule edit take effect mid-session; the UI says a
 * new session picks up changes.
 */
export async function loadCompiledRules(): Promise<CompiledRule[]> {
  const rows = await prisma.sshCommandRule.findMany({
    where: { enabled: true },
    orderBy: [{ action: "asc" }, { id: "asc" }],
  });
  return compileRules(rows);
}

/** Insert the documented baseline once, so the UI always shows what ships. */
export async function ensureDefaultRules(ctx?: AuditCtx): Promise<number> {
  const existing = await prisma.sshCommandRule.findMany({ where: { builtinKey: { not: null } }, select: { builtinKey: true } });
  const known = new Set(existing.map((r) => r.builtinKey));
  const seeds = defaultRuleRows().filter((r) => !known.has(r.builtinKey));
  if (seeds.length === 0) return 0;
  await prisma.sshCommandRule.createMany({ data: seeds, skipDuplicates: true });
  if (ctx) {
    await writeAudit({
      ctx,
      category: "security",
      action: "ssh_command_rule.create",
      entity: "SshCommandRule",
      after: { seeded: seeds.length, keys: seeds.map((s) => s.builtinKey) },
    });
  }
  return seeds.length;
}

export async function listRules(): Promise<{ items: RuleDto[]; disclaimer: string; bypassHint: string; enabledByEnv: boolean; denyCount: number; bypassCount: number }> {
  const rows = await prisma.sshCommandRule.findMany({ orderBy: [{ action: "asc" }, { id: "asc" }] });
  return {
    items: rows.map(toRuleDto),
    disclaimer: FILTER_DISCLAIMER,
    bypassHint: BYPASS_RULE_HINT,
    enabledByEnv: env.SSH_COMMAND_FILTER_ENABLED,
    denyCount: rows.filter((r) => r.enabled && r.action === "block").length,
    bypassCount: rows.filter((r) => r.enabled && r.action === "bypass").length,
  };
}

export interface CreateRuleInput {
  pattern: string;
  kind: "fixed" | "regex";
  action: "block" | "bypass";
  description?: string;
  enabled?: boolean;
  /** Whether only holders of commandFilter.manage may rely on it; admin-only rule. */
  adminOnly?: boolean;
}

/**
 * Create a rule. `bypass` rules additionally require the caller to hold the
 * break-glass permission — checked by the route — and are always stored
 * admin-only, because a bypass an editor can create is a filter an editor can
 * remove.
 */
export async function createRule(ctx: AuditCtx & { actorId: string; allowBypass: boolean }, input: CreateRuleInput): Promise<RuleDto> {
  const pattern = (input.pattern ?? "").trim();
  if (!pattern) throw new CommandFilterError("Pattern is required.", 400, "pattern_required");
  if (pattern.length > 2000) throw new CommandFilterError("Pattern is too long (max 2000 characters).", 400, "pattern_too_long");

  const row = await prisma.sshCommandRule.create({
    data: {
      pattern,
      kind: input.kind === "regex" ? "regex" : "fixed",
      action: input.action === "bypass" ? "bypass" : "block",
      description: input.description?.slice(0, 500) ?? null,
      enabled: input.enabled ?? true,
      adminOnly: input.action === "bypass" ? true : (input.adminOnly ?? true),
      createdById: ctx.actorId,
      updatedById: ctx.actorId,
    },
  });
  await writeAudit({
    ctx,
    category: "security",
    action: "ssh_command_rule.create",
    entity: "SshCommandRule",
    entityId: String(row.id),
    after: { pattern: row.pattern, kind: row.kind, action: row.action, enabled: row.enabled, description: row.description },
  });
  return toRuleDto(row);
}

export async function updateRule(
  ctx: AuditCtx & { actorId: string; allowBypass: boolean },
  id: number,
  patch: Partial<CreateRuleInput>,
): Promise<RuleDto> {
  const before = await prisma.sshCommandRule.findUnique({ where: { id } });
  if (!before) throw new CommandFilterError("Rule not found.", 404, "rule_not_found");
  if (before.action === "bypass" && !ctx.allowBypass) {
    throw new CommandFilterError("Editing a bypass rule requires the break-glass permission.", 403, "bypass_forbidden");
  }
  if (before.action === "bypass" && patch.action === "block" && !ctx.allowBypass) {
    throw new CommandFilterError("Converting a bypass rule requires the break-glass permission.", 403, "bypass_forbidden");
  }
  const data: Record<string, unknown> = { updatedById: ctx.actorId };
  if (patch.pattern !== undefined) {
    const pattern = patch.pattern.trim();
    if (!pattern) throw new CommandFilterError("Pattern is required.", 400, "pattern_required");
    if (pattern.length > 2000) throw new CommandFilterError("Pattern is too long (max 2000 characters).", 400, "pattern_too_long");
    data.pattern = pattern;
  }
  if (patch.kind !== undefined) data.kind = patch.kind === "regex" ? "regex" : "fixed";
  if (patch.action !== undefined) {
    if (patch.action === "bypass" && !ctx.allowBypass) {
      throw new CommandFilterError("Creating a bypass rule requires the break-glass permission.", 403, "bypass_forbidden");
    }
    data.action = patch.action === "bypass" ? "bypass" : "block";
  }
  if (patch.description !== undefined) data.description = patch.description?.slice(0, 500) ?? null;
  if (patch.enabled !== undefined) data.enabled = patch.enabled;

  const row = await prisma.sshCommandRule.update({ where: { id }, data });
  await writeAudit({
    ctx,
    category: "security",
    action: "ssh_command_rule.update",
    entity: "SshCommandRule",
    entityId: String(id),
    before: { pattern: before.pattern, kind: before.kind, action: before.action, enabled: before.enabled, adminOnly: before.adminOnly },
    after: { pattern: row.pattern, kind: row.kind, action: row.action, enabled: row.enabled, adminOnly: row.adminOnly },
  });
  return toRuleDto(row);
}

/**
 * Delete a rule. Built-in rules cannot be deleted — only disabled — so the shipped
 * baseline remains visible in the UI and a re-enable does not depend on anyone
 * remembering what the rule used to say.
 */
export async function deleteRule(ctx: AuditCtx & { actorId: string; allowBypass: boolean }, id: number): Promise<{ deleted: boolean; disabledInstead: boolean }> {
  const before = await prisma.sshCommandRule.findUnique({ where: { id } });
  if (!before) throw new CommandFilterError("Rule not found.", 404, "rule_not_found");
  if (before.action === "bypass" && !ctx.allowBypass) {
    throw new CommandFilterError("Deleting a bypass rule requires the break-glass permission.", 403, "bypass_forbidden");
  }
  if (before.builtinKey) {
    await prisma.sshCommandRule.update({ where: { id }, data: { enabled: false, updatedById: ctx.actorId } });
    await writeAudit({
      ctx,
      category: "security",
      action: "ssh_command_rule.update",
      entity: "SshCommandRule",
      entityId: String(id),
      before: { enabled: before.enabled },
      after: { enabled: false, note: "Built-in rules are disabled rather than deleted." },
    });
    return { deleted: false, disabledInstead: true };
  }
  await prisma.sshCommandRule.delete({ where: { id } });
  await writeAudit({
    ctx,
    category: "security",
    action: "ssh_command_rule.delete",
    entity: "SshCommandRule",
    entityId: String(id),
    before: { pattern: before.pattern, kind: before.kind, action: before.action },
  });
  return { deleted: true, disabledInstead: false };
}

export interface BlockEventDto {
  id: string;
  createdAt: string;
  actorEmail: string | null;
  hostname: string | null;
  line: string;
  ruleIds: string[];
  sessionId: number | null;
}

/**
 * Recent blocked attempts, from the audit log.
 *
 * Reading it back out rather than keeping a parallel table is a deliberate choice:
 * the audit row is the artifact that already exists, so the "who tried what" view
 * can never disagree with what the security log shows. `audit:read` gates it.
 */
export async function listBlockEvents(opts: { take?: number; actorId?: string; serverId?: number } = {}): Promise<{
  items: BlockEventDto[];
  disclaimer: string;
}> {
  const take = Math.min(Math.max(opts.take ?? 50, 1), 200);
  const rows = await prisma.auditLog.findMany({
    where: { action: "ssh_command.block" },
    orderBy: { id: "desc" },
    take: take * 2,
    select: { id: true, createdAt: true, actorEmail: true, entity: true, entityId: true, afterJson: true, actorId: true },
  });
  const items: BlockEventDto[] = [];
  for (const row of rows) {
    if (items.length >= take) break;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = row.afterJson ? (JSON.parse(row.afterJson) as Record<string, unknown>) : {};
    } catch {
      continue;
    }
    if (opts.actorId && row.actorId !== opts.actorId) continue;
    if (opts.serverId && Number(row.entityId) !== opts.serverId) continue;
    const ruleIds = Array.isArray(parsed.matchedRuleIds) ? (parsed.matchedRuleIds as unknown[]).map(String) : [];
    items.push({
      id: String(row.id),
      createdAt: row.createdAt.toISOString(),
      actorEmail: row.actorEmail,
      hostname: typeof parsed.hostname === "string" ? parsed.hostname : null,
      line: typeof parsed.line === "string" ? parsed.line : "",
      ruleIds,
      sessionId: typeof parsed.sessionId === "number" ? parsed.sessionId : null,
    });
  }
  return { items, disclaimer: FILTER_DISCLAIMER };
}
