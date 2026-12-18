/**
 * Parser for what COMPLIANCE_PROBE_SCRIPT prints. Pure — the SSH layer feeds
 * it a string, the engine consumes the result.
 *
 * Protocol (same shape as drift-collect): `===KIND===` or `===TRUNC:name===`
 * or `===UNAVAILABLE:name===` header lines, each followed by exactly ONE
 * base64 payload line. base64 is what makes file content unable to forge a
 * header. The closing `===END===` is REQUIRED: without it the transcript was
 * cut (exec cap, killed script) and the whole scan is `unknown` — a partial
 * read must never produce verdicts, because "the line about PermitRootLogin
 * happened to be past the cut" would read as "compliant".
 */

/** One captured block. `truncated` comes from the TRUNC: header form. */
export interface TranscriptBlock {
  kind: string;
  payload: string;
  truncated: boolean;
}

export interface ComplianceTranscript {
  ranAsRoot: boolean;
  /** Captured payloads by name (sshdt, sshdc, ntp_td, tz_td, ntp_chrony, ntp_ntpq, tz_link, tz_file). */
  blocks: Map<string, TranscriptBlock>;
  /** Why a category could not be captured, keyed by the probe's UNAVAILABLE name. */
  unavailable: Map<string, { reason: string }>;
}

export class ComplianceProbeError extends Error {}

const HEADER = /^===([A-Za-z][A-Za-z0-9_:-]*)===$/;

function decode(payload: string): string | null {
  try {
    const buf = Buffer.from(payload, "base64");
    const s = buf.toString("utf8");
    // A NUL would poison the Postgres text columns downstream; fail closed.
    return s.includes("\u0000") ? null : s;
  } catch {
    return null;
  }
}

/**
 * Parses the probe transcript. Throws ComplianceProbeError when the host could
 * not run the probe at all (FATAL) or when the output was cut before END; the
 * executor turns that into `unknown` verdicts.
 */
export function parseComplianceTranscript(stdout: string, opts: { execTruncated?: boolean } = {}): ComplianceTranscript {
  const lines = stdout.split(/\r?\n/);
  const blocks = new Map<string, TranscriptBlock>();
  const unavailable = new Map<string, { reason: string }>();
  let ranAsRoot = false;
  let sawEnd = false;
  let sawRoot = false;

  for (let i = 0; i < lines.length; i++) {
    const m = HEADER.exec(lines[i] ?? "");
    if (!m) continue;
    const raw = m[1]!;
    const payloadLine = lines[i + 1] ?? "";
    i++; // the payload is consumed whether or not we understand the header
    const decoded = decode(payloadLine);

    if (raw === "END") {
      sawEnd = true;
      continue;
    }
    if (raw.startsWith("FATAL")) {
      throw new ComplianceProbeError(
        `The compliance probe could not run on the host${raw.includes(":") ? ` (${raw.slice(raw.indexOf(":") + 1)})` : ""}`,
      );
    }
    if (raw.startsWith("UNAVAILABLE:")) {
      const name = raw.slice("UNAVAILABLE:".length);
      unavailable.set(name, { reason: (decoded ?? "not reported").slice(0, 300) });
      continue;
    }
    if (raw.startsWith("TRUNC:")) {
      const name = raw.slice("TRUNC:".length);
      if (decoded !== null) blocks.set(name, { kind: name, payload: decoded, truncated: true });
      continue;
    }
    if (raw === "ROOT") {
      sawRoot = true;
      ranAsRoot = (decoded ?? "").trim() === "1";
      continue;
    }
    if (decoded !== null) blocks.set(raw, { kind: raw, payload: decoded, truncated: false });
  }

  if (!sawEnd || !sawRoot) {
    throw new ComplianceProbeError(
      opts.execTruncated
        ? "the probe output was cut by the output cap before the host finished"
        : "the probe output was incomplete (the script did not finish)",
    );
  }
  return { ranAsRoot, blocks, unavailable };
}

/** Convenience for the engine: a captured block's text + its truncation flag. */
export function blockText(t: ComplianceTranscript, name: string): { text: string; truncated: boolean } | null {
  const b = t.blocks.get(name);
  return b ? { text: b.payload, truncated: b.truncated } : null;
}
