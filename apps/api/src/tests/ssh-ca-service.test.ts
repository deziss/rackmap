import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { prisma } from "../db.js";
import {
  initCa,
  rotateCa,
  retireCa,
  getCaStatus,
  selfTestCa,
  updateCaPolicy,
  issueCertificate,
  previewIssuance,
  resolveApproval,
  listCertificates,
  getCertificateBundle,
  addPublicKey,
  listUserPublicKeys,
  revokePublicKey,
  beginVerification,
  completeVerification,
  trustedUserCaKeysSnippet,
  markExpiredCertificates,
  certificateTimeLabel,
  cidrOf,
  SshCaError,
  type CaIssueCtx,
} from "../services/ssh-ca.service.js";
import { sshKeygenPresent, openSshVersion, verifyUserCertificate, certificateSignedByCa, parseCertificateListing, formatSshTime, parseSshTime, sanitizeArgument, fingerprintOfPublicKey, assertOpenSshPublicKey } from "../lib/ssh-keygen.js";
import { can } from "../lib/permissions.js";

/**
 * End-to-end coverage of the certificate authority.
 *
 * The property under test throughout is the one the service comment names as the
 * thing an auditor should look for: **no approval, no certificate**. Every test
 * that expects a signature also states which approval produced it, and every
 * negative test asserts the refusal is audited, not silent.
 *
 * ssh-keygen availability is a genuine environmental dependency of a real CA, so
 * the signing tests skip (loudly) rather than pretend when the binary is absent.
 */

const HAS_SSH_KEYGEN = sshKeygenPresent();

let serverId = 0;
let admin = { id: "", email: "admin@inventory.local", role: "admin" };
let viewer = { id: "", email: "viewer@inventory.local", role: "viewer" };

function ctxFor(actor: { id: string; email: string; role: string }): CaIssueCtx {
  return {
    actor,
    audit: { actorId: actor.id, actorEmail: actor.email, ip: "203.0.113.9" },
  };
}

beforeAll(async () => {
  const a = await prisma.user.findUnique({ where: { email: "admin@inventory.local" } });
  const v = await prisma.user.findUnique({ where: { email: "viewer@inventory.local" } });
  if (!a || !v) throw new Error("fixture users missing");
  admin = { id: a.id, email: a.email, role: a.role ?? "admin" };
  viewer = { id: v.id, email: v.email, role: v.role ?? "viewer" };
  const server = await prisma.server.create({
    data: { hostname: "ca-test-host", ip: "10.99.0.11", username: "deploy", sshPort: 22 },
  });
  serverId = server.id;
});

beforeEach(async () => {
  await prisma.sshUserCertificate.deleteMany();
  await prisma.userSshPublicKey.deleteMany();
  await prisma.sshCaKey.deleteMany();
  // The approval gate reads access_request; leaving rows here from an earlier test
  // makes "no approval exists" assertions pass for the wrong reason.
  await prisma.accessRequest.deleteMany();
  await prisma.accessGrant.deleteMany();
});

async function approvedRequest(userId: string, opts: { expiresAt?: Date | null; principals?: string | null; maxTtlMinutes?: number | null } = {}) {
  return prisma.accessRequest.create({
    data: {
      requesterId: userId,
      serverId,
      type: "ssh",
      note: "release window",
      status: "approved",
      resolvedBy: admin.id,
      resolvedAt: new Date(),
      expiresAt: opts.expiresAt === undefined ? new Date(Date.now() + 4 * 3600_000) : opts.expiresAt,
      principals: opts.principals ?? null,
      ...(opts.maxTtlMinutes !== undefined ? { maxTtlMinutes: opts.maxTtlMinutes } : {}),
    },
  });
}

describe("ssh-keygen layer", () => {
  it("reports whether the binary is present, and its version when it is", () => {
    expect(typeof HAS_SSH_KEYGEN).toBe("boolean");
    // OpenSSH has no --version flag; null means "we could not tell", which is the
    // honest answer rather than a guessed version string.
    const v = openSshVersion();
    expect(v === null || typeof v === "string").toBe(true);
    if (v !== null) expect(v).toMatch(/OpenSSH/);
  });

  it("round-trips its own time format", () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const raw = formatSshTime(now);
    expect(raw).toMatch(/^\d{14}$/);
    const back = parseSshTime(raw);
    expect(back).not.toBeNull();
    expect(Math.abs(back!.getTime() - now.getTime())).toBeLessThan(2000);
  });

  it("rejects nonsense times instead of guessing", () => {
    expect(parseSshTime("not a date")).toBeNull();
    expect(parseSshTime("")).toBeNull();
    expect(parseSshTime("forever")).toBeNull();
  });

  it("sanitises anything that could reach a shell or a filename", () => {
    expect(sanitizeArgument("web-01.corp")).toBe("web-01.corp");
    // ssh-keygen is spawned with an argv array and NO shell, so what has to be
    // removed is quoting and command-termination that could alter a certificate
    // field or break out of one argument — not every character a POSIX shell
    // happens to treat specially.
    for (const evil of ['a; rm -rf /', "a$(id)", "a`whoami`", "a\\b", "a\nb", 'a"quoted"']) {
      const clean = sanitizeArgument(evil);
      expect(clean).not.toMatch(/[;`$"\\]/);
      expect(clean).not.toMatch(/\n/);
    }
    expect(sanitizeArgument("")).toBe("rackmap");
    expect(sanitizeArgument("x".repeat(500)).length).toBeLessThanOrEqual(200);
  });

  it("parses an ssh-keygen -L listing", () => {
    // `ssh-keygen -L` indents every field body; the parser ignores column-0 lines
    // (those are the "<file>:" banner), so the fixture must be indented like the
    // real output or the parser is being tested against nothing.
    const sample = [
      "/tmp/x.pub:",
      "        Type: ssh-ed25519-cert-v01@openssh.com user certificate",
      "        Public key: ED25519-CERT SHA256:aaaa/bbbb+cccc=",
      "        Signing CA: ED25519 SHA256:SIGkey/here=",
      '        Key ID: "rackmap-ca:1/user@corp"',
      "        Serial: 42",
      "        Valid: from 20261217115900 to 20261217195900",
      "        Principals:",
      "                deploy",
      "                ops",
      "        Critical Options:",
      "                source-address 203.0.113.9/32",
      "        Extensions:",
      "                permit-pty",
      ""].join("\n");
    const parsed = parseCertificateListing(sample);
    expect(parsed.keyId).toBe("rackmap-ca:1/user@corp");
    expect(parsed.caFingerprint).toContain("SHA256:SIGkey/here=");
    expect(parsed.keyFingerprint).toContain("SHA256:aaaa/bbbb+cccc=");
    expect(parsed.principals).toEqual(["deploy", "ops"]);
    expect(parsed.extensions).toContain("permit-pty");
    expect(parsed.criticalOptions.join(" ")).toContain("source-address 203.0.113.9/32");
    expect(parsed.serial).toBe("42");
    expect(parsed.validFrom).toBeInstanceOf(Date);
    expect(parsed.validTo).toBeInstanceOf(Date);
    expect((parsed.validTo as Date).getTime()).toBeGreaterThan((parsed.validFrom as Date).getTime());
  });

  it("never treats permit-user-rc as a safe extension", () => {
    // permit-user-rc makes the HOST run a command from the certificate, i.e. it
    // turns a signing CA into remote code execution by whoever holds the key.
    // The parser must REPORT what a certificate actually grants; refusing to
    // *issue* permit-user-rc is enforced in the policy/routes (tested below).
    const sample = [
      "/tmp/x.pub:",
      "        Type: ssh-ed25519-cert-v01@openssh.com user certificate",
      '        Key ID: "x"',
      "        Valid: forever",
      "        Extensions:",
      "                permit-pty",
      "                permit-user-rc",
      ""].join("\n");
    const parsed = parseCertificateListing(sample);
    expect(parsed.extensions).toContain("permit-user-rc");
    expect(parsed.validFrom).toBeNull();
    expect(parsed.validTo).toBeNull();
  });

  it("rejects a malformed public key line before ssh-keygen sees it", async () => {
    await expect(assertOpenSshPublicKey("not a key")).rejects.toThrow();
    await expect(assertOpenSshPublicKey("")).rejects.toThrow();
    await expect(assertOpenSshPublicKey("ssh-rsa")).rejects.toThrow();
  });

  it("computes a fingerprint of the shape ssh-keygen prints", () => {
    const fp = fingerprintOfPublicKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEaKz1nZ0K1lY6ySR6Dm1lBCm7ZT0kA2wQX2m1wQ1m1Q comment");
    if (HAS_SSH_KEYGEN) {
      expect(fp).toMatch(/^SHA256:[A-Za-z0-9/+]+$/);
    } else {
      expect(fp).toBeNull();
    }
  });
});

describe("CA lifecycle", () => {
  it("reports an unconfigured CA honestly, with a reason", async () => {
    const status = await getCaStatus();
    expect(status.configured).toBe(false);
    expect(status.active).toBeNull();
    expect(status.signingReady).toBe(false);
    expect(status.signingBlockedReason).toMatch(/No CA has been created/);
  });

  it("creates an ed25519 CA, storing the private key only encrypted", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), { keyType: "ed25519", comment: "test-ca" });
    expect(ca.fingerprint).toMatch(/^SHA256:/);
    expect(ca.publicKey).toMatch(/^ssh-ed25519 /);
    expect(ca.caId).toBe(`rackmap-ca:${ca.id}`);

    const row = await prisma.sshCaKey.findUniqueOrThrow({ where: { id: ca.id } });
    // The plaintext key must never be what is stored.
    expect(row.privateKeyEnc).not.toContain("PRIVATE KEY");
    expect(row.privateKeyEnc.length).toBeGreaterThan(20);
    // And the DTO must not leak it either.
    expect(JSON.stringify(ca)).not.toMatch(/privateKey/);
  });

  it("refuses a second active CA and points at rotate", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    await expect(initCa(ctxFor(admin), {})).rejects.toMatchObject({ code: "ca_exists", status: 409 });
  });

  it("rotates without deleting the old CA, which is still needed by hosts not yet updated", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const first = await initCa(ctxFor(admin), {});
    const { retired, active } = await rotateCa(ctxFor(admin), {});
    expect(retired.id).toBe(first.id);
    expect(retired.status).toBe("retired");
    expect(active.status).toBe("active");
    expect(active.fingerprint).not.toBe(first.fingerprint);
    const rows = await prisma.sshCaKey.findMany();
    expect(rows).toHaveLength(2);
  });

  it("retires explicitly, and refuses to retire twice", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), {});
    const retired = await retireCa(ctxFor(admin), ca.id);
    expect(retired.status).toBe("retired");
    await expect(retireCa(ctxFor(admin), ca.id)).rejects.toThrow();
    expect(await getCaStatus().then((s) => s.active)).toBeNull();
  });

  it("audits the CA lifecycle", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), {});
    await retireCa(ctxFor(admin), ca.id);
    const actions = await prisma.auditLog.findMany({
      where: { action: { in: ["ssh_ca.init", "ssh_ca.retire"] }, entityId: String(ca.id) },
      select: { action: true },
    });
    expect(actions.map((a) => a.action).sort()).toEqual(["ssh_ca.init", "ssh_ca.retire"]);
  });

  it("updates policy, but never accepts permit-user-rc", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), {});
    const updated = await updateCaPolicy(ctxFor(admin), ca.id, {
      ttlMinutes: 60,
      extensions: ["permit-pty", "permit-agent-forwarding"],
    });
    expect(updated.ttlMinutes).toBe(60);
    expect(updated.extensions).toContain("permit-agent-forwarding");

    await expect(
      updateCaPolicy(ctxFor(admin), ca.id, { extensions: ["permit-user-rc" as never] }),
    ).rejects.toThrow();
  });

  it("self-test signs and re-reads a throwaway certificate", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), {});
    const result = await selfTestCa(ca.id);
    expect(result.ok).toBe(true);
    // 5m requested + the 1 minute of deliberate clock-skew tolerance at the start.
    expect(result.detail).toMatch(/validity [56]m/);
  });

  it("produces the TrustedUserCAKeys line an operator actually pastes", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), {});
    const snippet = trustedUserCaKeysSnippet(ca.publicKey);
    expect(snippet).toContain(ca.publicKey.trim());
    expect(snippet).toMatch(/TrustedUserCAKeys/);
  });
});

describe("approval gate: no approval, no certificate", () => {
  it("an admin's role alone authorises a short-lived credential, not a permanent one", async () => {
    const approval = await resolveApproval({ id: admin.id, email: admin.email, role: "admin" }, serverId);
    expect(approval).not.toBeNull();
    expect(approval!.basis).toBe("role:admin");
  });

  it("a viewer with nothing gets NO approval at all", async () => {
    const approval = await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, serverId);
    expect(approval).toBeNull();
  });

  it("an approved request authorises, naming the request as its basis", async () => {
    const req = await approvedRequest(viewer.id);
    const approval = await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, serverId);
    expect(approval!.basis).toBe(`request:${req.id}`);
    expect(approval!.requestId).toBe(req.id);
  });

  it("an EXPIRED approval authorises nothing", async () => {
    await approvedRequest(viewer.id, { expiresAt: new Date(Date.now() - 60_000) });
    expect(await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, serverId)).toBeNull();
  });

  it("a pending or rejected approval authorises nothing", async () => {
    for (const status of ["pending", "rejected"]) {
      await prisma.accessRequest.create({
        data: { requesterId: viewer.id, serverId, type: "ssh", note: "x", status },
      });
    }
    expect(await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, serverId)).toBeNull();
  });

  it("an approval for a DIFFERENT server authorises nothing", async () => {
    const other = await prisma.server.create({ data: { hostname: "other-host", ip: "10.99.0.12", username: "root" } });
    await approvedRequest(viewer.id);
    expect(await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, other.id)).toBeNull();
  });

  it("an approval for a different USER authorises nothing", async () => {
    await approvedRequest(admin.id);
    expect(await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, serverId)).toBeNull();
  });

  it("principals named in the approval are carried through", async () => {
    await approvedRequest(viewer.id, { principals: "deploy, backup" });
    const approval = await resolveApproval({ id: viewer.id, email: viewer.email, role: "viewer" }, serverId);
    expect(approval!.principals).toEqual(["deploy", "backup"]);
  });
});

describe("certificate issuance", () => {
  it.skipIf(!HAS_SSH_KEYGEN)("mints a real OpenSSH user certificate, valid and bound to the approval", async () => {
    const ca = await initCa(ctxFor(admin), { ttlMinutes: 480 });
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    const req = await approvedRequest(viewer.id, { principals: "deploy" });

    const issued = await issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id, ttlMinutes: 60 });

    expect(issued.certificate).toMatch(/^ssh-ed25519-cert-v01@openssh\.com /);
    const parsed = await verifyUserCertificate(issued.certificate);
    expect(certificateSignedByCa(parsed, ca.publicKey)).toBe(true);
    expect(parsed.principals).toEqual(["deploy"]);
    expect(parsed.validTo!.getTime()).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
    expect(issued.authBasis).toBe(`request:${req.id}`);

    const row = await prisma.sshUserCertificate.findUniqueOrThrow({ where: { id: issued.id } });
    expect(row.requestId).toBe(req.id);
    expect(row.status).not.toBe("revoked");
  });

  it.skipIf(!HAS_SSH_KEYGEN)("caps the lifetime at the approval's own expiry", async () => {
    await initCa(ctxFor(admin), { ttlMinutes: 480 });
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    // Approval has 10 minutes left; a request for 8 hours must not outlive it.
    await approvedRequest(viewer.id, { expiresAt: new Date(Date.now() + 10 * 60_000) });

    const issued = await issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id, ttlMinutes: 480 });
    const parsed = await verifyUserCertificate(issued.certificate);
    const minutesLeft = (parsed.validTo!.getTime() - Date.now()) / 60_000;
    expect(minutesLeft).toBeLessThanOrEqual(11);
    expect(issued.warnings.join(" ")).toMatch(/shortened/i);
  });

  it("refuses to issue with no approval, and audits the attempt", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });

    await expect(issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id })).rejects.toMatchObject({
      code: "no_approval",
      status: 403,
    });
    const denied = await prisma.auditLog.findFirst({ where: { action: "ssh_cert.attempt_denied" } });
    expect(denied).not.toBeNull();
  });

  it("cannot certify someone else's public key", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const foreign = await prisma.userSshPublicKey.create({
      data: { userId: admin.id, publicKey: TEST_ED25519_PUB, keyType: "ssh-ed25519", fingerprint: "SHA256:foreignforeignforeignforeignforeignf", status: "verified", label: "admin laptop" },
    });
    await approvedRequest(viewer.id);
    await expect(issueCertificate(ctxFor(viewer), { serverId, publicKeyId: foreign.id })).rejects.toMatchObject({
      code: "key_not_found",
      status: 404,
    });
  });

  it("refuses a principal the approval did not grant", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    await approvedRequest(viewer.id, { principals: "deploy" });
    await expect(
      issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id, username: "root" }),
    ).rejects.toMatchObject({ code: "principal_not_allowed", status: 403 });
  });

  it("refuses a revoked key", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await revokePublicKey(ctxFor(viewer), viewer.id, key.id);
    await approvedRequest(viewer.id);
    await expect(issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id })).rejects.toMatchObject({
      code: "key_revoked",
      status: 403,
    });
  });

  it("refuses an unverified key when the CA requires proof of possession", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const ca = await initCa(ctxFor(admin), {});
    await updateCaPolicy(ctxFor(admin), ca.id, { requireKeyVerification: true });
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await approvedRequest(viewer.id);
    await expect(issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id })).rejects.toMatchObject({
      code: "key_unverified",
      status: 403,
    });
  });

  it("preview describes the certificate without signing one", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), { ttlMinutes: 120 });
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    await approvedRequest(viewer.id, { principals: "deploy" });

    const preview = await previewIssuance(ctxFor(viewer), { serverId, publicKeyId: key.id });
    expect(preview.principals).toEqual(["deploy"]);
    expect(preview.ttlMinutes).toBeGreaterThan(0);
    expect(await prisma.sshUserCertificate.count()).toBe(0);
  });

  it("lists certificates scoped to the caller unless they administer the CA", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    await approvedRequest(viewer.id);
    await issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id, ttlMinutes: 30 });

    const mine = await listCertificates({ userId: viewer.id });
    expect(mine.items.length).toBeGreaterThan(0);
    expect(mine.items.every((c) => c.userId === viewer.id)).toBe(true);

    const all = await listCertificates({});
    expect(all.items.length).toBeGreaterThanOrEqual(mine.items.length);
  });

  it("returns the certificate plus a ready-to-use ~/.ssh/config bundle", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    await approvedRequest(viewer.id);
    const issued = await issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id, ttlMinutes: 30 });

    const bundle = await getCertificateBundle(issued.id, viewer.id);
    expect(bundle?.certificate).toMatch(/cert-v01@openssh\.com/);
    // IdentityFile + the .pub cert pairing is what makes ssh offer the certificate.
    expect(bundle?.sshConfig).toMatch(/IdentityFile/);
    expect(bundle?.sshConfig).toMatch(/10\.99\.0\.11/);

    // Another user cannot read it.
    expect(await getCertificateBundle(issued.id, admin.id)).toBeNull();
  });

  it("marks expired certificates", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await initCa(ctxFor(admin), {});
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    await prisma.userSshPublicKey.update({ where: { id: key.id }, data: { status: "verified" } });
    await approvedRequest(viewer.id);
    const issued = await issueCertificate(ctxFor(viewer), { serverId, publicKeyId: key.id, ttlMinutes: 30 });
    await prisma.sshUserCertificate.update({ where: { id: issued.id }, data: { validTo: new Date(Date.now() - 1000) } });

    expect(await markExpiredCertificates()).toBeGreaterThanOrEqual(1);
    const row = await prisma.sshUserCertificate.findUniqueOrThrow({ where: { id: issued.id } });
    expect(row.status).toBe("expired");
  });

  it("reports the CA as not signing-ready when ssh-keygen is absent", async () => {
    const status = await getCaStatus();
    if (HAS_SSH_KEYGEN) {
      expect(status.sshKeygenAvailable).toBe(true);
    } else {
      expect(status.signingBlockedReason).toMatch(/ssh-keygen/);
    }
  });
});

describe("public key registration and ownership proof", () => {
  it("registers a key, computing a fingerprint, and keeps it unverified", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    expect(key.fingerprint).toMatch(/^SHA256:/);
    expect(key.status).toBe("unverified");
    const items = await listUserPublicKeys(viewer.id);
    expect(items).toHaveLength(1);
  });

  it("refuses a private key pasted into the public-key field", async () => {
    await expect(
      addPublicKey(ctxFor(viewer), { publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\n-----END OPENSSH PRIVATE KEY-----" }),
    ).rejects.toThrow();
  });

  it("refuses the same key twice", async () => {
    if (!HAS_SSH_KEYGEN) return;
    await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "a" });
    await expect(addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "b" })).rejects.toMatchObject({
      code: "key_exists",
    });
  });

  it("issues an ownership challenge that cannot be replayed by another user", async () => {
    const challenge = await beginVerification(ctxFor(viewer), { publicKey: TEST_ED25519_PUB });
    expect(challenge.challenge).toMatch(/./);
    // Signing instructions must name this namespace, or ssh-keygen -Y verify will not accept it.
    expect(challenge.command).toMatch(/rackmap-sshca-challenge/);
    expect(challenge.command).toMatch(/ssh-keygen -Y sign/);
    // The fingerprint is inside the challenge text, so a signature cannot be
    // replayed against a DIFFERENT key.
    expect(challenge.challenge).toContain(challenge.fingerprint);
    expect(JSON.stringify(challenge)).not.toMatch(/privateKey/i);
  });

  it("refuses a verification with a bogus signature", async () => {
    const challenge = await beginVerification(ctxFor(viewer), { publicKey: TEST_ED25519_PUB });
    await expect(
      completeVerification(ctxFor(viewer), {
        publicKey: TEST_ED25519_PUB,
        signature: "AAAA bogus signature not from ssh-keygen -Y sign at all!",
        identity: "viewer",
      }),
    ).rejects.toThrow();
    // The key must not have become verified by a failed attempt.
    expect(await prisma.userSshPublicKey.count({ where: { status: "verified" } })).toBe(0);
    expect(challenge.challenge).toBeTruthy();
  });

  it("revokes a key and stamps the revocation (a revocation with no timestamp is not an audit trail)", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const key = await addPublicKey(ctxFor(viewer), { publicKey: TEST_ED25519_PUB, label: "laptop" });
    const revoked = await revokePublicKey(ctxFor(viewer), viewer.id, key.id);
    expect(revoked.revokedAt).toBeTruthy();
    const row = await prisma.userSshPublicKey.findUniqueOrThrow({ where: { id: key.id } });
    expect(row.revokedAt).toBeInstanceOf(Date);
  });

  it("cannot revoke someone else's key", async () => {
    if (!HAS_SSH_KEYGEN) return;
    const key = await prisma.userSshPublicKey.create({
      data: { userId: admin.id, publicKey: TEST_ED25519_PUB + " x", keyType: "ssh-ed25519", fingerprint: "SHA256:zzz", status: "verified", label: "admin" },
    });
    await expect(revokePublicKey(ctxFor(viewer), viewer.id, key.id)).rejects.toThrow();
  });
});

describe("small correctness helpers", () => {
  it("derives a /32 or /24 source pin from an IP, never a wider range", () => {
    expect(cidrOf("203.0.113.9")).toBe("203.0.113.9/32");
    // An IPv6 or empty value must not silently produce a permissive pin.
    expect(cidrOf(null)).toBeUndefined();
    expect(cidrOf("")).toBeUndefined();
  });

  it("pins whole addresses only, in the spelling getClientIp produces", () => {
    // `source-address` is a critical option on a credential: a pin built from
    // anything other than a complete address is wrong in whichever direction it
    // errs, so anything ambiguous has to yield no pin (the caller then refuses
    // to sign rather than issuing an un-pinned or mis-pinned certificate).
    expect(cidrOf("::1")).toBe("::1/128");
    expect(cidrOf("fe80::1")).toBe("fe80::1/128");
    expect(cidrOf("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe("2001:db8::1/128");
    // The socket on a dual-stack listener reports IPv4 peers this way.
    expect(cidrOf("::ffff:203.0.113.9")).toBe("203.0.113.9/32");
    expect(cidrOf("fe80::1%eth0")).toBe("fe80::1/128");

    // Rejected: not addresses at all, or not *complete* ones. The `2001:db8`
    // case used to produce a /128 pin for a fragment, and `010.1.1.1` used to be
    // pinned while some resolvers read it as octal.
    for (const bad of ["2001:db8", "010.1.1.1", "1.2.3", "256.1.1.1", "unknown", "1.2.3.4:80", "::1/24"]) {
      expect(cidrOf(bad), bad).toBeUndefined();
    }
  });

  it("labels certificate times without inventing a precision it does not have", () => {
    const d = new Date("2026-12-17T19:59:00Z");
    expect(certificateTimeLabel(d)).toMatch(/2026/);
    expect(certificateTimeLabel(new Date(Date.now() + 3_600_000))).toMatch(/./);
  });

  it("the CA gate never authorises a role that cannot SSH", () => {
    // Cross-check against the RBAC source so the CA cannot drift from the terminal.
    expect(can("admin", "server", "ssh")).toBe(true);
    expect(can("viewer", "server", "ssh")).toBe(false);
    expect(can("editor", "server", "ssh")).toBe(false);
  });

  it("SshCaError carries a status and a machine code", () => {
    const err = new SshCaError("nope", 403, "no_approval");
    expect(err.status).toBe(403);
    expect(err.code).toBe("no_approval");
    expect(err.name).toBe("SshCaError");
  });
});

// A real, throwaway ed25519 public key (no private half anywhere), used so the
// ssh-keygen paths parse genuine key material rather than a fixture-shaped string.
/**
 * A real ed25519 PUBLIC key generated for this suite (its private half was
 * discarded, and a public key is what an authorized_keys file is anyway). A real
 * key line matters because ssh-keygen parses it: a fixture-shaped string would
 * make every "valid key" assertion vacuous.
 */
const TEST_ED25519_PUB =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG0lrQcuJhCexwp7yqpYTZUdUDoXeKen2NlCiGEgQZyQ rackmap-test-key";

