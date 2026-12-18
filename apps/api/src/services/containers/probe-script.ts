/**
 * The container/workload probe (T2-13): ONE fixed, read-only /bin/sh script,
 * run over the SSH exec channel, output section-delimited with ONE base64
 * payload line per section — the same convention as patch.service.ts and
 * systemd.service.ts, so nothing a container prints can be mistaken for a
 * section marker.
 *
 * ── Agentless, and deliberately so ───────────────────────────────────────────
 * Every command below reads state that already exists on a stock host and
 * changes none of it. Nothing is installed, uploaded, registered or enabled —
 * not a sidecar, not a socket proxy, not a systemd unit, not a podman service.
 * Specifically EXCLUDED because they mutate the host or a workload:
 *
 *   docker/podman start|stop|restart|kill|rm|prune|update|commit|exec|attach
 *   docker system prune / podman system prune      (they delete things)
 *   docker system service / podman system service  (they start a listener)
 *   kubelet / kubeadm / CRI-O config inspection    (see "Kubernetes" below)
 *
 * ── Why a `--format` projection PLUS a bounded inspect projection ────────────
 * The brief offers "docker inspect on a bounded number of containers, OR a
 * --format projection". This probe does a projection of BOTH, and volume is the
 * reason:
 *
 *   `docker ps --format` is one short line per container (a few hundred bytes)
 *   and is the only place the *published* port mapping exists in printable
 *   form — but it cannot report restart count or healthcheck status.
 *
 *   Untemplated `docker inspect` emits 3–15 KB of JSON per container, so a
 *   300-container box answers with several MB — mostly environment variables,
 *   health-probe history and network internals nobody asked for, and some of it
 *   (.Config.Env) carries secrets that must never reach the database or the UI.
 *
 *   So inspect runs with a fixed six-field template, one line per container,
 *   and the section is capped on the host with `head -c` before base64. That is
 *   two orders of magnitude less text than a raw inspect, carries no
 *   secret-bearing field, and still yields restart count, health and real
 *   timestamps. The ps projection is capped the same way. Both caps report
 *   truncation upward instead of silently dropping rows.
 *
 * ── Why compose files come from labels, not from disk ────────────────────────
 * The probe *could* `cat` every docker-compose.yml it finds, but it cannot know
 * where they live without walking the filesystem (unbounded, slow, reading
 * root-owned files of unknown size) — and the one fact we need, which compose
 * project and working directory a container belongs to, is already on the
 * container as the `com.docker.compose.project` / `.project.config_files` /
 * `.project.working_dir` labels, present in the output above. So the
 * container→project→directory mapping comes from labels, and the compose FILE
 * PATH is reported from a label rather than opened. The probe reads no
 * arbitrary file.
 *
 * ── Kubernetes is out of scope, and here is why ──────────────────────────────
 * The roadmap lists "a Kubernetes operator or container-orchestration UI" as an
 * explicit non-goal, so this probe learns nothing about pods, namespaces, node
 * objects or a control plane. `crictl` appears only in its trivial form — "this
 * host exposes a CRI runtime and here are its container records" — so that
 * workloads on a containerd/CRI-O host are not invisible to the question "what
 * runs on this box". Nothing else about Kubernetes is modelled or inferred: a
 * host whose containers are created by an orchestrator is inventoried exactly as
 * its runtime reports them. If crictl is absent, needs privileges the SSH user
 * does not have, or answers with text we cannot parse, that runtime contributes
 * no rows plus a note. No second CRI tool is shelled out to, so the cost when
 * Kubernetes is genuinely absent (the common case) is one `command -v`.
 *
 * ── Graceful degradation (the property every agentless probe rests on) ───────
 * A missing binary, a refused socket, a permission-denied user, a hung tool or
 * a truncated transcript produces ZERO rows plus a reason code and the tool's
 * own words — never a plausible-looking "0 containers". Only a runtime that
 * actually answered may report zero. The classification lives in
 * `containers/parse.ts` (pure, unit-tested), not in shell.
 *
 * ── Output budget ────────────────────────────────────────────────────────────
 * Every section is capped on the host by `head -c`, the transcript is capped
 * again per stream by the SSH layer (`maxOutputBytes`), and each parser caps
 * the rows and lines it will look at. A host that answers with 500 MB of noise
 * cannot exhaust the API process.
 */

/** Hard cap on the transcript (defense in depth over the SSH stream cap). */
export const CONTAINER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Per-section caps, applied on the host with `head -c` before base64. */
const CAP_PS = 512 * 1024;
const CAP_INSPECT = 1024 * 1024;
const CAP_CRI = 512 * 1024;
const CAP_ERR = 1024;

/** Wall-clock budget per tool invocation on the host (coreutils `timeout`). */
const TOOL_TIMEOUT_SEC = 20;

/**
 * Maximum containers the inspect batch is asked about. Containers past this
 * still appear from the `ps` projection, but without restart count/health; the
 * scan reports that explicitly rather than implying "these have no restarts".
 */
export const CONTAINER_INSPECT_MAX_IDS = 1500;

/**
 * Fixed inspect projection — field order is the parser's contract, and `json
 * .Mounts` is deliberately LAST so a mount list cannot shift earlier columns.
 * Deliberately absent: `.Config.Env`, `.Config.Cmd`, `.Args` (secrets and full
 * command lines live there, and nobody asked for them) and `.Config.Labels`
 * (already carried by the ps projection).
 */
export const INSPECT_PROJECTION =
  "{{.Id}}\t{{.RestartCount}}\t{{.State.StartedAt}}\t{{.Created}}\t" +
  "{{if .State.Health}}{{.State.Health.Status}}{{end}}\t{{json .Mounts}}";

/** Fixed `ps` projection; `{{.Labels}}` last (the least predictable field). */
export const PS_PROJECTION =
  "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t" +
  "{{.CreatedAt}}\t{{.Ports}}\t{{.Labels}}";

/** Shell single-quote, with the standard embedded-quote escape. */
function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const PRELUDE = [
  "set +e",
  "exec </dev/null",
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "export PATH",
  "LC_ALL=C",
  "export LC_ALL",
  // Never let an inherited env var change what the CLIs print, and never let a
  // DOCKER_HOST from the SSH environment silently point the probe at a
  // different daemon than the one the operator means.
  "unset DOCKER_API_VERSION DOCKER_HOST DOCKER_CONTEXT DOCKER_COMPOSE_COMPATIBILITY CONTAINER_HOST",
  "PODMAN_COLORS=0",
  "export PODMAN_COLORS",
  "command -v base64 >/dev/null 2>&1 || { printf '===FATAL:NO_BASE64===\\n'; exit 3; }",
  "W=$(mktemp -d 2>/dev/null) || { printf '===FATAL:MKTEMP===\\n'; exit 3; }",
  "trap 'rm -rf \"$W\"' EXIT INT TERM HUP",
  "b64() { base64 | tr -d '\\n'; echo; }",
  "emit() { printf '===%s===\\n' \"$1\"; }",
  "emitv() { emit \"$1\"; printf '%s\\n' \"$2\" | head -c \"$3\" | b64; }",
  // tw <cmd…> — run under a wall-clock cap when coreutils timeout works. The
  // `timeout -k 1 5 true` check matters: BusyBox ships a timeout without -k
  // (and a different syntax), which would otherwise fail before anything ran.
  `tw() { if command -v timeout >/dev/null 2>&1 && timeout -k 1 5 true >/dev/null 2>&1; then timeout ${TOOL_TIMEOUT_SEC} "$@"; else "$@"; fi; }`,
].join("\n");

/**
 * The reachability + list + bounded-inspect block for one CLI (`docker` or
 * `podman`).
 *
 * - `X_P`     the binary's path — empty means NOT INSTALLED (a true zero for
 *             this runtime), distinct in kind from "installed but refused".
 * - `X_RC`    exit code of the cheapest call that proves the engine answers.
 *             For docker that means the daemon; podman is daemonless, so
 *             "the CLI works" IS the reachability answer for it.
 * - `X_OKERR` that call's stderr, so the UI can quote the engine's own words
 *             ("permission denied while trying to connect to the Docker daemon
 *             socket", "cannot connect to Podman socket", …).
 * - `X_PS` / `X_INSPECT` stay EMPTY when the engine refused, which is what
 *             lets the parser tell "nothing is running" from "we were not
 *             allowed to look".
 */
function runtimeBlock(binary: "docker" | "podman"): string[] {
  const up = binary.toUpperCase();
  const psFmt = `${binary} ps --no-trunc --all --format ${sq(PS_PROJECTION)}`;
  const inspectFmt = `${binary} inspect --format ${sq(INSPECT_PROJECTION)}`;
  return [
    `# ── ${binary} ─────────────────────────────────────────────────────────────`,
    `emit ${up}_P`,
    `_P=$(command -v ${binary} 2>/dev/null || true)`,
    `emitv ${up}_P "$_P" 1024`,
    `emit ${up}_RC`,
    `if [ -n "$_P" ]; then`,
    `  tw ${binary} version -f '{{.Server.Version}}' >/dev/null 2>"$W/${up}.ok"; _rc=$?`,
    `else`,
    `  _rc=127`,
    `  : >"$W/${up}.ok"`,
    `fi`,
    `emitv ${up}_RC "$_rc" 16`,
    `emit ${up}_OKERR`,
    `head -c ${CAP_ERR} "$W/${up}.ok" 2>/dev/null | b64`,
    `emit ${up}_PS`,
    `emit ${up}_INSPECT`,
    `if [ "$_rc" = 0 ]; then`,
    `  tw ${psFmt} 2>/dev/null | head -c ${CAP_PS} | b64`,
    `  # Ids come from the tool itself (hex), never from caller input, and are`,
    `  # passed as ARGV to ONE batched inspect call. xargs runs under the`,
    `  # time-budget wrapper (xargs itself is the external command — a shell`,
    `  # function could not be exec'd by xargs), and head -n bounds the batch.`,
    `  _ids=$(tw ${binary} ps -q --all 2>/dev/null)`,
    `  if [ -n "$_ids" ]; then`,
    `    printf '%s\\n' "$_ids" | head -n ${CONTAINER_INSPECT_MAX_IDS} | tw xargs ${binary} inspect --format ${sq(INSPECT_PROJECTION)} 2>/dev/null | head -c ${CAP_INSPECT} | b64`,
    `  else`,
    `    printf '\\n' | b64`,
    `  fi`,
    `else`,
    `  printf '\\n' | b64`,
    `  printf '\\n' | b64`,
    `fi`,
  ].join("\n");
}

/**
 * crictl in its trivial form only: does this host expose a CRI runtime, and what
 * container records does it report? JSON rather than the table, because the
 * table's column set changes between releases. Parse failure ⇒ no rows plus a
 * note. See the Kubernetes paragraph in the header — this is the entire extent
 * of orchestrator awareness in RackMap, on purpose.
 */
function criBlock(): string[] {
  return [
    "# ── CRI (containerd / CRI-O): list-only, no orchestration awareness ───────",
    "emit CRI_P",
    "_C=$(command -v crictl 2>/dev/null || true)",
    'emitv CRI_P "$_C" 1024',
    "emit CRI_JSON",
    "emit CRI_ERR",
    "if [ -n \"$_C\" ]; then",
    `  tw crictl ps --all -o json 2>"$W/cri" | head -c ${CAP_CRI} | b64`,
    `  head -c ${CAP_ERR} "$W/cri" 2>/dev/null | b64`,
    "else",
    "  printf '\\n' | b64",
    "  printf '\\n' | b64",
    "fi",
  ].join("\n");
}

/**
 * Builds the probe. **No caller-supplied value reaches this function** — the
 * script is a constant, exactly like buildGpuProbeScript() and
 * buildPatchScanScript() (which take only fixed switches).
 */
export function buildContainerProbeScript(): string {
  return [PRELUDE, "", runtimeBlock("docker"), "", runtimeBlock("podman"), "", criBlock(), "", "emit END", ""].join("\n");
}

/** Sections buildContainerProbeScript can emit. Unknown ones are ignored. */
export const CONTAINER_SECTION_NAMES = [
  "DOCKER_P",
  "DOCKER_RC",
  "DOCKER_OKERR",
  "DOCKER_PS",
  "DOCKER_INSPECT",
  "PODMAN_P",
  "PODMAN_RC",
  "PODMAN_OKERR",
  "PODMAN_PS",
  "PODMAN_INSPECT",
  "CRI_P",
  "CRI_JSON",
  "CRI_ERR",
  "END",
] as const;

export type ContainerSectionName = (typeof CONTAINER_SECTION_NAMES)[number];
