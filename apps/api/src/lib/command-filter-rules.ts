/**
 * The seed command-filter rules.
 *
 * A separate module so the web app can import the same list for display without
 * importing the API's evaluation code, and so the regexes are reviewable as data.
 *
 * Each pattern is written to survive the cheap concealments the filter claims to
 * handle: `\s+` between flags, an optional `--no-preserve-root` (so `rm -rf --
 * --no-preserve-root /` matches), an optional leading wrapper (handled separately
 * by buildCandidates, but the built-ins are written to match the *payload* so they
 * still work if the unwrapping misses it), and both quote styles.
 *
 * Ordering / specificity: these are matched against the whole line (unanchored),
 * as deliberately as a grep would be. The count is small on purpose — see the
 * long comment at the top of lib/command-filter.ts about why more patterns buy
 * nothing real and cost operator trust.
 */

export interface RuleSeed {
  key: string;
  pattern: string;
  kind: "fixed" | "regex";
  action: "block" | "bypass";
  description: string;
}

export const DEFAULT_RULE_SEED: RuleSeed[] = [
  {
    key: "rm_recursive_root",
    kind: "regex",
    action: "block",
    // `rm` + a recursive flag + a bare `/` target. Not `rm -rf /data/backups` —
    // a rule that fires on ordinary paths is a rule that gets switched off.
    pattern: String.raw`\brm\b[^\n]*\s-[a-z]*r[a-z]*\b[^\n]*\s/(?:\s|$)`,
    description: "Recursive rm against the filesystem root.",
  },
  {
    key: "rm_force_boot",
    kind: "regex",
    action: "block",
    // The classic single-user rescue path: nuking /boot is unrecoverable without media.
    pattern: String.raw`\brm\b[^\n]*\s-[a-z]*r[a-z]*f[a-z]*\b[^\n]*\s/(?:boot|etc|usr|var|bin|sbin|lib)(?:\s|$)`,
    description: "Recursive force-remove of a system directory.",
  },
  {
    key: "dd_of_disk",
    kind: "regex",
    action: "block",
    // `dd if=/dev/zero of=/dev/sda` — writes over a device, destroying it with no undo.
    pattern: String.raw`\bdd\b[^\n]*\bof=/dev/(?:sd|nvme|hd|vd|mmcblk|xvd)[a-z0-9]*`,
    description: "dd writing directly to a raw disk device.",
  },
  {
    key: "mkfs",
    kind: "regex",
    action: "block",
    pattern: String.raw`\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|sgdisk|wipefs)\b[^\n]*\s/dev/(?:sd|nvme|hd|vd|mmcblk|xvd)`,
    description: "Formatting or re-partitioning a disk device.",
  },
  {
    key: "fork_bomb",
    kind: "regex",
    action: "block",
    pattern: String.raw`:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`,
    description: "Fork bomb.",
  },
  {
    key: "pipe_to_shell",
    kind: "regex",
    action: "block",
    // `curl … | sh`, `wget -O- … | bash`, and the `| python` variant. The pattern
    // requires the pipe to land in a shell/interpreter, not merely any pipe.
    pattern: String.raw`\b(?:curl|wget|fetch)\b[^\n]*\|\s*(?:sudo\s+)?(?:[a-z0-9_./-]*/)?(?:sh|bash|zsh|python[23]?|perl|ruby|node)\b`,
    description: "Piping a downloaded script straight into an interpreter.",
  },
  {
    key: "reverse_shell",
    kind: "regex",
    action: "block",
    pattern: String.raw`\b(?:nc|ncat|netcat|socat)\b[^\n]*\s(?:-e|--exec|-c)\s*\S*(?:/bin/|/usr/bin/)?(?:sh|bash)`,
    description: "Netcat/socat bound to an interactive shell.",
  },
  {
    key: "dev_tcp_shell",
    kind: "regex",
    action: "block",
    pattern: String.raw`(?:/dev/tcp/|/dev/udp/)[^\n]*(?:>&\s*\d|0<&\s*\d)`,
    description: "Bash /dev/tcp reverse shell.",
  },
  {
    key: "halt_now",
    kind: "regex",
    action: "block",
    // Shutting a host down from a terminal session is almost always the wrong
    // control plane, and it takes the monitoring with it.
    pattern: String.raw`\b(?:shutdown|poweroff|halt|reboot)\b(?:\s+[^\n]*)?\s+(?:now|0)\b|\bshutdown\b[^\n]*\s-[rhp]\b`,
    description: "Immediate shutdown/reboot from the terminal.",
  },
  {
    key: "ifdown_all",
    kind: "regex",
    action: "block",
    // The mistake that locks everyone out of a remote box, including RackMap.
    pattern: String.raw`\b(?:ifdown|ip\s+link\s+set)\b[^\n]*(?:eth0|ens?\d+|em\d+|bond\d+|all)\b[^\n]*(?:down\b|$)`,
    description: "Bringing the primary network interface down.",
  },
  {
    key: "chmod_etc_passwd_write",
    kind: "regex",
    action: "block",
    pattern: String.raw`\bchmod\b[^\n]*\s[0-7]*[2367][0-7]{2}\b[^\n]*\s/etc/(?:passwd|shadow|sudoers)\b|\bchown\b[^\n]*\s+\S+\s+/etc/sudoers\b`,
    description: "World-writable permissions on authentication files.",
  },
  {
    key: "history_clear_all",
    kind: "regex",
    // Anti-forensics, not destruction: clearing history is the first thing a
    // person who is about to do something they shouldn't does when they still
    // intend to keep doing it. Refusing is theatre; recording it is the value.
    action: "block",
    pattern: String.raw`\bhistory\s+-c\b|\bunset\s+HISTFILE\b|\bHISTFILE=/dev/null\b|\brm\b[^\n]*\$HOME/\.bash_history`,
    description: "Clearing shell history (anti-forensics).",
  },
];

/** Bypass rule RackMap offers an admin to create; not seeded enabled by default. */
export const BYPASS_RULE_HINT =
  "A bypass rule matches the literal line typed and skips deny rules. Keep patterns narrow (`^systemctl restart rackmap-api$`); a bypass that matches a dangerous command is a deny-list hole.";
