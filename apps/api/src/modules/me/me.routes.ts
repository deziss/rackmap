import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { requireSession } from "../../middleware/session.js";
import { buildPermissionMap } from "../../lib/permissions.js";
import { env } from "../../env.js";
import { prisma } from "../../db.js";
import { isMspEnabled } from "../../lib/tenant.js";
import { preferencesRoutes } from "./preferences.routes.js";
import { getAuditCtx, writeAudit } from "../../lib/audit.js";
import { isSupportedLocale, localeSchema } from "@inv/shared";

export const meRoutes = new Hono()
  .use(requireSession)
  .route("/preferences", preferencesRoutes)
  .get("/", async (c) => {
    const user = c.get("user");
    // T4-AUTH: the Security page's MFA reminder needs the stamped grace
    // deadline (auth-policy.service writes it at sign-in). One small read —
    // /me is cached client-side (5 min staleTime), so this is not hot.
    const [mfa, row] = await Promise.all([
      prisma.user
        .findUnique({ where: { id: user.id }, select: { mfaDeadlineAt: true } })
        .catch(() => null),
      // `locale` (T4-i18n) is read from the row rather than the session
      // projection, which may come from an API key or the cookie cache.
      prisma.user.findUnique({
        where: { id: user.id },
        select: { locale: true },
      }),
    ]);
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
      locale: row?.locale ?? null,
      can: buildPermissionMap(user.role),
      // filesEnabled is always present (false when off) so the web nav can read
      // it unconditionally; mspEnabled stays present-when-true for the
      // byte-identical flag-off /me body. backupEnabled (T5-FM-JOBS) mirrors
      // filesEnabled rather than mspEnabled: the jobs tab renders an honest
      // "not enabled" panel instead of a 404 loop, so the web reads it
      // unconditionally — and FILES_BACKUP_ENABLED only means anything under
      // FILES_ENABLED, exactly how the routes off-gate.
      features: {
        sshEnabled: env.SSH_ENABLED,
        filesEnabled: env.FILES_ENABLED,
        backupEnabled: env.FILES_ENABLED && env.FILES_BACKUP_ENABLED,
        ...(msp ? { mspEnabled: true } : {}),
      },
      mfaDeadlineAt: mfa?.mfaDeadlineAt?.toISOString() ?? null,
    });
  })
  /**
   * Set (or clear) the caller's UI language — the user's own setting, so no
   * permission beyond a session is required, same as /me/preferences. It
   * affects UI chrome only; the API never localises what it stores.
   *
   * `null` clears the stored preference so the UI falls back to the browser.
   * Only shipped primary tags are accepted (en/de/fr/hi); anything else is a
   * 400 rather than a silently-ignored write.
   */
  .patch("/locale", zValidator("json", localeSchema), async (c) => {
    const user = c.get("user");
    const { locale } = c.req.valid("json");
    // Belt and braces: the zod enum and this set are expected to agree, but a
    // locale added to the schema before its resource file ships must never be
    // persisted, or the UI would resolve it to the fallback while /me claims it.
    if (locale !== null && !isSupportedLocale(locale)) {
      return c.json({ error: { code: "VALIDATION", message: "Unsupported locale" } }, 400);
    }

    const before = await prisma.user.findUnique({
      where: { id: user.id },
      select: { locale: true },
    });
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { locale },
      select: { id: true, locale: true },
    });
    await writeAudit({
      ctx: getAuditCtx(c),
      category: "data",
      action: "user.update",
      entity: "User",
      entityId: user.id,
      before: { locale: before?.locale ?? null },
      after: { locale: updated.locale ?? null },
    });
    return c.json({ id: updated.id, locale: updated.locale });
  });
