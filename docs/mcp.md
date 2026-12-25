# MCP server — RackMap from an AI agent

RackMap ships a **Model Context Protocol** server so an AI agent (Claude
Desktop, an editor's agent, your own automation) can triage and operate the
fleet through the **same permission, approval and audit machinery a human
uses**. It lives at `POST /api/v1/mcp`, speaks JSON-RPC 2.0 over Streamable
HTTP, and is implemented by hand — no MCP SDK, no new dependencies.

- [Quick start](#quick-start-five-steps)
- [Security model](#the-security-model-in-one-paragraph)
- [Scopes](#scopes)
- [Tools](#tools)
- [Client configuration](#client-configuration)
- [Protocol details](#protocol-details)
- [Audit trail](#what-the-audit-log-shows)
- [Limitations](#honest-limitations)
- [Configuration](#configuration)

## The security model in one paragraph

**An MCP token is not an identity — it is a leash on one.** Every token is
minted by a user and resolves to that user on every request. Each tool maps to
an existing RBAC permission (`server:read`, `runbook:execute`, …), and the call
passes only if the token's **owner** holds it, exactly as if they were clicking
in the web UI. The token's `scopes` and optional role cap only ever *remove*
capability; nothing in the MCP layer grants a permission the REST API would
not. Demote or ban the owner and their tokens lose that privilege on the next
request — there is nothing to rotate. Revoke a token and it dies immediately
(its audit rows stay, naming it).

Three things follow from this that are worth repeating to whoever wires up the
agent:

1. **Choose the owner deliberately.** An agent acting through your token does
   what *you* may do. Mint MCP tokens from a dedicated low-privilege admin, or
   cap them with `scopeRole`.
2. **Approvals still approve.** `dispatch_runbook` calls the same service the
   UI does. A runbook that requires approval — or a root runbook the caller
   cannot self-approve — parks in `pending_approval` for a human, and the tool
   reports that honestly. There is no code path from an MCP call to an
   approved root run.
3. **No secrets in, none out.** Tool inputs cannot carry a password
   (`add_server` has no password parameter at all — rows it creates are
   SSH-key-only), and no tool output contains a stored credential, hash or
   token value.

## Quick start (five steps)

1. Settings → **MCP** (admin only) shows the feature state. It is enabled by
   default (`MCP_ENABLED=true`), but the endpoint answers **401 to everyone**
   until a token exists — enabling the code path is not the same as opening
   the door.
2. Click **New token**, name it (`claude-desktop`), tick the scopes
   (start with **read**), set the role cap **viewer** or **editor** unless you
   need otherwise, and keep an expiry.
3. Copy the plaintext token **immediately** — it is shown exactly once, and it
   is not recoverable. The system stores only its SHA-256 hash.
4. Point the client at `https://your-rackmap/api/v1/mcp` with header
   `Authorization: Bearer mcp_...` (examples below).
5. Have the agent call `tools/list`. The list is personalised: it shows
   **only** what this token, its owner's live RBAC, and this deployment's env
   switches actually allow.

To turn the feature off entirely, set `MCP_ENABLED=false` and restart: the
endpoint then answers 404, indistinguishable from a build that never had it.

## Scopes

| Scope | Grants | Needs owner to hold |
| --- | --- | --- |
| `mcp:read` | Inventory, status, alerts/incidents, runbooks & history, racks, compliance, services, heartbeats — all stored data, zero SSH cost | the matching read permissions (viewer, editor, admin) |
| `mcp:operate` | + live SSH metrics probe, add server, book maintenance window, acknowledge an incident | the matching write permissions (`server:metrics`, `server:create`, `maintenanceWindow:*`) |
| `mcp:runbook` | + `dispatch_runbook`, and only when `MCP_RUNBOOK_DISPATCH_ENABLED=true` | `runbook:execute` |

Scopes and RBAC are two gates **in series**: both must pass, neither
substitutes for the other. A `mcp:operate` token owned by a viewer can see and
call nothing mutating — the honest answer from the server is `Unknown tool`,
identical to a tool the deployment disabled, so probing discloses nothing.

## Tools

Rendered live from the tool registry (the same list `/llms.txt` publishes):

| Tool | Scope | Effect | What it really does |
| --- | --- | --- | --- |
| `list_servers` | read | read | Inventory table (the DTO the UI uses), cursor-paginated |
| `get_server` | read | read | One server + stored load/disk/forecast/probe summary. No SSH |
| `get_live_metrics` | read | read | Last known metrics from stored samples. **Never touches the host** |
| `search` | read | read | Text search servers/services/racks by name, IP, tag |
| `list_alerts` | read | read | Alert outbox incl. `dedupKey`s (admin: same gate as the REST outbox) |
| `list_incidents` | read | read | Open escalation runs with age + ack state (editors too) |
| `list_runbooks` | read | read | Library with param **names**, approval flag; never values |
| `list_runbook_runs` | read | read | Run history incl. `pending_approval` |
| `get_runbook_run` | read | read | One run: per-host exit codes/durations/output sizes, approval trail |
| `list_racks` | read | read | Racks with U utilisation and free runs |
| `get_compliance_score` | read | read | Fleet score **plus coverage** — read coverage before quoting the score |
| `list_services` | read | read | Service inventory + last probe status |
| `list_heartbeats` | read | read | Cron beat monitors: expected, last check-in, faulted now? |
| `take_live_metrics` | operate | operate | Real SSH metrics probe (needs `METRICS_ENABLED=true`) |
| `add_server` | operate | operate | Inventory row, SSH-key-only — no password parameter exists |
| `set_server_maintenance` | operate | operate | One-off window (≤24 h) starting now, suppresses alerts |
| `ack_alert` | operate | operate | Ack an open incident by `dedupKey`; idempotent |
| `dispatch_runbook` | runbook | dispatch | Request a run through the normal service; reports `pending_approval` honestly. Needs `MCP_RUNBOOK_DISPATCH_ENABLED=true` |

## Client configuration

Claude Desktop / anything stdio-only — proxy with `mcp-remote`
(`claude_desktop_config.json`, or the equivalent in your editor):

```json
{
  "mcpServers": {
    "rackmap": {
      "command": "npx",
      "args": ["-y", "mcp-remote",
               "https://rackmap.example.com/api/v1/mcp",
               "--header", "Authorization: Bearer mcp_YOUR_TOKEN"]
    }
  }
}
```

Native streamable-HTTP clients (Claude Code, agents with an HTTP transport)
point directly at the URL and set the `Authorization` header.

Local inspection:

```bash
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP · URL: https://rackmap.example.com/api/v1/mcp
```

Plain curl — a good smoke test after minting a token:

```bash
curl -sS -X POST https://rackmap.example.com/api/v1/mcp \
  -H "Authorization: Bearer mcp_YOUR_TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Protocol details

What the server implements, and what it consciously does not:

| Aspect | Behaviour |
| --- | --- |
| Methods | `initialize`, `ping`, `tools/list`, `tools/call`; any notification → `202` no body |
| Protocol versions | answers `2025-06-18`, `2025-03-26`, `2024-11-05`; unknown client version → the server's newest, so a mismatched client disconnects cleanly |
| Transport | Streamable HTTP single-JSON mode. `GET` (SSE stream) and `DELETE` → `405`: the server is **stateless**, issues no `Mcp-Session-Id`, holds nothing in memory. Tool calls answer as one `application/json` body, which the spec allows. This survives restarts and scales without sticky sessions. |
| Errors | JSON-RPC family (`-32700` parse → HTTP 400, `-32600`, `-32601`, `-32602`) and MCP `isError: true` *results* for tool-domain failures (permission refusal, unreachable host) — a model can read and route around those; they are not transport faults. |
| Rate limit | `tools/call`-only per-token budget (`MCP_MAX_CALLS_PER_MINUTE`; initialize/ping/tools-list spend nothing, so a liveness probe cannot starve). Exhaustion → HTTP 429 + JSON-RPC `-32003` + `Retry-After`. |
| Body cap | `MCP_MAX_JSON_BYTES`, measured in bytes → 413. |
| Batch | JSON-RPC batch arrays are honoured, capped at `MCP_MAX_BATCH_SIZE` members (default 10) → 413 + `-32600` if exceeded, rejected before any member runs. The body cap alone cannot bound a batch: a 64 KB array still fits dozens of small calls, each opening a connection and dispatching a tool. |
| Not implemented | Resources, prompts, roots, sampling, completion, `outputSchema`. Everything agent-relevant is a tool over live data; static "resources" would duplicate the REST API and rot. `structuredContent` is untyped on purpose so DTO evolution never breaks the protocol. |

## What the audit log shows

- Every **non-read** tool call writes a `mcp.tool_call` row *before* the tool
  runs, naming the token (id + display prefix), its owner, and the argument
  **names** only — never values (`dispatch_runbook.params` may hold secrets).
- The underlying service then writes its normal row (`server.create`,
  `maintenance_window.create`, `runbook.run_request`, …) exactly as for a
  human, so existing audit views work unchanged. Acknowledgements record
  `acknowledgedBy: mcp:<token name>` next to the human names.
- Reads are deliberately **not** audited per call: read polling would bury the
  log without adding evidence the data access control already refuses.
- The first rate-limit rejection per window writes one `mcp.rate_limited` row
  (blocked requests are unbounded — one row per rejection would let a hammering
  token flood the table).
- Token creation/revocation write `mcp.token_create` / `mcp.token_revoke`. No
  audit row, DTO or log line ever contains a token value; only its
  first 9 characters (`mcp_a1b2c3`).

## Honest limitations

- **No SSE / server-initiated stream, no sessions.** Consequence: no progress
  notifications during a long call. A `dispatch_runbook` answers when the run
  is *queued/approval-parked*, not when it finishes — poll `get_runbook_run`.
- **`add_server` is passwordless by design.** An agent must never be a way to
  inject a credential into the vault; a human attaches the secret in the UI.
- **`list_alerts` is admin-only** because the REST alert outbox is
  (`alertChannel:manage`). Editors get `list_incidents` instead, which is the
  same open-incident picture without the delivery plumbing.
- **The free-tier licence ceiling applies** to `add_server` (10 servers) and
  `dispatch_runbook` (runbooks disabled) exactly as it does in the UI.
- Rate limiting is per API process (single-instance deployment model, same
  caveat as every other limiter here).
- Windows/macOS hosts: RackMap does not manage them; neither do these tools.

## Configuration

```ini
# The MCP endpoint + /llms.txt code is built in; this switch removes it
# entirely (both answer 404). Default true: with zero tokens the endpoint
# answers only 401, so enabling the code path opens nothing by itself.
MCP_ENABLED=true
# Per-token tools/call budget per minute.
MCP_MAX_CALLS_PER_MINUTE=60
# The dispatch_runbook tool exists only when this is true. Off by default:
# shipping "an AI can run your runbooks" ON would make the most powerful
# integration the surprising one. Turn it on when you have decided.
MCP_RUNBOOK_DISPATCH_ENABLED=false
# Hard byte cap on a JSON-RPC request body.
MCP_MAX_JSON_BYTES=65536
# Serve /llms.txt and /llms-full.txt (public product+tool description, no
# deployment facts). Set false to hide even the shape of the surface.
MCP_LLMS_TXT_ENABLED=true
```

Admin book: `GET /api/v1/mcp-admin` (settings DTO), `GET/POST
/api/v1/mcp-admin/tokens`, `DELETE /api/v1/mcp-admin/tokens/:id` — session
auth + `mcp:read` / `mcp:manage` (admin role today), same reveal-once
semantics as the Settings → MCP tab. Non-agent automations should use the
normal REST API with an `sk_` API key instead ([api.md](api.md)) — MCP is for
agents that need tool discovery and instructions, not a second REST surface.
