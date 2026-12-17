/**
 * Prometheus text exposition format (0.0.4) reader.
 *
 * Only what the inference probes need: a flat list of samples with labels, plus
 * histogram sum/count so a mean can be derived. Deliberately NOT a full
 * implementation — no escapes beyond the documented three, no native histograms
 * (a `# TYPE … histogram` with `# DO NOT EDIT` buckets is skipped rather than
 * half-read), no protobuf. Anything unparseable is skipped: a metrics endpoint
 * we do not understand must yield "no data", never "0".
 *
 * Limits, because this parses untrusted remote text: MAX_SERIES series and
 * MAX_LABELS_PER_SAMPLE labels per sample, and the caller caps the body bytes.
 */

export interface PromSample {
  /** Metric name with the `:quantile`/`_bucket` suffix stripped of nothing — verbatim. */
  name: string;
  labels: Record<string, string>;
  /** Prometheus renders +Inf as "+Inf"; NaN/-Inf are dropped (see `parseProm`). */
  value: number;
}

export const MAX_SERIES = 20_000;
export const MAX_LABELS_PER_SAMPLE = 32;

export interface PromParseResult {
  samples: PromSample[];
  /** Count of lines that could not be parsed; >0 means the endpoint is unusual. */
  skipped: number;
  sawEof: boolean;
}

/** Prometheus float rendering: numbers, NaN, +Inf, -Inf (+/- both allowed). */
function parseValue(raw: string): number | null {
  if (raw === "+Inf" || raw === "Inf" || raw === "+inf" || raw === "inf") return Number.POSITIVE_INFINITY;
  if (raw === "-Inf" || raw === "-inf") return Number.NEGATIVE_INFINITY;
  if (raw === "NaN" || raw === "nan") return Number.NaN;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(raw)) return null;
  const v = Number(raw);
  return Number.isFinite(v) ? v : null;
}

/** Splits `a="x",b="y"` respecting the three documented escapes. */
function parseLabels(src: string, out: Record<string, string>): boolean {
  let i = 0;
  let count = 0;
  while (i < src.length) {
    while (i < src.length && (src[i] === "," || src[i] === " ")) i++;
    if (i >= src.length) break;
    const eq = src.indexOf("=", i);
    if (eq < 0) return false;
    const name = src.slice(i, eq).trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) return false;
    i = eq + 1;
    if (src[i] !== '"') return false;
    i++;
    let value = "";
    let closed = false;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") {
        const next = src[i + 1];
        if (next === "n") value += "\n";
        else if (next === '"') value += '"';
        else if (next === "\\") value += "\\";
        else value += next ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      value += ch;
      i++;
      // A hostile endpoint must not be able to make one label huge.
      if (value.length > 512) return false;
    }
    if (!closed) return false;
    if (count < MAX_LABELS_PER_SAMPLE) out[name] = value;
    count++;
  }
  return true;
}

/**
 * Parses an exposition body. NaN and ±Inf samples are reported as samples with
 * non-finite values so callers can decide (a NaN gauge from vLLM means "no
 * measurement yet", which is genuinely different from 0).
 *
 * `sawEof` is false when the series cap was hit, i.e. the body was cut short.
 */
export function parseProm(text: string): PromParseResult {
  const samples: PromSample[] = [];
  let skipped = 0;
  let sawEof = true;
  const lines = text.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    if (!line || line.startsWith("#")) continue; // comments, HELP, TYPE
    const spaceAt = findValueSeparator(line);
    if (spaceAt < 0) {
      skipped++;
      continue;
    }
    const metricPart = line.slice(0, spaceAt);
    let valuePart = line.slice(spaceAt).trim();
    // A trailing timestamp is legal; drop it. `1699999 1234` → keep the first.
    const sp = valuePart.search(/\s/);
    if (sp >= 0) valuePart = valuePart.slice(0, sp);
    const value = parseValue(valuePart);
    if (value === null) {
      skipped++;
      continue;
    }
    let name = metricPart;
    let labels: Record<string, string> = {};
    const braceAt = metricPart.indexOf("{");
    if (braceAt >= 0) {
      if (!metricPart.endsWith("}")) {
        skipped++;
        continue;
      }
      name = metricPart.slice(0, braceAt);
      if (!parseLabels(metricPart.slice(braceAt + 1, -1), labels)) {
        skipped++;
        continue;
      }
    }
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name)) {
      skipped++;
      continue;
    }
    if (samples.length >= MAX_SERIES) {
      sawEof = false;
      break;
    }
    samples.push({ name, labels, value });
  }
  return { samples, skipped, sawEof };
}

/** Index of the whitespace separating `metric{labels}` from its value. */
function findValueSeparator(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    // `\"` is one escaped quote INSIDE a value, not the closing one. Skipping it
    // is what lets a legal label such as `path="a\"b"` reach the value at all;
    // without it every such line looked like it had no value.
    if (inQuotes && ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    if (inQuotes) continue;
    if (ch === " " || ch === "\t") return i;
  }
  return -1;
}

/** All samples of one metric name, optionally filtered by label predicate. */
export function samplesOf(
  samples: PromSample[],
  name: string,
  filter?: (labels: Record<string, string>) => boolean,
): PromSample[] {
  return samples.filter((s) => s.name === name && (!filter || filter(s.labels)));
}

/**
 * Sum over all label combinations — the normal way to turn a per-model counter
 * into one fleet figure. Non-finite values are skipped (a NaN sample would
 * poison the sum).
 */
export function sumOf(samples: PromSample[], name: string, filter?: (labels: Record<string, string>) => boolean): number | null {
  let total: number | null = null;
  for (const s of samplesOf(samples, name, filter)) {
    if (!Number.isFinite(s.value)) continue;
    total = (total ?? 0) + s.value;
  }
  return total;
}

/** The single sample of a gauge series, or null when absent/ambiguous. */
export function scalarOf(samples: PromSample[], name: string, filter?: (labels: Record<string, string>) => boolean): number | null {
  const hits = samplesOf(samples, name, filter).filter((s) => Number.isFinite(s.value));
  return hits.length === 0 ? null : hits[0]!.value;
}

/**
 * Mean of a Prometheus histogram from `_sum`/`_count` alone (the standard trick
 * when you cannot read the buckets from the exposition stream). Null when the
 * count is zero — reporting "0 ms time-to-first-token" for an endpoint that has
 * served nothing would be a lie.
 */
export function histogramMean(samples: PromSample[], base: string): number | null {
  const sum = sumOf(samples, `${base}_sum`);
  const count = sumOf(samples, `${base}_count`);
  if (sum === null || count === null || count <= 0) return null;
  const mean = sum / count;
  return Number.isFinite(mean) ? mean : null;
}

/**
 * Rate between two counter snapshots. Returns null (never a negative number)
 * when either snapshot is missing, the counter went backwards (a process
 * restart — the correct answer is "no rate this interval"), or the interval is
 * not positive.
 */
export function counterRate(
  previous: number | null | undefined,
  current: number | null | undefined,
  intervalSeconds: number,
): number | null {
  if (previous === null || previous === undefined || current === null || current === undefined) return null;
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return null;
  if (current < previous) return null;
  if (intervalSeconds <= 0 || !Number.isFinite(intervalSeconds)) return null;
  return (current - previous) / intervalSeconds;
}
