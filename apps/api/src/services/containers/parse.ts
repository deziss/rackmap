/**
 * Pure parsing of the container probe transcript (see probe-script.ts for the
 * protocol). NOTHING here touches the network or the database: the entire
 * contract that "a missing tool / a refusal / truncated output yields zero rows
 * plus a reason, never a plausible zero" lives in these functions and is
 * unit-tested against handwritten transcripts (containers-parse-fixtures).
 *
 * The transcript is section-delimited (`===NAME===` followed by ONE base64
 * line), so anything a container prints — including a line that literally
 * reads `===DOCKER_PS===` — travels base64-encoded inside a payload and can
 * never forge a section boundary.
 */

import type { ContainerNoDataReason, ContainerRuntime } from "@inv/shared";

/** Rows per runtime beyond this are dropped with a note (defense in depth). */
export const CONTAINER_MAX_PARSE_ROWS = 5000;
/** Rows beyond this are not STORED (status reports storedTruncated=true). */
export const CONTAINER_MAX_STORED_ROWS = 2000;
/** Mount entries kept per container; each path clipped to 240 chars. */
export const CONTAINER_MAX_MOUNTS = 30;
export const CONTAINER_MAX_PORTS = 60;
/** Label string cap before we stop collecting compose labels for a row. */
const CONTAINER_MAX_LABEL_CHARS = 8 * 1024;

const MAX_TRANSCRIPT_LINES = 200_000;

/** Matches a section header line and nothing else (same convention as gpu). */
const SECTION_RE = /^===([A-Z0-9_]+)===\s*$/;
const FATAL_RE = /^===FATAL:([A-Z0-9_]+)===\s*$/;

export interface ContainerMount {
  type: string | null;
  source: string | null;
  destination: string | null;
}

export interface ParsedContainerRow {
  runtime: ContainerRuntime;
  /** Id as reported (`--no-trunc` for docker/podman; crictl ids are clipped). */
  containerId: string;
  name: string;
  /** Full image reference as the runtime prints it. */
  image: string;
  imageBase: string | null;
  imageTag: string | null;
  /** Lower-cased runtime state: running | exited | created | paused | … */
  state: string;
  statusLine: string | null;
  health: string | null;
  /** Null = the runtime did not answer (inspect missing/capped). 0 is a real 0. */
  restarts: number | null;
  startedAt: Date | null;
  createdAt: Date | null;
  ports: string[];
  mounts: ContainerMount[];
  composeProject: string | null;
  composeDir: string | null;
}

export interface RuntimeOutcome {
  runtime: ContainerRuntime;
  /** The CLI binary exists on the host. */
  installed: boolean;
  /** The CLI answered the list call — the ONLY condition for a true zero. */
  answered: boolean;
  rows: ParsedContainerRow[];
  malformedRows: number;
  truncatedPs: boolean;
  truncatedInspect: boolean;
}

export interface ParsedContainerScan {
  outcomes: RuntimeOutcome[];
  /** Merged rows across runtimes, capped at CONTAINER_MAX_STORED_ROWS. */
  rows: ParsedContainerRow[];
  /** True when rows were dropped for the storage cap. */
  storedTruncated: boolean;
  /** Any runtime hit a host-side section cap. */
  outputTruncated: boolean;
  uid: number | null;
  /** The probe prelude died (no base64 / no mktemp); nothing was collected. */
  fatal: string | null;
  /** The transcript itself was cut by the SSH layer (no ===END===). */
  transcriptTruncated: boolean;
  /** Fleet-of-runtimes zero-rows explanation, or null when rows exist. */
  reason: ContainerNoDataReason | null;
  /** Operator-facing sentence quoting the tools' own words. */
  reasonDetail: string | null;
  notes: string[];
}

/** Splits a transcript into sections. Unknown sections are kept but ignored. */
export function containerSections(raw: string): { sections: Record<string, string[]>; fatal: string | null; sawEnd: boolean } {
  const sections: Record<string, string[]> = {};
  let fatal: string | null = null;
  let sawEnd = false;
  let current = "";
  let lines = 0;
  for (const line of raw.split("\n")) {
    if (++lines > MAX_TRANSCRIPT_LINES) break;
    const f = line.match(FATAL_RE);
    if (f) {
      fatal = f[1]!;
      current = "";
      continue;
    }
    const m = line.match(SECTION_RE);
    if (m) {
      current = m[1]!;
      if (current === "END") sawEnd = true;
      sections[current] ??= [];
      continue;
    }
    if (current && current !== "END") {
      const bucket = sections[current]!;
      if (bucket.length < CONTAINER_MAX_PARSE_ROWS + 4) bucket.push(line);
    }
  }
  return { sections, fatal, sawEnd };
}

function b64(s: Record<string, string[]>, name: string): string {
  const payload = (s[name] ?? []).join("");
  if (!payload) return "";
  if (!/^[A-Za-z0-9+/=\r\n]*$/.test(payload)) return "";
  try {
    return Buffer.from(payload, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function b64Text(s: Record<string, string[]>, name: string): string {
  return b64(s, name).trim();
}

/** `0`/`42` → number; anything else (empty, "12abc", negative) → null. */
export function parseNonNegInt(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,12}$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Timestamps arrive in three shapes:
 * - RFC3339(nanos) from inspect State (`2026-12-17T13:50:12.593037118Z`)
 * - docker/podman ps CreatedAt (`2026-12-17 13:50:12 +0000 UTC`)
 * - epoch nanoseconds as a JSON number (crictl `created`)
 * The zero time `0001-01-01T00:00:00Z` (never-started containers answer with
 * it) is NOT a timestamp and becomes null.
 */
export function parseRuntimeTimestamp(value: unknown): Date | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Epoch by magnitude: 10 digits seconds, up to 14 ms, more nanoseconds
    // (crictl prints ns; the value exceeds Number.MAX_SAFE_INTEGER, so the
    // millisecond error is uninteresting and only the window is checked).
    const ms = value < 1e11 ? value * 1000 : value < 1e15 ? value : value / 1e6;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    const y = d.getUTCFullYear();
    return y >= 1990 && y <= 2100 ? d : null;
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s || s === "0001-01-01T00:00:00Z") return null;
  if (/^\d{10,19}$/.test(s)) return parseRuntimeTimestamp(Number(s));
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-]\d{4}) UTC$/);
  if (m) {
    const offset = m[7] === "+0000" ? "Z" : `${m[7]!.slice(0, 3)}:${m[7]!.slice(3)}`;
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${offset === "Z" ? "Z" : offset}`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const iso = s.length > 23 ? s.replace(/\.\d+Z?$/, (z) => z.slice(0, 4) + (z.endsWith("Z") ? "Z" : "")) : s;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const z = d.toISOString();
  return z.startsWith("0001-01-01") ? null : d;
}

/**
 * Splits an image reference into base + tag. Handles
 * `redis:7`, `ghcr.io/a/b:1.2`, `localhost:5000/x` (registry port is NOT a
 * tag), `busybox@sha256:…` and bare `nginx`.
 */
export function splitImageRef(ref: string): { imageBase: string | null; imageTag: string | null } {
  let base = ref.trim();
  if (!base) return { imageBase: null, imageTag: null };
  let digest: string | null = null;
  const at = base.indexOf("@");
  if (at !== -1) {
    digest = base.slice(at + 1);
    base = base.slice(0, at);
  }
  const slash = base.lastIndexOf("/");
  const colon = base.lastIndexOf(":");
  let tag: string | null = null;
  if (colon > slash) {
    tag = base.slice(colon + 1);
    base = base.slice(0, colon);
  }
  if (!base) return { imageBase: null, imageTag: null };
  const hadTagOrDigest = tag !== null || digest !== null;
  return { imageBase: hadTagOrDigest ? base : null, imageTag: tag };
}

/**
 * `docker ps --format` labels arrive as `k=v,k=v`. Values containing commas
 * (com.docker.compose.project.config_files is a comma-separated list by
 * design) break naive splitting, so a fragment without `=` is appended to the
 * previous value. That is lossy only for exotic keys we do not read; the
 * project/working_dir labels we need never contain commas.
 */
export function parseLabelString(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = input.length > CONTAINER_MAX_LABEL_CHARS ? input.slice(0, CONTAINER_MAX_LABEL_CHARS) : input;
  if (!src.trim()) return out;
  let lastKey: string | null = null;
  for (const piece of src.split(",")) {
    const eq = piece.indexOf("=");
    if (eq <= 0) {
      if (lastKey && piece.length) out[lastKey] = `${out[lastKey]},${piece}`;
      continue;
    }
    // Skip a quoted fragment start like `key="v` — quotes are data, stripped.
    const key = piece.slice(0, eq).replace(/^"/, "");
    let value = piece.slice(eq + 1);
    if (value.startsWith('"')) value = value.slice(1);
    if (value.endsWith('"')) value = value.slice(0, -1);
    out[key] = value;
    lastKey = key;
  }
  return out;
}

const COMPOSE_PROJECT_KEYS = ["com.docker.compose.project", "io.podman.compose.project", "podman-compose_project"];

function composeFromLabels(labels: Record<string, string>): { project: string | null; dir: string | null } {
  let project: string | null = null;
  for (const k of COMPOSE_PROJECT_KEYS) {
    const v = labels[k];
    if (v && v.trim()) {
      project = v.trim().slice(0, 200);
      break;
    }
  }
  const dir =
    labels["com.docker.compose.project.working_dir"] ?? labels["io.podman.compose.project.working_dir"] ?? null;
  return { project, dir: dir ? dir.slice(0, 500) : null };
}

export function parsePortList(raw: string): string[] {
  const parts = raw
    .split(/,\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p.length <= 200)
    .slice(0, CONTAINER_MAX_PORTS);
  return parts;
}

/** One `ps` projection line (8 tab-separated fields, Labels last). */
export function parsePsLine(line: string, runtime: ContainerRuntime): ParsedContainerRow | null {
  const f = line.split("\t");
  if (f.length < 8) return null;
  const containerId = (f[0] ?? "").trim();
  const name = (f[1] ?? "").trim();
  const image = (f[2] ?? "").trim();
  const state = (f[3] ?? "").trim().toLowerCase();
  // Id+state are the fields every consumer needs; without them the row is
  // not trustworthy enough to store (malformed/nested output from a mock).
  if (!/^[0-9a-fA-F]{4,128}$/.test(containerId) || !state || state.length > 24) return null;
  const { imageBase, imageTag } = splitImageRef(image);
  const { project, dir } = composeFromLabels(parseLabelString(f[7] ?? ""));
  const short = containerId.length > 12 ? containerId.slice(0, 12) : containerId;
  return {
    runtime,
    containerId: short,
    name: (name || short).slice(0, 255),
    image: (image || "unknown").slice(0, 512),
    imageBase,
    imageTag,
    state,
    statusLine: (f[4] ?? "").trim().slice(0, 240) || null,
    health: null,
    restarts: null,
    startedAt: null,
    createdAt: parseRuntimeTimestamp(f[5] ?? ""),
    ports: parsePortList(f[6] ?? ""),
    mounts: [],
    composeProject: project,
    composeDir: dir,
  };
}

interface InspectEntry {
  restarts: number | null;
  startedAt: Date | null;
  health: string | null;
  mounts: ContainerMount[];
}

function clip(s: unknown, n: number): string | null {
  if (typeof s !== "string") return null;
  const t = s.trim();
  return t ? (t.length > n ? `${t.slice(0, n)}…` : t) : null;
}

/**
 * One inspect projection line: `Id \t RestartCount \t json(State) \t
 * json(Mounts)`. StartedAt/Health are pulled OUT of the State object (see
 * probe-script.ts: docker 29 cannot template .State.Health directly) and the
 * rest of State — including the healthcheck Log, which echoes probe command
 * output — is parsed away and never stored.
 */
export function parseInspectLine(line: string): { id: string; entry: InspectEntry } | null {
  const f = line.split("\t");
  if (f.length < 4) return null;
  const id = (f[0] ?? "").trim();
  if (!/^[0-9a-fA-F]{4,128}$/.test(id)) return null;
  let state: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(f[2] ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  let mounts: ContainerMount[] = [];
  try {
    const parsed: unknown = JSON.parse(f[3] ?? "[]");
    if (Array.isArray(parsed)) {
      mounts = parsed
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
        .slice(0, CONTAINER_MAX_MOUNTS)
        .map((m) => ({
          type: clip(m.Type, 32),
          source: clip(m.Source, 240) ?? clip(m.Name, 240),
          destination: clip(m.Destination, 240),
        }));
    }
  } catch {
    mounts = [];
  }
  const healthRaw = state.Health;
  const health =
    healthRaw && typeof healthRaw === "object" && typeof (healthRaw as Record<string, unknown>).Status === "string"
      ? clip((healthRaw as Record<string, unknown>).Status, 32)?.toLowerCase() ?? null
      : null;
  return {
    id: id.slice(0, 12).toLowerCase(),
    entry: {
      restarts: parseNonNegInt(f[1] ?? ""),
      startedAt: parseRuntimeTimestamp(state.StartedAt),
      health,
      mounts,
    },
  };
}

/** Merges inspect entries onto ps rows by short id; unmatched rows keep nulls. */
export function mergeInspect(rows: ParsedContainerRow[], inspectText: string): { rows: ParsedContainerRow[]; inspected: number } {
  const byId = new Map<string, InspectEntry>();
  let inspected = 0;
  for (const line of inspectText.split("\n").slice(0, CONTAINER_MAX_PARSE_ROWS)) {
    if (!line.trim()) continue;
    const e = parseInspectLine(line);
    if (!e) continue;
    byId.set(e.id, e.entry);
    inspected++;
  }
  for (const r of rows) {
    const hit = byId.get(r.containerId.toLowerCase());
    if (!hit) continue;
    r.restarts = hit.restarts;
    r.startedAt = hit.startedAt;
    r.health = hit.health;
    r.mounts = hit.mounts;
  }
  return { rows, inspected };
}

/** crictl `ps --all -o json` → rows. Parse failure yields zero rows + note. */
export function parseCrictlJson(text: string): { rows: ParsedContainerRow[]; note: string | null } {
  const trimmed = text.trim();
  if (!trimmed) return { rows: [], note: null };
  let doc: unknown;
  try {
    doc = JSON.parse(trimmed);
  } catch {
    return { rows: [], note: "crictl answered with text that is not valid JSON (crictl too old, or its output truncated)" };
  }
  const list = (doc as { containers?: unknown })?.containers;
  if (!Array.isArray(list)) return { rows: [], note: "crictl JSON had no `containers` array" };
  const rows: ParsedContainerRow[] = [];
  for (const item of list.slice(0, CONTAINER_MAX_PARSE_ROWS)) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" ? c.id.trim() : "";
    if (!/^[0-9a-fA-F]{4,128}$/.test(id)) continue;
    const labels = (c.labels && typeof c.labels === "object" && !Array.isArray(c.labels) ? c.labels : {}) as Record<string, unknown>;
    const labelRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(labels)) if (typeof v === "string") labelRecord[k] = v;
    const { project, dir } = composeFromLabels(labelRecord);
    const image = c.image && typeof c.image === "object" ? (c.image as Record<string, unknown>).image : null;
    const stateRaw = typeof c.state === "string" ? c.state : "";
    const state = stateRaw.toLowerCase().replace(/^container_/, "");
    const short = id.slice(0, 12).toLowerCase();
    rows.push({
      runtime: "cri",
      containerId: short,
      name: (typeof c.name === "string" && c.name.trim() ? c.name.trim() : short).slice(0, 255),
      image: (typeof image === "string" && image.trim() ? image.trim() : "unknown").slice(0, 512),
      ...splitImageRef(typeof image === "string" ? image : ""),
      state: state || "unknown",
      statusLine: stateRaw ? stateRaw.slice(0, 240) : null,
      health: null,
      restarts: null,
      startedAt: null,
      createdAt: parseRuntimeTimestamp(c.created),
      ports: [],
      mounts: [],
      composeProject: project,
      composeDir: dir,
    });
  }
  return { rows, note: null };
}

/**
 * Turns a tool's own stderr into the operator's answer, quoting the tool.
 * Order matters: "permission denied while trying to connect to the Docker
 * daemon socket" is a MEMBERSHIP problem (fix: add the user to the group),
 * not a dead daemon — it must classify as permission_denied.
 */
export function classifyRuntimeFailure(stderr: string, exitCode: number | null): { reason: ContainerNoDataReason; detail: string } {
  const words = stderr.replace(/\s+/g, " ").trim().slice(0, 400);
  const q = words ? ` (${words})` : "";
  if (/\bpermission denied\b|eacces|connect to .*daemon socket/i.test(words) && !/no such file/i.test(words)) {
    return {
      reason: "permission_denied",
      detail: `Permission denied talking to the container runtime — is the SSH user in the docker group (for podman, is a rootless engine set up)?${q}`,
    };
  }
  if (exitCode === 124 || exitCode === 137) {
    return { reason: "probe_failed", detail: `The runtime command hit its wall-clock budget on the host and was killed.${q}` };
  }
  if (/cannot connect to the docker daemon|is the docker daemon running|connection refused|cannot connect to podman|no such file or directory|could not reach a remote|connection reset|broken pipe/i.test(words) || /sock/.test(words)) {
    return {
      reason: "daemon_unreachable",
      detail: `The container engine did not answer — the daemon may not be running, or its socket is at a non-default location.${words ? ` The tool said: ${words}` : ""}`,
    };
  }
  if (/json|template|parse|unsupported/i.test(words)) {
    return { reason: "probe_failed", detail: `The runtime CLI ran but its reply could not be read (very old or very new CLI?).${q}` };
  }
  return {
    reason: "probe_failed",
    detail: `The container runtime command failed${exitCode !== null ? ` (exit ${exitCode})` : ""}.${words ? ` It said: ${words}` : ""}`,
  };
}

interface RuntimeSections {
  p: string;
  rc: string;
  prc: string;
  err: string;
  trunc: string;
  ps: string;
  inspect: string;
}

function readRuntimeSections(s: Record<string, string[]>, up: "DOCKER" | "PODMAN"): RuntimeSections {
  return {
    p: b64Text(s, `${up}_P`),
    rc: b64Text(s, `${up}_RC`),
    prc: b64Text(s, `${up}_PRC`),
    err: b64Text(s, `${up}_ERR`),
    trunc: b64Text(s, `${up}_T`),
    ps: b64(s, `${up}_PS`),
    inspect: b64(s, `${up}_INSPECT`),
  };
}

export interface ScanParseOptions {
  /** True when the SSH layer reported that stdout was cut (no END seen). */
  transcriptTruncated?: boolean;
}

/**
 * The single entry point: transcript text in, rows-or-reason out. See the
 * long header in probe-script.ts for what each section guarantees.
 */
export function parseContainerScan(raw: string, opts: ScanParseOptions = {}): ParsedContainerScan {
  const { sections: s, fatal, sawEnd } = containerSections(raw);
  const transcriptTruncated = opts.transcriptTruncated === true || !sawEnd;
  const uidRaw = b64Text(s, "UID");
  const uid = parseNonNegInt(uidRaw ?? "");

  const notes: string[] = [];
  const outcomes: RuntimeOutcome[] = [];

  const collectRuntime = (runtime: "docker" | "podman"): RuntimeOutcome => {
    const sec = readRuntimeSections(s, runtime.toUpperCase() as "DOCKER" | "PODMAN");
    const installed = sec.p.length > 0;
    const rc = parseNonNegInt(sec.rc);
    const prc = parseNonNegInt(sec.prc);
    const truncFlags = sec.trunc.split("\n").map((x) => x.trim()).filter(Boolean);
    const truncatedPs = truncFlags.includes("ps");
    const truncatedInspect = truncFlags.includes("inspect");
    const listFailed = rc === 0 && prc !== 0; // includes prc === null (unreadable)
    const outcome: RuntimeOutcome = {
      runtime,
      installed,
      // A TRUE zero requires the LIST call itself to have answered 0. Version
      // answering while ps fails (rootless podman against root's engine) is a
      // refusal in kind, not a zero.
      answered: installed && rc === 0 && !listFailed,
      rows: [],
      malformedRows: 0,
      truncatedPs,
      truncatedInspect,
    };
    if (!installed || !outcome.answered) return outcome;
    let saw = 0;
    for (const line of sec.ps.split("\n").slice(0, CONTAINER_MAX_PARSE_ROWS)) {
      if (!line.trim()) continue;
      const row = parsePsLine(line, runtime);
      if (row) {
        outcome.rows.push(row);
      } else if (/\S/.test(line)) {
        outcome.malformedRows++;
      }
      if (++saw >= CONTAINER_MAX_PARSE_ROWS) {
        notes.push(`${runtime}: only the first ${CONTAINER_MAX_PARSE_ROWS} list rows were read`);
        break;
      }
    }
    if (outcome.malformedRows > 0) notes.push(`${runtime}: ${outcome.malformedRows} list row(s) were malformed and skipped`);
    mergeInspect(outcome.rows, sec.inspect);
    if (truncatedInspect) notes.push(`${runtime}: the inspect section hit the host-side output cap — some containers have no restart count/health (shown as empty, NOT as zero)`);
    if (truncatedPs) notes.push(`${runtime}: the container list itself hit the host-side output cap — the inventory is incomplete`);
    return outcome;
  };

  outcomes.push(collectRuntime("docker"));
  outcomes.push(collectRuntime("podman"));

  // CRI: list-only. See probe-script.ts — this is the entire Kubernetes surface.
  {
    const p = b64Text(s, "CRI_P");
    const rc = parseNonNegInt(b64Text(s, "CRI_RC"));
    const truncFlags = b64Text(s, "CRI_T").split("\n").map((x) => x.trim()).filter(Boolean);
    const jsonText = b64(s, "CRI_JSON");
    const outcome: RuntimeOutcome = { runtime: "cri", installed: p.length > 0, answered: false, rows: [], malformedRows: 0, truncatedPs: truncFlags.includes("json"), truncatedInspect: false };
    if (outcome.installed && rc === 0) {
      outcome.answered = true;
      const parsed = parseCrictlJson(jsonText);
      outcome.rows = parsed.rows;
      if (parsed.note) notes.push(parsed.note);
      if (truncFlags.includes("json") && !parsed.rows.length) notes.push("crictl output hit the host-side cap and left nothing parseable — no CRI rows were taken");
    }
    outcomes.push(outcome);
  }

  // Merge across runtimes. The same id cannot legitimately appear under two
  // engines (different id spaces), but a podman talking to a docker-compatible
  // socket could double-report — keep the first runtime seen in order
  // docker > podman > cri and note the duplicate.
  const rows: ParsedContainerRow[] = [];
  const seen = new Set<string>();
  for (const o of outcomes) {
    for (const r of o.rows) {
      const key = `${r.runtime}:${r.containerId}`;
      if (seen.has(key)) continue;
      const cross = rows.find((x) => x.containerId === r.containerId);
      if (cross) {
        notes.push(`container ${r.containerId} was reported by both ${cross.runtime} and ${r.runtime}; kept the ${cross.runtime} row`);
        continue;
      }
      seen.add(key);
      rows.push(r);
    }
  }

  const storedTruncated = rows.length > CONTAINER_MAX_STORED_ROWS;
  const storedRows = storedTruncated ? rows.slice(0, CONTAINER_MAX_STORED_ROWS) : rows;
  if (storedTruncated) notes.push(`only the first ${CONTAINER_MAX_STORED_ROWS} containers are stored (host reported more)`);

  const outputTruncated = outcomes.some((o) => o.truncatedPs || o.truncatedInspect);

  let reason: ContainerNoDataReason | null = null;
  let reasonDetail: string | null = null;
  if (fatal) {
    reason = "probe_failed";
    reasonDetail =
      fatal === "NO_BASE64"
        ? "The host has no base64 command, which the container inventory needs"
        : fatal === "MKTEMP"
          ? "The probe could not create a temp directory on the host"
          : `The probe script stopped on the host (${fatal})`;
  } else if (storedRows.length === 0) {
    const anyInstalled = outcomes.some((o) => o.installed);
    const refusal = outcomes.find((o) => o.installed && !o.answered);
    if (transcriptTruncated) {
      reason = "output_truncated";
      reasonDetail = "The probe response was cut off in transit before it finished; a partial inventory would be a lie, so nothing was taken from it.";
    } else if (!anyInstalled) {
      reason = "no_runtime_found";
      reasonDetail = "No container runtime found on this host (looked for docker, podman and crictl). This is not a scan failure — the host simply does not run containers.";
    } else if (refusal) {
      const up = refusal.runtime === "cri" ? "CRI" : refusal.runtime.toUpperCase();
      const errText = b64Text(s, refusal.runtime === "cri" ? "CRI_ERR" : `${up}_ERR`);
      const engineRc = parseNonNegInt(b64Text(s, refusal.runtime === "cri" ? "CRI_RC" : `${up}_RC`)) ?? null;
      // The engine answered version but the LIST call failed (rootless podman
      // against root's engine) — classify with the LIST exit code and words.
      const listRc = parseNonNegInt(b64Text(s, `${up}_PRC`));
      const effectiveRc = refusal.runtime !== "cri" && engineRc === 0 && listRc !== 0 ? (listRc ?? null) : engineRc;
      const c = classifyRuntimeFailure(errText, effectiveRc);
      reason = c.reason;
      reasonDetail = `${refusal.runtime === "cri" ? "crictl" : refusal.runtime}: ${c.detail}`;
      if (refusal.truncatedPs) {
        reason = "output_truncated";
        reasonDetail = "The container list exceeded the probe output cap before any row could be read; nothing was inventoried.";
      }
    } else if (outputTruncated) {
      reason = "output_truncated";
      reasonDetail = "Every runtime answered, but each one's output exceeded the probe's caps before a readable row arrived; nothing was inventoried.";
    }
    // else: every runtime answered and truly reported zero rows. No reason.
  }

  if (uid !== null && uid !== 0) {
    notes.push("the probe answered as a non-root user: it sees the docker daemon only if this user is in the docker group, and rootless podman only for THIS user — containers owned by other users are not in this inventory");
  }

  return {
    outcomes,
    rows: storedRows,
    storedTruncated,
    outputTruncated,
    uid,
    fatal,
    transcriptTruncated,
    reason,
    reasonDetail,
    notes,
  };
}
