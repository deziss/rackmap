import { describe, it, expect } from "vitest";
import {
  sftpSetupInputSchema,
  SFTP_SETUP_DEFAULTS,
  SFTP_DROPIN_PATH,
  buildDropInContent,
  buildSftpProvisionScript,
  buildSftpRollbackScript,
  parseSftpSteps,
  SftpSetupError,
  sftpSetupErrorToHttp,
  type ScriptParams,
} from "../services/files/sftp-setup.service.js";

/**
 * The pure half of the one-click SFTP provisioning feature: the input gate,
 * the sshd drop-in, the remote script's safety rails, and the step parser.
 * The script is text we run as root on someone's host — these tests are the
 * contract that it stays idempotent, owns only its own file, and NEVER
 * reloads sshd without passing `sshd -t` first.
 */

const base: ScriptParams = {
  username: "rackmap-sftp",
  chrootDir: "/srv/rackmap",
  startDir: "/data",
  publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI0fakefakefakefakefakefakefakefakefake rackmap",
  marker: "t",
};

describe("sftpSetupInputSchema", () => {
  it("accepts an empty body (everything defaults)", () => {
    expect(sftpSetupInputSchema.parse({})).toEqual({});
  });

  it("accepts the documented happy path", () => {
    const r = sftpSetupInputSchema.parse({
      username: "inv_sftp",
      chrootDir: "/srv/rackmap",
      startDir: "/data",
      sourceIp: "203.0.113.7/32",
    });
    expect(r.username).toBe("inv_sftp");
  });

  it("refuses hostile user names and paths", () => {
    expect(sftpSetupInputSchema.safeParse({ username: "Root" }).success).toBe(false);
    expect(sftpSetupInputSchema.safeParse({ username: "a; rm -rf /" }).success).toBe(false);
    expect(sftpSetupInputSchema.safeParse({ username: "x".repeat(40) }).success).toBe(false);
    expect(sftpSetupInputSchema.safeParse({ chrootDir: "relative/path" }).success).toBe(false);
    expect(sftpSetupInputSchema.safeParse({ startDir: "/a/../b" }).success).toBe(false);
    expect(sftpSetupInputSchema.safeParse({ startDir: "/a//b" }).success).toBe(false);
    expect(sftpSetupInputSchema.safeParse({ unknownField: 1 }).success).toBe(false);
  });

  it("refuses jail paths on kernel/boot/ssh infrastructure", () => {
    for (const p of ["/proc", "/sys", "/dev", "/run", "/boot", "/etc/ssh", "/proc/1/root", "/etc/ssh/sshd_config"]) {
      expect(sftpSetupInputSchema.safeParse({ chrootDir: p }).success).toBe(false);
      expect(sftpSetupInputSchema.safeParse({ startDir: p }).success).toBe(false);
    }
    // /etc itself and ordinary dirs remain allowed (jail composition is the
    // operator's call; only never-sane prefixes are hard-refused).
    expect(sftpSetupInputSchema.safeParse({ chrootDir: "/srv/app.data-x" }).success).toBe(true);
  });

  it("refuses a sourceIp that is not a plain IPv4/IPv6 (no shell metachars)", () => {
    for (const bad of ["example.com", "1.2.3.4; rm", "1.2.3.4 \"x\"", "$(id)", "fe80::1"]) {
      expect(sftpSetupInputSchema.safeParse({ sourceIp: bad }).success).toBe(false);
    }
    expect(sftpSetupInputSchema.safeParse({ sourceIp: "10.0.0.5" }).success).toBe(true);
    expect(sftpSetupInputSchema.safeParse({ sourceIp: "2001:db8::/32" }).success).toBe(true);
  });

  it("documents the defaults the UI pre-fills", () => {
    expect(SFTP_SETUP_DEFAULTS).toEqual({ username: "rackmap-sftp", chrootDir: "/srv/rackmap", startDir: "/data" });
  });
});

describe("buildDropInContent", () => {
  const drop = buildDropInContent(base);

  it("narrows exactly one Match User block and nothing else", () => {
    const matches = drop.split("\n").filter((l) => /^\s*Match\b/.test(l));
    expect(matches).toEqual([" Match User rackmap-sftp"]);
  });

  it("chroots, forces internal-sftp into the start dir, and kills the interactive channels", () => {
    expect(drop).toContain("ChrootDirectory /srv/rackmap");
    expect(drop).toContain("ForceCommand internal-sftp -d /data -u 0022");
    for (const k of ["PasswordAuthentication no", "KbdInteractiveAuthentication no", "ChallengeResponseAuthentication no", "HostbasedAuthentication no", "PermitTTY no", "X11Forwarding no", "AllowTcpForwarding no", "AllowAgentForwarding no", "PermitTunnel no"]) {
      expect(drop).toContain(k);
    }
  });

  it("carries the owned-by-rackmap marker (the file is what we replace on re-run)", () => {
    expect(drop.startsWith("# rackmap-sftp-managed")).toBe(true);
  });
});

describe("buildSftpProvisionScript", () => {
  const s = buildSftpProvisionScript(base);

  it("tests the sshd config BEFORE reloading, and rolls back if the test fails", () => {
    const testAt = s.indexOf('"$SSHD_BIN" -t');
    const reloadAt = s.indexOf("step reload ok");
    const rollbackInTest = s.indexOf("rollback", testAt);
    expect(testAt).toBeGreaterThan(-1);
    expect(reloadAt).toBeGreaterThan(testAt);
    expect(rollbackInTest).toBeGreaterThan(testAt);
    expect(rollbackInTest).toBeLessThan(reloadAt);
    expect(s).toContain("step test failed");
    expect(s).toContain("exit 5");
  });

  it("never restarts sshd — only reload/HUP (a restart could cut this session)", () => {
    expect(s).not.toMatch(/systemctl\s+restart/);
    expect(s).toContain("systemctl reload");
    expect(s).toContain("kill -HUP");
  });

  it("tags every step with the RACKMAP_SFTP_STEP marker", () => {
    for (const name of ["preflight", "user", "jail", "keys", "test", "reload", "done"]) {
      expect(s).toContain(`step ${name}`);
    }
    expect(s).toContain('step() { echo "RACKMAP_SFTP_STEP $1 $2"; }');
  });

  it("refuses an existing privileged account (uid 0, sudo groups, sudo rules)", () => {
    expect(s).toContain("id -u");
    expect(s).toMatch(/sudo\|wheel\|admin\|docker/);
    expect(s).toContain("sudo -n -l -U");
    expect(s).toContain("exit 4");
  });

  it("builds the chroot with root:root 0755 outside and user-owned inside", () => {
    expect(s).toContain("install -d -o root -g root -m 0755 '/srv/rackmap'");
    expect(s).toContain("install -d -o 'rackmap-sftp' -g 'rackmap-sftp' -m 0755 '/srv/rackmap/data'");
    expect(s).toContain("chown root:root '/srv/rackmap' && chmod 0755");
  });

  it("removes only its own drop-in path", () => {
    expect(s).toContain(`rm -f '${SFTP_DROPIN_PATH}'`);
  });

  it("embeds the key via base64 (no quoting hazard) inside the user-owned .ssh", () => {
    const akB64 = Buffer.from(
      "no-pty,no-agent-forwarding,no-x11-forwarding,no-port-forwarding " + base.publicKey + "\n",
      "utf8",
    ).toString("base64");
    expect(s).toContain(akB64);
    expect(s).toContain("'/srv/rackmap/data/.ssh/authorized_keys'");
  });

  it("pins the from= source restriction when given", () => {
    const withIp = buildSftpProvisionScript({ ...base, sourceIp: "203.0.113.7/32" });
    const b64 = Buffer.from(
      'from="203.0.113.7/32",no-pty,no-agent-forwarding,no-x11-forwarding,no-port-forwarding ' + base.publicKey + "\n",
      "utf8",
    ).toString("base64");
    expect(withIp).toContain(b64);
    expect(withIp).not.toContain(akB64Plain());
    function akB64Plain() {
      return Buffer.from("no-pty,no-agent", "utf8").toString("base64");
    }
  });

  it("shell-quotes the parameters that came from the request", () => {
    const odd = buildSftpProvisionScript({ ...base, username: "a'b" });
    // Single-quoted shell args escape an embedded quote as '\'' — the raw
    // sequence "a'b" must never appear as an unbroken word.
    expect(odd).toContain("'a'\\''b'");
  });

  it("locks the password channel whatever sshd says", () => {
    expect(s).toContain("passwd -l");
    expect(s).toContain("usermod -L");
    expect(s).toContain("nologin");
  });
});

describe("buildSftpRollbackScript", () => {
  const s = buildSftpRollbackScript({ username: base.username, chrootDir: base.chrootDir, startDir: base.startDir });
  it("removes the drop-in and reloads only if the config then tests clean", () => {
    expect(s).toContain(`rm -f '${SFTP_DROPIN_PATH}'`);
    expect(s).toContain('"$SSHD_BIN" -t');
    expect(s).toContain("systemctl reload");
    expect(s).not.toMatch(/systemctl\s+restart/);
  });
});

describe("parseSftpSteps", () => {
  it("extracts only marker lines, in order", () => {
    const stdout = [
      "some noise",
      "RACKMAP_SFTP_STEP preflight ok",
      "RACKMAP_SFTP_STEP user create",
      "RACKMAP_SFTP_STEP jail ok",
      "RACKMAP_SFTP_ROLLBACK whatever",
      "RACKMAP_SFTP_STEP test ok",
      "trailing text RACKMAP_SFTP_STEP done ok",
    ].join("\n");
    expect(parseSftpSteps(stdout)).toEqual([
      { step: "preflight", state: "ok" },
      { step: "user", state: "create" },
      { step: "jail", state: "ok" },
      { step: "test", state: "ok" },
    ]);
  });
  it("returns [] for empty or unrelated output", () => {
    expect(parseSftpSteps("")).toEqual([]);
    expect(parseSftpSteps("Permission denied\n")).toEqual([]);
  });
});

describe("sftpSetupErrorToHttp", () => {
  it("passes SftpSetupError's own status/code through", () => {
    const e = new SftpSetupError("host reverted", 409, "SFTP_VERIFY_FAILED");
    expect(sftpSetupErrorToHttp(e)).toEqual({ status: 409, code: "SFTP_VERIFY_FAILED", message: "host reverted" });
  });
  it("maps a plain error to a 400 with safe text and no stack", () => {
    const m = sftpSetupErrorToHttp(new Error("bad input"));
    expect(m.status).toBe(400);
    expect(m.code).toBe("SFTP_SETUP_FAILED");
    expect(m.message).toBe("bad input");
  });
  it("does not leak non-Error throwables", () => {
    expect(sftpSetupErrorToHttp({ toString: () => "SECRET-CONFIG" }).message).toBe("SFTP setup failed");
  });
});
