import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The email leg of a report run, against a stubbed transport (T2-5).
 *
 * `sendEmailOrThrow` is replaced (not nodemailer itself) so this proves the
 * RUN↔transport contract the way an operator experiences it:
 *  - a successful send records deliveryStatus "sent" and the addressed
 *    recipients land on the run row (the evidence trail);
 *  - the ATTACHMENTS are byte-identical to the stored artifacts — "attach or
 *    link" is not hand-waved, the file mailed is the file downloadable;
 *  - the email BODY carries provenance only, never table rows, so a forwarded
 *    notification leaks nothing the attachment did not already share;
 *  - an SMTP transport error is stored SANITISED: nodemailer embeds the
 *    configured host (and sometimes the login) in its messages, and a report
 *    run row is readable by anyone with report.read.
 *
 * The no-SMTP path (EmailNotConfiguredError → "failed" + clear reason) is
 * covered through the real service in reports-routes.test.ts.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-delivery-test-"));
process.env.REPORT_DIR = dir;

const mocks = vi.hoisted(() => ({ send: vi.fn(), configured: { v: true } }));
vi.mock("../services/email.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/email.service.js")>();
  return {
    ...actual,
    isEmailConfigured: () => mocks.configured.v,
    sendEmailOrThrow: (opts: Parameters<typeof actual.sendEmailOrThrow>[0]) => mocks.send(opts),
  };
});

const { prisma } = await import("../db.js");
const { reportsDir, resetReportsDirCache } = await import("../services/reports/store.js");
const { executeReport, deliveryMessageOf } = await import("../services/reports/run.js");

const P = "rd";
const ctx = { actorId: null, actorEmail: "test@local", ip: null };

beforeAll(() => {
  resetReportsDirCache();
});

afterEach(() => {
  mocks.send.mockReset();
  mocks.configured.v = true;
});

afterAll(async () => {
  await prisma.reportArtifact.deleteMany({ where: { run: { definitionName: { startsWith: `${P}-` } } } });
  await prisma.reportRun.deleteMany({ where: { definitionName: { startsWith: `${P}-` } } });
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a successful delivery", () => {
  it("attaches the stored artifacts byte-for-byte and never rows in the body", async () => {
    mocks.send.mockResolvedValue(undefined);
    const outcome = await executeReport(
      { id: null, name: `${P}-sent`, kind: "access_review", recipients: ["audit@example.com"], formats: ["csv", "pdf"], scope: {} },
      "schedule",
      ctx,
    );
    expect(outcome.status).toBe("success");
    expect(outcome.delivery).toBe("sent");
    expect(mocks.send).toHaveBeenCalledTimes(1);

    const mail = mocks.send.mock.calls[0]![0] as {
      to: string[];
      subject: string;
      html: string;
      text: string;
      attachments?: { filename: string; content: Buffer; contentType?: string }[];
    };
    expect(mail.to).toEqual(["audit@example.com"]);
    expect(mail.subject).toContain("RackMap");

    // Attachments == the artifact rows == the bytes on disk, byte for byte.
    expect(mail.attachments?.map((a) => a.filename).sort()).toEqual(outcome.artifacts.map((a) => a.fileName).sort());
    const run = await prisma.reportRun.findUniqueOrThrow({ where: { id: outcome.runId }, include: { artifacts: true } });
    for (const a of run.artifacts) {
      const onDisk = fs.readFileSync(path.join(reportsDir(), `r${run.id}`, a.fileName));
      const mailed = mail.attachments!.find((m) => m.filename === a.fileName)!.content;
      expect(mailed.equals(onDisk)).toBe(true);
    }

    // Provenance-only body: the run's metadata is fine, actual DATA is not.
    // Seed one grant first so "no data in the body" cannot be vacuous.
    const server = await prisma.server.create({ data: { hostname: `${P}-body.internal`, ip: "10.88.0.1", username: "u", lastStatus: "up" } });
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@inventory.local" }, select: { id: true } });
    await prisma.accessGrant.create({
      data: { serverId: server.id, kind: "ssh_key", username: "root", expiresAt: new Date(Date.now() + 86_400_000), status: "active", createdById: admin.id },
    });
    mocks.send.mockResolvedValue(undefined);
    const second = await executeReport(
      { id: null, name: `${P}-body`, kind: "access_review", recipients: ["audit@example.com"], formats: ["csv"], scope: {} },
      "manual",
      ctx,
    );
    const last = mocks.send.mock.calls[mocks.send.mock.calls.length - 1]![0] as { html: string; text: string; attachments: { content: Buffer }[] };
    const mail2 = last;
    // The fixture hostname is in the CSV attachment...
    const att = last.attachments[0]!.content.toString();
    expect(att).toContain(`${P}-body.internal`);
    // ...and by design NOT in the body text.
    expect(mail2.html).not.toContain(`${P}-body.internal`);
    expect(mail2.text).not.toContain(`${P}-body.internal`);
    expect(second.delivery).toBe("sent");

    await prisma.server.delete({ where: { id: server.id } });
  });

  it("a transport rejection becomes a failed delivery, SANITISED, without failing the run", async () => {
    // nodemailer's real error text embeds the transport description, i.e. the
    // configured host and often the login user. None of that may be stored.
    mocks.send.mockRejectedValue(new Error("ESMTP: Bad credentials connected to smtp.geheim.de:587 user=ops@geheim.de (login)"));
    const outcome = await executeReport(
      { id: null, name: `${P}-smtpfail`, kind: "ssl_expiry", recipients: ["ciso@example.com"], formats: ["csv"], scope: {} },
      "schedule",
      ctx,
    );
    expect(outcome.status).toBe("success"); // the REPORT is fine
    expect(outcome.delivery).toBe("failed"); // the MAIL is not
    expect(outcome.deliveryError).toBeTruthy();
    expect(outcome.deliveryError).not.toContain("geheim.de");
    expect(outcome.deliveryError).not.toContain("ops@");
    expect(outcome.deliveryError).not.toMatch(/credential/i); // the raw phrase, with host context, gone

    const row = await prisma.reportRun.findUniqueOrThrow({ where: { id: outcome.runId } });
    expect(row.deliveryStatus).toBe("failed");
    expect(row.recipientsSnapshot).toEqual(["ciso@example.com"]); // WHO was addressed stays recorded
  });
});

describe("deliveryMessageOf sanitiser", () => {
  it("keeps the SMTP verdict and drops host/user material", () => {
    expect(deliveryMessageOf(new Error("MailboxUnavailable: 550 5.1.1 user@corp.example unknown"))).toMatch(/550 5.1.1/);
    expect(deliveryMessageOf(new Error("MailboxUnavailable: 550 5.1.1 user@corp.example unknown"))).not.toContain("corp.example");
    expect(deliveryMessageOf(new Error("ESMTP: Greeting never received"))).toMatch(/ESMTP/);
    // Junk input: only letters/spaces survive the name capture, so even when a
    // word is echoed there is no host/user/credential shape in it. Never empty.
    expect(deliveryMessageOf("boom")).toMatch(/^SMTP delivery failed/);
    expect(deliveryMessageOf(new Error("connect ECONNREFUSED 10.0.0.9:587"))).not.toContain("10.0.0.9");
  });
});
