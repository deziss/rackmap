// RackMap — AGPL-3.0-only (core/open-source). See LICENSE at the repository root.
//
// Contract of apps/api/src/lib/ee.ts, pinned as a test: the ENTERPRISE_ENABLED
// switch decides whether enterprise surfaces exist at all, and a checkout that
// has ee/ must end up with them actually mounted on the app. The other two
// branches of the loader (missing package -> degrade to free, and
// ENTERPRISE_REQUIRE=true -> refuse to boot) cannot be reached from inside this
// repository, which always ships ee/; they are exercised out-of-band by moving
// ee/ aside and booting the core — see docs/open-core.md, Appendix A.7.
import { describe, it, expect, afterEach } from "vitest";

import { env } from "../env.js";
import { loadEnterprise, __resetEnterpriseLoaderForTests } from "../lib/ee.js";

const original = { enabled: env.ENTERPRISE_ENABLED, require: env.ENTERPRISE_REQUIRE };

function setFlags(enabled: boolean) {
  (env as unknown as { ENTERPRISE_ENABLED: boolean }).ENTERPRISE_ENABLED = enabled;
  __resetEnterpriseLoaderForTests();
}

afterEach(() => {
  (env as unknown as { ENTERPRISE_ENABLED: boolean }).ENTERPRISE_ENABLED = original.enabled;
  __resetEnterpriseLoaderForTests();
});

describe("enterprise registration", () => {
  it("attaches nothing when ENTERPRISE_ENABLED is off", async () => {
    setFlags(false);
    expect(await loadEnterprise()).toBeNull();
  });

  it("resolves the package when it is present", async () => {
    setFlags(true);
    const ee = await loadEnterprise();
    expect(ee).not.toBeNull();
    expect(typeof ee!.registerEnterprise).toBe("function");
  });

  it("createApp() ends up answering on ee-owned routes, not free-tier 404s", async () => {
    // The regression this file exists for: registration moved out of the static
    // route table into the end of createApp(). If that step ever stops running,
    // these paths silently become Hono's default 404 — the same answer a free
    // install gives — and nothing else would notice.
    setFlags(true);
    const { createApp } = await import("../app.js");
    const app = await createApp();

    // Tenant console and auth-admin demand a session (401); SCIM demands a
    // bearer token (403); /sso/callback answers a 400 from its query validator.
    // Any of those answers proves the route was mounted: unregistered paths
    // get Hono's default 404, which is exactly what a free install answers.
    for (const path of [
      "/api/v1/tenants",
      "/api/v1/auth-admin/policy",
      "/scim/v2/Users",
      "/api/v1/public/sso/callback",
    ]) {
      const res = await app.request(path);
      expect(res.status, path).not.toBe(404);
    }
  });
});
