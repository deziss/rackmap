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
 * not a sidecar, not a socket proxy, not a systemd unit, not a podman
 * service. Specifically EXCLUDED because they mutate the host or a workload:
 *
 *   docker/podman start|stop|restart|kill|rm|prune|update|commit|exec|attach
 *   docker system prune / podman system prune      (they delete things)
 *   docker system service / podman system service  (they start a listener)
 *   kubelet / kubeadm / CRI-O config inspection    (see "Kubernetes" below)
 *
 * ── Why a `--format` projection PLUS a bounded inspect projection ────────────
 * The brief offers "docker inspect on a bounded number of containers, OR a
 * --format projection". This probe does a projection of BOTH, and volume is
 * the reason:
 *
 *   `docker ps --format` is one short line per container (a few hundred
 *   bytes) and is the only place the *published* port mapping exists in
 *   printable form — but it cannot report restart count or health status.
 *
 *   Untemplated `docker inspect` emits 3–15 KB of JSON per container, so a
 *   300-container box answers with several MB — mostly environment variables,
 *   health-probe history and network internals nobody asked for, and some of
 *   it (.Config.Env) carries secrets that must never reach the database or
 *   the UI.
 *
 *   So inspect runs with a fixed six-field template, one line per container,
 *   and the section is capped on the host before base64 — two orders of
 *   magnitude less text than a raw inspect, no secret-bearing field, and it
 *   still yields restart count, health and real timestamps. The ps projection
 *   is capped the same way. Each runtime gets a `X_T` section listing which
 *   payload sections hit the host-side cap ("ps", "inspect"), so truncation
 *   is reported upward instead of silently dropping rows.
 *
 * ── Why compose files come from labels, not from disk ────────────────────────
 * The probe *could* `cat` every docker-compose.yml it finds, but it cannot
 * know where they live without walking the filesystem (unbounded, slow,
 * reading root-owned files of unknown size) — and the one fact we need,
 * which compose project and working directory a container belongs to, is
 * already on the container as the `com.docker.compose.project` /
 * `.project.working_dir` labels, present in the ps projection above. So the
 * container→project→directory mapping comes from labels and the probe reads
 * no arbitrary file.
 *
 * ── Kubernetes is out of scope, and here is why ──────────────────────────────
 * The roadmap lists "a Kubernetes operator or container-orchestration UI" as
 * an explicit non-goal, so this probe learns nothing about pods, namespaces,
 * node objects or a control plane. `crictl` appears only in its trivial form
 * — "this host exposes a CRI runtime and here are its container records" —
 * so that workloads on a containerd/CRI-O host are not invisible to the
 * question "what runs on this box". Nothing else about Kubernetes is modelled
 * or inferred: a host whose containers are created by an orchestrator is
 * inventoried exactly as its runtime reports them. If crictl is absent, needs
 * privileges the SSH user does not have, or answers with text we cannot
 * parse, that runtime contributes no rows plus a note. No second CRI tool is
 * shelled out to, so the cost when Kubernetes is genuinely absent (the
 * common case) is one `command -v`.
 *
 * ── Graceful degradation (the property every agentless probe rests on) ───────
 * A missing binary, a refused socket, a permission-denied user, a hung tool
 * or a truncated transcript produces ZERO rows plus a reason code and the
 * tool's own words — never a plausible-looking "0 containers". Only a runtime
 * that actually answered may report zero. The classification lives in
 * `containers/parse.ts` (pure, unit-tested), not in shell.
 *
 * ── Output budget ────────────────────────────────────────────────────────────
 * Every section is capped on the host with `head -c` before base64, the
 * transcript is capped again per stream by the SSH layer
 * (`maxOutputBytes`), and each parser caps the rows and lines it will look
 * at. A host that answers with 500 MB of noise cannot exhaust the API
 * process.
 */

/** Hard cap on the transcript (defense in depth over the SSH stream cap). */
export const CONTAINER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Per section, on the host (before base64). */
const CAP_PS = 512 * 1024;
const CAP_INSPECT = 1024 * 1024;
const CAP_CRI = 512 * 1024;
const CAP_ERR = 1024;

/** Wall-clock budget per tool invocation on the host (coreutils `timeout`). */
const TOOL_TIMEOUT_SEC = 20;

/**
 * Maximum containers the inspect batch is asked about. Containers past this
 * still appear from the `ps` projection, but without restart count/health;
 * the parser reports that explicitly instead of implying "no restarts".
 */
export const CONTAINER_INSPECT_MAX_IDS = 1500;

/**
 * Fixed inspect projection — field order is the parser's contract. Health is
 * NOT asked for as `.State.Health.Status` or `{{if .State.Health}}…` because
 * Docker 29 evaluates inspect templates with Go's missingkey=error: EVERY
 * direct reference to `.State.Health` — even wrapped in `json` — aborts that
 * container's row with "map has no entry for key Health" on containers that
 * have no healthcheck (verified against a live 29.10.1 daemon; older daemons
 * tolerate it, but an inventory must not depend on which generation answers).
 * `{{json .State}}` always resolves and carries `.Health.Status` and
 * `.StartedAt`; the parser extracts those two and drops everything else
 * (including the healthcheck Log, whose command output nobody asked for and
 * which may echo secrets). Both JSON fields are LAST so long values cannot
 * shift the earlier columns. Deliberately absent: `.Config.Env`, `.Config.Cmd`,
 * `.Args`, `.Config.Labels` (secrets/command lines, and labels ride the ps
 * projection already).
 */
export const INSPECT_PROJECTION = "{{.Id}}\t{{.RestartCount}}\t{{json .State}}\t{{json .Mounts}}";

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
  // Never let an inherited env var change what the CLIs print, and never let
  // a DOCKER_HOST from the SSH environment silently point the probe at a
  // different daemon than the one on this host.
  "unset DOCKER_API_VERSION DOCKER_HOST DOCKER_CONTEXT DOCKER_COMPOSE_COMPATIBILITY CONTAINER_HOST",
  "PODMAN_COLORS=0",
  "export PODMAN_COLORS",
  "TZ=UTC",
  "export TZ",
  "command -v base64 >/dev/null 2>&1 || { printf '===FATAL:NO_BASE64===\\n'; exit 3; }",
  "W=$(mktemp -d 2>/dev/null) || { printf '===FATAL:MKTEMP===\\n'; exit 3; }",
  "trap 'rm -rf \"$W\"' EXIT INT TERM HUP",
  "b64() { base64 | tr -d '\\n'; echo; }",
  "emit() { printf '===%s===\\n' \"$1\"; }",
  // tw <cmd…> — run under a wall-clock cap when coreutils timeout works. The
  // `timeout -k 1 5 true` check matters: BusyBox ships a timeout without -k
  // (and a different syntax), which would otherwise fail before anything ran.
  `tw() { if command -v timeout >/dev/null 2>&1 && timeout -k 1 5 true >/dev/null 2>&1; then timeout ${TOOL_TIMEOUT_SEC} "$@"; else "$@"; fi; }`,
  // Which uid answered matters to interpretation: a non-root user sees only
  // the daemon its group membership allows and only its own rootless podman.
  // Recorded so the UI can say so instead of implying host-wide truth.
  "emit UID",
  "id -u 2>/dev/null | head -c 8 | b64",
].join("\n");

/**
 * The reachability + list + bounded-inspect block for one CLI (`docker` or
 * `podman`). Everything is collected into temp files FIRST and emitted in a
 * fixed order afterwards, so no output can interleave between a header and
 * its payload sections.
 *
 * - `X_P`    the binary's path — empty means NOT INSTALLED (a true zero for
 *            this runtime), distinct in kind from "installed but refused".
 * - `X_RC`   exit code of the cheapest call that proves the engine answers
 *            (`X version`). For docker that means the daemon; podman is
 *            daemonless, so "the CLI works" is the reachability answer for
 *            it. 127 when the binary is absent.
 * - `X_PRC`  exit code of the list call itself. Rootless podman answers
 *            `version` happily and then fails `ps` against a root's engine —
 *            both codes are what lets the parser tell "engine refused" from
 *            "list failed partway".
 * - `X_ERR`  stderr the calls wrote (head-capped), so the UI can quote the
 *            engine's own words ("permission denied while trying to connect
 *            to the Docker daemon socket at unix:///var/run/docker.sock").
 * - `X_PS` / `X_INSPECT` payload (capped). Both stay empty when the engine
 *            refused, which lets the parser tell "nothing is running" from
 *            "we were not allowed to look".
 * - `X_T`    names of the payload sections that hit the host-side cap.
 */
function runtimeBlock(binary: "docker" | "podman"): string {
  const up = binary.toUpperCase();
  const psFmt = `${binary} ps --no-trunc --all --format ${sq(PS_PROJECTION)}`;
  const inspectFmt = `${binary} inspect --format ${sq(INSPECT_PROJECTION)}`;
  return [
    `# ── ${binary}: collect into files first, then emit ─────────────────────`,
    `_p=""; _rc=127; _prc=127; : >"$W/${up}.err"; : >"$W/${up}.ps"; : >"$W/${up}.inspect"`,
    `if _p=$(command -v ${binary} 2>/dev/null); then`,
    `  tw ${binary} version -f '{{.Server.Version}}' >/dev/null 2>"$W/${up}.err"; _rc=$?`,
    `  if [ "$_rc" = 0 ]; then`,
    `    tw ${psFmt} >"$W/${up}.ps" 2>>"$W/${up}.err"; _prc=$?`,
    `    _ids=$(tw ${binary} ps -q --all 2>/dev/null)`,
    `    if [ -n "$_ids" ]; then`,
    `      # Ids come from the tool itself (hex), never from caller input, and`,
    `      # go as ARGV to ONE batched inspect call. xargs runs under the`,
    `      # time-budget wrapper (xargs is the external command — xargs could`,
    `      # never exec the tw shell function) and head -n bounds the batch.`,
    `      printf '%s\\n' "$_ids" | head -n ${CONTAINER_INSPECT_MAX_IDS} | tw xargs ${inspectFmt} 2>>"$W/${up}.err" >"$W/${up}.inspect" || true`,
    `    fi`,
    `  fi`,
    `fi`,
    `emit ${up}_P`,
    `printf '%s\\n' "$_p" | head -c 1024 | b64`,
    `emit ${up}_RC`,
    `printf '%s\\n' "$_rc" | head -c 8 | b64`,
    `emit ${up}_PRC`,
    `printf '%s\\n' "$_prc" | head -c 8 | b64`,
    `emit ${up}_ERR`,
    `head -c ${CAP_ERR} "$W/${up}.err" | b64`,
    `emit ${up}_T`,
    `{ [ "$(wc -c <"$W/${up}.ps")" -gt ${CAP_PS} ] && echo ps; [ "$(wc -c <"$W/${up}.inspect")" -gt ${CAP_INSPECT} ] && echo inspect; true; } | b64`,
    `emit ${up}_PS`,
    `head -c ${CAP_PS} "$W/${up}.ps" | b64`,
    `emit ${up}_INSPECT`,
    `head -c ${CAP_INSPECT} "$W/${up}.inspect" | b64`,
  ].join("\n");
}

/**
 * crictl in its trivial form only: does this host expose a CRI runtime, and
 * what container records does it report? JSON rather than the table, because
 * the table's column set changes between releases. Parse failure ⇒ no rows
 * plus a note. See the Kubernetes paragraph in the header — this is the
 * entire extent of orchestrator awareness in RackMap, on purpose.
 */
function criBlock(): string {
  return [
    "# ── CRI (containerd / CRI-O): list-only, no orchestration awareness ───────",
    `_c=""; _crc=127; : >"$W/cri.out"; : >"$W/cri.err"`,
    `if _c=$(command -v crictl 2>/dev/null); then`,
    `  tw crictl ps --all -o json >"$W/cri.out" 2>"$W/cri.err"; _crc=$?`,
    `fi`,
    `emit CRI_P`,
    `printf '%s\\n' "$_c" | head -c 1024 | b64`,
    `emit CRI_RC`,
    `printf '%s\\n' "$_crc" | head -c 8 | b64`,
    `emit CRI_ERR`,
    `head -c ${CAP_ERR} "$W/cri.err" | b64`,
    `emit CRI_T`,
    `{ [ "$(wc -c <"$W/cri.out")" -gt ${CAP_CRI} ] && echo json; true; } | b64`,
    `emit CRI_JSON`,
    `head -c ${CAP_CRI} "$W/cri.out" | b64`,
  ].join("\n");
}

/**
 * Builds the probe. **No caller-supplied value reaches this function** — the
 * script is a constant, exactly like buildGpuProbeScript() and the patch scan
 * script (which take only fixed switches).
 */
export function buildContainerProbeScript(): string {
  return [PRELUDE, "", runtimeBlock("docker"), "", runtimeBlock("podman"), "", criBlock(), "", "emit END", ""].join("\n");
}

/** Sections buildContainerProbeScript can emit. Unknown ones are ignored. */
export const CONTAINER_SECTION_NAMES = [
  "UID",
  "DOCKER_P",
  "DOCKER_RC",
  "DOCKER_PRC",
  "DOCKER_ERR",
  "DOCKER_T",
  "DOCKER_PS",
  "DOCKER_INSPECT",
  "PODMAN_P",
  "PODMAN_RC",
  "PODMAN_PRC",
  "PODMAN_ERR",
  "PODMAN_T",
  "PODMAN_PS",
  "PODMAN_INSPECT",
  "CRI_P",
  "CRI_RC",
  "CRI_ERR",
  "CRI_T",
  "CRI_JSON",
  "END",
] as const;

export type ContainerSectionName = (typeof CONTAINER_SECTION_NAMES)[number];
