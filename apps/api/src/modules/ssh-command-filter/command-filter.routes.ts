import { Hono, type Context } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { regexRedosRisk, validateBypassPattern } from "../../lib/command-filter.js";
import {
  CommandFilterError,
  createRule,
  deleteRule,
  ensureDefaultRules,
  listBlockEvents,
  listRules,
  updateRule,
} from "./command-filter.service.js";

/**
 * Command-filter configuration, mounted at /api/v1/ssh-command-filter.
 *
 * Read is `commandFilter.read` (viewer and editor: an operator who is being
 * policed should be able to read the policy — obscurity adds nothing here, and a
 * rule they can read is a rule they can reasonably appeal).
 * Write is `commandFilter.manage` (admin). Bypass rules additionally require
 * `commandFilter.bypass`, the break-glass permission: whoever can create a bypass
 * can neutralise the whole feature, so it is the one write here that is *narrower*
 * than manage.
 *
 * The routes validate a rule the same way the runtime compiles it — a pattern that
 * would be refused at evaluation time (ReDoS shape, uncompilable, matches the
 * empty string) is refused at create time with a message saying why. Accepting a
 * rule that the engine then silently ignores is how a deny-list becomes fiction.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });

function fail(c: Context, err: unknown, fallback: string) {
  if (err instanceof CommandFilterError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
  }
  console.error(`[command-filter] ${fallback}:`, err);
  return c.json({ error: { code: "INTERNAL", message: "Command filter operation failed." } }, 500);
}

function ruleCtx(c: Context) {
  const user = c.get("user");
  return {
    ...getAuditCtx(c),
    actorId: user.id,
    allowBypass: can(user.role, "commandFilter", "bypass"),
  };
}

/** Shared validation for both create and update. */
function validateRule(input: { pattern: string; kind: "fixed" | "regex"; action: "block" | "bypass" }): string | null {
  if (input.action === "bypass") {
    const bypassProblem = validateBypassPattern(input.pattern);
    if (bypassProblem) return bypassProblem;
  }
  if (input.kind === "regex") {
    const redos = regexRedosRisk(input.pattern);
    if (redos) return redos;
    try {
      const compiled = new RegExp(input.pattern, "i");
      if (compiled.test("")) {
        return "That regular expression matches an empty string, so it would match every command. Anchor it, e.g. ^…$.";
      }
    } catch {
      return "That regular expression does not compile.";
    }
  }
  return null;
}

const RuleBody = z.object({
  pattern: z.string().min(1).max(2000),
  kind: z.enum(["fixed", "regex"]).default("fixed"),
  action: z.enum(["block", "bypass"]).default("block"),
  description: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
  adminOnly: z.boolean().optional(),
});

const PatchBody = RuleBody.partial();

const ListEventsQuery = z.object({
  take: z.coerce.number().int().min(1).max(200).default(50),
  serverId: z.coerce.number().int().positive().optional(),
  mine: z.coerce.boolean().default(false),
});

export const commandFilterRoutes = new Hono()
  .use(requireSession)

  .get("/", requirePermission({ commandFilter: ["read"] }), async (c) => {
    try {
      // Seeding on read is intentional: the first operator to open the page sees
      // the documented baseline instead of an empty box, and the seed is audited.
      await ensureDefaultRules();
      return c.json(await listRules());
    } catch (err) {
      return fail(c, err, "list");
    }
  })

  .post("/", requirePermission({ commandFilter: ["manage"] }), zValidator("json", RuleBody), async (c) => {
    try {
      const body = c.req.valid("json");
      const problem = validateRule(body);
      if (problem) return c.json({ error: { code: "INVALID_RULE", message: problem } }, 400);
      if (body.action === "bypass" && !can(c.get("user").role, "commandFilter", "bypass")) {
        return c.json(
          { error: { code: "FORBIDDEN", message: "Creating a bypass rule requires the break-glass permission (commandFilter.bypass)." } },
          403,
        );
      }
      return c.json({ rule: await createRule(ruleCtx(c), body) }, 201);
    } catch (err) {
      return fail(c, err, "create");
    }
  })

  .put("/:id", requirePermission({ commandFilter: ["manage"] }), zValidator("param", idParam), zValidator("json", PatchBody), async (c) => {
    try {
      const patch = c.req.valid("json");
      if (patch.pattern !== undefined) {
        // Validate the RULE AS IT WOULD EXIST after this patch: a pattern that is
        // fine as a deny rule can be illegal as a bypass (separators smuggle a
        // payload), so the stored kind/action are merged in before checking.
        const existing = await ruleKindAndAction(c.req.valid("param").id);
        const problem = validateRule({
          pattern: patch.pattern,
          kind: patch.kind ?? existing.kind,
          action: patch.action ?? existing.action,
        });
        if (problem) return c.json({ error: { code: "INVALID_RULE", message: problem } }, 400);
      }
      return c.json({ rule: await updateRule(ruleCtx(c), c.req.valid("param").id, patch) });
    } catch (err) {
      return fail(c, err, "update");
    }
  })

  .delete("/:id", requirePermission({ commandFilter: ["manage"] }), zValidator("param", idParam), async (c) => {
    try {
      return c.json(await deleteRule(ruleCtx(c), c.req.valid("param").id));
    } catch (err) {
      return fail(c, err, "delete");
    }
  })

  /**
   * Blocked attempts. Non-admins see their own, which is the honest boundary: the
   * list is a report on other people's behaviour.
   */
  .get("/events", requirePermission({ commandFilter: ["read"] }), zValidator("query", ListEventsQuery), async (c) => {
    try {
      const q = c.req.valid("query");
      const role = c.get("user").role;
      const scoped = q.mine || !can(role, "commandFilter", "manage");
      return c.json(await listBlockEvents({ take: q.take, ...(q.serverId ? { serverId: q.serverId } : {}), ...(scoped ? { actorId: c.get("user").id } : {}) }));
    } catch (err) {
      return fail(c, err, "events");
    }
  });

async function ruleKindAndAction(id: number): Promise<{ kind: "fixed" | "regex"; action: "block" | "bypass" }> {
  const { prisma } = await import("../../db.js");
  const row = await prisma.sshCommandRule.findUnique({ where: { id }, select: { kind: true, action: true } });
  return { kind: row?.kind === "regex" ? "regex" : "fixed", action: row?.action === "bypass" ? "bypass" : "block" };
}
