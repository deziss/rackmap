import { MCP_TOOLS } from "./mcp-tools.js";

/**
 * /llms.txt and /llms-full.txt (llmstxt.org convention), rendered at request
 * time from constants and from the MCP tool registry itself.
 *
 * Why render rather than ship a static file in `public/` (apps/web/public is
 * the only place a bare static file could live, and then it must be kept in
 * step with docs by hand forever):
 *
 *   The interesting content of an llms.txt for RackMap is the TOOL LIST — the
 *   machine-readable answer to "what can an agent actually do here". Printing
 *   it from MCP_TOOLS means the file cannot advertise a tool that does not
 *   exist, and cannot omit one that does. A static file does both, silently.
 *
 * What may go in here, and what may not — this is a PUBLIC, unauthenticated
 * document, so:
 *   - product facts, feature descriptions, docs map, licence: yes (all of it
 *     already public in README.md and docs/)
 *   - endpoint shapes and parameter names: yes (they are in docs/api.md)
 *   - anything about THIS deployment: NO. Not the version, not the host, not
 *     whether MCP is enabled, not how many tokens exist. Those are all
 *     answerable from elsewhere with credentials; the moment a public page
 *     confirms them it becomes a scanner's checklist.
 */

const VERSION = "1.0.0";
const API_BASE = "/api/v1";

/** The line each tool contributes to the public tool list. */
function toolLines(): string {
  return MCP_TOOLS.map(
    (t) =>
      `- \`${t.name}\` (scope \`${t.scope}\`, ${t.effect}${t.requiresEnv ? `, needs ${t.requiresEnv}=true` : ""}): ${firstSentence(t.description)}`,
  ).join("\n");
}

function firstSentence(text: string): string {
  const idx = text.indexOf(". ");
  return (idx > 0 ? text.slice(0, idx + 1) : text).replace(/\s+/g, " ").trim();
}

/** The 30-line summary a crawler reads. Everything here is also in README.md. */
const ABOUT = [
  "# RackMap",
  "",
  "> RackMap is a free, self-hosted (AGPL-3.0) infrastructure console that needs **no agent on your servers**. One small VM or Docker container runs the whole product: it reads, probes and operates your Linux hosts over SSH using the credentials you give it, and gives you inventory, live CPU/RAM/disk/GPU metrics, alerting, maintenance windows, compliance checks and approval-gated runbooks in one web UI. There is no daemon, collector or sidecar to deploy, update or trust on any target host.",
  "",
  "## Core facts",
  "",
  "- **Licence:** AGPL-3.0. Self-hostable in one `docker compose up`; no account, no phone-home, no telemetry by default.",
  "- **Agentless:** every action goes over SSH from RackMap to the host. Nothing is installed on managed servers. This is the product's central guarantee, not a feature.",
  "- **Targets:** Linux hosts over SSH. Windows and macOS are not managed targets.",
  "- **Stack:** Hono 5 API, React 19 + Vite web app, PostgreSQL 18, Node 24. One image, one database.",
  "- **Multi-user:** RBAC (admin / editor / viewer), request-and-approve access, full audit log, credential vault with envelope encryption.",
  "",
  "## What it does",
  "",
  "- **Inventory** — servers, services, racks (DCIM-lite U positions), locations, tags, cloud providers, GPU models. CSV/XLSX import and export, bulk fleet operations.",
  "- **Live metrics, agentless** — CPU, memory, disk, load, GPU (NVIDIA/AMD) and per-process top lists via one SSH probe, plus up to 14 days of stored history for trending.",
  "- **Uptime and alerting** — status history, heartbeat monitors for cron jobs, public status pages, alert channels (Slack, Teams, Discord, PagerDuty, Telegram, generic webhook, email), maintenance windows that suppress alerts, escalation chains with acknowledge.",
  "- **Runbooks** — bash/shell scripts run across many hosts at once, parameterised, with two-person approval, four-eyes rule for root runs, approval expiry, timeouts, concurrency limits, per-host results and recordings.",
  "- **Fleet operations** — cron/heartbeat management, systemd unit control, patch scanning and application, config-drift detection with baselines, compliance policies with a fleet score, scheduled reports (PDF/CSV), forecasting of disk-full dates.",
  "- **Credential vault** — server passwords envelope-encrypted at rest (AES-256-GCM + Argon2id master key), optionally per-session unlock, never returned in a GET body.",
  "- **SSH governance** — browser terminal with session recording (asciinema), an internal SSH certificate authority, host-key pinning and a command deny-list.",
  "- **Integrations** — Prometheus metrics + service discovery, inbound/outbound webhooks, NetBox publish, S3-compatible backup copies, subnet discovery, cloud inventory sync, OpenTelemetry trace export, MCP (below).",
  "",
  "## Documentation",
  "",
  "- [README](https://github.com/deziss/rackmap/blob/main/README.md) — quick start and feature list",
  "- [User guide](https://github.com/deziss/rackmap/blob/main/USER_GUIDE.md) — task-oriented walkthrough",
  "- [API reference](https://github.com/deziss/rackmap/blob/main/docs/api.md) — every REST endpoint",
  "- [Configuration](https://github.com/deziss/rackmap/blob/main/docs/CONFIGURATION.md) — every environment variable",
  "- [Features](https://github.com/deziss/rackmap/blob/main/docs/features.md) — what the product does, in one page",
  "- [RBAC](https://github.com/deziss/rackmap/blob/main/docs/rbac.md) — roles and the permission matrix",
  "- [MCP server](https://github.com/deziss/rackmap/blob/main/docs/mcp.md) — using RackMap from an AI agent",
  "- [Architecture](https://github.com/deziss/rackmap/blob/main/docs/architecture.md) — how the pieces fit",
  "- [Security](https://github.com/deziss/rackmap/blob/main/SECURITY.md) — reporting a vulnerability",
  "",
].join("\n");

const MCP_SECTION = [
  "## MCP server (use RackMap from an AI agent)",
  "",
  "RackMap ships a Model Context Protocol server so an agent can triage and operate the fleet through the same permission, approval and audit machinery a human uses. It is Streamable HTTP (JSON-RPC 2.0 over POST), implemented by hand — no MCP SDK dependency.",
  "",
  "### Endpoint",
  "",
  "```",
  `POST ${API_BASE}/mcp`,
  `Authorization: Bearer mcp_<token>`,
  "Content-Type: application/json",
  "",
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{',
  '  "protocolVersion":"2025-06-18",',
  '  "capabilities":{},',
  '  "clientInfo":{"name":"my-agent","version":"1.0"}',
  "}}",
  "```",
  "",
  "Methods: `initialize`, `ping`, `tools/list`, `tools/call`. Any notification answers 202 with no body. `GET`/`DELETE` answer 405 — the endpoint is stateless, issues no `Mcp-Session-Id` and offers no SSE stream, so a tool call is one request and one JSON response.",
  "",
  "### Authentication",
  "",
  "A bearer **MCP token** (`mcp_` prefix, 64 hex chars) minted by an admin under Settings → MCP. RackMap stores only its SHA-256 hash; the value is shown once. A token is tied to the user who minted it, so every call is authorised by that user's RBAC role and appears in the audit log as that user. A token can only have LESS authority than its owner, and revoking it or demoting the owner takes effect on the next request.",
  "",
  "### Tool scopes",
  "",
  "- `mcp:read` — inventory, status, alerts, runbooks, racks, compliance, services, heartbeats. No writes, no SSH probes.",
  "- `mcp:operate` — the read set plus a live SSH metrics probe, adding an inventory row, booking a maintenance window, acknowledging an incident.",
  "- `mcp:runbook` — `dispatch_runbook` only, and only when `MCP_RUNBOOK_DISPATCH_ENABLED=true`.",
  "",
  "Scopes are a second gate in series with RBAC: both must pass, and neither substitutes for the other.",
  "",
  "### Safety model",
  "",
  "1. **Zero new authority.** Every tool maps to an existing permission (`server:read`, `runbook:execute`, …) checked against the token owner's role. The MCP layer adds no capability the REST API does not already have.",
  "2. **Approvals still approve.** `dispatch_runbook` calls the same service as the web UI. A runbook that requires approval — or any root runbook the caller cannot self-approve — is parked in `pending_approval` for a human and reported that way. There is no code path from an MCP call to an approved root run.",
  "3. **Agentless is preserved.** Tools that touch a host use the same SSH paths as the UI. No tool installs or uploads anything to a target.",
  "4. **No secrets in, none out.** Tool inputs cannot carry or read passwords; `add_server` creates an SSH-key-only row. No output contains a stored credential, hash or token.",
  "5. **Audited.** Every mutating call writes an audit row naming the token and the tool, alongside the normal row from the underlying service (`server.create`, `runbook.run_request`).",
  "6. **Bounded and switchable.** Per-token per-minute tool-call budget; `MCP_ENABLED=false` removes the surface entirely (it answers 404).",
  "",
  "### Tools",
  "",
  toolLines(),
  "",
  "### Client configuration examples",
  "",
  "Proxy-based config for clients that speak only stdio (Claude Desktop, editors):",
  "",
  "```json",
  "{",
  '  "mcpServers": {',
  '    "rackmap": {',
  '      "command": "npx",',
  '      "args": ["-y", "mcp-remote",',
  '               "https://rackmap.example.com/api/v1/mcp",',
  '               "--header", "Authorization: Bearer mcp_YOUR_TOKEN"]',
  "    }",
  "  }",
  "}",
  "```",
  "",
  "Inspect it locally:",
  "",
  "```bash",
  "npx @modelcontextprotocol/inspector   # Transport: Streamable HTTP, URL: https://rackmap.example.com/api/v1/mcp",
  "```",
  "",
  "Plain curl (verify a token works):",
  "",
  "```bash",
  'curl -sS -X POST https://rackmap.example.com/api/v1/mcp \\',
  '  -H "Authorization: Bearer mcp_YOUR_TOKEN" -H "Content-Type: application/json" \\',
  '  -d \'{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\'',
  "```",
  "",
  "### Curl for the REST API instead",
  "",
  "Non-agent automations should use the REST API with a `sk_` API key (`Authorization: Bearer sk_...`) — same RBAC, no MCP framing. See docs/api.md.",
  "",
].join("\n");

const QUICKSTART = [
  "## Quick start",
  "",
  "```bash",
  "git clone https://github.com/deziss/rackmap && cd rackmap",
  "cp apps/api/.env.example apps/api/.env",
  'echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"    >> apps/api/.env',
  'echo "APP_ENCRYPTION_KEY=$(openssl rand -base64 32)" >> apps/api/.env',
  "docker compose up -d        # API :3001, web :3000, PostgreSQL",
  "# or bare metal: pnpm install && pnpm build && pnpm --filter @inv/api start",
  "```",
  "",
  "`docker compose up` runs `prisma migrate deploy` on start, so the database schema is created on first boot. There is no separate install step and nothing to deploy to your hosts.",
  "",
  "## Using the REST API",
  "",
  "```bash",
  "# sign in (browser session), or mint an API key in Settings and use it directly:",
  'curl -sS -H "Authorization: Bearer sk_..." https://host/api/v1/servers?limit=5',
  "curl -sS -H \"Authorization: Bearer sk_...\" https://host/api/v1/servers/1/metrics",
  "```",
  "",
  "All endpoints are under `/api/v1`. Pagination is cursor-based (`?cursor=&limit=`). Errors return `{\"error\":{\"code\",\"message\"}}`. `GET /health` is unauthenticated and load-balancer-safe.",
  "",
].join("\n");

export function renderLlmsTxt(): string {
  return [ABOUT, MCP_SECTION, QUICKSTART, ""].join("\n");
}

/**
 * llms-full.txt: the whole text file a crawler is meant to read in one pass.
 * Kept as one document (per the convention) rather than concatenated docs files,
 * so the page cannot contradict README or docs/.
 */
export function renderLlmsFullTxt(): string {
  return [
    "# RackMap — complete reference for language models",
    "",
    `This document is \`/llms-full.txt\` for RackMap v${VERSION}. It restates, from the running code, what the product is and exactly what a machine may do with it. Where prose and code disagree, code wins; this file is generated from code.`,
    "",
    ABOUT,
    MCP_SECTION,
    QUICKSTART,
    "## Limits and honest gaps",
    "",
    "- Runbooks execute bash/shell over SSH; there is no Windows target support and no PowerShell path.",
    "- Metrics are polled, not streamed: freshness is bounded by the probe interval (default 60s); `take_live_metrics` pays for a real round-trip when you need a fresh sample.",
    "- Log viewing is best-effort over SSH (journalctl/tail); it is not a log pipeline and does not replace Loki or Elasticsearch.",
    "- Compliance is a point-in-time probe of a policy set, not continuous eBPF auditing, and it is not attestation: the fleet score reports its own coverage for a reason.",
    "- NetBox integration is push-only (RackMap never reads edits back and never deletes in NetBox).",
    "- A public status page is status-only. There is no public inventory endpoint at all — inventory needs a credential, by design.",
    "",
    "## Licence",
    "",
    "AGPL-3.0. You may run, study, modify and self-host it for any purpose. Network use of a modified version obliges you to offer the corresponding source to your users. Commercial licenses are available for OEM embedding; the free tiers are complete features, not trials.",
    "",
    `Source: https://github.com/deziss/rackmap · Docs: https://github.com/deziss/rackmap/tree/main/docs · MCP: ${API_BASE}/mcp`,
    "",
  ].join("\n");
}
