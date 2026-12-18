import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  BmcCredentialCreateInput,
  BmcCredentialUpdateInput,
  BmcPowerInput,
  BmcSelListQuery,
  ServerBmcConfigInput,
} from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { activeTenantId } from "../../lib/tenant.js";
import { AppError } from "../../lib/errors.js";
import { currentVaultSessionToken } from "../../lib/vault-context.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { bmcPowerRequestType } from "../../lib/bmc-approval.js";
import { prisma } from "../../db.js";
import {
  bmcNotConfiguredToHttp,
  createBmcCredential,
  deleteBmcCredential,
  getBmcSel,
  getBmcStatus,
  listBmcCredentials,
  requestBmcPower,
  setServerBmc,
  updateBmcCredential,
} from "../../services/bmc/bmc.service.js";
import type { BmcCallOpts } from "../../services/bmc/types.js";
import type { IpmiDeps } from "../../services/bmc/ipmitool.js";

/**
 * T2-2 out-of-band management routes.
 *
 * ── Mount points ────────────────────────────────────────────────────────────
 * The per-server endpoints sit on the server resource, because that is where an
 * operator looks for a machine:
 *
 *   GET   /api/v1/servers/:id/bmc          bmc:read     stored wiring, no network
 *   GET   /api/v1/servers/:id/bmc/status   bmc:read     live probe (audited)
 *   GET   /api/v1/servers/:id/bmc/sel      bmc:read     SEL fetch (audited)
 *   POST  /api/v1/servers/:id/bmc/power    bmc:control  (+ approval for off/cycle/reset)
 *   PATCH /api/v1/servers/:id/bmc          bmc:manage   wire a server to a BMC
 *
 * plus the credential book at /api/v1/bmc-credentials (bmc:read to list,
 * bmc:manage to write), a separate resource because one BMC credential
 * legitimately serves many servers.
 *
 * ── Why a status probe is audited and rate-limited ──────────────────────────
 * A probe is not free the way reading the inventory table is: it authenticates
 * against a management controller and it can be used to map a management network.
 * So it is counted per user per minute, and every one writes `bmc.status_probe`
 * or `bmc.target_blocked`.
 *
 * ── Tests inject the transport, not the logic ───────────────────────────────
 * `callOpts(c)` builds the per-request provider options. In production it returns
 * `{}` and the providers use the env-derived `bmc` outbound rule and the real
 * `ipmitool` path. Only when NODE_ENV === "test" does it read `x-test-ipmitool-path`,
 * which lets a spec point the executor at a stub shim that replays recorded
 * fixtures. The route, permission, approval and audit logic under test is unchanged.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });

/** Only honoured under NODE_ENV=test; see the header note. */
function callOpts(c: Context): BmcCallOpts & IpmiDeps {
  if (process.env["NODE_ENV"] !== "test") return {};
  const opts: BmcCallOpts & IpmiDeps = {};
  const bin = c.req.header("x-test-ipmitool-path");
  if (bin) opts.binPath = bin;
  return opts;
}

/** "Not wired up" and vault-locked are operational states, not crashes. */
function hostFailure(c: Context, err: unknown) {
  if (err instanceof AppError) throw err;
  const mapped = bmcNotConfiguredToHttp(err);
  if (mapped) return c.json({ error: { code: mapped.code, message: mapped.message } }, mapped.status);
  throw err;
}

/**
 * 6 power actions per minute per user. Nobody legitimately flaps a chassis twelve
 * times a minute, and this is the last backstop after the permission and the
 * approval: it is what keeps one compromised operator session from power-cycling
 * a fleet.
 */
const powerLimit = rateLimit({
  windowMs: 60_000,
  max: 6,
  key: (c) => `bmc-power|${c.get("user")?.id ?? "anon"}`,
  message: "Too many out-of-band power actions. Wait a minute.",
});

/** 30 probes per minute per user: enough for a panel, not enough for a sweep. */
const probeLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  key: (c) => `bmc-probe|${c.get("user")?.id ?? "anon"}`,
  message: "Too many out-of-band probes. Wait a minute.",
});

export const serverBmcRoutes = new Hono()
  // GET /servers/:id/bmc — the stored wiring only: no network, no decryption.
  // The panel needs this to decide whether to render at all, and to know which
  // approval type to offer BEFORE an operator clicks a destructive button, rather
  // than discovering it via a 403.
  .get("/:id/bmc", requireSession, requirePermission({ bmc: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const server = await prisma.server.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        bmcAddress: true,
        bmcCredential: { select: { id: true, name: true, provider: true, tlsMode: true } },
      },
    });
    if (!server) return c.json({ error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
    return c.json({
      serverId: server.id,
      bmcAddress: server.bmcAddress,
      configured: server.bmcAddress !== null && server.bmcCredential !== null,
      credential: server.bmcCredential
        ? {
            id: server.bmcCredential.id,
            name: server.bmcCredential.name,
            provider: server.bmcCredential.provider,
            tlsMode: server.bmcCredential.tlsMode === "insecure" ? ("insecure" as const) : null,
          }
        : null,
      // Per action, because approvals are per action: an approval to cycle a box
      // is not an approval to reset it.
      approvalTypes: (["off", "cycle", "reset"] as const).map((a) => ({ action: a, requestType: bmcPowerRequestType(a) })),
    });
  })

  // PATCH /servers/:id/bmc — attach/detach. Admin only (bmc:manage); see the
  // reasoning in setServerBmc for why this is not part of server.update.
  .patch(
    "/:id/bmc",
    requireSession,
    requirePermission({ bmc: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", ServerBmcConfigInput),
    async (c) => {
      const { id } = c.req.valid("param");
      try {
        return c.json(await setServerBmc(id, c.req.valid("json"), getAuditCtx(c)));
      } catch (err) {
        return hostFailure(c, err);
      }
    },
  )

  // GET /servers/:id/bmc/status — power state, PSU state, sensor sanity
  .get("/:id/bmc/status", requireSession, requirePermission({ bmc: ["read"] }), probeLimit, zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    try {
      return c.json(await getBmcStatus(id, getAuditCtx(c), callOpts(c)));
    } catch (err) {
      return hostFailure(c, err);
    }
  })

  // GET /servers/:id/bmc/sel — the System Event Log, i.e. the chassis-side journal
  .get(
    "/:id/bmc/sel",
    requireSession,
    requirePermission({ bmc: ["read"] }),
    probeLimit,
    zValidator("param", idParam),
    zValidator("query", BmcSelListQuery),
    async (c) => {
      const { id } = c.req.valid("param");
      const { limit } = c.req.valid("query");
      try {
        return c.json(await getBmcSel(id, limit, getAuditCtx(c), callOpts(c)));
      } catch (err) {
        return hostFailure(c, err);
      }
    },
  )

  // POST /servers/:id/bmc/power — the only destructive route in the feature.
  //
  // `bmc:control` is necessary but not sufficient: for off/cycle/reset the service
  // consumes a valid approval granted by a DIFFERENT admin (lib/bmc-approval.ts)
  // before a packet is sent, and writes `bmc.power_denied` plus a 403 when there is
  // none. Power-on needs the permission alone.
  .post(
    "/:id/bmc/power",
    requireSession,
    requirePermission({ bmc: ["control"] }),
    powerLimit,
    zValidator("param", idParam),
    zValidator("json", BmcPowerInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const { action, reason } = c.req.valid("json");
      const user = c.get("user");
      if (!user) return c.json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401);
      try {
        return c.json(await requestBmcPower(id, action, reason, { user, audit: getAuditCtx(c) }, callOpts(c)));
      } catch (err) {
        return hostFailure(c, err);
      }
    },
  );

// ─── Credentials ─────────────────────────────────────────────────────────────

/**
 * The BMC credential book.
 *
 * Listing is `bmc:read` and returns `hasPassword`, never the secret — the same
 * redaction rule the server vault uses. Writing is `bmc:manage`, admin only: a BMC
 * login can power off or re-image any machine that accepts it, which is the same
 * class of power as `sshCa.manage`.
 *
 * There is deliberately NO reveal endpoint. A revealed BMC password would be an
 * off-host credential sitting in a browser, and nothing in RackMap needs one: the
 * BMC conversation is conducted by the server, which decrypts per call. That
 * removes the entire "password reveal abuse" class this codebase elsewhere has to
 * rate-limit and audit.
 */
export const bmcCredentialRoutes = new Hono()
  .get("/", requireSession, requirePermission({ bmc: ["read"] }), async (c) => {
    return c.json(await listBmcCredentials(await activeTenantId(c)));
  })

  .post("/", requireSession, requirePermission({ bmc: ["manage"] }), zValidator("json", BmcCredentialCreateInput), async (c) => {
    try {
      return c.json(await createBmcCredential(c.req.valid("json"), getAuditCtx(c), currentVaultSessionToken(), await activeTenantId(c)), 201);
    } catch (err) {
      return hostFailure(c, err);
    }
  })

  .patch(
    "/:id",
    requireSession,
    requirePermission({ bmc: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", BmcCredentialUpdateInput),
    async (c) => {
      try {
        return c.json(await updateBmcCredential(c.req.valid("param").id, c.req.valid("json"), getAuditCtx(c), currentVaultSessionToken()));
      } catch (err) {
        return hostFailure(c, err);
      }
    },
  )

  .delete("/:id", requireSession, requirePermission({ bmc: ["manage"] }), zValidator("param", idParam), async (c) => {
    try {
      return c.json(await deleteBmcCredential(c.req.valid("param").id, getAuditCtx(c)));
    } catch (err) {
      return hostFailure(c, err);
    }
  });
