import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../db.js";
import { createServer } from "../modules/servers/server.service.js";
import { setLicenseTier, restoreLicense } from "./alert-test-utils.js";

/**
 * The licence server cap used to be asserted only in the HTTP route, so every
 * other path into `createServer` — IaC apply, the MCP tool, anything added later
 * — could exceed the entitlement. The check now lives in the service, which is
 * what these cover: the service must refuse on its own, with no route involved.
 */

const TAG = "cap-probe";
const ids: number[] = [];

async function license(overrides: Record<string, unknown>) {
  await prisma.systemLicense.upsert({
    where: { id: 1 },
    create: { id: 1, key: "LIC-TEST-CAP-0001", tier: "pro", featuresJson: "{}", expiresAt: null, maxServers: -1, ...overrides },
    update: { key: "LIC-TEST-CAP-0001", tier: "pro", featuresJson: "{}", expiresAt: null, maxServers: -1, ...overrides },
  });
}

async function tryCreate(hostname: string) {
  try {
    const dto = await createServer({ hostname, ip: "192.0.2.220", username: "ops" } as never);
    ids.push(dto.id);
    return { ok: true as const, dto };
  } catch (err) {
    return { ok: false as const, message: (err as Error).message };
  }
}

/**
 * Counts only what this suite can see itself creating. The cap compares against
 * the live table, so the licence is always set relative to the current count
 * rather than to an absolute number the shared test database may already exceed.
 */
async function serverCount() {
  return prisma.server.count({ where: { deletedAt: null } });
}

afterAll(async () => {
  if (ids.length) await prisma.server.deleteMany({ where: { id: { in: ids } } });
  await prisma.server.deleteMany({ where: { hostname: { startsWith: `${TAG}-` } } });
  await restoreLicense();
});

describe("createServer enforces the licence cap itself", () => {
  it("refuses one server past the licensed maximum", async () => {
    await setLicenseTier("pro"); // unlimited, so setup cannot be blocked
    const at = await serverCount();
    await license({ maxServers: at });

    const res = await tryCreate(`${TAG}-over.internal`);
    expect(res.ok).toBe(false);
    expect((res as { message: string }).message).toMatch(/Server limit reached/);
    expect(await prisma.server.count({ where: { hostname: `${TAG}-over.internal` } })).toBe(0);
  });

  it("accepts one server under the licensed maximum", async () => {
    await setLicenseTier("pro");
    const at = await serverCount();
    await license({ maxServers: at + 1 });

    const res = await tryCreate(`${TAG}-under.internal`);
    expect(res.ok).toBe(true);
  });

  it("is unlimited at maxServers -1", async () => {
    await setLicenseTier("pro");
    await license({ maxServers: -1 });
    expect((await tryCreate(`${TAG}-unlimited.internal`)).ok).toBe(true);
  });

  it("applies the Free tier cap when no licence is installed", async () => {
    await setLicenseTier("free");
    const at = await serverCount();
    // Whoever runs this suite, the free tier's own limit is what decides: assert
    // agreement with it rather than hardcoding 10 against a shared database.
    const { getLicenseStatus } = await import("../services/license.service.js");
    const status = await getLicenseStatus();
    expect(status.tier).toBe("free");
    const res = await tryCreate(`${TAG}-free.internal`);
    expect(res.ok).toBe(at < status.maxServers);
  });
});
