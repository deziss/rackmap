import { Hono, type Context } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { currentVaultSessionToken } from "../../lib/vault-context.js";
import { SshCaError } from "../../services/ssh-ca.service.js";
import {
  beginVerification,
  completeVerification,
  getCaStatus,
  getCertificateBundle,
  initCa,
  issueCertificate,
  listCertificates,
  listUserPublicKeys,
  previewIssuance,
  retireCa,
  revokePublicKey,
  rotateCa,
  selfTestCa,
  addPublicKey,
  trustedUserCaKeysSnippet,
  updateCaPolicy,
  type CaIssueCtx,
} from "../../services/ssh-ca.service.js";

/**
 * The SSH certificate authority, mounted at /api/v1/ssh-ca.
 *
 * Two groups of routes, and the split is the security model:
 *
 *  - `/{, /rotate, /:id/retire, /policy, /selftest}` — `sshCa.manage`, admin only.
 *    Whoever can call these can decide who gets on any host in the fleet, which
 *    is why creating and rotating the signing key is in the same permission class
 *    as assigning roles.
 *
 *  - `/me/*` — `sshCredential.manage` (self-service, every role). A viewer can
 *    register their own key and mint a certificate for their own approved access;
 *    what they cannot do is read anyone else's material, so every `/me` handler
 *    passes `c.get("user").id` into the service and the service scopes every
 *    query by it. There is no "asUser" parameter anywhere in this file.
 *
 * Signing (`POST /me/certificate`) additionally requires `sshCa.sign`, which
 * everyone has: the real gate is the approval, which `issueCertificate` re-checks
 * against the database on every call rather than trusting anything in the request.
 *
 * What is NOT here: any route that returns a CA *private* key, a passphrase, or
 * the encrypted blob. `getCaStatus` reports whether the key can be opened, never
 * the key.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });

function fail(c: Context, err: unknown, fallback: string) {
  if (err instanceof SshCaError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status);
  }
  console.error(`[ssh-ca] ${fallback}:`, err);
  return c.json({ error: { code: "INTERNAL", message: "Certificate authority operation failed." } }, 500);
}

function ctxOf(c: Context): CaIssueCtx {
  const user = c.get("user");
  return {
    actor: { id: user.id, role: user.role, email: user.email },
    audit: getAuditCtx(c),
    sessionToken: currentVaultSessionToken(),
    ip: getAuditCtx(c).ip,
  };
}

const publicKeyField = z
  .string()
  .min(10, "Public key looks too short.")
  .max(16_384, "Public key is unreasonably long.")
  // A key line is `<type> <base64> [comment]`. Anything else (a pasted private
  // key, multiline paste, shell metacharacters) is rejected before it reaches
  // ssh-keygen, so the parser is never the only line of defence.
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}[ \t]+[A-Za-z0-9+/=]{16,}/, "Expected a single authorized_keys-format line.");

const ttlField = z.coerce.number().int().min(1).max(10_080);

const extensionField = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .refine((v) => v !== "permit-user-rc", "permit-user-rc cannot be granted.");

const InitCaBody = z.object({
  keyType: z.enum(["ed25519", "rsa", "ecdsa"]).default("ed25519"),
  comment: z.string().max(120).optional(),
  ttlMinutes: ttlField.optional(),
});

const PolicyBody = z.object({
  ttlMinutes: ttlField.optional(),
  extensions: z.array(extensionField).max(12).optional(),
  requireSourceIp: z.boolean().optional(),
  requireKeyVerification: z.boolean().optional(),
});

const AddKeyBody = z.object({
  publicKey: publicKeyField,
  label: z.string().max(80).optional(),
});

const BeginVerifyBody = z.object({ publicKey: publicKeyField });

const CompleteVerifyBody = z.object({
  publicKey: publicKeyField,
  signature: z.string().min(32).max(16_384),
  identity: z.string().min(1).max(128).optional(),
});

const IssueBody = z.object({
  serverId: z.coerce.number().int().positive(),
  publicKeyId: z.coerce.number().int().positive(),
  username: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, "Username may contain only letters, digits, dot, dash and underscore.")
    .optional(),
  ttlMinutes: ttlField.optional(),
});

const ListQuery = z.object({
  serverId: z.coerce.number().int().positive().optional(),
  mine: z.coerce.boolean().default(false),
  includeExpired: z.coerce.boolean().default(false),
  take: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.coerce.number().int().positive().optional(),
});

export const sshCaRoutes = new Hono()
  .use(requireSession)

  // ── CA administration (admin) ────────────────────────────────────────────

  /** GET / — status, the public key, and whether signing is actually possible. */
  .get("/", requirePermission({ sshCa: ["read"] }), async (c) => {
    try {
      const status = await getCaStatus({ sessionToken: currentVaultSessionToken() });
      const ca = status.active ?? status.retired[0] ?? null;
      return c.json({
        ...status,
        trustedUserCaKeys: ca ? trustedUserCaKeysSnippet(ca.publicKey) : null,
      });
    } catch (err) {
      return fail(c, err, "status");
    }
  })

  .post("/", requirePermission({ sshCa: ["manage"] }), zValidator("json", InitCaBody), async (c) => {
    try {
      return c.json({ ca: await initCa(ctxOf(c), c.req.valid("json")) }, 201);
    } catch (err) {
      return fail(c, err, "init");
    }
  })

  .post("/rotate", requirePermission({ sshCa: ["manage"] }), zValidator("json", InitCaBody.partial()), async (c) => {
    try {
      return c.json(await rotateCa(ctxOf(c), c.req.valid("json")));
    } catch (err) {
      return fail(c, err, "rotate");
    }
  })

  .post("/:id/retire", requirePermission({ sshCa: ["manage"] }), zValidator("param", idParam), async (c) => {
    try {
      return c.json({ ca: await retireCa(ctxOf(c), c.req.valid("param").id) });
    } catch (err) {
      return fail(c, err, "retire");
    }
  })

  .put("/:id/policy", requirePermission({ sshCa: ["manage"] }), zValidator("param", idParam), zValidator("json", PolicyBody), async (c) => {
    try {
      const { id } = c.req.valid("param");
      return c.json({ ca: await updateCaPolicy(ctxOf(c), id, c.req.valid("json")) });
    } catch (err) {
      return fail(c, err, "policy");
    }
  })

  /**
   * Sign-and-re-read a throwaway key so an operator can prove the CA works before
   * touching sshd_config. Nothing is persisted, and no user key is involved.
   */
  .post("/:id/selftest", requirePermission({ sshCa: ["manage"] }), zValidator("param", idParam), async (c) => {
    try {
      const result = await selfTestCa(c.req.valid("param").id, currentVaultSessionToken());
      return c.json(result, result.ok ? 200 : 503);
    } catch (err) {
      return fail(c, err, "selftest");
    }
  })

  // ── issuance log ───────────────────────────────────────────────────────────

  /**
   * GET /certificates — who got a certificate, for which host, under which
   * approval, for how long. Non-admins with `sshCa.read` see only their own rows:
   * the issuance log of the whole fleet is an attacker's map of where to go next.
   */
  .get("/certificates", requirePermission({ sshCa: ["read"] }), zValidator("query", ListQuery), async (c) => {
    try {
      const q = c.req.valid("query");
      // Only someone who can administer the CA may read the whole fleet's issuance
      // log; everyone else is scoped to their own rows regardless of the query.
      const seesAll = can(c.get("user").role, "sshCa", "manage");
      const scoped = q.mine === true || !seesAll;
      const page = await listCertificates({
        ...(scoped ? { userId: c.get("user").id } : {}),
        ...(q.serverId ? { serverId: q.serverId } : {}),
        includeExpired: q.includeExpired,
        take: q.take,
        cursor: q.cursor,
      });
      return c.json(page);
    } catch (err) {
      return fail(c, err, "certificate list");
    }
  })

  .get("/certificates/:id", requirePermission({ sshCa: ["read"] }), zValidator("param", idParam), async (c) => {
    try {
      const role = c.get("user").role;
      const userId = can(role, "sshCa", "manage") ? null : c.get("user").id;
      const bundle = await getCertificateBundle(c.req.valid("param").id, userId);
      if (!bundle) return c.json({ error: { code: "NOT_FOUND", message: "Certificate not found." } }, 404);
      return c.json(bundle);
    } catch (err) {
      return fail(c, err, "certificate get");
    }
  })

  // ── self-service credentials (every role) ────────────────────────────────

  .get("/me", requirePermission({ sshCredential: ["manage"] }), async (c) => {
    try {
      return c.json({ items: await listUserPublicKeys(c.get("user").id) });
    } catch (err) {
      return fail(c, err, "key list");
    }
  })

  .post("/me", requirePermission({ sshCredential: ["manage"] }), zValidator("json", AddKeyBody), async (c) => {
    try {
      return c.json({ key: await addKeySafely(c, c.req.valid("json")) }, 201);
    } catch (err) {
      return fail(c, err, "key add");
    }
  })

  .delete("/me/:id", requirePermission({ sshCredential: ["manage"] }), zValidator("param", idParam), async (c) => {
    try {
      return c.json({ key: await revokePublicKey(ctxOf(c), c.get("user").id, c.req.valid("param").id) });
    } catch (err) {
      return fail(c, err, "key revoke");
    }
  })

  /** Step 1 of key ownership: get the nonce to sign on your own machine. */
  .post("/me/challenge", requirePermission({ sshCredential: ["manage"] }), zValidator("json", BeginVerifyBody), async (c) => {
    try {
      return c.json(await beginVerification(ctxOf(c), c.req.valid("json")));
    } catch (err) {
      return fail(c, err, "challenge");
    }
  })

  /** Step 2: ssh-keygen -Y verify decides; the key is signable only if it agrees. */
  .post("/me/verify", requirePermission({ sshCredential: ["manage"] }), zValidator("json", CompleteVerifyBody), async (c) => {
    try {
      return c.json({ key: await completeVerification(ctxOf(c), c.req.valid("json")) });
    } catch (err) {
      return fail(c, err, "verify");
    }
  })

  /**
   * What a certificate WOULD look like — principals, lifetime, which approval
   * authorises it — without signing anything. Cheap way for an operator to see
   * the binding before they paste a file into ~/.ssh.
   */
  .post("/me/certificate/preview", requirePermission({ sshCa: ["sign"] }), zValidator("json", IssueBody), async (c) => {
    try {
      return c.json(await previewIssuance(ctxOf(c), c.req.valid("json")));
    } catch (err) {
      return fail(c, err, "preview");
    }
  })

  /**
   * Mint a certificate. Every successful call writes an `ssh_cert.issue` audit
   * row (fingerprint, principals, TTL, authorising approval) and every refused
   * one writes `ssh_cert.attempt_denied`.
   */
  .post("/me/certificate", requirePermission({ sshCa: ["sign"] }), zValidator("json", IssueBody), async (c) => {
    try {
      return c.json(await issueCertificate(ctxOf(c), c.req.valid("json")), 201);
    } catch (err) {
      return fail(c, err, "issue");
    }
  });

/**
 * Registration is deliberately two-step: paste the key, get a challenge, sign it
 * on your own machine, and only then can it be certified. A UI retry after a
 * dropped response must not 409 on a key that is already registered and waiting
 * for its challenge, so the "already registered" case returns the existing row.
 */
async function addKeySafely(c: Context, body: { publicKey: string; label?: string }) {
  try {
    return await addPublicKey(ctxOf(c), body);
  } catch (err) {
    if (err instanceof SshCaError && err.code === "key_exists") {
      const items = await listUserPublicKeys(c.get("user").id);
      return items.find((k) => k.publicKey.trim() === body.publicKey.trim()) ?? null;
    }
    throw err;
  }
}
