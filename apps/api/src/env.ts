import { configDotenv } from "dotenv";
import { z } from "zod";
import { databaseUrlProblem, formatEnvProblems } from "./lib/env-errors.js";

// Load .env with override so shell's empty exported vars don't shadow file values
configDotenv({ override: process.env.NODE_ENV !== "test" });

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  // How long a graceful shutdown waits after closing the listener, so in-flight
  // best-effort writes (audit rows, usage counters, the SSH session row) can land
  // before the pool closes. Keep it well under `docker stop`'s grace period /
  // systemd's TimeoutStopSec, or the drain is killed mid-flight anyway.
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).max(20_000).default(750),
  // The localhost default is kept: a bare-metal `pnpm dev` against a local
  // PostgreSQL relies on it, and removing it would break that path for everyone
  // to catch one Docker misconfiguration. The FORMAT is now strict instead, so a
  // URL that is present but malformed fails here — in a message naming
  // DATABASE_URL — rather than three steps later inside ensure-baseline.mjs,
  // under a banner about "a database in an unknown state" that sends people to
  // MIGRATION.md for what is really a bad .env.
  //
  // The default still masks a MISSING value, and in Docker that has a specific,
  // diagnosable shape: a container reaching for its own localhost never received
  // a DATABASE_URL. preflight.ts catches exactly that and names the cause (an
  // api image that predates this compose file).
  DATABASE_URL: z
    .string()
    .default("postgresql://postgres:postgres@localhost:5432/server_inventory?schema=public")
    .superRefine((value, ctx) => {
      const problem = databaseUrlProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
  AUTH_RATE_LIMIT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().default(200),
  AUTH_RATE_LIMIT_WINDOW: z.coerce.number().int().default(60),
  AUTH_LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().default(60),
  AUTH_LOGIN_RATE_LIMIT_WINDOW: z.coerce.number().int().default(60),
  APP_ENCRYPTION_KEY: z.string().default(""),
  APP_ENCRYPTION_PASSPHRASE: z.string().optional(),
  VAULT_PASSPHRASE: z.string().optional(),
  BETTER_AUTH_SECRET: z.string().min(16),
  BETTER_AUTH_URL: z.string().default("http://localhost:5173"),
  WEB_ORIGIN: z.string().default("http://localhost:5173"),
  // Comma-separated allowed origins for CORS and Better Auth origin validation.
  // Left unset it resolves to WEB_ORIGIN (see below) — it must never silently mean
  // "any origin". "*" is still accepted as an explicit opt-in for internal deployments
  // on a trusted private network, and boots with a loud warning.
  TRUSTED_ORIGINS: z.string().optional(),
  // Trust X-Forwarded-For / X-Real-IP. Enable ONLY when RackMap sits behind a
  // reverse proxy you control that overwrites these headers. When false, the
  // headers are ignored: a client can otherwise forge its own audit-log IP and
  // mint an unlimited rate-limit bucket by rotating the value.
  TRUST_PROXY: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  // Comma-separated CIDRs of the proxies in front of RackMap, ordered any way.
  // Only consulted when TRUST_PROXY is on.
  //
  // This matters more than it looks: Better Auth resolves the client IP by
  // walking X-Forwarded-For from the right and returning the first address that
  // is NOT a known proxy. With no trusted proxies configured it refuses to
  // guess and returns null for any header carrying more than one value — and
  // the rate limiter then buckets every caller together under a single shared
  // key, which turns normal traffic into a fleet-wide 429.
  //
  // One hop (the bundled nginx) produces a single-value header and works
  // either way. Two or more hops (an ingress, a CDN, a corporate LB) need this.
  TRUSTED_PROXY_CIDRS: z.string().default(""),
  // Allow anyone who can reach the API to create their own account (role: viewer).
  // Off by default — an admin should be creating accounts instead.
  ALLOW_SELF_SIGNUP: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  SCHEDULER_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  PING_INTERVAL_MS: z.coerce.number().int().min(5000).default(60_000),
  PING_TIMEOUT_MS: z.coerce.number().int().min(200).default(3000),
  PING_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  STATUS_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  // Probe history is sampled: a row is written when a server's status changes,
  // otherwise at most once per interval. 0 records every probe (the old behaviour,
  // about 1,440 rows per server per day at the default PING_INTERVAL_MS).
  STATUS_SAMPLE_INTERVAL_MS: z.coerce.number().int().min(0).default(900_000),
  // Hard cap on stored probe history across all servers; the oldest rows beyond it
  // are pruned with the retention sweep. 0 disables the cap.
  STATUS_MAX_ROWS: z.coerce.number().int().min(0).default(10_000),
  STATUS_FLIP_THRESHOLD: z.coerce.number().int().min(1).default(2),
  // ── Maintenance windows & escalation (T1-3) ────────────────────────────────
  // How far past `now` the sweeper materialises occurrences of a recurring
  // window. Must be at least the longest window duration plus a full sweep
  // interval, or a long nightly window could be missed by the sweep that was
  // supposed to create it.
  MAINTENANCE_OCCURRENCE_HORIZON_HOURS: z.coerce.number().int().min(1).max(168).default(48),
  // Longest window (or single occurrence) the API accepts, in days. A window
  // that silently lasts a year is a forgotten outage, not a maintenance plan.
  MAINTENANCE_MAX_WINDOW_SPAN_DAYS: z.coerce.number().int().min(1).max(366).default(31),
  // Interval of the sweeper that materialises occurrences, opens/closes
  // banners, resets suppressed incidents and advances escalation runs.
  MAINTENANCE_SWEEP_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),
  MAINTENANCE_SWEEP_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  // When a maintenance window closes, suppressed incidents are re-armed:
  // notifiedDown is cleared so anything still down alerts again. Set false to
  // leave a host that was down through the whole window silent until it flips.
  MAINTENANCE_RENOTIFY_ON_CLOSE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  // ── Public status pages (T1-4) ─────────────────────────────────────────────
  // The history bar is one bucket per CALENDAR DAY (see bucketHistory), with the
  // per-page `historyDays` as its length. There is deliberately no
  // STATUS_PAGE_HISTORY_BUCKETS knob: a partial-day bucket at the left edge made
  // the first bar look healthier than it was, and a date axis that moves with a
  // knob is not an axis.
  /** seconds a public status-page payload may be cached (0 disables). */
  STATUS_PAGE_CACHE_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  /** Anonymous requests per peer per minute across all public status pages. */
  STATUS_PAGE_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(120),
  // ── T4-MSP multi-tenancy ──────────────────────────────────────────────────
  /**
   * Belt-and-braces OFF switch for MSP mode. The real gate is the Enterprise
   * `msp` licence flag; MSP_ENABLED=false forces tenancy off even with a
   * valid licence (so an operator can disable it without waiting on billing).
   * It can never switch tenancy ON by itself.
   */
  MSP_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  // ── Enterprise edition loading (docs/open-core.md, Appendix A) ────────────
  /**
   * Master switch for loading the separately-licensed `ee/` package
   * (@inv/ee) via apps/api/src/lib/ee.ts's dynamic import. Default false:
   * a free/open-source install never even attempts the resolution, so the
   * process provably runs AGPL code only. On a licensed install that has the
   * package, this turns the enterprise surfaces on.
   */
  ENTERPRISE_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /**
   * For commercially-licensed deployments: combined with
   * ENTERPRISE_ENABLED=true, a missing or broken @inv/ee aborts the boot
   * instead of silently starting in free mode (the safe default of
   * ENTERPRISE_ENABLED alone is a loud log line and a core-only server).
   */
  ENTERPRISE_REQUIRE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Ceiling on ENABLED tenants; creating past it is refused. Existing
   *  over-limit tenants keep working (nothing is deleted by a limit change). */
  MSP_MAX_TENANTS: z.coerce.number().int().min(1).max(10_000).default(50),
  // How long a background job's database lease stays valid before another replica
  // may take it (services/job-lock.service.ts). The holder renews it every TTL/3
  // while the job is running, so in practice it only ever expires when that process
  // dies — which is the point: a replica killed mid-sweep must not hold the job
  // forever. Lower = faster failover to another replica, higher = more tolerance for
  // a holder that is merely slow. Must comfortably exceed one renewal round-trip.
  JOB_LOCK_TTL_MS: z.coerce.number().int().min(10_000).default(120_000),
  NOTIFY_WEBHOOK_URL: z.string().optional(),
  NOTIFY_TELEGRAM_BOT_TOKEN: z.string().optional(),
  NOTIFY_TELEGRAM_CHAT_ID: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default("rackmap@example.com"),
  SERVE_STATIC_DIR: z.string().optional(),
  BACKUP_DIR: z.string().optional(),
  // M12 — live metrics (agentless SSH exec)
  METRICS_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  METRICS_SSH_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  // Background Metrics Alerting
  METRICS_ALERT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  METRICS_ALERT_INTERVAL_MS: z.coerce.number().int().min(60_000).default(300_000), // 5 mins
  // Global thresholds
  ALERT_THRESHOLD_CPU: z.coerce.number().min(0).max(100).default(90),
  ALERT_THRESHOLD_RAM: z.coerce.number().min(0).max(100).default(95),
  ALERT_THRESHOLD_DISK: z.coerce.number().min(0).max(100).default(90),
  // T1-1 — GPU / AI-inference fleet mode. All agentless: the GPU sampler reuses
  // the metrics SSH path, the inference probes reuse the outbound HTTP policy.
  GPU_COLLECT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /** Budget for the read-only GPU probe script on the host. */
  GPU_SSH_TIMEOUT_MS: z.coerce.number().int().min(2000).default(12_000),
  GPU_SAMPLE_INTERVAL_MS: z.coerce.number().int().min(30_000).default(300_000),
  /**
   * "gpu" probes only hosts the inventory says have GPUs (gpuCount > 0 or a
   * GpuType); "all" probes every server, so a newly added GPU is found without
   * an inventory edit — at the cost of one extra SSH round-trip per host.
   */
  GPU_SAMPLE_TARGETS: z.enum(["gpu", "all"]).default("gpu"),
  /**
   * Days of GPU history kept. This is the one time series RackMap stores, and
   * the prune is what keeps it from becoming the TSDB the project avoids; it
   * must be long enough to cover GPU_IDLE_SUSTAINED_HOURS with margin.
   */
  GPU_SAMPLE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** A GPU at or below this utilization counts as idle. */
  GPU_IDLE_UTIL_PCT: z.coerce.number().min(0).max(100).default(5),
  /** …for at least this many consecutive hours before it is reported as idle. */
  GPU_IDLE_SUSTAINED_HOURS: z.coerce.number().min(0.5).max(720).default(6),
  /** Right-sizing target: the util a shrunk fleet should be running at. */
  GPU_RIGHTSIZING_TARGET_UTIL_PCT: z.coerce.number().min(10).max(100).default(70),
  /** Alert when a GPU stays under GPU_IDLE_UTIL_PCT for GPU_IDLE_SUSTAINED_HOURS. */
  GPU_IDLE_ALERT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /** Currency label for $/GPU-hour; purely cosmetic, the maths is unitless. */
  GPU_PRICE_CURRENCY: z.string().length(3).default("USD"),
  // Inference endpoint probing (vLLM /metrics, Ollama /_/metrics, llama.cpp).
  INFERENCE_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  INFERENCE_PROBE_INTERVAL_MS: z.coerce.number().int().min(15_000).default(60_000),
  INFERENCE_PROBE_TIMEOUT_MS: z.coerce.number().int().min(500).default(5000),
  /** Metrics bodies are MBs on a busy vLLM; parse a header-sized prefix. */
  INFERENCE_MAX_RESPONSE_BYTES: z.coerce.number().int().min(16_384).default(1_048_576),
  INFERENCE_SAMPLE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  // Policy for probe destinations. Separate from ALERT_OUTBOUND_* on purpose
  // (see lib/outbound-http.ts): inference servers are plain http on a LAN IP,
  // so these default to permissive on private space while link-local/metadata
  // addresses stay refused.
  INFERENCE_OUTBOUND_ALLOW_PRIVATE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  INFERENCE_OUTBOUND_ALLOW_HTTP: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  INFERENCE_OUTBOUND_ALLOWLIST: z.string().default(""),

  // ── T3-B object storage (S3-compatible backups / report artifacts) ─────────
  // The destination itself (endpoint/bucket/keys) is configured through the
  // admin UI (persisted, secret sealed like a BMC password). What lives here is
  // (a) the OUTBOUND POLICY for the `objectstore` rule — its own switch set so
  // opening a LAN MinIO cannot widen what an alert webhook may reach — and
  // (b) the numeric bounds. See lib/outbound-http.ts `getObjectStorePolicy`.
  // MinIO on a LAN is private (and often plain http on that LAN); both opts-in
  // here, both default false, and link-local/metadata stays refused whatever
  // they say.
  OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  OBJECTSTORE_OUTBOUND_ALLOW_HTTP: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  OBJECTSTORE_OUTBOUND_ALLOWLIST: z.string().default(""),
  /** One request/response round trip budget; big dumps want this raised. */
  OBJECTSTORE_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(30_000),
  /** Ceiling for ONE buffered GET (restore download). Bounds memory, not the bucket. */
  OBJECTSTORE_MAX_DOWNLOAD_MB: z.coerce.number().int().min(1).max(8_192).default(512),
  /**
   * Ceiling for ONE buffered PUT. RackMap ships a dump by reading it into memory,
   * so without this a 30 GB dump would be an out-of-memory kill of the API rather
   * than a reported refusal. A dump over this size is NOT shipped and says why;
   * ship it with an external client (the recipe in docs/deployment.md).
   */
  OBJECTSTORE_MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(8_192).default(512),
  /** A dump larger than this ships as a multipart upload instead of a single PUT. */
  OBJECTSTORE_MULTIPART_MIN_MB: z.coerce.number().int().min(5).default(64),
  /** Part size for that multipart upload (S3's own minimum is 5 MB). */
  OBJECTSTORE_PART_MB: z.coerce.number().int().min(5).max(5_120).default(32),
  /**
   * Default cutoff for a retention run when the stored config's retentionDays is
   * 0. Nothing deletes on a schedule: a run happens when a person starts one from
   * Settings (audited, dry run unless `dryRun: false`).
   */
  OBJECTSTORE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650).default(30),

  // ── T2-2 out-of-band management (IPMI / Redfish / iLO) ──────────────────────
  // Deliberately its own allowlist-only rule, with NO `..._ALLOW_PRIVATE`
  // sibling: see lib/outbound-http.ts `getBmcPolicy`. In short — a blanket
  // "private is fine" switch would let anyone with bmc.control walk the internal
  // network, so reaching a BMC requires the permission AND an address an
  // operator listed here. Empty default = RackMap contacts no BMC at all.
  // Comma-separated hostnames, `*.suffix`, IPs and CIDRs, e.g.
  //   BMC_OUTBOUND_ALLOWLIST="10.20.0.0/24,idrac-01.dc.example.com"
  BMC_OUTBOUND_ALLOWLIST: z.string().default(""),
  /** Redfish request/response budget, and the cap on the DNS step's caller. */
  BMC_REDFISH_TIMEOUT_MS: z.coerce.number().int().min(500).default(8_000),
  /** Redfish service root + System document are small; SELs and sensor lists less so. */
  BMC_REDFISH_MAX_RESPONSE_BYTES: z.coerce.number().int().min(4_096).default(524_288),
  /**
   * Fleet-wide opt-in to SKIP TLS certificate verification for Redfish.
   *
   * `false` (default) is the correct posture: BMCs ship self-signed
   * certificates, but every current firmware supports installing a CA the
   * operator controls, and an uncertified TLS channel to a management
   * controller leaks the chassis password to anyone on-path. Prefer (in order)
   * a proper CA on the BMC, then per-credential `tlsMode: "insecure"` for the
   * handful of boxes that cannot do certificates, then this.
   *
   * Setting it true affects ONLY the `bmc` outbound rule (enforced in
   * sendRequest) and logs once on first use.
   */
  BMC_TLS_INSECURE_DEFAULT: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** How many SEL entries a listing fetch asks the BMC for at most. */
  BMC_SEL_MAX_ENTRIES: z.coerce.number().int().min(1).max(2_000).default(300),
  /** Wall-clock cap on an `ipmitool` invocation. BMCs hang; a hung probe must not. */
  BMC_IPMITOOL_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(20_000),
  /**
   * Path to the `ipmitool` binary. It is NOT installed in the RackMap image
   * (see the Dockerfile note in the feature docs): leaving this unset makes
   * IPMI a clean "ipmitool is not installed" result rather than a crash, and
   * operators who want IPMI install the package themselves and point this at it.
   */
  BMC_IPMITOOL_PATH: z.string().default("ipmitool"),

  // ── T3-A Publish to NetBox ────────────────────────────────────────────────
  // Its own allowlist-only rule, with no `..._ALLOW_PRIVATE` sibling, following
  // the BMC precedent exactly (see lib/outbound-http.ts `getNetBoxPolicy`).
  // A self-hosted NetBox usually lives on a private network, so private space IS
  // reachable here — but only for addresses the operator listed, never for a
  // range a token-holding request could be aimed at by accident. Empty default =
  // RackMap contacts no NetBox at all. Comma-separated CIDRs, IPs, hostnames and
  // `*.suffix` wildcards, e.g.
  //   NETBOX_ALLOWED_CIDRS="10.30.0.0/24,netbox.dc.example.com,*.cmdb.corp.example.com"
  NETBOX_ALLOWED_CIDRS: z.string().default(""),
  /**
   * Allow plain http:// to an allowlisted NetBox. Default false, and it should
   * stay false: the API token rides in a header on every call, so plaintext
   * leaks write access to your CMDB to anyone on-path. It exists for an isolated
   * lab/dev box and for nothing else.
   */
  NETBOX_ALLOW_HTTP: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /**
   * Fleet-wide opt-in to SKIP TLS certificate verification for NetBox.
   * Default false is the correct posture; an internal CA on the NetBox box is
   * the right fix. Affects ONLY the `netbox` outbound rule and logs once.
   */
  NETBOX_TLS_INSECURE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Per-request budget for one NetBox API call (the run has its own overall bound). */
  NETBOX_TIMEOUT_MS: z.coerce.number().int().min(500).default(10_000),
  /** NetBox list pages and /api/status/ are small; a proxy in front can be not. */
  NETBOX_MAX_RESPONSE_BYTES: z.coerce.number().int().min(16_384).default(1_048_576),
  /** Objects synced concurrently against ONE target. 1 = strictly sequential. */
  NETBOX_SYNC_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  /// How many recent sync runs the UI lists per target.
  NETBOX_RUN_HISTORY: z.coerce.number().int().min(1).max(200).default(20),
  /**
   * Ceilings on what one sync will plan, so a mis-click cannot queue thousands
   * of writes against a production CMDB. Over the cap is a refusal that names
   * the count, never a silent truncation (same rule as bulk).
   */
  NETBOX_SYNC_MAX_OBJECTS: z.coerce.number().int().min(10).default(5_000),

  // ── T3-C subnet discovery (active scanning for onboarding) ─────────────────
  // Master switch for the active scan engine. Cloud inventory sync is NOT
  // affected by this flag (it has none of the same blast radius: it is a
  // handful of HTTPS calls out to public provider APIs). Default true is safe
  // because the scan still cannot send a packet without a target that passes
  // DISCOVERY_ALLOWED_CIDRS, and the empty default of that allowlist is
  // private-address-space only.
  DISCOVERY_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /**
   * The ONLY ranges RackMap will actively probe, comma-separated CIDRs, e.g.
   *   DISCOVERY_ALLOWED_CIDRS="10.20.0.0/16,fd00:5::/64"
   *
   * Empty (the default) means: RFC1918 private space + IPv6 ULA only — RackMap
   * will never scan public internet space it was not explicitly pointed at.
   * Non-empty means: EXACTLY these ranges and nothing else, including public
   * ones. Link-local/metadata (169.254.169.254, fd00:ec2::254, …), multicast
   * and reserved space are refused even when explicitly listed, no exceptions.
   * Scanning somebody else's address space is illegal in most jurisdictions;
   * this allowlist means it requires an operator to have typed it in.
   */
  DISCOVERY_ALLOWED_CIDRS: z.string().default(""),
  /**
   * Hard ceiling on one scan, in ADDRESSES (not CIDR notation, so one number
   * bounds IPv4 and IPv6 alike). The default 1024 is exactly a /22 — a mistyped
   * /8 (4.29 billion addresses) is refused at the API before a packet is sent,
   * not throttled. Address count is computed arithmetically, so even refusing
   * the giant range costs nothing.
   */
  DISCOVERY_MAX_SCAN_ADDRESSES: z.coerce.number().int().min(2).max(65_536).default(1_024),
  /** Per-probe TCP connect timeout. A filtered port costs this much scan time. */
  DISCOVERY_PROBE_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  /**
   * Simultaneous open probes per scan. Concurrency alone is NOT the rate
   * control (see DISCOVERY_MAX_PROBES_PER_SECOND); this bounds socket use.
   */
  DISCOVERY_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(512).default(64),
  /**
   * Rate ceiling independent of concurrency: probes STARTED per second, across
   * the whole scan. Without it a 64-deep p-limit on a fast network is a
   * low-rate SYN flood against the operator's own gear, and firewalls/IDS rate
   * limits exist for a reason. 0 would be meaningless, so the schema floors at 1.
   */
  DISCOVERY_MAX_PROBES_PER_SECOND: z.coerce.number().int().min(1).max(10_000).default(100),
  /**
   * Wall-clock budget for ONE scan. The scan finalises with what it has when
   * the deadline passes (status "timeout", partial results kept) rather than
   * stalling forever on a firewalled /22 where every probe waits the full
   * connect timeout.
   */
  DISCOVERY_SCAN_TIMEOUT_MS: z.coerce.number().int().min(5_000).default(900_000),
  /** Cap on the SSH banner read per address; SSH banners are ~255 bytes. */
  DISCOVERY_BANNER_MAX_BYTES: z.coerce.number().int().min(64).default(4096),
  /** Reverse-DNS lookups per scan (PTR records make triage readable). 0 disables. */
  DISCOVERY_REVERSE_DNS: z
    .string()
    .default("true")
    .transform((v) => v === "true"),

  // ── T3-C cloud inventory sync ──────────────────────────────────────────────
  /** Request timeout for one provider API call. Cloud APIs are fast; hanging is not. */
  CLOUD_SYNC_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(10_000),
  /**
   * Cloud list APIs page; a single 10k-instance page is larger than a webhook
   * response could ever be, so this has its own (much bigger) cap than the
   * outbound default.
   */
  CLOUD_SYNC_MAX_RESPONSE_BYTES: z.coerce.number().int().min(65_536).default(8_388_608),
  /**
   * Extra hostnames the `cloud` outbound rule may talk to, beyond the built-in
   * provider API hosts (api.hetzner.cloud, api.digitalocean.com, *.ovh.com,
   * *.amazonaws.com, *.googleapis.com, …). Exists for provider mirrors, sovereign
   * clouds (e.g. GovCloud is still *.amazonaws.com, but a private UCK endpoint
   * is not) and tests. https only; private/metadata space stays refused.
   */
  CLOUD_SYNC_ALLOWLIST: z.string().default(""),

  // ── T4-IaC rackmap.yaml (declarative inventory) ───────────────────────────
  /**
   * Master switch for the whole feature. With it false, /api/v1/iaac answers
   * 403 on every route — useful for a managed instance whose owner does not
   * want inventory edited from a file, and the cheapest possible "make this
   * install inert" lever while a GitOps pipeline is being reviewed.
   */
  IAC_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /**
   * Ceiling on the byte size of one rackmap.yaml, applied BEFORE parsing. The
   * parser is linear, but a plan materialises the diff for every object, so an
   * unbounded file is an unbounded response; 1 MiB covers a 5000-host file with
   * room for comments. Raise deliberately.
   */
  IAC_MAX_FILE_BYTES: z.coerce.number().int().min(1_024).max(16_777_216).default(1_048_576),
  /**
   * Second lock on deletion. A prune needs BOTH this true AND `prune: true` on
   * the individual request AND the `iaac.apply` permission — three separate
   * yeses, because a prune deletes inventory rows (soft for servers/services,
   * and only for rows rackmap.yaml itself created). Set it false on an install
   * where nothing may ever be deleted by a robot.
   */
  IAC_ALLOW_PRUNE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /** How long a plan stays valid for an apply. A stale plan is refused, not applied. */
  IAC_PLAN_TTL_MINUTES: z.coerce.number().int().min(1).max(1_440).default(30),
  /** Most objects one plan (and therefore one apply) may cover. */
  IAC_MAX_OBJECTS: z.coerce.number().int().min(10).default(10_000),

  // M13 — gates ONLY the browser SSH terminal websocket (ws/ssh.ws.ts), off by default.
  // This is not a general remote-execution kill-switch: /os-users, /logs, /atop/*,
  // /auto-discover and /auto-update still run remote commands over SSH when it is false.
  SSH_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  SSH_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  SSH_IDLE_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(300_000),
  SSH_MAX_SESSION_MS: z.coerce.number().int().min(60_000).default(3_600_000),
  SSH_MAX_CONCURRENT: z.coerce.number().int().min(1).default(5),
  // How often a live SSH terminal WebSocket re-checks that the operator is STILL
  // allowed to hold it (session valid, not banned, role still grants server.ssh or
  // the approved AccessRequest has not expired). Authorization is otherwise only
  // evaluated once, at upgrade time.
  SSH_REAUTH_INTERVAL_MS: z.coerce.number().int().min(10_000).default(60_000),
  // Host-key verification policy for every outbound SSH connection
  // (see services/ssh-host-key.service.ts).
  //   "accept-any" — record + log, never refuse. First sightings are pinned and a
  //                  changed key logs a loud warning but the connection proceeds.
  //                  Legacy rollout mode, kept so an existing fleet can be
  //                  migrated to pinned keys without the store going read-only.
  //   "tofu"       — trust on first use. First sighting is pinned and accepted; a
  //                  later mismatch aborts the handshake before authentication, so
  //                  no password is ever offered to the impostor. THE SAFE DEFAULT.
  // A changed host key is the signature of a machine-in-the-middle, and this
  // product answers `keyboard-interactive` with the decrypted root password, so
  // accepting a mismatch hands out credentials. `accept-any` therefore only
  // licenses a migration window; set SSH_HOST_KEY_ALLOW_REPIN=true as well if you
  // genuinely need rebuilt hosts to re-pin without operator action.
  SSH_HOST_POLICY: z.enum(["accept-any", "tofu"]).default("tofu"),
  // Escape hatch for `accept-any` only: when true, a host key that does not match
  // the pinned one is accepted (and re-pinned is still left to the operator).
  // Ignored under `tofu`, which always refuses a mismatch. Deployments that
  // recreate hosts freely should pin keys deliberately instead of enabling this.
  SSH_HOST_KEY_ALLOW_REPIN: z.coerce.boolean().default(false),
  // Absolute path to a private key tried first when opening SSH connections (optional).
  SSH_PRIVATE_KEY_PATH: z.string().optional(),
  // ── T1-2: SSH certificate authority ───────────────────────────────────────
  // Gates the CA *signing* endpoints. The CA can be initialised and inspected
  // with this off (so an operator can read the public key to prepare
  // TrustedUserCAKeys before flipping the flag), but no certificate is minted
  // while it is false.
  SSH_CA_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  // Default lifetime of a minted certificate. Kept short on purpose: the whole
  // point of a CA over a stored key is that the credential dies. An approved
  // AccessRequest whose own expiry is sooner still wins (the certificate is
  // capped by min(this, approval expiry)).
  SSH_CA_DEFAULT_TTL_MINUTES: z.coerce.number().int().min(5).max(10080).default(480),
  // Directory for the throwaway 0700/0600 files a signing operation needs (the
  // decrypted CA key and the candidate public key, both removed in a `finally`).
  // A path inside the application directory is refused at boot in favour of the
  // OS temp directory — a CA key committed to git by `git add -A` is unrecoverable.
  SSH_CA_WORK_DIR: z.string().optional(),
  // ── T1-2: session recording ───────────────────────────────────────────────
  SSH_RECORDING_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  // Where .cast recordings live. Same no-inside-the-checkout rule as the CA work
  // directory; defaults to <BACKUP_DIR>/ssh-recordings when BACKUP_DIR is set, so
  // recordings are picked up by the existing volume-based backup practice.
  SSH_RECORDING_DIR: z.string().optional(),
  // Recordings older than this are deleted by the retention sweep, alongside the
  // existing status-history retention. A recording is a full record of everything
  // typed on a production host, so keeping one forever is a liability, not a
  // feature. 0 disables age-based deletion (the byte cap below still applies).
  SSH_RECORDING_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  // Hard ceiling per recording. A stray `yes` on a live host must not fill the
  // disk; the recording is truncated (with a visible marker) rather than the
  // volume being destroyed.
  SSH_RECORDING_MAX_BYTES: z.coerce.number().int().min(1024).default(33_554_432),
  // Guard on the replay/download path so a huge recording cannot be streamed
  // into a browser in one request.
  SSH_RECORDING_READ_LIMIT_BYTES: z.coerce.number().int().min(1024).default(2_147_483_648),
  // How many captured events to hold in memory before flushing to disk.
  SSH_RECORDING_FLUSH_EVENTS: z.coerce.number().int().min(1).default(64),
  // ── T1-2: command filtering ───────────────────────────────────────────────
  // The deny-list is a *policy signal*, not a sandbox — see the comment at the
  // top of lib/command-filter.ts. Off means the evaluator is not consulted at
  // all (rules and audit plumbing stay in place).
  SSH_COMMAND_FILTER_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  // ── T2-7: forecasting (disk-full projection, load baselines) ──────────────
  // Every window here is measured in the SAME unit as the retention that
  // constrains it, because the honest part of this feature is knowing which
  // horizons the installed retention can actually support. See the long
  // comment above the forecast models in prisma/schema.prisma for what a
  // default install really keeps, and docs/CONFIGURATION.md for the table the
  // UI's "needs ≥N days" messages come from.
  /**
   * Persists the `df` and loadavg readings the forecast needs. They already
   * arrive every METRICS_ALERT_INTERVAL_MS inside the metrics alert sweep, so
   * enabling this adds NO extra SSH round-trip — it stops discarding data the
   * product already paid an SSH round-trip for.
   *
   * DEPENDENCY, stated rather than silently absorbed: that sweep only runs while
   * METRICS_ALERT_ENABLED is true. Turn metrics alerting off and this series stops
   * growing, so forecasts age out into `insufficient_data`. The scheduler logs
   * that combination at boot and the retention report returns
   * `sampleSourceActive: false`, so the UI names the cause instead of showing an
   * empty page. A private sampler of our own was rejected: it would double the
   * fleet's SSH load purely to feed a forecast.
   */
  FORECAST_SAMPLE_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /**
   * Thinning of the stored series, independent of the sweep interval. The sweep
   * can be as fast as 60s; storing one disk row per mountpoint per minute for a
   * 200-host fleet is ~60 M rows/day, which turns RackMap into the TSDB it
   * deliberately is not. Default 15 min = 96 rows/host/day/mount ≈ 3 456 rows
   * per mount over the 14-day window — enough points for a robust slope, small
   * enough that `pg_total_relation_size` stays boring.
   */
  FORECAST_SAMPLE_INTERVAL_MS: z.coerce.number().int().min(60_000).default(900_000),
  /**
   * Retention of the forecast source series. 14 days matches
   * GPU_SAMPLE_RETENTION_DAYS so one mental model covers both, and it is the
   * number quoted in the roadmap's "CPU baselines over 14 days". It is NOT
   * STATUS_RETENTION_DAYS (30) — status history cannot be reused for this.
   */
  FORECAST_SAMPLE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Row cap per series, same idea and same failure mode as STATUS_MAX_ROWS. */
  FORECAST_MAX_ROWS: z.coerce.number().int().min(0).default(500_000),
  /** Cadence of the forecast recompute + alert sweep. */
  FORECAST_INTERVAL_MS: z.coerce.number().int().min(300_000).default(3_600_000),
  FORECAST_ALERT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /** Surviving samples required before ANY number is produced. */
  FORECAST_MIN_SAMPLES: z.coerce.number().int().min(3).default(8),
  /** Span required before ANY number is produced (guards burst-only history). */
  FORECAST_MIN_SPAN_DAYS: z.coerce.number().int().min(1).max(90).default(3),
  /**
   * History a mount must have before a projection is advertised as supporting
   * FORECAST_MAX_HORIZON_DAYS. Below it the projection is still shown, with the
   * `limitation` sentence next to it — which is the whole point: a forecast over
   * 7 days of data must not look like a 90-day forecast.
   */
  FORECAST_MIN_HISTORY_DAYS: z.coerce.number().int().min(1).max(180).default(14),
  /** Slope below this in |percent/day| is "flat", not "filling slowly". */
  FORECAST_FLAT_EPSILON_PCT_PER_DAY: z.coerce.number().min(0.0001).max(5).default(0.01),
  /** Residual rejection: |r| > k × 1.4826 × MAD(residuals). */
  FORECAST_MAD_SIGMA: z.coerce.number().min(1).max(10).default(3.5),
  /** Band width in standard errors. 2 ≈ 95 % for a well-behaved fit. */
  FORECAST_BAND_SIGMA: z.coerce.number().min(1).max(6).default(2),
  /** Utilisation treated as full. ext4 reserves ~5 % for root by default. */
  FORECAST_FULL_PCT: z.coerce.number().min(50).max(100).default(95),
  /** Projections beyond this are clamped and flagged `capped`. */
  FORECAST_MAX_HORIZON_DAYS: z.coerce.number().int().min(7).max(3650).default(365),
  /** Alert when a projection is at or under this many days. */
  FORECAST_ALERT_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Robust z above which current load is "abnormal". */
  FORECAST_LOAD_Z_THRESHOLD: z.coerce.number().min(1).max(20).default(4),
  /** Load samples required before a baseline is reported at all. */
  FORECAST_LOAD_MIN_SAMPLES: z.coerce.number().int().min(3).default(12),
  /**
   * Spread floor, per core. Stops a host with a perfectly constant load (MAD 0)
   * from turning any jitter into an infinite z-score. 0.25 load/core is below
   * anything an operator would call a problem.
   */
  FORECAST_LOAD_MIN_SPREAD: z.coerce.number().min(0.01).max(10).default(0.25),
  /** A "current" reading older than this is not a current condition. */
  FORECAST_LOAD_MAX_AGE_HOURS: z.coerce.number().int().min(1).max(168).default(6),
  /** Window the load baseline claims to describe; drives honesty text. */
  FORECAST_BASELINE_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Mountpoints matching these prefixes are never sampled or forecast. */
  FORECAST_DISK_EXCLUDE_PREFIXES: z.string().default("/snap,/boot/efi,/var/lib/containers"),
  // Licencia Licensing & Subscription
  LICENCIA_URL: z.string().optional(),
  LICENCIA_API_KEY: z.string().optional(),
  LICENCIA_PUBLIC_KEY: z.string().optional(),
  LICENCIA_LICENSE_KEY: z.string().optional(),

  // ── T4-AUTH enterprise auth bootstrap ────────────────────────────────────
  // These seed the single-row AuthPolicy the first time the table is read
  // empty (auth-policy.service.loadAuthPolicySeed). After an admin edits the
  // policy through the UI the DB row is the source of truth — except the
  // fields below that are explicitly set in env, which STAY pinned (the
  // policy DTO reports them in `locked` and the API refuses writes): a
  // deployment that hardens ssoEnforced in env must not be able to silently
  // un-harden it by clicking a toggle.
  //
  // Booleans arrive as strings because "true"/"false" in a .env or a
  // Kubernetes manifest is data, not type information; z.boolean() would
  // coerce nothing and reject the quoted forms people actually ship.
  AUTH_OIDC_ENABLED: z.string().default("false").transform((v) => v === "true"),
  AUTH_SSO_ENFORCED: z.string().default("false").transform((v) => v === "true"),
  AUTH_JIT_PROVISIONING: z.string().default("false").transform((v) => v === "true"),
  AUTH_JIT_REQUIRE_APPROVAL: z.string().default("true").transform((v) => v === "true"),
  // RISK: defaulting the JIT role to anything above `viewer` turns "the IdP
  // let them in" into "they can edit the estate". Keep the default.
  AUTH_DEFAULT_JIT_ROLE: z.enum(["viewer", "editor", "admin"]).default("viewer"),
  AUTH_GROUP_MAPPING_ENABLED: z.string().default("false").transform((v) => v === "true"),
  AUTH_SCIM_ENABLED: z.string().default("false").transform((v) => v === "true"),
  AUTH_MFA_REQUIRED: z.string().default("false").transform((v) => v === "true"),
  AUTH_MFA_GRACE_DAYS: z.coerce.number().int().min(0).max(90).default(14),
  /** Comma-separated. Empty = any domain may password-login (pre-T4 behaviour). */
  AUTH_ALLOWED_EMAIL_DOMAINS: z.string().optional(),
  /** Email exempt from enforced-SSO and MFA enforcement. Last-resort door. */
  AUTH_BREAK_GLASS_USER: z.string().optional(),
  /** Serving origin for WebAuthn rpId (falls back to request origin at runtime). */
  AUTH_WEBAUTHN_RP_ID: z.string().optional(),
  AUTH_WEBAUTHN_RP_NAME: z.string().default("RackMap"),

  // Outbound policy for IdP traffic (discovery, JWKS, token exchange). The
  // default is deliberately closed: SSO talking to a link-local address is
  // the CVE-2024 shape of SSRF (169.254.169.254 -> cloud credentials), so a
  // self-hosted IdP on RFC1918 space is an explicit opt-in, not a surprise.
  AUTH_IDP_OUTBOUND_ALLOW_PRIVATE: z.string().default("false").transform((v) => v === "true"),
  /** Allow http:// issuers (loopback tests / isolated labs). Default off. */
  AUTH_IDP_OUTBOUND_ALLOW_HTTP: z.string().default("false").transform((v) => v === "true"),
  /** Comma-separated exact hosts that bypass the private/https blocks. */
  AUTH_IDP_OUTBOUND_ALLOWLIST: z.string().optional(),
  AUTH_IDP_TIMEOUT_MS: z.coerce.number().int().min(250).max(30_000).default(5_000),
  // Billing: "disabled" refuses to complete a checkout; "simulated" marks orders paid
  // without a payment gateway (local demos only — never on a reachable instance).
  BILLING_MODE: z.enum(["disabled", "simulated"]).default("disabled"),
  // Per-account sign-in throttle, independent of the per-IP limit above, so a
  // shared-IP office is not locked out but one account cannot be brute-forced.
  AUTH_LOGIN_ACCOUNT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  AUTH_LOGIN_ACCOUNT_RATE_LIMIT_WINDOW: z.coerce.number().int().min(1).default(60),
  // Nightly database backup (pg_dump custom format) into BACKUP_DIR.
  BACKUP_CRON: z.string().default("0 2 * * *"),
  BACKUP_KEEP: z.coerce.number().int().min(1).default(14),
  // Externally reachable base URL of this instance, e.g. https://rackmap.example.com.
  // Managed hosts use it for heartbeat check-ins; alert messages use it for links.
  PUBLIC_BASE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  // Alert channel outbox (services/alerting)
  ALERT_DISPATCH_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  ALERT_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
  ALERT_OUTBOUND_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  // Outbound webhook policy. Private ranges and plain http are refused unless opted in
  // or the host/CIDR is on the allowlist; link-local/metadata addresses are always refused.
  ALERT_OUTBOUND_ALLOW_PRIVATE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  ALERT_OUTBOUND_ALLOW_HTTP: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  ALERT_OUTBOUND_ALLOWLIST: z.string().default(""),
  ALERT_DELIVERY_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  ALERT_MAX_EVENT_AGE_MS: z.coerce.number().int().min(60_000).default(21_600_000),
  // ── T3-OTEL: OpenTelemetry traces of runbook execution ─────────────────────
  // OTLP/HTTP-JSON traces, hand-rolled (no SDK dependency). OFF by default in
  // every dimension: OTEL_ENABLED=false means the instrumentation is a no-op
  // and no span is ever built or sent. Enable only when you also set the
  // endpoint. Traces carry ids, names, durations, exit codes and bounded error
  // classes — never commands, parameters, output or credentials. Spans go to
  // whatever collector you point at, unencrypted unless the endpoint is https;
  // treat OTEL_EXPORTER_OTLP_HEADERS as a secret (it holds your collector
  // credential in clear). Full contract in docs/CONFIGURATION.md.
  OTEL_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Base URL of the collector, e.g. http://otel.example.lan:4318 . The exporter POSTs OTLP/JSON to <endpoint>/v1/traces. Empty = no export (fail-closed, logged). */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default(""),
  /** Extra headers ("k=v,k2=v2"), the standard OTLP name. May carry an `authorization` for the collector — store it like any other .env secret. */
  OTEL_EXPORTER_OTLP_HEADERS: z.string().default(""),
  /** resource service.name. */
  OTEL_SERVICE_NAME: z.string().default("rackmap"),
  /** resource service.version. Set to the image/app version you deploy; unset means the resource carries no version rather than a guessed one. */
  OTEL_SERVICE_VERSION: z.string().default(""),
  /** Extra resource attributes ("k=v,k2=v2"), the standard OTLP name. */
  OTEL_RESOURCE_ATTRIBUTES: z.string().default(""),
  /** Head-sampling ratio in [0,1] for runs that start their own trace (parent-based otherwise). Empty = sample everything. */
  OTEL_TRACES_SAMPLER_ARG: z.string().default(""),
  /** Bounded exporter queue. Spans beyond it are DROPPED and counted (rackmap_otel_dropped_total{reason="queue_full"}), never buffered without limit. */
  OTEL_BSP_MAX_QUEUE_SIZE: z.coerce.number().int().min(128).max(200_000).default(4096),
  OTEL_BSP_MAX_EXPORT_BATCH_SIZE: z.coerce.number().int().min(1).max(512).default(128),
  /** Max span-end → send latency (the queue drains early when a batch fills). */
  OTEL_BSP_SCHEDULE_DELAY_MS: z.coerce.number().int().min(200).max(600_000).default(5000),
  /** Per-export HTTP budget, including any retry. */
  OTEL_BSP_EXPORT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  /** Total attempts per batch. Only 429/503 are retried, honouring Retry-After. */
  OTEL_BSP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(3).default(2),
  /** Backoff used for 429/503 when the response carries no usable Retry-After. */
  OTEL_BSP_RETRY_BACKOFF_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  /** Cap on any wait a collector's Retry-After can impose. Longer = drop. */
  OTEL_BSP_MAX_RETRY_WAIT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  /** How much of the collector's response body is read (errors only; nothing is logged from it). */
  OTEL_MAX_RESPONSE_BYTES: z.coerce.number().int().min(0).max(65_536).default(4096),
  /** Keep a bounded in-memory ring of the last 200 spans for GET /api/v1/otel/tail (admin-only, dev aid). Costs one extra serialization per span; default off. */
  OTEL_TAIL_RING_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Destination policy for the collector — its own set, like INFERENCE_*'s. Self-hosted collectors usually live on private ranges, so private+http default ON (the metrics precedent); link-local/metadata stay refused whatever is set here. */
  OTEL_OUTBOUND_ALLOW_PRIVATE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  OTEL_OUTBOUND_ALLOW_HTTP: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  OTEL_OUTBOUND_ALLOWLIST: z.string().default(""),
  /**
   * Add the runbook parameter NAMES (never values, in any configuration) to the
   * run span. Default false: even a name from a webhook-wired source is
   * information an exported trace does not need. Values are never exported.
   */
  RUNBOOK_OTEL_ATTRIBUTE_PARAMS: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  // ── T2-6 webhooks: outbound event bus ──────────────────────────────────────
  // The outbound side is deliberately NOT separately licensed or feature-flagged:
  // it is the same AlertEvents the channels already get, pushed to one more
  // target. Destination policy also reuses ALERT_OUTBOUND_* (see below) rather
  // than inventing WEBHOOK_OUTBOUND_*, because an endpoint is exactly the same
  // class of admin-supplied URL as a webhook alert channel, and two knob sets
  // would drift. It uses the "webhook" OutboundRule, the same one the channels'
  // generic webhook formatter uses — never the "metrics" one, which is the
  // separate probe policy (INFERENCE_OUTBOUND_*) and must stay separate.
  WEBHOOK_DISPATCH_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  WEBHOOK_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(1000).default(3000),
  /** In-flight POSTs per dispatch tick. Same reasoning as the alert dispatcher's 5. */
  WEBHOOK_SEND_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(4),
  WEBHOOK_OUTBOUND_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  /** How much of the receiver's body is captured into the delivery log. */
  WEBHOOK_RESPONSE_MAX_BYTES: z.coerce.number().int().min(0).max(65_536).default(2_048),
  WEBHOOK_DELIVERY_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  /** A real event older than this is expired rather than delivered hours late. */
  WEBHOOK_MAX_EVENT_AGE_MS: z.coerce.number().int().min(60_000).default(21_600_000),
  /** Per-endpoint token bucket, matching what the generic webhook channel allows. */
  WEBHOOK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(60),
  // ── T2-6 webhooks: inbound ingest ──────────────────────────────────────────
  /** Hard ceiling on one POST body. A source may only LOWER it (maxBodyBytes). */
  WEBHOOK_INBOUND_MAX_BODY_BYTES: z.coerce.number().int().min(0).max(1_048_576).default(65_536),
  /** How much of a stored raw payload is kept; the rest is dropped, the length is recorded. */
  WEBHOOK_INBOUND_KEEP_BYTES: z.coerce.number().int().min(0).max(262_144).default(8_192),
  /**
   * Replay window, and the ONLY replay defence we have (plus the per-source
   * dedupe key). A signed POST whose `X-RackMap-Timestamp` is further than this
   * from our clock — in either direction — is refused. There is no nonce cache, so
   * a captured body+headers CAN be replayed inside this window; docs say so.
   * Raising it widens that window, and a sender with a skewed clock is the usual
   * reason anyone is tempted to. Prefer fixing the clock (NTP).
   */
  WEBHOOK_INBOUND_MAX_SKEW_SECONDS: z.coerce.number().int().min(30).max(86_400).default(300),
  /** Anonymous requests per minute per source token. Bounds one chatty/rotten sender. */
  WEBHOOK_INBOUND_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(120),
  /** Anonymous requests per minute per peer across ALL tokens: what makes token guessing pointless. */
  WEBHOOK_INBOUND_PEER_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(300),
  /** Rows kept in the inbound log before the hourly prune removes them. */
  WEBHOOK_INBOUND_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  /** Inbound POSTs kept per source (in addition to the age limit). */
  WEBHOOK_INBOUND_KEEP: z.coerce.number().int().min(10).default(1000),
  // Cron heartbeat monitoring
  HEARTBEAT_SWEEP_INTERVAL_MS: z.coerce.number().int().min(5000).default(30_000),
  HEARTBEAT_PING_KEEP: z.coerce.number().int().min(10).default(200),
  HEARTBEAT_PING_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  HEARTBEAT_PING_MAX_BODY_BYTES: z.coerce.number().int().min(0).max(1_048_576).default(10_240),
  // Runbooks / fleet exec
  RUNBOOK_WORKER_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  RUNBOOK_MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).default(2),
  RUNBOOK_MAX_SSH_SESSIONS: z.coerce.number().int().min(1).default(20),
  RUNBOOK_MAX_TARGETS: z.coerce.number().int().min(1).default(500),
  // Bulk / fleet actions (T2-3). The cap is a REFUSAL, not a truncation: a bulk
  // action that quietly skipped the 201st host would be worse than one that
  // says "narrow your selection". 200 is generous for the tag/filter selections
  // the feature exists for while keeping one request well inside a browser
  // timeout when the hosts are reachable and slow.
  BULK_MAX_TARGETS: z.coerce.number().int().min(1).default(200),
  // SSH-bound bulk actions (patch scan, monitoring) fan out at this width. Same
  // default as the fleet patch scan, which is the closest workload.
  BULK_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  RUNBOOK_OUTPUT_MAX_BYTES: z.coerce.number().int().min(1024).default(262_144),
  RUNBOOK_APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).default(24),
  // Scheduled SSL certificate scan (croner expression, server local time).
  SSL_SCAN_CRON: z.string().default("0 6 * * *"),
  // Fleet patch scan (package updates, security updates, reboot-required).
  PATCH_SCAN_CRON: z.string().default("0 3 * * *"),
  PATCH_SCAN_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  // Container/workload inventory (T2-13). Manual "discover now" always works;
  // the periodic sweep is OPT-IN and default OFF, unlike the nightly patch/
  // drift crons: a container sweep is a fresh SSH exec per host (2-6s each)
  // whose answer rarely changes on a schedule — drift that matters shows up
  // the moment someone asks. Operators who want freshness run it on a timer.
  CONTAINER_SCAN_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  CONTAINER_SCAN_INTERVAL_MS: z.coerce.number().int().min(300_000).default(6 * 60 * 60_000),
  CONTAINER_SCAN_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  // Configuration drift snapshots (users, sudoers, crontabs, ports, units, keys).
  DRIFT_SCAN_CRON: z.string().default("30 3 * * *"),
  // Compliance policy scans (T2-4). DEFAULT OFF, on purpose: unlike the nightly
  // drift scan, a compliance fleet sweep SSHes every host the moment the cron
  // fires, and its result (a score) is only actionable when someone is looking
  // at it. Operators who want the score kept fresh turn this on; an hourly
  // default would SSH an entire fleet on installs that never open the page.
  COMPLIANCE_SCAN_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  COMPLIANCE_SCAN_CRON: z.string().default("0 4 * * *"),
  DRIFT_SNAPSHOT_KEEP: z.coerce.number().int().min(2).default(30),
  // ── T2-5 Scheduled reports ───────────────────────────────────────────────
  /**
   * Master switch for the report scheduler. OFF means the definitions still
   * work through "generate now" and downloads; nothing fires on a cron. It
   * exists because a report is the one job whose output leaves the building, so
   * an operator must be able to halt that without deleting the definitions or
   * un-approving the recipients.
   */
  REPORT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /**
   * Where generated artifacts are written. Like SSH recordings, a report file
   * is inventory data that must never land inside a git checkout, so the path
   * is resolved through lib/safe-storage-dir.ts: unset or inside the checkout
   * falls back to $BACKUP_DIR/reports, then the OS temp directory.
   */
  REPORT_DIR: z.string().optional(),
  /**
   * How long generated artifacts stay on disk. The ReportRun rows (and their
   * recipient snapshots) are kept FOREVER — they are the audit answer to "did
   * the access review go out on 2 June" — but the bytes, which contain the
   * fleet, expire. 90 days matches the SSH-recording window: long enough to
   * re-download last quarter's review, short enough that a stale copy of the
   * whole inventory is not sitting on a server indefinitely.
   */
  REPORT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /**
   * Row cap per report. A report is built from one query and rendered fully
   * into memory (PDF especially), and an emailed PDF has a size ceiling in most
   * mail systems anyway, so the honest behaviour is to truncate and SAY so in
   * the artifact rather than to OOM or send a 40 MB attachment.
   */
  REPORT_MAX_ROWS: z.coerce.number().int().min(1).default(20_000),
  /**
   * How often the scheduler re-reads the definitions and re-arms croner. Report
   * cron expressions come from the UI, so the API must notice an edit without a
   * restart; re-arming every minute is cheap (a handful of Cron objects) and
   * bounds staleness, which is what a definition list implies but a live timer
   * set would not.
   */
  REPORT_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(10_000).default(60_000),
  // How often expired access grants are revoked on their hosts.
  ACCESS_EXPIRY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(10_000).default(60_000),
  /**
   * T1-2: how often the rotation scheduler looks for due policies. Kept coarse on
   * purpose: a policy's own `nextRunAt` (derived from its cron expression and
   * timezone) decides WHEN it fires, so this interval only bounds how late a run
   * may start — it never makes rotation fire more often than the cron asked for.
   */
  ROTATION_TICK_INTERVAL_MS: z.coerce.number().int().min(15_000).default(60_000),
  // Default scrape port advertised by the Prometheus service-discovery endpoint (node_exporter).
  PROMETHEUS_SD_DEFAULT_PORT: z.coerce.number().int().min(1).max(65535).default(9100),
  // ── T4-MCP: Model Context Protocol server + llms.txt ───────────────────────
  /**
   * Master switch for the MCP surface at /api/v1/mcp. Default ON, deliberately:
   * with zero MCP tokens minted the endpoint answers 401 to everything, so
   * "on" only means "an admin MAY create tokens". An operator who wants the
   * surface off entirely (air-gapped review, incident triage) sets this false
   * and the endpoint answers 404 — it does not exist.
   */
  MCP_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /** Per-token tool calls per minute. A runaway agent loop is the threat model; a careful one burns 1-2 a minute. */
  MCP_MAX_CALLS_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(60),
  /**
   * Whether the `dispatch_runbook` tool exists at all. Default OFF: an AI agent
   * executing fleet-wide commands is the single scariest thing this feature can
   * do, so it is opt-in even for a properly scoped token — and when it IS on,
   * dispatch still goes through the runbook service, so approval rules,
   * concurrency and audit apply unchanged (a run that needs approval is parked,
   * never run).
   */
  MCP_RUNBOOK_DISPATCH_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Hard cap on one JSON-RPC request body. The MCP spec sets no limit; 64 KB is generous for a tool call and cheap to enforce. */
  MCP_MAX_JSON_BYTES: z.coerce.number().int().min(1024).max(1_048_576).default(65_536),
  /**
   * Cap on a JSON-RPC *batch* array length. MCP_MAX_JSON_BYTES limits the body
   * size, but 64 KB of small calls is still ~30 concurrent tool invocations from
   * one request, and each one fans out to SSH/dispatch work. Batches are not
   * something MCP clients send, so the default is deliberately low.
   */
  MCP_MAX_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  /**
   * Whether GET /llms.txt and /llms-full.txt are served. Purely public product
   * documentation (the same facts README.md states); an operator who does not
   * want LLM crawlers pointed at the deployment can set this false.
   */
  MCP_LLMS_TXT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v === "true"),

  // ── T5-FILES: the Files feature (FileRoots + VFS browse/download) ──────────
  /**
   * Master switch, OFF by default. Files reaches into directories and buckets
   * that exist for other reasons, so shipping it on-by-default would change what
   * an upgrade exposes. When false, EVERY route under /api/v1/files* answers 404
   * (not 403 — a disabled feature must not disclose that it exists and is merely
   * closed) and the nav item is hidden via `/me.features.filesEnabled`.
   */
  FILES_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /**
   * Comma-separated ABSOLUTE directories a `local` FileRoot may live INSIDE.
   * Default EMPTY = "no local roots at all", the safe answer for an install that
   * has nothing to expose — the resolver then refuses every candidate, with a
   * message naming this variable. Relative paths, `~`, and a base that is a symlink out
   * of the allow-list are refused regardless of what is listed (see
   * `resolveAllowedBasePath()` in lib/files/paths.ts).
   *
   * Deliberately NOT "/" and deliberately not "whatever exists": the operator
   * chooses the jail, and a browse bug can then only ever reach those trees.
   */
  FILES_ROOT_ALLOW_DIRS: z.string().default(""),
  /**
   * Where version blobs and archive scratch space go. Resolved through
   * `resolveSensitiveDir()` (falls back to the OS temp dir if it would land
   * inside the checkout) and created 0700. Owned by fm-edit/fm-ops; created and
   * validated here so the directory exists the moment the feature is enabled.
   */
  FILES_PRIVATE_DIR: z.string().default(""),
  /** Page size for listings and the s3 `max-keys`/readdir cap. Bounded so one browse cannot pin a core. */
  FILES_MAX_LIST: z.coerce.number().int().min(1).max(20_000).default(2_000),
  /** Hard ceiling for a proxied download (or any buffered read) — over it is 413, never truncation. */
  FILES_MAX_DOWNLOAD_MB: z.coerce.number().int().min(1).max(8_192).default(512),
  /** Smaller ceiling for inline media preview, which is rendered in the app origin. */
  FILES_MAX_PREVIEW_MB: z.coerce.number().int().min(1).max(1_024).default(32),
  /** SSH connection (ready) timeout for an ssh root. */
  FILES_SSH_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  /**
   * Files SSH keep-alive pool (ssh-pool.ts): reuse the authenticated
   * connection across browse calls instead of paying a full TCP+KEX+auth
   * handshake per directory. "auto" (default) = pooled everywhere except the
   * test runner. Reuse NEVER skips verification: every reuse re-compares the
   * pinned host key and the Server row's updatedAt (docs/files.md §3).
   */
  FILES_SSH_POOL_ENABLED: z.enum(["true", "false", "auto"]).optional(),
  /** A pooled connection idler than this is closed on next touch. */
  FILES_SSH_POOL_IDLE_TTL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(120_000),
  /** Concurrent pooled hosts. LRU-evicted over this, never queued forever. */
  FILES_SSH_POOL_MAX: z.coerce.number().int().min(1).max(64).default(8),
  /** Per-operation (list/stat/read) timeout against an ssh root. */
  FILES_READ_DIR_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),

  // ── T5-FM-SEARCH: bounded name search + filters ───────────────────────────
  /**
   * The search walk budgets. Search is a LIVE VFS walk (no index — a FileRoot
   * points at storage that changes without us), so these cap what ONE query
   * may cost, and the walk answers honestly when a budget stops it rather
   * than pretending the tree ended. Server-owned, never client-tunable: the
   * same reasoning that hard-codes /tree's caps (docs/files.md).
   */
  /** Directories a single search (across its pages) may list. */
  FILES_SEARCH_MAX_DIRS: z.coerce.number().int().min(1).max(100_000).default(5_000),
  /** Entries a single search may read across all its dir listings. */
  FILES_SEARCH_MAX_ENTRIES: z.coerce.number().int().min(1).max(2_000_000).default(300_000),
  /** Wall-clock slice one search REQUEST gets before it returns what it has (marked partial). */
  FILES_SEARCH_TIME_BUDGET_MS: z.coerce.number().int().min(500).max(120_000).default(8_000),
  /** Matches returned per page; the server clamps `?limit=` to this ceiling. */
  FILES_SEARCH_PAGE_SIZE: z.coerce.number().int().min(1).max(500).default(100),

  // ── T5-FM-EDIT: the text editor + local version store ─────────────────────
  /**
   * Editor/versioning sub-switch. Unset (or "auto") = follow FILES_ENABLED;
   * "true"/"false" pin it. Raw string form — the resolved boolean ships as
   * `env.FILES_EDIT_ENABLED` below the parse. When false, every
   * /roots/:id/text|versions route answers 404 and the editor pane is hidden:
   * a browse-only deployment can expose bytes without exposing saves.
   */
  FILES_EDIT_ENABLED: z.enum(["true", "false", "auto"]).optional(),
  /**
   * THE editor cap: `GET .../text` refuses anything larger with 413
   * EDITOR_TOO_LARGE (offering download/transfer instead). A single `<textarea>`
   * / CodeMirror document is only comfortable to ~2 MB and an unbounded buffered
   * read on a 14 GB box is a self-inflicted outage (CWE-400).
   */
  FILES_TEXT_MAX_BYTES: z.coerce.number().int().min(1_024).max(64 * 1024 * 1024).default(2 * 1024 * 1024),
  /** Ceiling for ONE version blob (a version of a 256 MB file is already pathological). */
  FILES_VERSION_MAX_BYTES: z.coerce.number().int().min(1_024).max(8 * 1024 * 1024 * 1024).default(256 * 1024 * 1024),
  /** S3-lifecycle `NoncurrentDays` analogue: prune noncurrent versions older than this. 0 = never by age. */
  FILES_VERSION_KEEP_DAYS: z.coerce.number().int().min(0).max(3650).default(30),
  /**
   * S3 `NewerNoncurrentVersions` analogue: keep the newest N noncurrent versions
   * per path regardless of age. AWS caps at 100, so we do too — past 100 nobody
   * diffs the 137th revision, they download a backup.
   */
  FILES_VERSION_KEEP_COUNT: z.coerce.number().int().min(0).max(100).default(20),
  /** Store budget for ALL version blobs; over it, prune oldest-noncurrent globally then alert. */
  FILES_STORE_MAX_BYTES: z.coerce.number().int().min(1_048_576).max(1024 * 1024 * 1024 * 1024).default(5 * 1024 * 1024 * 1024),
  /**
   * Blob-deletion grace (S3 deletes "asynchronously"): a blob is only unlinked
   * when it is unreferenced AND older than this. That window is what makes
   * rows-before-blobs crash-safe — an interrupted commit's orphan becomes
   * collectable, a concurrent reader's blob never disappears mid-diff.
   */
  FILES_GC_GRACE_MINUTES: z.coerce.number().int().min(1).max(10_080).default(60),
  /** Nightly prune+GC schedule (croner). Off-setting one sweep is enough: GC runs inside it. */
  FILES_PRUNE_CRON: z.string().default("15 4 * * *"),
  /**
   * Debounce for machine writes (authorKind backup-job): a second write inside
   * this window with identical content is dropped before hashing. 0 = off. A
   * manual editor save is NEVER debounced (an operator expects their save).
   */
  FILES_VERSION_MIN_INTERVAL_SEC: z.coerce.number().int().min(0).max(86_400).default(0),

  // ── T5-FM-EDIT: WHERE version blobs live (lib/version-store.ts) ───────────
  /**
   * The version store's backing medium. `local` (the default, and the only
   * behaviour before this switch existed) keeps content-addressed blobs on the
   * API's own disk under `FILES_PRIVATE_DIR/versions/`; `s3` puts the same
   * objects — same sha256 addressing, same read-time verification — into a
   * self-hosted S3-compatible endpoint (RustFS, MinIO, …).
   *
   * Env-only infra config on purpose: unlike the T3-B backup/artifact object
   * store, which is a DB row edited in Settings with a sealed secret, this one
   * must be resolvable at module load with no database round trip and no
   * per-request config lookup, because it sits under every version read.
   *
   * It is NOT a migration: flipping this on makes existing local blobs
   * unreachable (their rows report `blobPresent: false`) until they are copied
   * across out of band. docs/files.md §12 says so plainly.
   *
   * The completeness of the `s3` settings is checked after the parse
   * (`versionStoreProblem`) rather than on this field — a zod field refinement
   * cannot see its sibling keys.
   */
  FILES_VERSION_STORE: z.enum(["local", "s3"]).default("local"),
  /** S3 endpoint, e.g. http://rustfs:9000. Required when FILES_VERSION_STORE=s3. */
  FILES_VERSION_S3_ENDPOINT: z.string().default(""),
  /** Bucket holding the version objects. Created by the operator, never by us. */
  FILES_VERSION_S3_BUCKET: z.string().default(""),
  /** SigV4 region. RustFS/MinIO accept any non-empty value; keep it truthful. */
  FILES_VERSION_S3_REGION: z.string().default(""),
  FILES_VERSION_S3_ACCESS_KEY_ID: z.string().default(""),
  /**
   * Deliberately no secret-reading here beyond the env: the version store is
   * infra config, so its credential is an env var like every other, sealed
   * nowhere (an operator who wants it in the DB should use the T3-B store).
   */
  FILES_VERSION_S3_SECRET_ACCESS_KEY: z.string().default(""),
  /**
   * `endpoint/bucket/key` (true, the default — what RustFS, MinIO and Ceph
   * expect) vs `bucket.endpoint/key`. Path style also works for an IP-literal
   * endpoint, which virtual-hosted cannot form a hostname from.
   */
  FILES_VERSION_S3_FORCE_PATH_STYLE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /**
   * Key prefix for version objects; defaults to `versions`, giving
   * `versions/<h[0:2]>/<h>`. Set it to share a bucket with other data. Never
   * empty after defaulting: an unscoped bucket is a maintenance hazard, and a
   * GC sweep that lists the bucket root could see objects that are not ours.
   */
  FILES_VERSION_S3_PREFIX: z.string().default(""),

  // ── T5-FM-OPS: mutations, uploads, archives (lib/files/archives.ts) ───────
  /**
   * Per-file AND per-request-upload ceiling for POST /upload. Enforced while
   * counting OBSERVED bytes, never a client-declared length (that is exactly
   * the bypass pattern of the two "fixed" adm-zip size-guard advisories,
   * RESEARCH §5). A Content-Length far over the cap is refused before the body
   * is read at all.
   */
  FILES_MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(8_192).default(512),
  /**
   * Ceiling for ONE archive, in either direction (created or being parsed) —
   * what compress/upload-as-archive refuses to exceed, counting written bytes
   * observed mid-stream. CWE-400.
   */
  FILES_MAX_ARCHIVE_BYTES: z.coerce.number().int().min(1_048_576).max(8 * 1024 * 1024 * 1024).default(2 * 1024 * 1024 * 1024),
  /**
   * Total UNCOMPRESSED bytes an extract may write, counted from observed bytes
   * (never from member headers) across all members. The zip-bomb guard.
   */
  FILES_MAX_EXTRACTED_BYTES: z.coerce.number().int().min(1_048_576).max(16 * 1024 * 1024 * 1024).default(4 * 1024 * 1024 * 1024),
  /**
   * Decompression-ratio fuse: `observed_extracted / compressed_bytes_seen_so_far`
   * over this aborts mid-stream (a 1 GB archive of zeros extracts to terabytes;
   * ratio caps catch that before the absolute byte cap burns the whole budget).
   */
  FILES_MAX_ENTRY_RATIO: z.coerce.number().int().min(2).max(100_000).default(200),
  /** Member-count cap on BOTH paths (create refuses to exceed, extract aborts). */
  FILES_MAX_ENTRIES: z.coerce.number().int().min(1).max(10_000_000).default(100_000),
  /**
   * A SEPARATE DoS axis from entry count: millions of 0-byte directories (cf.
   * node-tar GHSA-f5x3-32g6-xq36) explode inode/dentry tables without touching
   * the byte cap. Counted independently on extract.
   */
  FILES_MAX_DIRS: z.coerce.number().int().min(1).max(1_000_000).default(10_000),
  /** Directory depth a member name may introduce, rooted at the DESTINATION. Capped at the paths.ts jail depth (32). */
  FILES_MAX_DEPTH: z.coerce.number().int().min(1).max(32).default(32),
  /** Longest member name (bytes, UTF-8) an archive may declare; 255 covers full USTAR prefix+name splitting. */
  FILES_MAX_MEMBER_NAME_BYTES: z.coerce.number().int().min(16).max(4096).default(255),
  /** Wall-clock deadline enforced with an AbortSignal while packing/extracting. Over it → ARCHIVE_LIMIT. */
  FILES_EXTRACT_DEADLINE_SEC: z.coerce.number().int().min(5).max(3_600).default(300),
  /**
   * s3 "directory rename" = bounded copy-prefix + delete-prefix (NOT atomic,
   * RESEARCH §9). Above this key count the operation REFUSES rather than
   * half-renaming a tree; use the generated rclone/rclone-style command instead.
   */
  FILES_S3_RENAME_MAX_KEYS: z.coerce.number().int().min(1).max(100_000).default(5_000),

  // ── T5-FM-TRANSFER: generated rsync/scp/rclone/aws commands + transfer tokens ──
  /**
   * Sub-switch for the transfer-command surface. Unset (or "auto") = follow
   * FILES_ENABLED, resolved after the parse like FILES_EDIT_ENABLED. When
   * false, POST /files/roots/:ident/transfer-commands answers 404 like an
   * unmounted path — generating commands is part of the feature, not separate
   * from it.
   */
  FILES_TRANSFER_ENABLED: z.enum(["true", "false", "auto"]).optional(),
  /**
   * Lifetime of a short-lived download token minted by the transfer dialog
   * (curl + `${RACKMAP_TOKEN}` flow). It rides the existing API-keys seam:
   * sha256-hashed at rest, revoked or expired like any key, role-capped at
   * viewer. Bounded to 24 h — a transfer credential that outlives the transfer
   * is how standing secrets are born.
   */
  FILES_TRANSFER_TOKEN_TTL_MIN: z.coerce.number().int().min(1).max(1440).default(15),
  /**
   * Hard cap on paths per generated request. A 10 000-argument rsync line is
   * not a copy-pasteable command, it is an ARG_MAX incident; the dialog shows
   * one command block per path, so this also bounds the response size.
   */
  FILES_TRANSFER_MAX_PATHS: z.coerce.number().int().min(1).max(200).default(200),

  // ── T5-FM-JOBS: scheduled backup jobs (docs/files.md §15) ────────────────────
  /**
   * Master switch for the WHOLE subsystem. Default false, deliberately: this is
   * the one Files feature that writes to disk on a timer with no human in the
   * loop, so an admin turns it on explicitly rather than discovering it after the
   * first 03:00 copy. When false, nothing is armed at all (no timers, no
   * schedules) and the job routes answer 404 like an unmounted path; a manual
   * "Run now" also refuses, because a feature that is off is off for both
   * triggers and not just the unattended one.
   */
  FILES_BACKUP_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /**
   * Shortest legal interval between fires, measured from the next 5 scheduled
   * instants of the expression. An operator typo (`* * * * *` against a 200 GB
   * tree) must be a 400 at save time, not an incident at 03:00. The floor is 1
   * minute so a per-minute job can still be expressed on a tiny path.
   */
  FILES_BACKUP_MIN_INTERVAL_MIN: z.coerce.number().int().min(1).max(1440).default(5),
  /**
   * Ceiling on files ONE run may copy. The per-job `optionsJson.maxFiles` can
   * only lower it. Stopping at the cap is a `partial` run with stopReason
   * "maxFiles" — never a silently truncated "ok", because a backup whose
   * completeness is a guess is worth nothing at restore time.
   */
  FILES_BACKUP_MAX_FILES: z.coerce.number().int().min(1).max(5_000_000).default(200_000),
  /** Ceiling on source bytes per run (same clamping/`partial` semantics). */
  FILES_BACKUP_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1_048_576)
    .max(64 * 1024 * 1024 * 1024)
    .default(64 * 1024 * 1024 * 1024),
  /**
   * Wall-clock budget per run. An abort mid-run leaves a `.part` object that is
   * never renamed to the final name (and rotation removes it), so an expired run
   * costs nothing but the time; leaving it unbounded lets one slow SSH root hold
   * a job lock — and therefore its schedule — forever.
   */
  FILES_BACKUP_TIMEOUT_MIN: z.coerce.number().int().min(1).max(1440).default(120),
  /**
   * Scratch space for the archive of a compressed run, resolved through
   * `resolveSensitiveDir()` (empty = RackMap's own private storage dir; a
   * dedicated volume is the documented recommendation for large trees). Kept
   * separate from the destination so a partial archive can never be mistaken for
   * a backup by anything reading the destination directory.
   */
  FILES_BACKUP_TEMP_DIR: z.string().default(""),
  /**
   * Consecutive failures (scheduled or manual, any non-ok result) before an alert
   * goes out through the house alerting plumbing. 2 = "not one flaky link, but
   * stop calling it a backup". A backup nobody noticed failing is the real
   * failure mode, so this defaults to a number that is loud early.
   */
  FILES_BACKUP_ALERT_AFTER_FAILURES: z.coerce.number().int().min(1).max(100).default(2),
  /**
   * Rows of `FileBackupRun` kept per job (history only — the DESTINATION's
   * rotation is the per-job `keep` column, which governs real bytes). Bounded
   * rows keep the runs drawer cheap; the newest N are kept, older ones deleted
   * next to the prune sweep.
   */
  FILES_BACKUP_RUN_KEEP: z.coerce.number().int().min(5).max(10_000).default(200),
  /** Interval between schedule reconciles (arm/dispose croner objects, re-arm on edit). */
  FILES_BACKUP_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
  /** Per-item results stored on a run row before `detailTruncated` says so. */
  FILES_BACKUP_DETAIL_MAX_ITEMS: z.coerce.number().int().min(1).max(10_000).default(200),
  /** Preview budget: how many entries POST /jobs/preview may examine before answering `truncated: true`. */
  FILES_BACKUP_PREVIEW_SCAN_MAX: z.coerce.number().int().min(100).max(2_000_000).default(100_000),
}).refine(
  (data) => {
    const raw = (data.APP_ENCRYPTION_PASSPHRASE || data.APP_ENCRYPTION_KEY || "").trim();
    return raw.length >= 8;
  },
  {
    message: "Either APP_ENCRYPTION_KEY or APP_ENCRYPTION_PASSPHRASE must be provided (at least 8 characters or 32-byte base64)",
    path: ["APP_ENCRYPTION_KEY"],
  }
)
// FILES_VERSION_STORE=s3 is only meaningful with a complete destination. A
// field-level refinement cannot see its siblings, so this object-level one
// names every missing variable at once rather than making the operator run the
// API five times to discover them one at a time.
.refine(
  (data) => versionStoreProblem(data) === null,
  {
    message:
      "FILES_VERSION_STORE=s3 requires FILES_VERSION_S3_ENDPOINT, FILES_VERSION_S3_BUCKET, FILES_VERSION_S3_REGION, FILES_VERSION_S3_ACCESS_KEY_ID and FILES_VERSION_S3_SECRET_ACCESS_KEY to all be set. Provide them, or set FILES_VERSION_STORE=local to keep version blobs on disk.",
    path: ["FILES_VERSION_STORE"],
  }
);

/**
 * Cross-field check for the S3 version store (docs/files.md §12).
 *
 * It has to live here rather than on `FILES_VERSION_STORE` itself: a zod field
 * refinement only sees its own value, and "store=s3 requires these five" is a
 * statement about siblings. Returns null when the combination is usable.
 */
export function versionStoreProblem(data: {
  FILES_VERSION_STORE: "local" | "s3";
  FILES_VERSION_S3_ENDPOINT: string;
  FILES_VERSION_S3_BUCKET: string;
  FILES_VERSION_S3_REGION: string;
  FILES_VERSION_S3_ACCESS_KEY_ID: string;
  FILES_VERSION_S3_SECRET_ACCESS_KEY: string;
}): string | null {
  if (data.FILES_VERSION_STORE !== "s3") return null;
  const missing = (
    [
      ["FILES_VERSION_S3_ENDPOINT", data.FILES_VERSION_S3_ENDPOINT],
      ["FILES_VERSION_S3_BUCKET", data.FILES_VERSION_S3_BUCKET],
      ["FILES_VERSION_S3_REGION", data.FILES_VERSION_S3_REGION],
      ["FILES_VERSION_S3_ACCESS_KEY_ID", data.FILES_VERSION_S3_ACCESS_KEY_ID],
      ["FILES_VERSION_S3_SECRET_ACCESS_KEY", data.FILES_VERSION_S3_SECRET_ACCESS_KEY],
    ] as const
  )
    .filter(([, v]) => !v || !v.trim())
    .map(([k]) => k);
  if (missing.length === 0) return null;
  return (
    `FILES_VERSION_STORE=s3 requires ${missing.join(", ")} to be set. Either provide ` +
    `them (docs/CONFIGURATION.md, "Files version store") or set FILES_VERSION_STORE=local ` +
    `to keep version blobs on disk.`
  );
}

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  // Not treeifyError: it nests the messages at depth 3 and console.error stops
  // at depth 2, so every reason printed as the literal string "[Array]" and the
  // operator learned only which variable was wrong. See lib/env-errors.ts.
  console.error("");
  console.error(formatEnvProblems(parsed.error));
  console.error("");
  process.exit(1);
}

// The four spellings of "this machine". A browser sends whichever one is in the address
// bar, and they are not interchangeable to an origin check even though they reach the same
// server: http://localhost:8080 and http://127.0.0.1:8080 are different origins.
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"];

/**
 * Every loopback spelling of `origin`, or just `origin` when it is not loopback.
 *
 * Without this, a single-machine install works at the one hostname in WEB_ORIGIN and answers
 * every other spelling with a bare 403 "Invalid origin" at sign-in — the app loads, the
 * password is right, and the only clue is a status code in the network tab. Nothing is
 * widened by it: all four names resolve to the loopback interface, so anyone who can open
 * them is already on the host and could have used the configured name anyway. A non-loopback
 * WEB_ORIGIN is left exactly as written — the operator's list stays the operator's list.
 */
export function withLoopbackAliases(origin: string): string[] {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return [origin];
  }
  if (!LOOPBACK_HOSTS.includes(url.host.replace(/:\d+$/, ""))) return [origin];
  const port = url.port ? `:${url.port}` : "";
  return LOOPBACK_HOSTS.map((h) => `${url.protocol}//${h}${port}`);
}

// An unset TRUSTED_ORIGINS falls back to WEB_ORIGIN rather than "*", so a deployment that
// never configured CORS is locked to its own web origin instead of reflecting every caller.
// The fallback is expanded to the loopback aliases so a laptop install is not origin-locked
// to whichever of localhost/127.0.0.1 the operator happened to type first. An explicit
// TRUSTED_ORIGINS is expanded the same way per entry, so listing one loopback spelling in it
// does not silently lock out the others either.
const trustedOriginsRaw = (parsed.data.TRUSTED_ORIGINS ?? "").trim();
const resolvedTrustedOrigins =
  trustedOriginsRaw === "*"
    ? "*"
    : [
        ...new Set(
          (trustedOriginsRaw.length > 0 ? trustedOriginsRaw : parsed.data.WEB_ORIGIN)
            .split(",")
            .map((o) => o.trim())
            .filter(Boolean)
            .flatMap(withLoopbackAliases),
        ),
      ].join(",");

if (resolvedTrustedOrigins === "*") {
  console.warn(
    '[security] TRUSTED_ORIGINS="*" is in effect: CORS reflects ANY origin back with ' +
      "credentials:true and Better Auth origin validation is disabled. Any site a signed-in " +
      "user visits can drive this API with their session cookie (CSRF), and the browser will " +
      "hand it the responses. Only acceptable on a trusted private network — set " +
      "TRUSTED_ORIGINS to an explicit comma-separated origin list for anything reachable " +
      "from an untrusted network.",
  );
}

// The default host-key policy is `tofu`, which refuses a changed host key before
// any credential is offered. Reaching `accept-any` needs an explicit opt-in, and
// accepting a *mismatch* needs a second one (SSH_HOST_KEY_ALLOW_REPIN) because
// that is the state that specifically means someone is intercepting credentials:
// ssh2's keyboard-interactive responder re-answers every prompt with the
// decrypted server password.
if (parsed.data.SSH_HOST_POLICY === "accept-any") {
  console.warn(
    parsed.data.SSH_HOST_KEY_ALLOW_REPIN
      ? "[security] SSH_HOST_POLICY=accept-any + SSH_HOST_KEY_ALLOW_REPIN=true: RackMap " +
        "connects to SSH hosts whose key changed AND offers the stored password to them. " +
        "That is credential disclosure on the first ARP/DNS spoof. Unset " +
        "SSH_HOST_KEY_ALLOW_REPIN, then remove SSH_HOST_POLICY, as soon as the fleet's " +
        "host keys are pinned."
      : "[security] SSH_HOST_POLICY=accept-any: a *new* host key is trusted on first sight. " +
        "A changed key still refuses the connection. Remove the variable to use the default " +
        "(tofu) once the ssh_host_key table is populated.",
  );
}

// T5-FM-EDIT: FILES_EDIT_ENABLED is tri-state at the env layer (unset = follow
// the master switch). Resolving here, once, keeps every route handler from
// re-implementing "auto" and getting it subtly different.
const filesEditEnabled =
  parsed.data.FILES_EDIT_ENABLED === "true"
    ? true
    : parsed.data.FILES_EDIT_ENABLED === "false"
      ? false
      : parsed.data.FILES_ENABLED;

// T5-FM-TRANSFER: same tri-state idiom — unset follows the master switch.
const filesTransferEnabled =
  parsed.data.FILES_TRANSFER_ENABLED === "true"
    ? true
    : parsed.data.FILES_TRANSFER_ENABLED === "false"
      ? false
      : parsed.data.FILES_ENABLED;

export const env = {
  ...parsed.data,
  FILES_EDIT_ENABLED: filesEditEnabled,
  FILES_TRANSFER_ENABLED: filesTransferEnabled,
  TRUSTED_ORIGINS: resolvedTrustedOrigins,
};
