import { Hono } from "hono";
import { requireSession } from "../../middleware/session.js";
import { buildPermissionMap } from "../../lib/permissions.js";
import { env } from "../../env.js";
import { isMspEnabled } from "../../lib/tenant.js";
import { preferencesRoutes } from "./preferences.routes.js";

export const meRoutes = new Hono()
  .use(requireSession)
  .route("/preferences", preferencesRoutes)
  .get("/", async (c) => {
    const user = c.get("user");
    // `mspEnabled` appears ONLY when MSP is on: the flag-off response body
    // stays byte-identical to the pre-tenancy /me (msp-flag-off suite checks
    // this), and the web sidebar uses it to decide whether to even try the
    // tenant console/switcher queries.
    const msp = await isMspEnabled();
    return c.json({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      can: buildPermissionMap(user.role),
      features: { sshEnabled: env.SSH_ENABLED, ...(msp ? { mspEnabled: true } : {}) },
    });
  });
