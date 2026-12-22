/**
 * T4-AUTH enforcement tests: enforced-SSO refusal (before the password, so
 * unknown and governed accounts answer identically) and the MFA-deadline
 * refusal (after the password, killing the minted session so a 403 can never
 * carry a cookie). Drives the real /api/auth/sign-in/email through better-auth
 * plus the composed hooks from auth.ts. Policy changes always ride on
 * throwaway accounts; the shared policy row is restored in afterEach/afterAll
 * so later spec files see defaults.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createRequire } from "node:module";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { resetRateLimits } from "../middleware/rate-limit.js";

const app = await createApp();

// Same real password hasher the app (and tests/setup.ts) uses — accounts here
// must pass the real bcrypt check, not a mock.
const _req = createRequire(import.meta.url);
const baDir = _req.resolve("better-auth").replace(/\/[^/]+$/, "");
const { hashPassword } = (await import(`file://${baDir}/crypto/password.mjs`)) as {
  hashPassword: (pw: string) => Promise<string>;
};

const PW = "Enforce123!";
let ipSeq = 40;

async function makeUser(email: string, extra: { passkey?: boolean; twoFactorEnabled?: boolean; createdAt?: Date } = {}) {
  const { generateId } = await import("better-auth");
  const uid = generateId();
  const now = new Date();
  const hpw = await hashPassword(PW);
  await prisma.$transaction([
    prisma.user.create({
      data: {
        id: uid,
        name: email.split("@")[0] ?? "u",
        email,
        emailVerified: true,
        role: "viewer",
        twoFactorEnabled: extra.twoFactorEnabled ?? false,
        ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
      },
    }),
    prisma.account.create({ data: { id: generateId(), userId: uid, accountId: uid, providerId: "credential", password: hpw, createdAt: now, updatedAt: now } }),
  ]);
  if (extra.passkey) {
    await prisma.passkey.create({
      data: { userId: uid, name: "key", credentialId: `cred-${uid}`, publicKeyCbor: '{"kty":"EC"}', signCount: BigInt(1) },
    });
  }
  return uid;
}

function signIn(email: string, password = PW) {
  ipSeq += 1;
  return app.request("/api/auth/sign-in/email", {
    method: "POST",
    // Fresh synthetic client IP per attempt: the better-auth per-IP limiter is
    // process-global and other spec files spend part of its budget.
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `203.0.113.${ipSeq % 250}` },
    body: JSON.stringify({ email, password }),
  });
}

async function setPolicy(data: Record<string, unknown>) {
  await prisma.authPolicy.update({ where: { id: 1 }, data });
}

function cookiePairs(res: Response): string[] {
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0] ?? "");
}

/** The hook fires audits fire-and-forget (void), so give the write a moment. */
async function auditLatest(action: string, entityId?: string) {
  // Audits are fire-and-forget (`void auditRefusal(...)`), so the row can land
  // after the response. The budget is generous because a full-suite run under
  // ~137 workers measurably delays the insert.
  for (let i = 0; i < 60; i++) {
    const row = await prisma.auditLog.findFirst({ where: { action, ...(entityId ? { entityId } : {}) }, orderBy: { id: "desc" } });
    if (row) return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

beforeAll(async () => {
  await prisma.authPolicy.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
});

/** Sessions belonging to THIS suite's synthetic users only. All 137 vitest
 *  workers share one Postgres, so any global `session` count/delete is a race
 *  against other suites (and deletes their cached `loginAs` cookies). `.test`
 *  addresses are exclusive to this file. */
const ownUserWhere = { email: { endsWith: ".test" } } as const;
const ownSessions = () => prisma.session.count({ where: { user: ownUserWhere } });
const deleteOwnSessions = () => prisma.session.deleteMany({ where: { user: ownUserWhere } });

afterEach(async () => {
  resetRateLimits();
  await setPolicy({ ssoEnforced: false, ssoDomains: "", mfaRequired: false, mfaEnabledAt: null, mfaGraceDays: 14 });
  await deleteOwnSessions();
  await prisma.user.deleteMany({ where: ownUserWhere });
});

afterAll(async () => {
  // Leave the DB in the default state for any later spec in the process.
  await setPolicy({ ssoEnforced: false, ssoDomains: "", mfaRequired: false, mfaEnabledAt: null, mfaGraceDays: 14 });
  await deleteOwnSessions();
  await prisma.user.deleteMany({ where: ownUserWhere });
  await prisma.user.updateMany({ where: ownUserWhere, data: { mfaDeadlineAt: null } });
});

// ── enforced SSO ─────────────────────────────────────────────────────────────

describe("enforced SSO (before password)", () => {
  it("governed domain: even the RIGHT password is refused with SSO_REQUIRED", async () => {
    await makeUser("sso-gov1@enf.test");
    await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test" });
    const res = await signIn("sso-gov1@enf.test");
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, any>;
    expect(body.error?.code ?? body.code).toBe("SSO_REQUIRED");
    expect(cookiePairs(res).some((p) => p.split("=").slice(1).join("=").length > 10)).toBe(false);
    expect(await ownSessions()).toBe(0);
    expect(await auditLatest("auth.sso_login_refused")).not.toBeNull();
  });

  it("unknown address on a governed domain gets the SAME refusal (no enumeration oracle)", async () => {
    await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test" });
    const unknown = await signIn("never-heard-of@enf.test");
    expect(unknown.status).toBe(403);
    expect(await unknown.text()).toContain("SSO_REQUIRED");
  });

  it("an account with a passkey keeps its password door open (documented exemption)", async () => {
    await makeUser("sso-pk@enf.test", { passkey: true });
    await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test" });
    const res = await signIn("sso-pk@enf.test");
    expect(res.status).toBe(200);
    expect(cookiePairs(res).length).toBeGreaterThan(0);
  });

  it("domains outside the list still sign in normally", async () => {
    await makeUser("sso-free@other.test");
    await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test" });
    const res = await signIn("sso-free@other.test");
    expect(res.status).toBe(200);
    expect(cookiePairs(res).length).toBeGreaterThan(0);
  });

  it("empty domain list governs every account", async () => {
    await makeUser("sso-all@anywhere.test");
    await setPolicy({ ssoEnforced: true, ssoDomains: "" });
    expect((await signIn("sso-all@anywhere.test")).status).toBe(403);
  });

  it("domain matching is case-insensitive (IdPs are sloppy)", async () => {
    await makeUser("sso-case@Enf.test");
    await setPolicy({ ssoEnforced: true, ssoDomains: "ENF.TEST" });
    expect((await signIn("sso-case@enf.test")).status).toBe(403);
  });

  it("ssoEnforced=false never refuses (default behaviour unchanged)", async () => {
    await makeUser("sso-off@enf.test");
    const res = await signIn("sso-off@enf.test");
    expect(res.status).toBe(200);
  });

  it("break-glass account stays reachable while SSO is forced", async () => {
    await makeUser("sso-bg@enf.test");
    // The env object is a plain zod-parsed object; the service reads the pin
    // per call, so a test-scoped mutation is honest to that read path.
    const prev = (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER;
    (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER = "sso-bg@enf.test";
    try {
      await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test" });
      const res = await signIn("sso-bg@enf.test");
      expect(res.status).toBe(200);
    } finally {
      if (prev === undefined) delete (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER;
      else (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER = prev;
    }
  });

  it("wrong password on a NON-governed account is the ordinary 401, never 403", async () => {
    await makeUser("sso-wp@other.test");
    await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test" });
    const res = await signIn("sso-wp@other.test", "WrongPw123!");
    expect([400, 401]).toContain(res.status);
  });
});

// ── MFA enforcement ──────────────────────────────────────────────────────────

describe("MFA deadline (after password)", () => {
  it("deadline past: refusal is 403 MFA_REQUIRED with NO live cookie and NO session row", async () => {
    const uid = await makeUser("mfa-past@enf.test");
    await prisma.user.update({ where: { id: uid }, data: { mfaDeadlineAt: new Date(Date.now() - 86_400_000) } });
    await setPolicy({ mfaRequired: true, mfaEnabledAt: new Date(Date.now() - 30 * 86_400_000), mfaGraceDays: 14 });
    const res = await signIn("mfa-past@enf.test");
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, any>;
    expect(body.error?.code ?? body.code).toBe("MFA_REQUIRED");
    // The cardinal rule: a refusal must never smuggle the session it killed.
    // Every Set-Cookie on this response must be an expired deletion (epoch
    // Expires), never a value-bearing live cookie.
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const lower = c.toLowerCase();
      expect(lower.includes("max-age=0") || lower.includes("expires=thu, 01 jan 1970")).toBe(true);
    }
    expect(await prisma.session.count({ where: { userId: uid } })).toBe(0);
    expect(await auditLatest("auth.mfa_enforced_refused", uid)).not.toBeNull();
  });

  it("wrong password under MFA policy stays the ordinary 401/400 (no early disclosure)", async () => {
    await makeUser("mfa-wrongpw@enf.test");
    await setPolicy({ mfaRequired: true, mfaEnabledAt: new Date(Date.now() - 30 * 86_400_000), mfaGraceDays: 1 });
    const res = await signIn("mfa-wrongpw@enf.test", "TotallyWrong1!");
    expect(res.status).not.toBe(403);
    expect([400, 401]).toContain(res.status);
  });

  it("inside grace: login succeeds and the deadline gets stamped from mfaEnabledAt", async () => {
    const uid = await makeUser("mfa-grace@enf.test");
    const enabledAt = new Date(Date.now() - 2 * 86_400_000);
    await setPolicy({ mfaRequired: true, mfaEnabledAt: enabledAt, mfaGraceDays: 14 });
    const res = await signIn("mfa-grace@enf.test");
    expect(res.status).toBe(200);
    const u = await prisma.user.findUnique({ where: { id: uid } });
    expect(u!.mfaDeadlineAt?.getTime()).toBe(enabledAt.getTime() + 14 * 86_400_000);
    // Second login: stamp is already there — it must NOT slide forward.
    const before = (await prisma.user.findUnique({ where: { id: uid } }))!.mfaDeadlineAt!.getTime();
    await signIn("mfa-grace@enf.test");
    expect((await prisma.user.findUnique({ where: { id: uid } }))!.mfaDeadlineAt!.getTime()).toBe(before);
  });

  it("no deadline row and no anchor: grace counts from account creation", async () => {
    const created = new Date(Date.now() - 100 * 86_400_000);
    const uid = await makeUser("mfa-old@enf.test", { createdAt: created });
    await setPolicy({ mfaRequired: true, mfaEnabledAt: null, mfaGraceDays: 14 });
    const res = await signIn("mfa-old@enf.test");
    expect(res.status).toBe(403); // 100-day-old account, 14-day grace, anchor = createdAt
    const audit = await auditLatest("auth.mfa_enforced_refused", uid);
    expect(audit?.actorId).toBe(uid);
  });

  it("twoFactorEnabled users run better-auth's own 2FA flow, not this hook", async () => {
    await makeUser("mfa-2fa@enf.test", { twoFactorEnabled: true });
    await prisma.user.update({ where: { email: "mfa-2fa@enf.test" }, data: { mfaDeadlineAt: new Date(Date.now() - 86_400_000) } });
    await setPolicy({ mfaRequired: true, mfaEnabledAt: new Date(Date.now() - 30 * 86_400_000), mfaGraceDays: 1 });
    const res = await signIn("mfa-2fa@enf.test");
    // better-auth answers password-ok + 2FA-on with an OTP challenge, never
    // our 403; the session it stages (if any) belongs to the 2FA flow.
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("MFA_REQUIRED");
  });

  it("mfaRequired=false leaves everyone alone even with a stale past deadline", async () => {
    const uid = await makeUser("mfa-off@enf.test");
    await prisma.user.update({ where: { id: uid }, data: { mfaDeadlineAt: new Date(Date.now() - 86_400_000) } });
    await setPolicy({ mfaRequired: false });
    const res = await signIn("mfa-off@enf.test");
    expect(res.status).toBe(200);
  });

  it("break-glass user is exempt from the MFA deadline too", async () => {
    const uid = await makeUser("mfa-bg@enf.test");
    await prisma.user.update({ where: { id: uid }, data: { mfaDeadlineAt: new Date(Date.now() - 86_400_000) } });
    const prev = (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER;
    (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER = "mfa-bg@enf.test";
    try {
      await setPolicy({ mfaRequired: true, mfaEnabledAt: new Date(Date.now() - 30 * 86_400_000), mfaGraceDays: 1 });
      const res = await signIn("mfa-bg@enf.test");
      expect(res.status).toBe(200);
    } finally {
      if (prev === undefined) delete (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER;
      else (env as Record<string, unknown>).AUTH_BREAK_GLASS_USER = prev;
    }
  });

  it("enforced SSO and MFA compose: SSO refusal wins before password, no MFA audit", async () => {
    const uid = await makeUser("both@enf.test");
    await setPolicy({ ssoEnforced: true, ssoDomains: "enf.test", mfaRequired: true, mfaGraceDays: 0 });
    const res = await signIn("both@enf.test");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("SSO_REQUIRED");
    await new Promise((r) => setTimeout(r, 120)); // let any fire-and-forget audit land
    expect(await prisma.auditLog.findFirst({ where: { action: "auth.mfa_enforced_refused", entityId: uid } })).toBeNull();
  });
});
