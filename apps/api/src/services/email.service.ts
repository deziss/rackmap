import nodemailer from "nodemailer";
import { env } from "../env.js";
import { prisma } from "../db.js";
import { isMspEnabled, parseBranding } from "../lib/tenant.js";
import type { TenantBranding } from "@inv/shared";

const transporter = nodemailer.createTransport({
  host: env.SMTP_HOST || "",
  port: env.SMTP_PORT,
  secure: env.SMTP_PORT === 465, // true for 465, false for other ports
  auth:
    env.SMTP_USER && env.SMTP_PASS
      ? {
          user: env.SMTP_USER,
          pass: env.SMTP_PASS,
        }
      : undefined,
  // nodemailer's defaults (2 min connect, 10 min socket) outlast the alert
  // dispatcher's claim lease, so a hung SMTP server could let a second replica
  // re-send the same alert. Keep a whole send well inside the lease.
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 15_000,
});

export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  /**
   * Binary attachments (T2-5 scheduled reports: the CSV/PDF artifacts).
   * `content` is the file's bytes; nodemailer Base64-encodes it. Nothing here
   * inspects or logs the content — a report body is fleet data, and the mail
   * layer is not allowed to become a second copy of it.
   */
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
  /**
   * T4-MSP: white-labelled send. With MSP on, mail carrying a tenant's event
   * goes out under that tenant's From display name and carries its footer
   * line. Flag-off, or a tenant without a brand pack, behaves exactly as
   * before: SMTP_FROM and no footer.
   */
  tenantId?: number | null;
}

/** SMTP is not configured at all: retrying will not help. */
export class EmailNotConfiguredError extends Error {
  constructor() {
    super("SMTP_HOST is not configured");
    this.name = "EmailNotConfiguredError";
  }
}

export function isEmailConfigured(): boolean {
  return !!env.SMTP_HOST;
}

/** Escape text for interpolation into an HTML email body. */
export function escapeEmailHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Tenant brand pack for outgoing mail, cached briefly: alert bursts must not
// turn every email into a tenant SELECT. 60 s is short enough that a branding
// edit shows up within a minute of delivery.
const BRAND_TTL_MS = 60_000;
const brandCache = new Map<number, { at: number; branding: TenantBranding }>();

async function brandingForTenant(tenantId: number | null | undefined): Promise<TenantBranding | null> {
  if (tenantId == null || !(await isMspEnabled())) return null;
  const hit = brandCache.get(tenantId);
  if (hit && Date.now() - hit.at < BRAND_TTL_MS) return hit.branding;
  const row = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { brandingJson: true } });
  const branding = row ? parseBranding(row.brandingJson) : {};
  brandCache.set(tenantId, { at: Date.now(), branding });
  return branding;
}

/** Test hook: forget cached tenant branding. */
export function resetEmailBrandCacheForTests(): void {
  brandCache.clear();
}

/**
 * T4-MSP: brand fields for formatter ctx of one tenant. Returns {} when MSP
 * is off or the tenant brands nothing — the formatter then behaves byte-for-byte
 * as before. Exported so the dispatcher AND synchronous test sends share it.
 */
export async function emailBrandCtx(tenantId: number | null | undefined): Promise<{ tenantId?: number; emailLabel?: string }> {
  const b = await brandingForTenant(tenantId);
  if (!tenantId || !b) return {};
  const label = b.emailFromName ?? b.displayName;
  return { tenantId, ...(label ? { emailLabel: label } : {}) };
}

async function toMail(options: SendEmailOptions) {
  const branding = await brandingForTenant(options.tenantId);
  // The SMTP mailbox (SMTP_FROM) stays the envelope sender: relaying as another
  // address is the operator's SMTP server's decision, not RackMap's. MSP only
  // replaces the display name, which is what a recipient actually reads.
  const from = branding?.emailFromName
    ? `"${branding.emailFromName.replace(/["\\\r\n]/g, "")}" <${env.SMTP_FROM}>`
    : env.SMTP_FROM;
  let html = options.html;
  let text = options.text || options.html.replace(/<[^>]+>/g, ""); // simple text fallback
  if (branding?.emailFooter) {
    const safe = escapeEmailHtml(branding.emailFooter);
    html += `<hr/><p style="color:#888;font-size:12px">${safe.replace(/\n/g, "<br/>")}</p>`;
    text += `\n\n-- \n${branding.emailFooter}`;
  }
  return {
    from,
    to: Array.isArray(options.to) ? options.to.join(", ") : options.to,
    subject: options.subject,
    html,
    text,
    ...(options.attachments?.length ? { attachments: options.attachments } : {}),
  };
}

/**
 * Send or throw. The alert dispatcher uses this so an SMTP failure becomes a
 * retry and a delivery-log entry instead of a line in the console.
 */
export async function sendEmailOrThrow(options: SendEmailOptions): Promise<void> {
  if (!env.SMTP_HOST) throw new EmailNotConfiguredError();
  await transporter.sendMail(await toMail(options));
}

/** Best-effort send: logs and swallows failures (preference emails, welcome mail). */
export async function sendEmail(options: SendEmailOptions): Promise<void> {
  if (!env.SMTP_HOST) {
    console.warn("[email] SMTP_HOST not configured, skipping email dispatch");
    return;
  }

  try {
    await transporter.sendMail(await toMail(options));
    console.log(`[email] Successfully sent to ${Array.isArray(options.to) ? options.to.length : 1} recipient(s)`);
  } catch (error) {
    console.error("[email] Failed to send email:", (error as Error).message);
  }
}
