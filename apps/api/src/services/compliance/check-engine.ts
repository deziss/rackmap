import type { ComplianceEvidence, CompliancePolicyCheck, ComplianceStatus } from "@inv/shared";
import { blockText, type ComplianceTranscript } from "./transcript.js";

/**
 * The compliance check engine: a CLOSED set of interpreters over the fixed
 * read-only output of the probe. Pure — no DB, no SSH, no clock — so every
 * branch is testable with a fixture string.
 *
 * THE `unsupported` RULE (the load-bearing decision of this feature):
 * a check that cannot be evaluated on a host returns `unsupported` with a
 * reason and is NEVER a silent pass, and never a fail either.
 *
 *  - `sshd -T` missing AND sshd_config unreadable        → unsupported
 *  - sshd_config readable but the option simply not there → unsupported
 *    (the file only records what someone SET; the effective value would be a
 *    compiled default or an Include we cannot see, so guessing it would invent
 *    an audit answer)
 *  - a value the grammar for that option forbids          → unsupported
 *    (malformed/truncated capture: honest "I cannot read this", not "violation")
 *  - the capture that carries the answer hit the cap      → the verdict stands
 *    only if the answer line was actually captured; evidence.rawTruncated=true
 *    always records the fact.
 *
 * The fleet score excludes unsupported from BOTH sides of its fraction and
 * reports `coverage` next to it — see CompliancePolicyScore in @inv/shared.
 * The difference between 92 % compliant with 40 % coverage and 92 % with 98 %
 * coverage is the whole difference between an audit artefact and a lie.
 */

/** What the host answered for one option, plus where the answer came from. */
export interface ObservedValue {
  value: string;
  /** "sshd -T (effective)" | "/etc/ssh/sshd_config (explicit only)" */
  source: string;
}

const EVIDENCE_CAP = 4000;

function clip(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 120 ? `${one.slice(0, 119)}…` : one;
}

function evidence(command: string, rawTruncated: boolean, interpretation: string, reason?: string): ComplianceEvidence {
  const e: ComplianceEvidence = { command, rawTruncated, interpretation: interpretation.slice(0, EVIDENCE_CAP) };
  if (reason) e.reason = reason.slice(0, 500);
  return e;
}

// ---------------------------------------------------------------------------
// sshd
// ---------------------------------------------------------------------------

/** Key → first value, last-wins (OpenSSH semantics for these four options). */
function sshdValues(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]+(.*)$/.exec(t);
    if (!m) continue;
    out.set(m[1]!.toLowerCase(), m[2]!.trim());
  }
  return out;
}

/**
 * Reads one sshd option out of the transcript. Returns either the observed
 * value, or why it could not be observed. `truncated` reports whether the
 * capture that was read had hit the probe's byte cap.
 */
export function observeSshdOption(
  t: ComplianceTranscript,
  option: string,
): { ok: true; observed: ObservedValue; truncated: boolean } | { ok: false; reason: string; truncated: boolean } {
  const key = option.toLowerCase();

  const tDump = blockText(t, "sshdt");
  const cFile = blockText(t, "sshdc");
  const source = tDump
    ? { block: tDump, name: "sshd -T", label: "sshd -T (effective)" as const }
    : cFile
      ? { block: cFile, name: "/etc/ssh/sshd_config", label: "/etc/ssh/sshd_config (explicit settings only)" as const }
      : null;

  if (!source) {
    const why = [...t.unavailable.entries()]
      .filter(([k]) => k === "NO_SSHD_BINARY" || k === "SSHD_CONFIG_UNREADABLE" || k === "SSHD_T_FAILED")
      .map(([, v]) => v.reason)
      .join("; ");
    return {
      ok: false,
      truncated: false,
      reason: why || "neither `sshd -T` nor a readable /etc/ssh/sshd_config was available on this host",
    };
  }

  const rawLine = source.block.text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.toLowerCase().startsWith(`${key} `) || l.toLowerCase() === key);
  if (rawLine.length === 0) {
    return {
      ok: false,
      truncated: source.block.truncated,
      reason:
        source.name === "sshd -T"
          ? `\`sshd -T\` did not report ${option} (unsupported by this sshd build?)`
          : `${option} is not set in /etc/ssh/sshd_config, and without \`sshd -T\` its effective value (default or Include) cannot be known`,
    };
  }
  const last = rawLine[rawLine.length - 1] ?? "";
  const value = last === key ? "" : last.slice(key.length).trim();
  if (!value) {
    return { ok: false, truncated: source.block.truncated, reason: `${option} was reported with no value (malformed capture)` };
  }
  return { ok: true, truncated: source.block.truncated, observed: { value, source: source.label } };
}

export interface CheckOutcome {
  status: ComplianceStatus;
  evidence: ComplianceEvidence;
}

/**
 * `sshd -T` (or the sshd_config fallback) vs one expected value. The option and
 * the expected value both come from a policy validated by
 * `CompliancePolicyCheck` in @inv/shared, so the grammar check below is defence
 * in depth, not the only gate.
 */
export function checkSshdOption(t: ComplianceTranscript, args: { option: string; expected: string }): CheckOutcome {
  const command = `sshd -T | grep -i '^${args.option} ' || cat /etc/ssh/sshd_config`;
  const r = observeSshdOption(t, args.option);
  if (!r.ok) {
    return {
      status: "unsupported",
      evidence: evidence(command, r.truncated, `Could not determine ${args.option}`, r.reason),
    };
  }
  const actual = (r.observed.value.split(/\s+/)[0] ?? "").toLowerCase();
  const expected = args.expected.toLowerCase();
  const suffix = ` [source: ${r.observed.source}${r.truncated ? ", capture truncated" : ""}]`;
  if (actual === expected) {
    return { status: "pass", evidence: evidence(command, r.truncated, `${args.option} ${r.observed.value} equals the required "${args.expected}"${suffix}`) };
  }
  return {
    status: "fail",
    evidence: evidence(command, r.truncated, `${args.option} is "${r.observed.value}", policy requires "${args.expected}"${suffix}`),
  };
}

// ---------------------------------------------------------------------------
// NTP synchronisation
// ---------------------------------------------------------------------------

/**
 * `timedatectl show -p NTPSynchronized`; chrony / ntpd when timedatectl is
 * absent. A host with no time daemon at all is `fail` (that IS the policy's
 * subject: it is not synchronised), while a host whose daemon exists but did
 * not answer this user is `unsupported`, not a fail.
 */
export function checkNtpSynchronized(t: ComplianceTranscript): CheckOutcome {
  const command = "timedatectl show -p NTPSynchronized --value";
  const td = blockText(t, "ntp_td");
  if (td) {
    const v = td.text.trim().toLowerCase();
    if (v === "yes") return { status: "pass", evidence: evidence(command, td.truncated, "timedatectl reports NTPSynchronized=yes") };
    if (v === "no") return { status: "fail", evidence: evidence(command, td.truncated, "timedatectl reports NTPSynchronized=no (the clock is not synchronised)") };
    return { status: "unsupported", evidence: evidence(command, td.truncated, `timedatectl returned an unrecognised NTPSynchronized value "${clip(td.text)}"`) };
  }

  // No timedatectl: ask whatever the host actually runs.
  const chrony = blockText(t, "ntp_chrony");
  if (chrony) {
    const cmd = "chronyc tracking";
    const leap = /^\s*Leap status\s*:\s*(.+)$/im.exec(chrony.text)?.[1]?.trim().toLowerCase();
    if (leap === "normal") return { status: "pass", evidence: evidence(cmd, chrony.truncated, "chrony reports Leap status: Normal (synchronised)") };
    if (leap === "unauthorised" || leap === "not synchronised" || leap === "unsynchronised") {
      return { status: "fail", evidence: evidence(cmd, chrony.truncated, `chrony reports Leap status: ${leap} (not synchronised)`) };
    }
    return {
      status: "unsupported",
      evidence: evidence(cmd, chrony.truncated, `chronyc tracking answered but no readable "Leap status" line was present (${clip(chrony.text)})`),
    };
  }

  const ntpq = blockText(t, "ntp_ntpq");
  if (ntpq) {
    const cmd = "ntpq -pn";
    // ntpq marks the selected peer with '*' in column 1 and the candidate with
    // '+'. A selected peer means the daemon is synchronised to it.
    const lines = ntpq.text.split(/\r?\n/).filter((l) => /\S/.test(l));
    const selected = lines.filter((l) => l.startsWith("*"));
    if (selected.length > 0) return { status: "pass", evidence: evidence(cmd, ntpq.truncated, `ntpd has a selected peer (${clip(selected[0] ?? "")})`) };
    const reached = lines.filter((l) => /^[*+o#x.-]/.test(l));
    if (reached.length > 0) return { status: "fail", evidence: evidence(cmd, ntpq.truncated, "ntpd has peers configured but none is selected as the sync source") };
    return { status: "fail", evidence: evidence(cmd, ntpq.truncated, "ntpq reported no usable peer (ntpd is not synchronised)", "No peer line was present; treated as not synchronised.") };
  }

  const why = [...t.unavailable.entries()]
    .filter(([k]) => k === "NO_TIMEDATECTL" || k === "NO_NTP_TOOL" || k === "NTP_TD_FAILED" || k === "NTP_CHRONY_FAILED" || k === "NTP_NTPQ_FAILED")
    .map(([, v]) => v.reason)
    .join("; ");
  if (why) return { status: "unsupported", evidence: evidence(command, false, "Could not determine time synchronisation", why) };
  return { status: "unsupported", evidence: evidence(command, false, "Could not determine time synchronisation", "the host reported nothing about time synchronisation") };
}

// ---------------------------------------------------------------------------
// Timezone
// ---------------------------------------------------------------------------

/**
 * Compares the host's zone with the expected IANA name. `timedatectl show -p
 * Timezone` first; otherwise the /etc/localtime symlink target or /etc/timezone.
 *
 * The answer is normalised to the IANA zone name by cutting at the last
 * `zoneinfo/` (symlink path) or taking the reported token, so
 * `/usr/share/zoneinfo/Asia/Kolkata` and `Asia/Kolkata` agree. Zones whose
 * answer cannot be normalised (a raw binary localtime copy with no symlink, a
 * bare three-letter zone) are `unsupported` rather than a guess.
 */
export function checkTimezone(t: ComplianceTranscript, args: { timezone: string }): CheckOutcome {
  const expected = args.timezone.trim();
  const command = "timedatectl show -p Timezone --value || readlink -f /etc/localtime || cat /etc/timezone";

  const td = blockText(t, "tz_td");
  const link = blockText(t, "tz_link");
  const file = blockText(t, "tz_file");
  const raw = td
    ? { ...td, cmd: "timedatectl show -p Timezone --value", how: "timedatectl" as const }
    : link
      ? { ...link, cmd: "readlink -f /etc/localtime", how: "/etc/localtime symlink" as const }
      : file
        ? { ...file, cmd: "cat /etc/timezone", how: "/etc/timezone" as const }
        : null;

  if (!raw) {
    const why = [...t.unavailable.entries()].filter(([k]) => k.startsWith("TZ_") || k === "NO_TZ_SOURCE" || k === "NO_TIMEDATECTL").map(([, v]) => v.reason).join("; ");
    return {
      status: "unsupported",
      evidence: evidence(command, false, `Could not determine the host timezone (expected "${expected}")`, why || "the host reported no timezone source"),
    };
  }

  const text = raw.text.trim();
  const zone = normaliseZone(text);
  const note = ` [source: ${raw.how}${raw.truncated ? ", capture truncated" : ""}]`;
  if (!zone) {
    return {
      status: "unsupported",
      evidence: evidence(raw.cmd, raw.truncated, `Host timezone answer "${clip(text)}" could not be read as an IANA zone name (expected "${expected}")`),
    };
  }
  if (zone === expected) return { status: "pass", evidence: evidence(raw.cmd, raw.truncated, `Timezone is ${zone}, as required${note}`) };
  return { status: "fail", evidence: evidence(raw.cmd, raw.truncated, `Timezone is ${zone}, policy requires ${expected}${note}`) };
}

/** `Asia/Kolkata`, from a zone name, a zoneinfo path, or a `/etc/timezone` line. */
export function normaliseZone(text: string): string | null {
  const s = text.trim();
  if (!s) return null;
  const idx = s.lastIndexOf("zoneinfo/");
  const cand = idx >= 0 ? s.slice(idx + "zoneinfo/".length) : (s.split(/\s+/)[0] ?? "");
  // Must look like AREA/City (or a POSIX-ish token with a slash). A bare "UTC"
  // or "IST" from a broken symlink is refused: refusing is cheaper than a wrong
  // audit answer about a timezone nobody can check.
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/.test(cand)) {
    if (/^(UTC|GMT|Etc\/GMT(?:[+-]\d{1,2})?)$/.test(cand)) return cand;
    return null;
  }
  return cand;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Runs one policy check against one host transcript. Exhaustive on the closed
 * check-kind union: adding a kind to @inv/shared without an interpreter here is
 * a compile error, so a policy can never silently stop being evaluated.
 */
export function evaluateCheck(check: CompliancePolicyCheck, t: ComplianceTranscript): CheckOutcome {
  switch (check.kind) {
    case "sshd_option":
      return checkSshdOption(t, { option: check.option, expected: check.expected });
    case "ntp_synchronized":
      return checkNtpSynchronized(t);
    case "timezone":
      return checkTimezone(t, { timezone: check.timezone });
  }
}
