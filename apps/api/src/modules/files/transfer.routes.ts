/**
 * T5 `file-transfer` — the ASSEMBLY layer: two thin routes on top of
 * `services/file-transfer.service.ts` (truth) and `lib/file-transfer-cmd.ts`
 * (grammar, fm-cmdgen). Mounted (via files.routes.ts) at /api/v1/files:
 *
 *   POST /roots/:ident/transfer-commands   file:command (+ file:download for a
 *                                          download, + file:write for an
 *                                          upload) → the plan: commands,
 *                                          placeholders, requires[], dry-run
 *                                          twins first, httpPull curl block
 *   POST /roots/:ident/transfer-token      file:command + file:download:
 *                                          mints a short-lived, revocable,
 *                                          viewer-scoped token through the
 *                                          existing API-keys seam (shown once)
 *
 * ── What the client may and may NOT say ─────────────────────────────────────
 * The body schema carries NO host, port, user, bucket or endpoint field, and
 * every object is `.strict()` — a client that tries to inject one gets a 400
 * from the validator before any handler runs. The wire vocabulary:
 *
 *   { direction:"download"|"upload",        required
 *     path:"a/rel" | paths:["a","b"],       one of; root-relative, ≤ env cap
 *     peer:{kind:"ssh",serverId,path}       serverId = a RackMap row id; path
 *          |{kind:"local",path}             absolute on the machine the
 *          |{kind:"s3",prefix}              command RUNS on; prefix = inside
 *                                          RackMap's own configured store
 *     sourceMode?, tool?, filters?,         everything below maps 1:1 to
 *     deleteExtra?, maxDelete?, checksum?,  TransferCommandInput (fm-cmdgen)
 *     compressWire?, bandwidthKbps?,        so the dialog preview and the
 *     perms?, times?, owner?,               generated command agree by
 *     delayUpdates?, ignoreExisting?,       construction
 *     hardLinks?, filterStyle?, dryRun?,
 *     recursive? }                          (informational; trees always)
 *
 * `filters` travels unvalidated by design: `parseFilterSpec()` is the one
 * parser (RESEARCH §8) and its message beats a zod generic — an invalid spec
 * comes back as a generator refusal inside the plan (`refusals[]`), not a 400
 * with a zod dump. `recursive` is accepted and ignored on purpose: fm-cmdgen
 * always moves trees for directory legs; the field exists so a future
 * flat-copy switch has a named home (never silently re-claimed).
 *
 * ── Auditing ────────────────────────────────────────────────────────────────
 * `file.command` records the REDACTED display text through the single
 * `auditSafeText()` sanitizer (the service runs the same function over the
 * response DTO, so "what the operator saw" == "what the audit holds"), the
 * requested switches, and the `requires[]` union — enough to reconstruct
 * intent, never a credential. `file.transfer_token` carries the public 10-char
 * `start` prefix, the scope and the expiry; the raw token exists in exactly one
 * response body and is never audited (docs/files.md "Moving files…").
 */
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { env } from "../../env.js";
import { resolveRoot } from "../../services/files.service.js";
import { auditSafeText, buildTransferPlan, mintTransferToken } from "../../services/file-transfer.service.js";
import type { RequestedTool } from "../../services/file-transfer.service.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";

const identZ = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug");

/** One root-relative path ("" is legal: the root itself). Traversal is the
 * SERVICE's job (sanitizeRelativePath → 409), not a schema regex zoo. */
const relPathZ = z.string().max(4096);

/**
 * Peer = "the OTHER end". Only a RackMap row id or a literal absolute path;
 * every credential-shaped word (host / user / port / bucket / endpoint /
 * accessKey / secret / token / password / identity…) is absent from this
 * schema AND `.strict()` refuses the attempt loudly, so accepting input can
 * never steer a leg toward a machine or credential the caller is not
 * entitled to (docs/files.md — command truth comes from RackMap rows).
 */
const peerZ = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ssh"), serverId: z.number().int().positive(), path: relPathZ }).strict(),
  z.object({ kind: z.literal("local"), path: relPathZ }).strict(),
  z.object({ kind: z.literal("s3"), prefix: z.string().max(1024).optional() }).strict(),
]);

const transferBodyZ = z
  .object({
    direction: z.enum(["download", "upload"]),
    path: relPathZ.optional(),
    paths: z.array(relPathZ).min(1).optional(),
    peer: peerZ,
    sourceMode: z.enum(["contents", "directory"]).optional(),
    tool: z.enum(["auto", "rsync", "scp", "tar-ssh", "rclone", "aws-s3"]).optional(),
    /** Raw filter spec — parseFilterSpec() owns its grammar (RESEARCH §8). */
    filters: z.unknown().optional(),
    /** Informational (see header): trees are always recursive here. */
    recursive: z.boolean().optional(),
    deleteExtra: z.boolean().optional(),
    maxDelete: z.number().int().min(1).max(1_000_000).optional(),
    checksum: z.boolean().optional(),
    compressWire: z.boolean().optional(),
    /** Generator units are kB/s (rsync --bwlimit); the UI converts Mbps here. */
    bandwidthKbps: z.number().int().min(1).max(10_000_000).optional(),
    perms: z.boolean().optional(),
    times: z.boolean().optional(),
    owner: z.boolean().optional(),
    delayUpdates: z.boolean().optional(),
    ignoreExisting: z.boolean().optional(),
    hardLinks: z.boolean().optional(),
    filterStyle: z.enum(["auto", "args", "file", "files-from"]).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.path == null && val.paths == null) {
      ctx.addIssue({ code: "custom", path: ["path"], message: "Provide path or paths" });
    }
    if (val.paths && val.paths.length > env.FILES_TRANSFER_MAX_PATHS) {
      ctx.addIssue({ code: "custom", path: ["paths"], message: `At most ${env.FILES_TRANSFER_MAX_PATHS} paths (FILES_TRANSFER_MAX_PATHS)` });
    }
  });

/** Public base URL for the curl block: configured URL wins (reverse proxies
 * make the request origin wrong far more often than right). */
function baseUrlOf(c: { req: { url: string } }): string {
  return env.PUBLIC_BASE_URL ?? new URL(c.req.url).origin;
}

export const transferRoutes = new Hono()
  .use(requireSession)

  // ── the plan: commands for paths under ONE root ───────────────────────────
  .post(
    "/roots/:ident/transfer-commands",
    requirePermission({ file: ["command"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("json", transferBodyZ),
    async (c) => {
      if (!isFilesEnabled() || !env.FILES_TRANSFER_ENABLED) return filesOff(c);
      const body = c.req.valid("json");
      try {
        // Direction-conditional perms on top of the file.command floor: a
        // download plan exposes server-side paths (file:download); an upload
        // command overwrites data at its destination (file:write — editors
        // have it, viewers do not).
        const role = c.get("user").role;
        if (body.direction === "download" && !can(role, "file", "download")) {
          return c.json({ error: { code: "FORBIDDEN", message: "Insufficient permissions" } }, 403);
        }
        if (body.direction === "upload" && !can(role, "file", "write")) {
          return c.json({ error: { code: "FORBIDDEN", message: "Insufficient permissions" } }, 403);
        }

        const tenantId = await scopedTenantId(c);
        const row = await resolveRoot(c.req.valid("param").ident, tenantId);
        // Same rule as openVfs(): a disabled root answers 403, not 404 — an
        // operator turning a root off must also turn off its command surface.
        if (!row.enabled) {
          return c.json({ error: { code: "FORBIDDEN", message: "This file root is disabled" } }, 403);
        }
        if (body.direction === "upload" && row.readOnly) {
          return c.json({ error: { code: "VALIDATION_ERROR", message: "This root is read-only; uploads are not offered for it" } }, 400);
        }

        const paths = body.paths ?? [body.path ?? ""];
        const plan = await buildTransferPlan({
          rootRow: row,
          tenantId,
          direction: body.direction,
          paths,
          peer: body.peer,
          sourceMode: body.sourceMode,
          tool: body.tool as RequestedTool | undefined,
          filters: body.filters,
          deleteExtra: body.deleteExtra,
          maxDelete: body.maxDelete,
          checksum: body.checksum,
          compressWire: body.compressWire,
          bandwidthKbps: body.bandwidthKbps,
          perms: body.perms,
          times: body.times,
          owner: body.owner,
          delayUpdates: body.delayUpdates,
          ignoreExisting: body.ignoreExisting,
          hardLinks: body.hardLinks,
          filterStyle: body.filterStyle,
          dryRun: body.dryRun,
          baseUrl: baseUrlOf(c),
        });

        await writeAuditDirect({
          ctx: getAuditCtx(c),
          category: "security",
          action: "file.command",
          entity: "file_root",
          entityId: String(row.id),
          after: {
            direction: plan.direction,
            sourceMode: plan.sourceMode,
            rootKind: row.kind,
            peerKind: body.peer.kind,
            peerServerId: body.peer.kind === "ssh" ? body.peer.serverId : undefined,
            pathCount: paths.length,
            paths: paths.slice(0, 50),
            tool: body.tool ?? "auto",
            switches: {
              deleteExtra: body.deleteExtra ?? false,
              checksum: body.checksum ?? false,
              compress: body.compressWire ?? false,
              perms: body.perms ?? false,
              times: body.times ?? false,
              owner: body.owner ?? false,
              dryRun: body.dryRun ?? false,
            },
            // Display text, redacted again HERE so the audit never depends on
            // the service having sanitized first (one sanitizer:
            // file-transfer.service.ts auditSafeText, fm-cmdgen's secret shapes).
            redacted: plan.commands.map((cmd) => auditSafeText(cmd.display)),
            requires: plan.requires,
          },
        }).catch((err) => console.error("[files] transfer audit failed:", err));

        return c.json(plan);
      } catch (err) {
        return failFiles(c, err, "transfer commands");
      }
    },
  )

  // ── the short-lived pull credential (existing API-keys seam) ──────────────
  .post(
    "/roots/:ident/transfer-token",
    requirePermission({ file: ["command", "download"] }),
    zValidator("param", z.object({ ident: identZ })),
    async (c) => {
      if (!isFilesEnabled() || !env.FILES_TRANSFER_ENABLED) return filesOff(c);
      try {
        const tenantId = await scopedTenantId(c);
        const row = await resolveRoot(c.req.valid("param").ident, tenantId);
        const user = c.get("user");
        const { minted, audit } = await mintTransferToken({ userId: user.id, ownerRole: user.role, rootSlug: row.slug });

        await writeAuditDirect({
          ctx: getAuditCtx(c),
          category: "security",
          action: "file.transfer_token",
          entity: "file_root",
          entityId: String(row.id),
          // Public 10-char start prefix + scope + expiry — never the raw key.
          after: { ...audit, rootSlug: row.slug },
        }).catch((err) => console.error("[files] transfer token audit failed:", err));

        // `token` appears in exactly this one response body. The UI shows it
        // once with a copy button and never persists it (docs/files.md).
        return c.json({ rootSlug: row.slug, ...minted });
      } catch (err) {
        return failFiles(c, err, "transfer token");
      }
    },
  );
