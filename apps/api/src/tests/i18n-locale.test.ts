import { describe, it, expect, beforeAll } from "vitest";
import { createApp } from "../app.js";
import { loginAs } from "./helpers.js";
import { prisma } from "../db.js";
import { SUPPORTED_LOCALES } from "@inv/shared";

const app = await createApp();

let adminCookie = "";
let viewerCookie = "";

beforeAll(async () => {
  [adminCookie, viewerCookie] = await Promise.all([
    loginAs(app, "admin"),
    loginAs(app, "viewer"),
  ]);
});

interface MeResponse {
  id: string;
  email: string;
  name: string;
  role: string;
  locale: string | null;
  can: Record<string, boolean>;
  features: { sshEnabled: boolean };
}

async function getLocale(cookie: string): Promise<{ status: number; body: MeResponse }> {
  const res = await app.request("/api/v1/me", { headers: { Cookie: cookie } });
  return { status: res.status, body: (await res.json()) as MeResponse };
}

async function patchLocale(cookie: string, payload: unknown) {
  return app.request("/api/v1/me/locale", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(payload),
  });
}

/**
 * T4-i18n: the UI language is a per-user setting stored as `User.locale`.
 * The API never interprets it beyond "is this a language we ship" — it exists
 * so the choice follows the account to another browser.
 */
describe("GET /api/v1/me — locale field", () => {
  it("exposes locale as null for a user who never chose", async () => {
    const { status, body } = await getLocale(viewerCookie);
    expect(status).toBe(200);
    expect(body).toHaveProperty("locale");
    expect(body.locale).toBeNull();
  });

  it("still returns the rest of the projection unchanged", async () => {
    const { body } = await getLocale(adminCookie);
    expect(typeof body.id).toBe("string");
    expect(body.email).toBe("admin@inventory.local");
    expect(body.role).toBe("admin");
    expect(body.can).toBeTruthy();
    expect(body.features).toHaveProperty("sshEnabled");
  });
});

describe("PATCH /api/v1/me/locale", () => {
  it("requires a session", async () => {
    const res = await app.request("/api/v1/me/locale", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locale: "de" }),
    });
    expect(res.status).toBe(401);
  });

  it("round-trips every shipped locale through /me", async () => {
    for (const locale of SUPPORTED_LOCALES) {
      const res = await patchLocale(viewerCookie, { locale });
      expect(res.status, locale).toBe(200);
      const body = (await res.json()) as { locale: string | null };
      expect(body.locale, locale).toBe(locale);

      const { body: me } = await getLocale(viewerCookie);
      expect(me.locale, locale).toBe(locale);
    }
  });

  it("persists to the User row (not only the response)", async () => {
    await patchLocale(viewerCookie, { locale: "fr" });
    const row = await prisma.user.findUnique({
      where: { email: "viewer@inventory.local" },
      select: { locale: true },
    });
    expect(row?.locale).toBe("fr");
  });

  it("null clears the preference so the UI falls back to the browser", async () => {
    await patchLocale(viewerCookie, { locale: "hi" });
    const res = await patchLocale(viewerCookie, { locale: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { locale: string | null }).locale).toBeNull();

    const row = await prisma.user.findUnique({
      where: { email: "viewer@inventory.local" },
      select: { locale: true },
    });
    expect(row?.locale).toBeNull();
    expect((await getLocale(viewerCookie)).body.locale).toBeNull();
  });

  it("rejects locales the product does not ship", async () => {
    for (const bad of ["zh", "es", "en-US", "klingon", "DE", "", "en ", 42, [], {}]) {
      const res = await patchLocale(viewerCookie, { locale: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // A rejected write must not have touched the stored value.
    expect((await getLocale(viewerCookie)).body.locale).toBeNull();
  });

  it("rejects malformed bodies ({}, unknown keys, non-object)", async () => {
    expect((await patchLocale(viewerCookie, {})).status).toBe(400);
    // .strict(): an unknown sibling key is refused, not stripped into a no-op.
    expect((await patchLocale(viewerCookie, { locale: "de", extra: 1 })).status).toBe(400);
    expect((await patchLocale(viewerCookie, "de")).status).toBe(400);
    expect((await patchLocale(viewerCookie, [])).status).toBe(400);
    expect((await patchLocale(viewerCookie, null)).status).toBe(400);
  });

  it("is per-user: a viewer cannot change an admin's choice", async () => {
    await patchLocale(adminCookie, { locale: "de" });
    await patchLocale(viewerCookie, { locale: "fr" });

    expect((await getLocale(adminCookie)).body.locale).toBe("de");
    expect((await getLocale(viewerCookie)).body.locale).toBe("fr");

    const adminRow = await prisma.user.findUnique({
      where: { email: "admin@inventory.local" },
      select: { locale: true },
    });
    expect(adminRow?.locale).toBe("de");
  });

  it("needs no special permission — a viewer may set their own", async () => {
    const res = await patchLocale(viewerCookie, { locale: "en" });
    expect(res.status).toBe(200);
  });

  it("writes an audit entry for the change", async () => {
    await patchLocale(viewerCookie, { locale: null });
    const row = await prisma.user.findUnique({
      where: { email: "viewer@inventory.local" },
      select: { id: true },
    });
    // Clearing after clearing is idempotent — set a value so there is a diff.
    await patchLocale(viewerCookie, { locale: "hi" });

    const log = await prisma.auditLog.findFirst({
      where: { entity: "User", entityId: row!.id, action: "user.update" },
      orderBy: { id: "desc" },
    });
    expect(log).not.toBeNull();
    expect(log?.category).toBe("data");
    expect(JSON.parse(log?.diffJson ?? "{}")).toEqual({ locale: "hi" });
    expect(log?.ip).toBeDefined();
  });
});
