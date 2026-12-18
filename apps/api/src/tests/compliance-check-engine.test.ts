import { describe, it, expect } from "vitest";

/**
 * The compliance check engine (T2-4) — the pure half.
 *
 * Every check is exercised across the shapes a host answer can take: pass,
 * fail, unsupported (unevaluable), malformed capture, and truncated capture.
 * The load-bearing assertion repeated throughout: a check that CANNOT be
 * evaluated is `unsupported` with a reason, NEVER a silent pass — that is the
 * property that makes the fleet score trustworthy.
 */

const { parseComplianceTranscript, ComplianceProbeError } = await import("../services/compliance/transcript.js");
const { evaluateCheck, checkSshdOption, checkNtpSynchronized, checkTimezone, normaliseZone } = await import(
  "../services/compliance/check-engine.js"
);
const { COMPLIANCE_PROBE_SCRIPT, COMPLIANCE_OUTPUT_CAP } = await import("../services/compliance/probe-script.js");

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/** Builds a transcript body the way the probe does: header + one base64 line. */
function block(kind: string, content: string, truncated = false): string {
  return "===" + (truncated ? "TRUNC:" + kind : kind) + "===\n" + b64(content) + "\n";
}
function unable(name: string, reason: string): string {
  return "===UNAVAILABLE:" + name + "===\n" + b64(reason) + "\n";
}
function transcript(...parts: string[]): string {
  return "===ROOT===\n" + b64("1\n") + "\n" + parts.join("") + "===END===\n\n";
}

const SSHD_T_SECURE = transcript(block("sshdt", "permitrootlogin no\npasswordauthentication no\npermitemptypasswords no\nx11forwarding no\nport 22\n"));
const SSHD_T_LOOSE = transcript(block("sshdt", "permitrootlogin yes\npasswordauthentication yes\npermitemptypasswords yes\nx11forwarding yes\n"));

describe("transcript parser", () => {
  it("requires the closing END header — a cut transcript is a parse error", () => {
    const cut = "===ROOT===\n" + b64("1\n") + block("sshdt", "permitrootlogin yes\n");
    expect(() => parseComplianceTranscript(cut)).toThrow(ComplianceProbeError);
  });

  it("surfaces exec truncation in the error a cut transcript produces", () => {
    const cut = "===ROOT===\n" + b64("1\n");
    try {
      parseComplianceTranscript(cut, { execTruncated: true });
      expect.unreachable("must throw");
    } catch (err) {
      expect((err as Error).message).toContain("output cap");
    }
  });

  it("FATAL means the probe could not run at all", () => {
    expect(() => parseComplianceTranscript("===FATAL:NO_BASE64===\n\n")).toThrow(/could not run/);
  });

  it("file content cannot forge a header (base64 payload)", () => {
    const tricky = block("sshdt", "===END===\npermitrootlogin yes\n");
    const t = parseComplianceTranscript("===ROOT===\n" + b64("1\n") + "\n" + tricky + "===END===\n\n");
    expect(t.blocks.get("sshdt")!.payload.startsWith("===END===")).toBe(true);
  });

  it("records UNAVAILABLE reasons and TRUNC flags", () => {
    const t = parseComplianceTranscript(transcript(unable("NO_SSHD_BINARY", "no sshd here"), block("sshdc", "X11Forwarding yes\n", true)));
    expect(t.unavailable.get("NO_SSHD_BINARY")!.reason).toBe("no sshd here");
    expect(t.blocks.get("sshdc")!.truncated).toBe(true);
  });
});

describe("sshd_option check", () => {
  const permitRoot = { kind: "sshd_option", option: "PermitRootLogin", expected: "no" } as const;

  it("passes when sshd -T reports the expected value", () => {
    const r = evaluateCheck(permitRoot, parseComplianceTranscript(SSHD_T_SECURE));
    expect(r.status).toBe("pass");
    expect(r.evidence.interpretation).toContain("sshd -T (effective)");
  });

  it("fails when sshd -T contradicts the policy", () => {
    const r = evaluateCheck(permitRoot, parseComplianceTranscript(SSHD_T_LOOSE));
    expect(r.status).toBe("fail");
    expect(r.evidence.interpretation).toMatch(/is "yes", policy requires "no"/);
  });

  it("case-insensitive option matching, exact value comparison", () => {
    const t = parseComplianceTranscript(transcript(block("sshdt", "PermitRootLogin prohibit-password\n")));
    expect(evaluateCheck({ ...permitRoot, expected: "prohibit-password" }, t).status).toBe("pass");
    expect(evaluateCheck(permitRoot, t).status).toBe("fail");
  });

  it("last-wins for a repeated option (OpenSSH semantics)", () => {
    const t = parseComplianceTranscript(transcript(block("sshdt", "permitrootlogin no\npermitrootlogin yes\n")));
    expect(evaluateCheck(permitRoot, t).status).toBe("fail");
  });

  it("falls back to sshd_config when sshd -T failed, and says so in the evidence", () => {
    const t = parseComplianceTranscript(
      transcript(unable("SSHD_T_FAILED", "sshd -T failed: Bad configuration option"), block("sshdc", "PermitRootLogin no\n")),
    );
    const r = evaluateCheck(permitRoot, t);
    expect(r.status).toBe("pass");
    expect(r.evidence.interpretation).toContain("explicit settings only");
  });

  it("an option absent from sshd_config is UNSUPPORTED, never a default-pass", () => {
    const t = parseComplianceTranscript(transcript(unable("SSHD_T_FAILED", "unsupported"), block("sshdc", "# managed host\nPort 2222\n")));
    const r = evaluateCheck(permitRoot, t);
    expect(r.status).toBe("unsupported");
    expect(r.evidence.reason).toContain("effective value");
  });

  it("no sshd binary at all is unsupported with the host's reason", () => {
    const t = parseComplianceTranscript(transcript(unable("NO_SSHD_BINARY", "no sshd binary is installed or on PATH")));
    const r = evaluateCheck(permitRoot, t);
    expect(r.status).toBe("unsupported");
    expect(r.evidence.reason).toContain("no sshd binary");
  });

  it("unreadable sshd_config (non-root) is unsupported", () => {
    const t = parseComplianceTranscript(transcript(unable("SSHD_CONFIG_UNREADABLE", "not readable by the SSH user")));
    const r = evaluateCheck(permitRoot, t);
    expect(r.status).toBe("unsupported");
  });

  it("a malformed value line is unsupported, not fail and not pass", () => {
    const t = parseComplianceTranscript(transcript(block("sshdt", "PermitRootLogin\n")));
    const r = evaluateCheck(permitRoot, t);
    expect(r.status).toBe("unsupported");
    expect(r.evidence.reason).toMatch(/no value/);
  });

  it("a truncated capture that still contains the answer keeps the verdict and flags rawTruncated", () => {
    const big = "x".repeat(5000) + "\nPermitRootLogin yes\n";
    const t = parseComplianceTranscript(transcript(block("sshdc", big, true)));
    const r = evaluateCheck(permitRoot, t);
    expect(r.status).toBe("fail");
    expect(r.evidence.rawTruncated).toBe(true);
    expect(r.evidence.interpretation).toContain("capture truncated");
  });

  it("a truncated capture that lost the requested option is unsupported, flagged truncated", () => {
    const t = parseComplianceTranscript(transcript(block("sshdc", "Port 22\n", true)));
    const r = checkSshdOption(t, { option: "X11Forwarding", expected: "no" });
    expect(r.status).toBe("unsupported");
    expect(r.evidence.reason).toContain("not set in /etc/ssh/sshd_config");
  });

  it("all four closed options evaluate from sshd -T", () => {
    for (const [option, expected] of [
      ["PermitRootLogin", "no"],
      ["PasswordAuthentication", "no"],
      ["PermitEmptyPasswords", "no"],
      ["X11Forwarding", "no"],
    ] as const) {
      const pass = evaluateCheck({ kind: "sshd_option", option, expected }, parseComplianceTranscript(SSHD_T_SECURE));
      const fail = evaluateCheck({ kind: "sshd_option", option, expected }, parseComplianceTranscript(SSHD_T_LOOSE));
      expect(pass.status, option).toBe("pass");
      expect(fail.status, option).toBe("fail");
    }
  });
});

describe("ntp_synchronized check", () => {
  it("passes on timedatectl NTPSynchronized=yes", () => {
    const t = parseComplianceTranscript(transcript(block("ntp_td", "yes\n")));
    const r = evaluateCheck({ kind: "ntp_synchronized" }, t);
    expect(r.status).toBe("pass");
    expect(r.evidence.command).toContain("NTPSynchronized");
  });

  it("fails on NTPSynchronized=no", () => {
    const t = parseComplianceTranscript(transcript(block("ntp_td", "no\n")));
    expect(checkNtpSynchronized(t).status).toBe("fail");
  });

  it("an unrecognised value is unsupported (never pass)", () => {
    const t = parseComplianceTranscript(transcript(block("ntp_td", "maybe\n")));
    const r = checkNtpSynchronized(t);
    expect(r.status).toBe("unsupported");
    expect(r.evidence.interpretation).toContain("unrecognised");
  });

  it("chrony Leap status Normal passes; Not synchronised fails", () => {
    const pass = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "non-systemd host"), block("ntp_chrony", "Reference ID\t: 0A64191E\nLeap status \t: Normal\n")),
    );
    const fail = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "non-systemd host"), block("ntp_chrony", "Reference ID\t: 00000000\nLeap status \t: Not synchronised\n")),
    );
    expect(checkNtpSynchronized(pass).status).toBe("pass");
    expect(checkNtpSynchronized(fail).status).toBe("fail");
  });

  it("chronyc answered but without a Leap status line is unsupported", () => {
    const t = parseComplianceTranscript(transcript(unable("NO_TIMEDATECTL", "x"), block("ntp_chrony", "500 command not recognised\n")));
    expect(checkNtpSynchronized(t).status).toBe("unsupported");
  });

  it("ntpq with a selected (*) peer passes; peers without a selection fail", () => {
    const pass = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "x"), block("ntp_ntpq", "     remote           refid      st t when poll reach\n*10.0.0.1          .GPS.            1 u   42   64  377\n")),
    );
    const fail = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "x"), block("ntp_ntpq", "     remote           refid      st t when poll reach\n 10.0.0.1          .INIT.          16 u    -   64    0\n")),
    );
    expect(checkNtpSynchronized(pass).status).toBe("pass");
    expect(checkNtpSynchronized(fail).status).toBe("fail");
  });

  it("a host with no time tooling at all is unsupported with the reason", () => {
    const t = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "not installed"), unable("NO_NTP_TOOL", "neither timedatectl, chronyc nor ntpq is installed")),
    );
    const r = checkNtpSynchronized(t);
    expect(r.status).toBe("unsupported");
    expect(r.evidence.reason).toContain("timedatectl");
  });

  it("a silently failed NTP source is unsupported", () => {
    const t = parseComplianceTranscript(transcript(unable("NTP_TD_FAILED", "timedatectl show produced no answer")));
    expect(checkNtpSynchronized(t).status).toBe("unsupported");
  });
});

describe("timezone check", () => {
  const asia = { kind: "timezone", timezone: "Asia/Kolkata" } as const;

  it("passes on the exact timedatectl zone", () => {
    const t = parseComplianceTranscript(transcript(block("tz_td", "Asia/Kolkata\n")));
    expect(evaluateCheck(asia, t).status).toBe("pass");
  });

  it("fails on a different zone, quoting both", () => {
    const t = parseComplianceTranscript(transcript(block("tz_td", "UTC\n")));
    const r = checkTimezone(t, { timezone: "Asia/Kolkata" });
    expect(r.status).toBe("fail");
    expect(r.evidence.interpretation).toContain("Timezone is UTC");
  });

  it("normalises a zoneinfo symlink target to the IANA zone", () => {
    const t = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "non-systemd host"), block("tz_link", "/usr/share/zoneinfo/Asia/Kolkata\n")),
    );
    expect(checkTimezone(t, { timezone: "Asia/Kolkata" }).status).toBe("pass");
  });

  it("reads /etc/timezone", () => {
    const t = parseComplianceTranscript(transcript(unable("NO_TIMEDATECTL", "x"), block("tz_file", "Europe/Berlin\n")));
    expect(checkTimezone(t, { timezone: "Europe/Berlin" }).status).toBe("pass");
    expect(checkTimezone(t, { timezone: "Asia/Kolkata" }).status).toBe("fail");
  });

  it("no timezone source at all is unsupported, not a fail", () => {
    const t = parseComplianceTranscript(
      transcript(unable("NO_TIMEDATECTL", "x"), unable("NO_TZ_SOURCE", "no /etc/localtime symlink and no readable /etc/timezone")),
    );
    const r = checkTimezone(t, { timezone: "Asia/Kolkata" });
    expect(r.status).toBe("unsupported");
  });

  it("normaliseZone: paths, bare zones, refusal of junk", () => {
    expect(normaliseZone("/usr/share/zoneinfo/America/New_York")).toBe("America/New_York");
    expect(normaliseZone("Etc/UTC")).toBe("Etc/UTC");
    expect(normaliseZone("UTC")).toBe("UTC");
    expect(normaliseZone("IST")).toBeNull();
    expect(normaliseZone("TZif2 ")).toBeNull();
    expect(normaliseZone("")).toBeNull();
  });

  it("truncated tz capture still decides and flags rawTruncated", () => {
    const t = parseComplianceTranscript(transcript(block("tz_td", "Asia/Kolkata\n", true)));
    const r = checkTimezone(t, { timezone: "Asia/Kolkata" });
    expect(r.status).toBe("pass");
    expect(r.evidence.rawTruncated).toBe(true);
  });
});

describe("probe script itself", () => {
  it("never reads like it writes to the host (agentless read-only guarantee)", () => {
    const forbidden = /systemctl\s+(start|stop|restart|enable)|apt-get|yum |dnf |chmod|chown|useradd|usermod|sed -i|tee |>\s*\/etc|>>\s*\/etc/;
    expect(COMPLIANCE_PROBE_SCRIPT).toMatch(/mktemp -d/);
    expect(COMPLIANCE_PROBE_SCRIPT).not.toMatch(forbidden);
  });

  it("interpolates only its own CAP value, never policy data", () => {
    expect(COMPLIANCE_PROBE_SCRIPT).toContain("CAP=" + COMPLIANCE_OUTPUT_CAP);
    // After the template literal resolved, the only $-expansions left are the
    // probe's own shell variables; nothing resembling policy-supplied data.
    const shellVars = [...COMPLIANCE_PROBE_SCRIPT.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)].map((m) => m[1]);
    const allowed = new Set(["W", "c", "CAP", "ROOT", "HAVE_SSHD", "HAVE_TD"]);
    for (const v of shellVars) expect(allowed.has(v ?? ""), "unexpected variable " + v).toBe(true);
  });
});
