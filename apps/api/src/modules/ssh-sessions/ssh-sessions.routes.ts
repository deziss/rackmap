import { Hono, type Context } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { CAST_CONTENT_TYPE, parseAsciicast } from "../../lib/asciicast.js";
import { safeFileStem } from "../../lib/safe-storage-dir.js";
import {
  getSessionDetail,
  listSessions,
  purgeRecording,
  readCast,
  resolveCastPathAsync,
  retentionConfig,
  searchCommands,
  RecordingError,
} from "../../services/ssh-session.service.js";
import { prisma } from "../../db.js";

/**
 * Recorded SSH sessions, mounted at /api/v1/ssh-sessions.
 *
 * A recording is the most sensitive thing RackMap stores: it is a video of someone
 * typing on a production host, which includes passwords typed at a `sudo` prompt
 * and the contents of whatever they `cat`ed. Three consequences, all enforced here
 * rather than in the UI:
 *
 *  1. **A non-admin only ever sees their own.** `listSessions`/`getSessionDetail`
 *     take the caller's id and scope by it unless the caller holds
 *     `sshSession.manage`. There is no "all" escape hatch in the query string.
 *
 *  2. **Every read is audited** — detail, transcript, raw `.cast`, download and
 *     search each write an event. Not because reading a recording is suspicious in
 *     itself, but because "who looked at the evidence" is a question that only has
 *     an answer if it is recorded at the time.
 *
 *  3. **Deletion is separate and admin-only** (`sshSession.manage` to purge, and
 *     retention is a policy rather than a per-row button), so a person whose
 *     session was recorded cannot delete the record of it.
 *
 * The `.cast` is served with `Content-Disposition: attachment` + a safe filename
 * derived from the DB slug, never from client input.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });

const ListQuery = z.object({
  serverId: z.coerce.number().int().positive().optional(),
  userId: z.string().min(1).max(64).optional(),
  authBasis: z.string().max(32).optional(),
  status: z.string().max(16).optional(),
  take: z.coerce.number().int().min(1).max(200).default(25),
  cursor: z.coerce.number().int().positive().optional(),
});

const SearchQuery = z.object({
  q: z.string().max(200).optional(),
  serverId: z.coerce.number().int().positive().optional(),
  userId: z.string().min(1).max(64).optional(),
  action: z.enum(["allow", "block", "bypass"]).optional(),
  take: z.coerce.number().int().min(1).max(200).default(50),
});

function fail(c: Context, err: unknown, fallback: string) {
  if (err instanceof RecordingError) {
    return c.json({ error: { code: "RECORDING_ERROR", message: err.message } }, err.status as 400);
  }
  console.error(`[ssh-sessions] ${fallback}:`, err);
  return c.json({ error: { code: "INTERNAL", message: "Session recording operation failed." } }, 500);
}

/** `{admin: true}` for holders of manage/purge — the two statements that widen scope. */
function scopeOf(c: Context): { actorId: string; isAdmin: boolean } {
  const user = c.get("user");
  return {
    actorId: user.id,
    isAdmin: can(user.role, "sshSession", "manage") || can(user.role, "sshSession", "purge"),
  };
}

/** Audits one access to recording content. Awaited: an unaudited read is the gap. */
async function auditRead(
  c: Context,
  action: "ssh_session.read" | "ssh_session.download" | "ssh_session.search",
  id: number | null,
  extra: Record<string, unknown> = {},
) {
  try {
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action,
      entity: "SshSessionRecord",
      entityId: id === null ? undefined : String(id),
      after: extra,
    });
  } catch (err) {
    // Fail open for the READ (an audit outage should not lock the UI) but never
    // silently: an operator needing the recording of an incident must not be
    // blocked, and an auditor must be able to see this happened from the server log.
    console.error(`[ssh-sessions] could not audit ${action}${id ? ` for ${id}` : ""}:`, err);
  }
}

export const sshSessionRoutes = new Hono()
  .use(requireSession)

  .get("/", requirePermission({ sshSession: ["read"] }), zValidator("query", ListQuery), async (c) => {
    try {
      const q = c.req.valid("query");
      const scope = scopeOf(c);
      const page = await listSessions({
        ...scope,
        ...(q.serverId ? { serverId: q.serverId } : {}),
        ...(q.userId && scope.isAdmin ? { userId: q.userId } : {}),
        ...(q.authBasis ? { authBasis: q.authBasis } : {}),
        ...(q.status ? { status: q.status } : {}),
        take: q.take,
        cursor: q.cursor,
      });
      return c.json({ ...page, retentionDays: retentionConfig().retentionDays });
    } catch (err) {
      return fail(c, err, "list");
    }
  })

  /**
   * Transcript search across recorded command lines. Audited like a read: a
   * fleet-wide search for a command string is exactly the kind of query whose
   * author someone may later want to know.
   */
  .get("/search", requirePermission({ sshSession: ["search"] }), zValidator("query", SearchQuery), async (c) => {
    try {
      const q = c.req.valid("query");
      const scope = scopeOf(c);
      const result = await searchCommands({
        ...scope,
        ...(q.q ? { q: q.q } : {}),
        ...(q.serverId ? { serverId: q.serverId } : {}),
        ...(q.userId && scope.isAdmin ? { userId: q.userId } : {}),
        ...(q.action ? { action: q.action } : {}),
        take: q.take,
      });
      await auditRead(c, "ssh_session.search", null, { query: q.q ?? null, serverId: q.serverId ?? null, hits: result.items.length, total: result.total });
      return c.json(result);
    } catch (err) {
      return fail(c, err, "search");
    }
  })

  /**
   * The detail a reviewer opens first: identity, host, the authorising approval,
   * timing, and the command transcript with each line's filter verdict. Audited.
   */
  /**
   * A live view for the terminal page. Same scope rules as everything else, and
   * deliberately no recording bytes: presence ("someone is on this host now") is
   * operationally useful without being an evidence channel.
   */
  .get("/live/active", requirePermission({ sshSession: ["read"] }), async (c) => {
    try {
      const scope = scopeOf(c);
      const rows = await prisma.sshSessionRecord.findMany({
        where: { status: "recording", ...(scope.isAdmin ? {} : { actorId: scope.actorId }) },
        select: { id: true, hostname: true, targetUser: true, actorEmail: true, startedAt: true, authBasis: true, serverId: true },
        orderBy: { id: "desc" },
        take: 50,
      });
      return c.json({
        items: rows.map((r) => ({ ...r, startedAt: r.startedAt.toISOString() })),
        // A `recording` row older than any plausible session means a writer died;
        // say so instead of showing a session that is "live" forever.
        staleWarning: rows.some((r) => Date.now() - r.startedAt.getTime() > 6 * 3600_000),
      });
    } catch (err) {
      return fail(c, err, "active");
    }
  })

  .get("/:id", requirePermission({ sshSession: ["read"] }), zValidator("param", idParam), async (c) => {
    try {
      const { id } = c.req.valid("param");
      const detail = await getSessionDetail(id, scopeOf(c));
      if (!detail) return c.json({ error: { code: "NOT_FOUND", message: "Session not found." } }, 404);
      await auditRead(c, "ssh_session.read", id, { slug: detail.slug, commands: detail.commands.length });
      return c.json(detail);
    } catch (err) {
      return fail(c, err, "detail");
    }
  })

  /** Replay payload: the .cast events, parsed, for a player that isn't asciinema. */
  .get("/:id/events", requirePermission({ sshSession: ["read"] }), zValidator("param", idParam), async (c) => {
    try {
      const { id } = c.req.valid("param");
      const detail = await getSessionDetail(id, scopeOf(c));
      if (!detail) return c.json({ error: { code: "NOT_FOUND", message: "Session not found." } }, 404);
      const text = await readCast(id);
      await auditRead(c, "ssh_session.read", id, { kind: "events", bytes: text?.length ?? 0 });
      if (!text) return c.json({ header: null, events: [], missing: true, session: detail });
      try {
        const parsed = parseAsciicast(text);
        return c.json({ header: parsed.header, events: parsed.events, truncated: parsed.truncated, missing: false, session: detail });
      } catch (err) {
        return c.json({ header: null, events: [], missing: true, error: err instanceof Error ? err.message : "unreadable", session: detail });
      }
    } catch (err) {
      return fail(c, err, "events");
    }
  })

  /**
   * Raw asciicast. `Content-Disposition: attachment` and a filename built from the
   * DB slug — nothing about the response name comes from the request, and the path
   * comes from `resolveCastPathAsync`, which refuses to leave the recording dir.
   */
  .get("/:id/cast", requirePermission({ sshSession: ["download"] }), zValidator("param", idParam), async (c) => {
    try {
      const { id } = c.req.valid("param");
      const detail = await getSessionDetail(id, scopeOf(c));
      if (!detail) return c.json({ error: { code: "NOT_FOUND", message: "Session not found." } }, 404);
      const meta = await resolveCastPathAsync(id);
      if (!meta) {
        await auditRead(c, "ssh_session.download", id, { missing: true });
        return c.json(
          {
            error: {
              code: "RECORDING_GONE",
              message: "The recording file is gone (purged or removed by retention). The command transcript remains.",
            },
          },
          410,
        );
      }
      const text = await readCast(id);
      if (text === null) return c.json({ error: { code: "RECORDING_UNREADABLE", message: "The recording could not be read." } }, 500);
      await auditRead(c, "ssh_session.download", id, { bytes: text.length, slug: detail.slug });
      return new Response(text, {
        headers: {
          "content-type": `${CAST_CONTENT_TYPE}; charset=utf-8`,
          "content-disposition": `attachment; filename="${safeFilename(detail.slug)}.cast"`,
          "content-length": String(Buffer.byteLength(text)),
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      return fail(c, err, "cast");
    }
  })


  .delete("/:id", requirePermission({ sshSession: ["manage"] }), zValidator("param", idParam), async (c) => {
    try {
      const { id } = c.req.valid("param");
      const result = await purgeRecording(id, getAuditCtx(c), { reason: "manual purge via API" });
      return c.json(result);
    } catch (err) {
      return fail(c, err, "purge");
    }
  });

/** Defence in depth for the download filename: the slug is already inert. */
function safeFilename(slug: string): string {
  return safeFileStem(slug, 100);
}
