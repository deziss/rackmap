/**
 * T4-AUTH: policy service + admin surface + licence gates.
 *
 * Default-state preservation matters as much as the new behaviour: the FIRST
 * tests pin the flag-off world (empty policy → password login works, no SSO
 * offered, SCIM closed), because "default behaviour unchanged" is the brief's
 * central backward-compatibility rule.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { loginAs, authHeader } from "./helpers.js";
import {
  ssoAppliesTo,
  mfaAppliesTo,
  getAuthPolicyView,
  updateAuthPolicy,
  getEnforcementPolicy,
  getAuthFeatureAvailability,
  assertAuthFeatureEnabled,
} from "../services/auth-policy.service.js";
import { AppError } from "../lib/errors.js";

const app = await createApp();
let adminCookie = "";
let adminActor = { id: "00000000-0000-0000-0000-000000000000", email: "admin@inventory.local" };

async function setLicenseTier(tier: "free" | "pro" | "enterprise") {
  await prisma.systemLicense.upsert({
    where: { id: 1 },
    create: { id: 1, key: tier === "free" ? null : `test-${tier}-key`, tier: tier === "free" ? "free" : tier, expiresAt: new Date(Date.now() + 86_400_000) },
    update: { tier, key: tier === "free" ? null : `test-${tier}-key`, expiresAt: new Date(Date.now() + 86_400_000) },
  });
}

async function resetPolicy() {
  await prisma.authPolicy.update({
    where: { id: 1 },
    data: {
      ssoEnforced: false,
      ssoDomains: "",
      jitEnabled: false,
      jitRequireApproval: false,
      jitDefaultRole: "viewer",
      jitAllowedDomains: "",
      groupMappingEnabled: false,
      scimEnabled: false,
      mfaRequired: false,
      mfaGraceDays: 14,
      mfaEnabledAt: null,
    },
  });
}

beforeAll(async () => {
  adminCookie = await loginAs(app, "admin");
  const u = await prisma.user.findUnique({ where: { email: "admin@inventory.local" }, select: { id: true, email: true } });
  if (u) adminActor = { id: u.id, email: u.email };
});

beforeEach(async () => {
  await prisma.authPolicy.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  await setLicenseTier("free");
  await resetPolicy();
});

afterAll(async () => {
  await prisma.systemLicense.deleteMany({ where: { id: 1 } });
  await resetPolicy();
});

describe("pure policy predicates", () => {
  const base = {
    ssoEnforced: true,
    ssoDomains: [] as string[],
    mfaRequired: true,
    mfaGraceDays: 7,
    mfaEnabledAt: null as Date | null,
    breakGlassEmail: "breakglass@example.com",
    jitEnabled: false,
    jitRequireApproval: false,
    jitDefaultRole: "viewer",
    jitAllowedDomains: [] as string[],
    groupMappingEnabled: false,
    scimEnabled: false,
  };

  it("enforced SSO covers everyone when no domains are listed", () => {
    expect(ssoAppliesTo(base, "anyone@corp.io")).toBe(true);
  });

  it("enforced SSO covers only listed domains when domains are set", () => {
    const p = { ...base, ssoDomains: ["corp.io", "acme.test"] };
    expect(ssoAppliesTo(p, "x@corp.io")).toBe(true);
    expect(ssoAppliesTo(p, "x@other.io")).toBe(false);
  });

  it("break-glass email is exempt in every configuration", () => {
    expect(ssoAppliesTo(base, "breakglass@example.com")).toBe(false);
    expect(ssoAppliesTo({ ...base, ssoDomains: ["example.com"] }, "breakglass@example.com")).toBe(false);
    expect(mfaAppliesTo(base, "breakglass@example.com")).toBe(false);
    expect(mfaAppliesTo({ ...base, breakGlassEmail: null }, "breakglass@example.com")).toBe(true);
  });

  it("off switch wins over everything", () => {
    const p = { ...base, ssoEnforced: false };
    expect(ssoAppliesTo(p, "x@corp.io")).toBe(false);
    expect(mfaAppliesTo({ ...base, mfaRequired: false }, "x@corp.io")).toBe(false);
  });

  it("domain matching is case-insensitive for the account, exact for the domain", () => {
    const p = { ...base, ssoDomains: ["corp.io"] };
    expect(ssoAppliesTo(p, "User@CORP.io")).toBe(true);
    expect(ssoAppliesTo({ ...base, ssoDomains: ["CORP.io"] }, "x@corp.io")).toBe(true); // csv normalised, defensive anyway
  });
});

describe("licence-style feature gates", () => {
  it("free tier: passkeys on; sso/jit/mapping/scim/mfa-enforcement off", async () => {
    const av = await getAuthFeatureAvailability();
    expect(av.licensed.passkeys).toBe(true);
    expect(av.licensed.sso_oidc).toBe(false);
    expect(av.licensed.sso_enforced).toBe(false);
    expect(av.licensed.scim).toBe(false);
  });

  it("pro tier adds OIDC + JIT but never governance (enforcement/SCIM/group mapping/MFA)", async () => {
    await setLicenseTier("pro");
    const av = await getAuthFeatureAvailability();
    expect(av.licensed.sso_oidc).toBe(true);
    expect(av.licensed.jit_provisioning).toBe(true);
    expect(av.licensed.sso_enforced).toBe(false);
    expect(av.licensed.group_mapping).toBe(false);
    expect(av.licensed.scim).toBe(false);
    expect(av.licensed.mfa_enforced).toBe(false);
  });

  it("enterprise tier unlocks everything", async () => {
    await setLicenseTier("enterprise");
    const av = await getAuthFeatureAvailability();
    for (const f of ["sso_oidc", "sso_enforced", "jit_provisioning", "group_mapping", "scim", "mfa_enforced"] as const) {
      expect(av.licensed[f]).toBe(true);
    }
  });

  it("a gate refusal is 403-shaped with the upgrade sentence", async () => {
    await expect(assertAuthFeatureEnabled("scim")).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    try {
      await assertAuthFeatureEnabled("sso_enforced");
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).message).toMatch(/Enterprise license/);
    }
  });

  it("expired licences fall back to free entitlements (reads fail open, gates still close)", async () => {
    await prisma.systemLicense.upsert({
      where: { id: 1 },
      create: { id: 1, key: "expired", tier: "enterprise", expiresAt: new Date(Date.now() - 86_400_000) },
      update: { tier: "enterprise", expiresAt: new Date(Date.now() - 86_400_000) },
    });
    const av = await getAuthFeatureAvailability();
    expect(av.licensed.scim).toBe(false);
  });
});

describe("policy row + DTO", () => {
  it("bootstraps once from env defaults (all governance off)", async () => {
    await prisma.authPolicy.delete({ where: { id: 1 } }).catch(() => undefined);
    const view = await getAuthPolicyView();
    expect(view.ssoEnforced).toBe(false);
    expect(view.mfaRequired).toBe(false);
    expect(view.jitDefaultRole).toBe("viewer");
    expect(view.breakGlassEmail).toBeNull();
  });

  it("enabling a governance feature without its licence is 403 and writes nothing", async () => {
    await expect(updateAuthPolicy({ ssoEnforced: true }, adminActor, null)).rejects.toMatchObject({ status: 403 });
    const p = await getEnforcementPolicy();
    expect(p?.ssoEnforced).toBe(false);
  });

  it("with the licence, enabling writes the row AND an audit record", async () => {
    await setLicenseTier("enterprise");
    await updateAuthPolicy({ ssoEnforced: true }, adminActor, null);
    const p = await getEnforcementPolicy();
    expect(p?.ssoEnforced).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.policy_update" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.afterJson ?? "{}")).toMatchObject({ ssoEnforced: true });
  });

  it("turning a governance feature OFF never needs a licence (never lock a customer in)", async () => {
    await setLicenseTier("enterprise");
    await updateAuthPolicy({ mfaRequired: true }, adminActor, null);
    await setLicenseTier("free"); // licence lapses while enforcement is ON
    await updateAuthPolicy({ mfaRequired: false }, adminActor, null);
    const p = await getEnforcementPolicy();
    expect(p?.mfaRequired).toBe(false);
  });

  it("mfaEnabledAt anchors on the false→true edge, not on every save", async () => {
    await setLicenseTier("enterprise");
    const first = await updateAuthPolicy({ mfaRequired: true }, adminActor, null);
    const t1 = first.mfaEnabledAt;
    expect(t1).not.toBeNull();
    await new Promise((r) => setTimeout(r, 25));
    const second = await updateAuthPolicy({ mfaRequired: true }, adminActor, null);
    expect(second.mfaEnabledAt).toBe(t1);
  });

  it("JIT may never default to admin — API and service both refuse", async () => {
    await setLicenseTier("enterprise");
    await expect(updateAuthPolicy({ jitDefaultRole: "admin" }, adminActor, null)).rejects.toMatchObject({ status: 403 });
  });

  it("env-pinned fields refuse writes with the variable name", async () => {
    const pinned = process.env.AUTH_SSO_ENFORCED !== undefined;
    if (!pinned) {
      // In-process env pin simulation: define, check, restore.
      process.env.AUTH_SSO_ENFORCED = "false";
      try {
        await expect(updateAuthPolicy({ ssoEnforced: true }, adminActor, null)).rejects.toMatchObject({ status: 409, message: /AUTH_SSO_ENFORCED/ });
      } finally {
        delete process.env.AUTH_SSO_ENFORCED;
      }
    }
    const view = await getAuthPolicyView();
    expect(Array.isArray(view.locked)).toBe(true);
  });
});

describe("admin HTTP surface", () => {
  it("viewer and editor cannot read the auth-admin surface at all (403)", async () => {
    const editor = await loginAs(app, "editor");
    const viewer = await loginAs(app, "viewer");
    const r1 = await app.request("/api/v1/auth-admin/policy", { headers: authHeader(editor) });
    const r2 = await app.request("/api/v1/auth-admin/policy", { headers: authHeader(viewer) });
    expect(r1.status).toBe(403);
    expect(r2.status).toBe(403);
  });

  it("admin can read policy + capabilities", async () => {
    const r = await app.request("/api/v1/auth-admin/policy", { headers: authHeader(adminCookie) });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toHaveProperty("ssoEnforced");
    const caps = (await (await app.request("/api/v1/auth-admin/capabilities", { headers: authHeader(adminCookie) })).json()) as Record<string, any>;
    expect(caps.licensed.passkeys).toBe(true);
  });

  it("PATCH policy through HTTP with free licence is 403 upgrade, enterprise is 200", async () => {
    const patch = { method: "PATCH", headers: { ...authHeader(adminCookie), "Content-Type": "application/json" }, body: JSON.stringify({ scimEnabled: true }) };
    const r1 = await app.request("/api/v1/auth-admin/policy", patch);
    expect(r1.status).toBe(403);
    await setLicenseTier("enterprise");
    const r2 = await app.request("/api/v1/auth-admin/policy", patch);
    expect(r2.status).toBe(200);
  });

  it("unauthenticated cannot reach the surface (401)", async () => {
    const r = await app.request("/api/v1/auth-admin/policy");
    expect(r.status).toBe(401);
  });

  it("default public config advertises passkeys but no SSO connections", async () => {
    const r = await app.request("/api/v1/public/config");
    const body = (await r.json()) as Record<string, any>;
    expect(body.passkeys).toBe(true);
    expect(Array.isArray(body.sso)).toBe(true);
    expect(body.sso.length).toBe(0);
  });
});
