import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { generateId } from "better-auth";
import { createRequire } from "node:module";
import nodemailer from "nodemailer";

const _req = createRequire(import.meta.url);
const baDir = _req.resolve("better-auth").replace(/\/[^/]+$/, "");
const { hashPassword } = (await import(`file://${baDir}/crypto/password.mjs`)) as {
  hashPassword: (pw: string) => Promise<string>;
};

/**
 * T4-MSP white-label branding: tenant From-name/footer on email and the
 * brand line on public status pages — plus the flag-off guarantee that
 * nothing about either surface changes without the `msp` licence.
 *
 * SMTP transport is swapped for an in-memory capture (nodemailer.jsonTransport
 * is not available; a stream transport would need the transporter internals).
 * Instead we stub the module's sendMail through nodemailer.createTransport's
 * returned object BEFORE the first import of email.service — the service
 * builds its transporter at import time, same as production.
 */

const T = { id: 3111, slug: "brand-iso" };

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { ensureDefaultTenant, invalidateMspFlagCache } = await import("../lib/tenant.js");
const { env } = await import("../env.js");

const app = await createApp();

// Capture sends: patch the singleton transporter nodemailer created inside
// email.service. createTransport objects expose .sendMail; the service holds
// one created at its import — we import the module and replace the method.
const sent: { from: string; to: string; subject: string; html: string; text: string }[] = [];
async function installMailCapture() {
  const mod = await import("../services/email.service.js");
  // The module uses a module-level transporter; monkeypatching nodemailer's
  // shared prototype method is the only seam that works across the service's
  // closure, and it is process-local (this vitest fork only).
  const proto = (nodemailer.createTransport({ jsonTransport: true }) as any).constructor.prototype;
  proto.sendMail = async function (mail: any) {
    sent.push({ from: mail.from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text });
    return { messageId: `${sent.length}@test` };
  };
  void mod;
}

async function setEnterprise(on: boolean) {
  if (on) {
    await prisma.systemLicense.upsert({
      where: { id: 1 },
      create: { id: 1, key: "LIC-TEST-MSP-BRAND", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
      update: { key: "LIC-TEST-MSP-BRAND", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
    });
  } else {
    await prisma.systemLicense.deleteMany({});
  }
  invalidateMspFlagCache();
}

let adminCookie = "";
const PW = "Brand-Test-123!";

async function sessionCookieFor(email: string, role: string): Promise<string> {
  const existing = await prisma.user.findUnique({ where: { email } });
  const hpw = await hashPassword(PW);
  let uid: string;
  if (!existing) {
    uid = generateId();
    const now = new Date();
    await prisma.$transaction([
      prisma.user.create({ data: { id: uid, name: "Brand User", email, emailVerified: true, role, createdAt: now, updatedAt: now } }),
      prisma.account.create({ data: { id: generateId(), userId: uid, accountId: uid, providerId: "credential", password: hpw, createdAt: now, updatedAt: now } }),
    ]);
  } else {
    uid = existing.id;
    await prisma.account.updateMany({ where: { userId: uid, providerId: "credential" }, data: { password: hpw } });
  }
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!res.ok) throw new Error(`signin ${email}: ${res.status}`);
  return (res.headers.get("set-cookie") ?? "").split(",").map((p) => p.split(";")[0]?.trim() ?? "").filter(Boolean).join("; ");
}

const jf = (r: Response) => r.json() as Promise<any>;
const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function cleanup() {
  await prisma.alertDelivery.deleteMany({ where: { channel: { tenantId: T.id } } });
  await prisma.alertEvent.deleteMany({ where: { tenantId: T.id } });
  await prisma.alertChannel.deleteMany({ where: { tenantId: T.id } });
  await prisma.statusPage.deleteMany({ where: { OR: [{ tenantId: T.id }, { slug: { startsWith: "brand-" } }] } });
  await prisma.server.deleteMany({ where: { tenantId: T.id } });
  await prisma.userTenantRole.deleteMany({ where: { tenantId: T.id } });
  await prisma.tenant.deleteMany({ where: { id: T.id } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "brand-" } } });
}

let brandUserCookie = "";

beforeAll(async () => {
  // sendMail is stubbed below; keep EmailNotConfiguredError out of the way.
  if (!env.SMTP_HOST) (env as any).SMTP_HOST = "smtp.invalid.test";
  adminCookie = await loginAs(app, "admin");
  await installMailCapture();
  await setEnterprise(true);
  await ensureDefaultTenant();
  await cleanup();
  brandUserCookie = await sessionCookieFor("brand-owner@msp.local", "editor");
  await prisma.tenant.create({
    data: {
      id: T.id,
      name: "Brand Co",
      slug: T.slug,
      brandingJson: JSON.stringify({
        displayName: "BrandOps",
        emailFromName: "BrandOps Monitoring",
        emailFooter: "Brand Operations — acme.example",
        statusPageBrand: "Monitoring by BrandOps",
        accentColor: "#123456",
      }),
    },
  });
  await prisma.userTenantRole.create({ data: { userId: (await prisma.user.findUniqueOrThrow({ where: { email: "brand-owner@msp.local" } })).id, tenantId: T.id, role: "admin" } });
}, 60_000);

afterAll(async () => {
  await cleanup();
  await setEnterprise(false);
}, 60_000);

describe("tenant white-label email", () => {
  it("branded tenant email replaces the From display name and adds the footer", async () => {
    // Seed a brand-less comparison by sending through the service directly.
    const { sendEmailOrThrow, resetEmailBrandCacheForTests } = await import("../services/email.service.js");
    resetEmailBrandCacheForTests();
    await sendEmailOrThrow({ to: "ops@example.com", subject: "plain", html: "<p>hello</p>", tenantId: null });
    await sendEmailOrThrow({ to: "ops@example.com", subject: "branded", html: "<p>hello</p>", tenantId: T.id });
    expect(sent).toHaveLength(2);
    const plain = sent[0]!;
    const branded = sent[1]!;
    expect(plain.from).toBe(env.SMTP_FROM);
    expect(plain.html).toBe("<p>hello</p>");
    expect(branded.from).toBe(`"BrandOps Monitoring" <${env.SMTP_FROM}>`);
    expect(plain.from).not.toBe(branded.from);
    expect(branded.html).toContain("Brand Operations — acme.example");
    expect(branded.text).toContain("Brand Operations — acme.example");
    expect(plain.text).not.toContain("acme.example");
  });

  it("a brand name cannot break out of its quotes and make the sender unusable", async () => {
    const { sendEmailOrThrow, resetEmailBrandCacheForTests } = await import("../services/email.service.js");
    const before = await prisma.tenant.findUniqueOrThrow({ where: { id: T.id } });
    // A trailing backslash escapes the closing quote; nodemailer 11 then refuses the whole send.
    await prisma.tenant.update({ where: { id: T.id }, data: { brandingJson: JSON.stringify({ emailFromName: 'Acme "Ops" \\' }) } });
    resetEmailBrandCacheForTests();
    await sendEmailOrThrow({ to: "ops@example.com", subject: "quoted", html: "<p>x</p>", tenantId: T.id });
    expect(sent.pop()!.from).toBe(`"Acme Ops " <${env.SMTP_FROM}>`);
    await prisma.tenant.update({ where: { id: T.id }, data: { brandingJson: before.brandingJson } });
    resetEmailBrandCacheForTests();
  });

  it("the status page payload carries the tenant brand line only when MSP is on", async () => {
    const page = await prisma.statusPage.create({
      data: { tenantId: T.id, name: "Brand Status", slug: `brand-${Date.now()}`, visibility: "public" },
    });
    const pub = await app.request(`/api/v1/public/status/${page.slug}`);
    expect(pub.status).toBe(200);
    const body = await jf(pub);
    expect(body.brand).toBe("Monitoring by BrandOps");

    // Flag OFF: the key must be ABSENT, payload byte-comparable to pre-tenancy.
    await setEnterprise(false);
    const off = await jf(await app.request(`/api/v1/public/status/${page.slug}`));
    expect("brand" in off).toBe(false);
    await setEnterprise(true);
  });

  it("alert email via a tenant channel carries the tenant brand end-to-end", async () => {
    const before = sent.length;
    await app.request("/api/v1/alert-channels", {
      ...json({
        name: "brand-mail",
        type: "email",
        enabled: true,
        events: ["test"],
        config: { emails: ["noc@acme.example"] },
        secret: {},
      }),
      headers: { Cookie: adminCookie, "x-rackmap-tenant": String(T.id), "content-type": "application/json" },
    });
    const ch = await prisma.alertChannel.findFirst({ where: { name: "brand-mail" } });
    expect(ch).not.toBeNull();
    expect(ch?.tenantId).toBe(T.id);
    const { testChannel } = await import("../services/alert-channel.service.js");
    const res = await testChannel(ch!.id);
    expect(res.ok).toBe(true);
    const mail = sent.slice(before).find((m) => m.to.includes("noc@acme.example"));
    expect(mail).toBeDefined();
    expect(mail!.from).toContain("BrandOps Monitoring");
    expect(mail!.subject).toContain("[BrandOps Monitoring]");
    expect(mail!.html).toContain("Brand Operations — acme.example");
  });

  it("flag OFF: no branding anywhere, even with the brand pack stored", async () => {
    const before = sent.length;
    const { sendEmailOrThrow, resetEmailBrandCacheForTests } = await import("../services/email.service.js");
    await setEnterprise(false);
    resetEmailBrandCacheForTests();
    await sendEmailOrThrow({ to: "ops@example.com", subject: "off", html: "<p>x</p>", tenantId: T.id });
    expect(sent[before]!.from).toBe(env.SMTP_FROM);
    expect(sent[before]!.html).toBe("<p>x</p>");
    await setEnterprise(true);
  });
});
