/**
 * The fixed compliance probe: ONE /bin/sh script per host, every string a
 * constant baked into this file. Nothing user-supplied ever reaches it — a
 * policy chooses between CLOSED check kinds, and the kinds decide which of the
 * fixed blocks below matter. (Policy arguments are validated with zod at the
 * API boundary and stay entirely in the TypeScript engine; interpolating one
 * into this file would break the rule that keeps remote execution safe.)
 *
 * Like the drift collector it emits a `===KIND[:name]===` header line followed
 * by exactly ONE base64 payload line, so remote file content can never forge a
 * header, and it ends with a closing END header the parser requires. Payloads
 * from a file are capped and a `TRUNC:name` header marks a capped capture, so a
 * truncated capture is visible to the parser instead of silently reading as
 * compliance.
 *
 * Categories the host cannot answer produce `===UNAVAILABLE:name===` with a
 * base64 reason, mirroring drift-collect's rule that "not reported" and
 * "reported empty/absent" are different facts — an engine that conflates them
 * marks unreadable hosts compliant.
 *
 * Every command here is read-only: `sshd -T`, a cat of sshd_config,
 * `timedatectl show`, `chronyc tracking`, `ntpq -pn`, `readlink /etc/localtime`,
 * `cat /etc/timezone`. Nothing runs unconditionally as root: `sshd -T` needs it
 * and is attempted only when `id -u` says 0; the sshd_config fallback is
 * attempted always and its failure (mode 0600 on hardening profiles) is
 * reported honestly rather than guessed around.
 */

/** Per-payload capture cap: a bigger file is capped and marked TRUNC. */
export const COMPLIANCE_OUTPUT_CAP = 131_072;

/**
 * Cap on the whole exec. A transcript over it is an `unknown` scan, never a
 * set of verdicts: without the closing END header nothing on the host is known.
 */
export const COMPLIANCE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const COMPLIANCE_PROBE_SCRIPT = `set +e
umask 077
exec </dev/null
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
LC_ALL=C
export LC_ALL
command -v base64 >/dev/null 2>&1 || { printf '===FATAL:NO_BASE64===\\n\\n'; exit 3; }
W=$(mktemp -d 2>/dev/null) || { printf '===FATAL:MKTEMP===\\n\\n'; exit 3; }
trap 'rm -rf "$W"' EXIT INT TERM HUP
CAP=${COMPLIANCE_OUTPUT_CAP}
emit() { printf '===%s===\\n' "$1"; }
b64() { base64 | tr -d '\\n'; echo; }
b64f() {
  c=$(wc -c <"$W/o" 2>/dev/null || echo 0)
  if [ "$c" -gt "$CAP" ]; then emit "TRUNC:$1"; head -c "$CAP" "$W/o" | b64; else emit "$1"; b64 <"$W/o"; fi
}
note() { emit "UNAVAILABLE:$1"; printf '%s' "$2" | b64; }

ROOT=0
[ "$(id -u 2>/dev/null)" = 0 ] && ROOT=1
emit ROOT; echo "$ROOT"

# --- sshd ------------------------------------------------------------------
# Preferred: \`sshd -T\` (root, OpenSSH >= 6.8) prints the EFFECTIVE config:
# compiled defaults and every Include already resolved. Fallback: the raw
# /etc/ssh/sshd_config, which only shows what was EXPLICITLY set — the engine
# treats an option missing there as unanswerable, never as the default.
HAVE_SSHD=0
command -v sshd >/dev/null 2>&1 && HAVE_SSHD=1
if [ "$ROOT" = 1 ] && [ "$HAVE_SSHD" = 1 ]; then
  if sshd -T >"$W/o" 2>"$W/e"; then
    b64f sshdt
  else
    note SSHD_T_FAILED "sshd -T failed: $(head -c 200 "$W/e" 2>/dev/null | tr '\\n' ' ')"
    if [ -r /etc/ssh/sshd_config ]; then cp /etc/ssh/sshd_config "$W/o" 2>/dev/null; b64f sshdc
    else note SSHD_CONFIG_UNREADABLE "/etc/ssh/sshd_config is not readable (mode or ownership)"
    fi
  fi
elif [ "$ROOT" = 1 ]; then
  note NO_SSHD_BINARY "no sshd binary is installed or on PATH (no SSH server on this host)"
else
  if [ -r /etc/ssh/sshd_config ]; then cp /etc/ssh/sshd_config "$W/o" 2>/dev/null; b64f sshdc
  else note SSHD_CONFIG_UNREADABLE "not running as root (sshd -T unavailable) and /etc/ssh/sshd_config is not readable by the SSH user"
  fi
fi

# --- time synchronisation ---------------------------------------------------
HAVE_TD=0
command -v timedatectl >/dev/null 2>&1 && HAVE_TD=1
if [ "$HAVE_TD" = 1 ]; then
  if timedatectl show -p NTPSynchronized --value >"$W/o" 2>/dev/null && [ -s "$W/o" ]; then
    b64f ntp_td
  else
    note NTP_TD_FAILED "timedatectl show -p NTPSynchronized produced no answer"
  fi
  if timedatectl show -p Timezone --value >"$W/o" 2>/dev/null && [ -s "$W/o" ]; then
    b64f tz_td
  else
    note TZ_TD_FAILED "timedatectl show -p Timezone produced no answer"
  fi
else
  note NO_TIMEDATECTL "timedatectl is not installed (non-systemd host)"
fi

if [ "$HAVE_TD" != 1 ]; then
  if command -v chronyc >/dev/null 2>&1; then
    if chronyc tracking >"$W/o" 2>/dev/null && [ -s "$W/o" ]; then
      b64f ntp_chrony
    else
      note NTP_CHRONY_FAILED "chronyc tracking failed (chronyd not running, or its socket needs root)"
    fi
  elif command -v ntpq >/dev/null 2>&1; then
    if ntpq -pn >"$W/o" 2>/dev/null && [ -s "$W/o" ]; then
      b64f ntp_ntpq
    else
      note NTP_NTPQ_FAILED "ntpq -pn failed (ntpd not running or no peer reachable)"
    fi
  else
    note NO_NTP_TOOL "neither timedatectl, chronyc nor ntpq is installed"
  fi
fi

# --- timezone ---------------------------------------------------------------
if [ "$HAVE_TD" != 1 ]; then
  if [ -L /etc/localtime ]; then
    readlink -f /etc/localtime >"$W/o" 2>/dev/null; b64f tz_link
  elif [ -r /etc/timezone ]; then
    cat /etc/timezone >"$W/o" 2>/dev/null; b64f tz_file
  else
    note NO_TZ_SOURCE "no /etc/localtime symlink and no readable /etc/timezone"
  fi
fi

emit END; echo
`;
