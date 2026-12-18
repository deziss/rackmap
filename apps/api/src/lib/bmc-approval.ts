import { prisma } from "../db.js";
import { AppError, forbidden } from "./errors.js";
import { BMC_POWER_REQUEST_TYPES, type BmcPowerAction, type BmcPowerRequestType } from "@inv/shared";

/**
 * The four-eyes rule for out-of-band power (T2-2).
 *
 * A BMC power-off, power-cycle or hard-reset is a hard cut to a machine that may
 * be running production traffic, decided from outside the machine, with no OS in
 * the loop to slow it down. `bmc.control` is therefore not enough on its own:
 * the request must also be backed by an APPROVAL, following the two-person rule
 * the runbook queue already enforces (`approveRun` in
 * modules/runbooks/runbook.service.ts refuses when `run.requestedById ===
 * caller.user.id`) and the request/approve pattern of `AccessRequest`.
 *
 * Why the check lives here rather than in middleware: the thing being authorised
 * is "this specific power action, on this specific server, still in date,
 * approved by a human who is not the caller". That is a fact about a database row
 * and an action, not about a route or a role, and no `requirePermission` shape
 * expresses it. Putting it in one exported function also means the route and any
 * future caller (bulk actions, an MCP tool, webhook dispatch) share one gate.
 *
 * ── What counts as a valid approval ─────────────────────────────────────────
 * An `AccessRequest` row with:
 *   - `type` = exactly the action being sent (`bmc_power_off` authorises an OFF
 *     and nothing else — request types are per-action so an approval can never be
 *     re-presented as authorisation for a harsher action),
 *   - `serverId` = the server being acted on,
 *   - `requesterId` = the caller (an approval is granted TO someone),
 *   - `status` = "approved",
 *   - `expiresAt` null or in the future,
 *   - **`resolvedBy` set and NOT the caller.** The last condition is the
 *     four-eyes part, and it is enforced here because the generic
 *     PATCH /access-requests/:id endpoint has never enforced it for the
 *     pre-existing types (an admin can approve their own password-reveal
 *     request, a far smaller harm). For BMC power, a self-approval is not an
 *     approval. `assertNotSelfApprovalForBmc` refuses it at approval time too, so
 *     the queue cannot mint one; both sides are checked deliberately.
 *
 * The chosen approval is then consumed: `expiresAt` is moved to now, so one
 * approval authorises one destructive action rather than every one in a 24-hour
 * window. That is a tightening against how `password_reveal` approvals behave,
 * and it is warranted by the difference in consequence — re-revealing a password
 * repeatedly is not the same as being able to cut power repeatedly. The audit row
 * for the power action carries the approval id either way.
 */

/** The approval type that authorises a given destructive action. */
export function bmcPowerRequestType(action: BmcPowerAction): BmcPowerRequestType | null {
  if (action === "off") return "bmc_power_off";
  if (action === "cycle") return "bmc_power_cycle";
  if (action === "reset") return "bmc_power_reset";
  return null; // "on": a power-ON is not destructive and needs no approval.
}

export function isBmcPowerRequestType(type: string): type is BmcPowerRequestType {
  return (BMC_POWER_REQUEST_TYPES as readonly string[]).includes(type);
}

export interface ValidBmcApproval {
  approvalId: number;
  approvedAt: Date | null;
  approvedBy: string;
  /** What the approval said before this call consumed it. */
  expiresAt: Date | null;
}

/**
 * Find and consume a valid approval for `action` on `serverId`, or throw with an
 * actionable message. 403 FORBIDDEN when there is no approval (the caller needs
 * to go ask); 403 SELF_APPROVAL when the only candidate was approved by the
 * caller.
 */
export async function consumeBmcPowerApproval(args: {
  action: BmcPowerAction;
  serverId: number;
  userId: string;
}): Promise<ValidBmcApproval> {
  const type = bmcPowerRequestType(args.action);
  if (!type) throw new AppError("VALIDATION_ERROR", "This power action does not need an approval.", 400);

  const candidates = await prisma.accessRequest.findMany({
    where: {
      requesterId: args.userId,
      serverId: args.serverId,
      type,
      status: "approved",
    },
    orderBy: { resolvedAt: "desc" },
    take: 5,
  });

  const now = new Date();
  let selfApproved = false;
  for (const req of candidates) {
    if (req.expiresAt && req.expiresAt <= now) continue;
    if (!req.resolvedBy) {
      // Approved by something with no identity (a hypothetical automation). Never
      // counts as human authorisation for a power cut.
      continue;
    }
    if (req.resolvedBy === args.userId) {
      selfApproved = true;
      continue;
    }
    // Consume it. `updateMany` repeats the authorization predicate so a
    // concurrent second click on the same approval loses instead of cutting
    // power twice.
    const { count } = await prisma.accessRequest.updateMany({
      where: { id: req.id, status: "approved", requesterId: args.userId, serverId: args.serverId, type },
      data: { expiresAt: now },
    });
    if (count !== 1) continue; // lost the race; try the next candidate
    return {
      approvalId: req.id,
      approvedAt: req.resolvedAt,
      approvedBy: req.resolvedBy,
      expiresAt: req.expiresAt,
    };
  }

  if (selfApproved) {
    throw new AppError(
      "SELF_APPROVAL",
      `A power ${args.action} cannot be approved by the person requesting it. Ask another administrator to approve a "${type}" access request for this server.`,
      403,
    );
  }
  throw forbidden(
    `A power ${args.action} requires an approved "${type}" access request for this server, granted by a different administrator. Request one from the server's out-of-band panel.`,
  );
}

/**
 * Guard for the approval side: nobody may approve a BMC power request they
 * opened themselves. Called from PATCH /access-requests/:id so the queue cannot
 * mint an approval the power route would then refuse — and so the refusal is
 * visible in the queue, where it belongs, rather than only at action time.
 */
export function assertNotSelfApprovalForBmc(args: { type: string; requesterId: string; approverId: string }): void {
  if (!isBmcPowerRequestType(args.type)) return;
  if (args.requesterId === args.approverId) {
    throw new AppError(
      "SELF_APPROVAL",
      "You cannot approve your own out-of-band power request. Another administrator must approve it.",
      403,
    );
  }
}
