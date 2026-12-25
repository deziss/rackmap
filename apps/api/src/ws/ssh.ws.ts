import type { Hono } from "hono";
import type { Server } from "node:http";
import { createNodeWebSocket } from "@hono/node-ws";
import type { ClientChannel } from "ssh2";
import { auth } from "../auth.js";
import { env } from "../env.js";
import { can } from "../lib/permissions.js";
import { getClientIp } from "../middleware/session.js";
import { writeAuditBestEffort } from "../lib/audit.js";
import { connectToServer, sshErrorToHttp, type SshTarget } from "../services/ssh.service.js";
import type { Client } from "ssh2";
import { prisma } from "../db.js";
import {
  createSessionRow,
  recordCommandBestEffort,
  startRecording,
  type SessionRecorder,
} from "../services/ssh-session.service.js";
import { evaluateCommand, FILTER_DISCLAIMER, type CompiledRule } from "../lib/command-filter.js";
import { createInputLineTracker, alternateScreenChange } from "../lib/tty-input-parser.js";
import { loadCompiledRules } from "../modules/ssh-command-filter/command-filter.service.js";

// Global + per-user concurrency caps for an RCE-capable feature.
let activeCount = 0;
const perUser = new Map<string, number>();
const enc = new TextEncoder();

/**
 * How many failed SSH credential submissions a single socket may make before it
 * is closed. Without this the handler re-prompted forever: `resetIdle()` fires on
 * every inbound message so the idle timer never expired during guessing, and the
 * only bound was SSH_MAX_SESSION_MS — after which the client simply reconnected.
 */
const MAX_SSH_AUTH_ATTEMPTS = 5;

type SessionUser = { id: string; email: string; role?: string | null; banned?: boolean | null };

/**
 * Result of an authorization evaluation — ok (and WHAT authorised it), or why not.
 *
 * `authBasis` exists for the session recording: a recording that cannot say which
 * approval let the person in is much harder to turn into "should this have
 * happened?". It is derived from the same query that already decides access, so it
 * cannot disagree with the decision.
 */
type AuthzResult =
  | { ok: true; user: SessionUser; authBasis: string; accessRequestId: number | null }
  | { ok: false; reason: string };

/**
 * Evaluate, from scratch, whether the holder of these request headers may hold an
 * SSH terminal on server `id`.
 *
 * Self-sufficient ON PURPOSE. This route only inherits `requireSession` by accident
 * of Hono mount ordering — `app.route("/api/v1/servers", serverRoutes)` in app.ts
 * replays that middleware as `ALL /api/v1/servers/*`, and `setupWebSocket(app)` runs
 * later in index.ts, so the upgrade lands underneath it. Reordering those two calls,
 * or moving this route, would silently remove the session check. Nothing below reads
 * `c.get("user")` or any other middleware-populated context: the session is resolved
 * here directly, so the route is safe regardless of mount order.
 *
 * It is also re-run periodically for the lifetime of the socket (see
 * SSH_REAUTH_INTERVAL_MS) so a ban, a role downgrade, a revoked session or an expired
 * AccessRequest tears the live root terminal down instead of surviving until
 * SSH_MAX_SESSION_MS.
 */
async function evaluateAuthorization(headers: Headers, id: number): Promise<AuthzResult> {
  if (!env.SSH_ENABLED) return { ok: false, reason: "ssh disabled" };
  if (!Number.isFinite(id)) return { ok: false, reason: "invalid server id" };

  const session = await auth.api.getSession({ headers });
  const user = session?.user as SessionUser | undefined;
  if (!user) return { ok: false, reason: "session expired" };
  if (user.banned) return { ok: false, reason: "account banned" };

  const role = user.role ?? "viewer";
  const approved = await prisma.accessRequest.findFirst({
    where: {
      requesterId: user.id,
      serverId: id,
      type: "ssh",
      status: "approved",
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { id: true },
    orderBy: [{ expiresAt: "desc" }, { id: "desc" }],
  });

  // The DECISION below is unchanged from before recording existed, on purpose:
  // adding an audit feature must not silently widen who may hold a root terminal.
  // Admin has direct SSH permission; viewers/editors need an approved AccessRequest.
  if (can(role, "server", "ssh")) {
    // Attribute to the request when one exists; "role:admin" only when the role
    // alone is what put them here.
    return {
      ok: true,
      user,
      authBasis: approved ? `request:${approved.id}` : "role:admin",
      accessRequestId: approved?.id ?? null,
    };
  }
  if (approved) {
    return { ok: true, user, authBasis: `request:${approved.id}`, accessRequestId: approved.id };
  }

  return { ok: false, reason: "ssh access no longer granted" };
}

/**
 * Mount the SSH-terminal WebSocket route and return the injector that must be
 * called with the Node http.Server after `serve()`. Auth + RBAC are enforced
 * in the upgrade factory BEFORE any SSH connection is attempted, and re-checked
 * on an interval for as long as the socket lives.
 */
export function setupWebSocket(app: Hono): (server: Server) => void {
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

  app.get(
    "/api/v1/servers/:id/ssh",
    upgradeWebSocket(async (c) => {
      const id = Number(c.req.param("id"));
      // Captured once at upgrade: the cookie jar the socket was opened with. The
      // periodic re-check resolves the session from these same headers, so a
      // revoked/expired session stops validating.
      const reqHeaders = c.req.raw.headers;
      const ip = getClientIp(c);

      const initial = await evaluateAuthorization(reqHeaders, id);
      if (!initial.ok) {
        return { onOpen: (_e, ws) => ws.close(1008, "unauthorized") };
      }
      const actor = initial.user;
      const authBasis = initial.authBasis;
      const accessRequestId = initial.accessRequestId;

      // Per-connection state (this factory runs once per socket).
      let client: Client | null = null;
      let stream: ClientChannel | null = null;
      // Resolved once the shell channel exists; the command filter is meaningless
      // without one and must not swallow keystrokes before it does.
      let target: SshTarget | null = null;
      let startedAt = 0;
      let counted = false;
      let cleanedUp = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let maxTimer: ReturnType<typeof setTimeout> | undefined;
      let reauthTimer: ReturnType<typeof setInterval> | undefined;
      // Two-phase connect: set to true when we're waiting for the client to send a password
      let waitingForPassword = false;
      // Failed SSH credential submissions on this socket (stored creds + every
      // password the client supplied afterwards).
      let authAttempts = 0;
      let closeReason: string | null = null;

      // ── recording + command filter (per socket) ────────────────────────────
      // Null when SSH_RECORDING_ENABLED is false or the file could not be opened;
      // every use below is optional-chained, because a broken recording must never
      // take a working terminal down with it.
      let recorder: SessionRecorder | null = null;
      let sessionId = 0;
      let filterRules: CompiledRule[] = [];
      let filterEnabled = env.SSH_COMMAND_FILTER_ENABLED;
      // Break-glass is the permission, not a rule: it is recorded as action
      // "bypass" so a reviewer can see the filter was skipped rather than satisfied.
      const breakGlass = can(actor.role ?? "viewer", "commandFilter", "bypass");
      const inputTracker = createInputLineTracker();
      // The filter is only meaningful against a SHELL prompt. While a full-screen
      // program owns the terminal (vim, less, top, a REPL) there is no command line
      // to read, and claiming the filter is working there would be a lie.
      let inAlternateScreen = false;
      let started = false;
      // Inbound keystrokes that arrived BEFORE the rule set finished loading. The
      // filter can only judge a line once it has the rules, so frames that arrive in
      // that window are held rather than forwarded: passing them straight through
      // would mean the earliest commands of every session are the only ones never
      // evaluated, which is exactly the gap a policy is supposed to close. Bounded,
      // because a held queue is memory an unauthenticated-by-now socket can grow.
      let filterReady = false;
      const pendingInbound: string[] = [];
      const MAX_PENDING_INBOUND = 64;

      const ctx = { actorId: actor.id, actorEmail: actor.email, ip };

      /**
       * Tear the socket down, then seal the recording.
       *
       * `stream?.end()`/`client?.end()` happen first so no further output can arrive
       * while the recorder is being closed; `finish()` is idempotent and serialised,
       * so the max-duration timer racing this path cannot double-close the file.
       */
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (idleTimer) clearTimeout(idleTimer);
        if (maxTimer) clearTimeout(maxTimer);
        if (reauthTimer) clearInterval(reauthTimer);
        try { stream?.end(); } catch { /* noop */ }
        try { client?.end(); } catch { /* noop */ }
        if (counted) {
          activeCount = Math.max(0, activeCount - 1);
          perUser.set(actor.id, Math.max(0, (perUser.get(actor.id) ?? 1) - 1));
          counted = false;
        }
        if (startedAt > 0) {
          const durationMs = Date.now() - startedAt;
          writeAuditBestEffort({
            ctx,
            category: "data",
            action: "server.ssh_close",
            entity: "server",
            entityId: String(id),
            after: {
              durationMs,
              hostname: target?.hostname ?? null,
              reason: closeReason,
              authBasis,
              sessionId: sessionId || null,
            },
          });
        }
        // Keystrokes still held for a rule set that never arrived are dropped, not
        // flushed: the socket is gone, and forwarding them anywhere is impossible.
        pendingInbound.length = 0;
        if (recorder) {
          void recorder.finish(closeReason ?? "closed").catch((err) => console.error("[ssh] recording finish failed:", err));
        } else if (sessionId) {
          // A row exists but no recorder does: recording was off, or the file could
          // not be opened. The recorder's own finish() is what normally seals a row,
          // so without this the row stays "recording" until the 6-hour orphan sweep
          // and the UI lists a finished session as live.
          void prisma.sshSessionRecord
            .update({
              where: { id: sessionId },
              data: { status: "closed", endedAt: new Date(), closedAt: new Date(), endReason: closeReason ?? "closed" },
            })
            .catch((err) => console.error("[ssh] could not seal session row:", err));
        }
      };

      function resetIdle(ws: { close: (code?: number, reason?: string) => void }) {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          closeReason = "idle timeout";
          ws.close(4000, "idle timeout");
        }, env.SSH_IDLE_TIMEOUT_MS);
      }

      /** Record a failed SSH credential submission. Returns true if the cap is now spent. */
      function recordAuthFailure(detail: string): boolean {
        authAttempts++;
        const exhausted = authAttempts >= MAX_SSH_AUTH_ATTEMPTS;
        writeAuditBestEffort({
          ctx,
          // "security", not "auth": the "auth" category is RackMap sign-in events
          // (app.ts). This is a credential failure against a managed host, and it
          // belongs next to ssh_key.*/api_key.* in the security view.
          category: "security",
          action: "server.ssh_auth_failed",
          entity: "server",
          entityId: String(id),
          after: {
            attempt: authAttempts,
            limit: MAX_SSH_AUTH_ATTEMPTS,
            blocked: exhausted,
            detail,
            hostname: target?.hostname ?? null,
          },
        });
        return exhausted;
      }

      /**
       * Re-run the full authorization check. Cheap and coarse on purpose: once per
       * SSH_REAUTH_INTERVAL_MS, never per keystroke.
       */
      function startReauthLoop(ws: { send: (data: any) => void; close: (code?: number, reason?: string) => void }) {
        reauthTimer = setInterval(() => {
          void evaluateAuthorization(reqHeaders, id)
            .then((res) => {
              if (cleanedUp) return;
              if (res.ok && res.user.id === actor.id) return;
              const reason = res.ok ? "session identity changed" : res.reason;
              closeReason = `deauthorized: ${reason}`;
              try {
                ws.send(enc.encode(`\r\n*** SSH session terminated — ${reason} ***\r\n`));
              } catch { /* socket may already be gone */ }
              ws.close(4002, "deauthorized");
              cleanup();
            })
            .catch(() => {
              // Fail closed: if we cannot prove the operator is still authorized,
              // we do not keep a live root shell open on their behalf.
              if (cleanedUp) return;
              closeReason = "deauthorized: authorization check failed";
              ws.close(4002, "deauthorized");
              cleanup();
            });
        }, env.SSH_REAUTH_INTERVAL_MS);
        // Never hold the process open for a re-check.
        reauthTimer.unref?.();
      }

      /**
       * Open the session row and the .cast. Called once, from openShell, because a
       * recording with no SSH activity behind it would be noise and a failed connect
       * should not look like a session in the recorder.
       *
       * Returns false when recording could not start. The terminal still opens — an
       * audit facility that takes a working console down with it gets switched off,
       * and its absence is stated to the operator and in the log instead.
       */
      async function beginSession(
        conn: { client: Client; target: SshTarget },
        ws: { send: (data: any) => void },
      ): Promise<void> {
        if (started) return;
        started = true;
        try {
          filterRules = await loadCompiledRules();
        } catch (err) {
          console.error("[ssh] command rules could not be loaded; filtering disabled for this session:", err);
          filterRules = [];
          filterEnabled = false;
          try {
            ws.send(JSON.stringify({ t: "filter", enabled: false, reason: "rules-unavailable" }));
          } catch { /* socket gone */ }
        }
        try {
          sessionId = await createSessionRow({
            serverId: id,
            hostname: conn.target.hostname,
            targetHost: conn.target.ip,
            targetUser: conn.target.username,
            actorId: actor.id,
            actorEmail: actor.email,
            serverUsername: conn.target.username,
            actorRole: actor.role ?? null,
            authBasis,
            accessRequestId,
            ip,
            cols: 80,
            rows: 24,
            idleTimeoutMs: env.SSH_IDLE_TIMEOUT_MS,
            maxSessionMs: env.SSH_MAX_SESSION_MS,
          });
          recorder = startRecording({
            sessionId,
            serverId: id,
            hostname: conn.target.hostname,
            targetHost: conn.target.ip,
            targetUser: conn.target.username,
            actorId: actor.id,
            actorEmail: actor.email,
            serverUsername: conn.target.username,
            actorRole: actor.role ?? null,
            authBasis,
            accessRequestId,
            ip,
            cols: 80,
            rows: 24,
            idleTimeoutMs: env.SSH_IDLE_TIMEOUT_MS,
            maxSessionMs: env.SSH_MAX_SESSION_MS,
          });
          if (recorder) {
            recorder.note(`session ${sessionId} — ${actor.email} → ${conn.target.username}@${conn.target.ip} (${conn.target.hostname}) authorised by ${authBasis}`);
            ws.send(JSON.stringify({ t: "recording", sessionId, slug: recorder.slug }));
          } else if (env.SSH_RECORDING_ENABLED) {
            // Only a genuine failure to open the file is a "failed" session. When
            // recording is simply switched off the row is an accurate log of a
            // session that happened, not an error someone has to explain.
            await prisma.sshSessionRecord.update({
              where: { id: sessionId },
              data: { status: "failed", endReason: "recording file could not be opened", endedAt: new Date(), closedAt: new Date() },
            });
          }
        } catch (err) {
          console.error("[ssh] session recording could not start:", err);
          recorder = null;
        }
      }

      /**
       * Flush keystrokes that arrived while the rules were still loading, then open
       * the filter for business. Runs only after beginSession has resolved, so every
       * line that reaches the host has been judged against a real rule set.
       */
      function releasePendingInbound(ws: { send: (data: any) => void }): void {
        filterReady = true;
        const held = pendingInbound.splice(0, pendingInbound.length);
        for (const frame of held) {
          try {
            handleInboundData(frame, ws);
          } catch (err) {
            console.error("[ssh] could not replay buffered input:", err);
          }
        }
      }

      /** Write a blocked command to the audit log and the recording. */
      function auditBlock(line: string, matched: string[], reason: string): void {
        writeAuditBestEffort({
          ctx,
          category: "security",
          action: "ssh_command.block",
          entity: "server",
          entityId: String(id),
          after: {
            line: line.slice(0, 2000),
            matchedRuleIds: matched,
            hostname: target?.hostname ?? null,
            targetUser: target?.username ?? null,
            sessionId: sessionId || null,
            reason,
            historyRecallUsed: false,
            note: "Deny-list on the typed command line; not a sandbox (see docs).",
          },
        });
      }

      /**
       * Filter one submitted line, before its Enter keystroke is forwarded.
       * Returns true when the line must NOT reach the host.
       */
      function filterLine(line: string, historyRecallUsed: boolean, ws: { send: (data: any) => void }): boolean {
        const offsetSec = startedAt > 0 ? (Date.now() - startedAt) / 1000 : 0;
        if (!filterEnabled || !stream) {
          recordCommandBestEffort({ sessionId, offsetSec, line, action: "allow", ruleAction: "filter-disabled", actorId: actor.id, serverId: id });
          return false;
        }
        if (inAlternateScreen) {
          // A full-screen program owns the terminal: there is no shell command line
          // to read. Saying so beats pretending the line was checked.
          recordCommandBestEffort({ sessionId, offsetSec, line, action: "allow", ruleAction: "alternate-screen", actorId: actor.id, serverId: id });
          return false;
        }
        const decision = evaluateCommand(line, filterRules, { enabled: true, breakGlass, historyRecallUsed });
        if (decision.blocked) {
          recordCommandBestEffort({
            sessionId,
            offsetSec,
            line,
            action: "block",
            matchedRuleIds: decision.matched.join(","),
            ruleAction: "block",
            actorId: actor.id,
            serverId: id,
          });
          auditBlock(line, decision.matched, decision.reason);
          recorder?.note(`blocked: ${line}`);
          try {
            ws.send(enc.encode(`\r\n*** command blocked by RackMap policy: ${decision.message} ***\r\n`));
            ws.send(JSON.stringify({ t: "blocked", line: line.slice(0, 500), ruleIds: decision.matched, message: decision.message }));
          } catch { /* socket gone */ }
          return true;
        }
        if (decision.action === "bypass") {
          // Break-glass and bypass rules are recorded as bypass, never as allow.
          recordCommandBestEffort({
            sessionId,
            offsetSec,
            line,
            action: "bypass",
            matchedRuleIds: decision.matched.join(","),
            ruleAction: decision.reason,
            actorId: actor.id,
            serverId: id,
          });
          if (decision.reason === "break-glass") {
            writeAuditBestEffort({
              ctx,
              category: "security",
              action: "ssh_command.break_glass_use",
              entity: "server",
              entityId: String(id),
              after: { line: line.slice(0, 2000), sessionId: sessionId || null, hostname: target?.hostname ?? null },
            });
          }
          return false;
        }
        recordCommandBestEffort({
          sessionId,
          offsetSec,
          line,
          action: "allow",
          ruleAction: decision.reason || null,
          actorId: actor.id,
          serverId: id,
        });
        if (decision.reason === "history-recall") {
          recorder?.note(`command recalled from shell history — text not visible to the filter`);
        }
        return false;
      }

      /**
       * Erase the shell's half-typed line after a refusal.
       *
       * The keystrokes of that line were already forwarded (the PTY echoed them and
       * the shell has them in its line editor), so the Enter that was withheld is not
       * enough: leaving the text in readline's buffer would mean the next thing the
       * operator types continues the blocked command. Ctrl-U is what the operator
       * would have pressed themselves, and a bare CR then gets a clean prompt back.
       * No fake prompt is printed — the shell's own prompt is what should appear.
       */
      function abortFilteredLine(line: string): void {
        try {
          stream?.write("\x15\x15\r");
          stream?.write("\r\n\x1b[31m[RackMap] command blocked by policy — the line was cleared.\x1b[0m\r\n");
        } catch (err) {
          console.error("[ssh] could not clear blocked line:", err);
        }
        inputTracker.clear();
        // Say it again where a scrolling operator will still see it.
        void line;
      }

      /**
       * Record one inbound keystroke frame, judge any command lines it completes,
       * and forward it to the shell.
       *
       * Keystrokes are recorded verbatim first, then reassembled into command lines.
       * The filter can only act at the Enter that ENDS a line, and that Enter may not
       * be the last character of this frame (a paste can contain several lines), so
       * the frame is forwarded up to — but never past — a blocked line.
       */
      function handleInboundData(data: string, ws: { send: (data: any) => void }): void {
        if (!stream || cleanedUp) return;
        recorder?.input(data);
        const result = inputTracker.push(data);
        if (result.interrupted) {
          // Ctrl-C: whatever was typed was never submitted, so nothing to judge.
          // Recorded as the raw keystroke only.
          stream.write(data);
          return;
        }
        if (result.lines.length === 0) {
          stream.write(data);
          return;
        }
        let offset = 0;
        for (const line of result.lines) {
          // Forward everything typed since the previous line, including this line's
          // Enter, so the shell sees exactly what the operator typed.
          const cr = data.indexOf("\r", offset);
          const upto = cr >= 0 ? cr + 1 : data.length;
          const chunk = data.slice(offset, Math.min(upto, data.length));
          offset = upto;
          if (filterLine(line, result.historyRecallUsed, ws)) {
            abortFilteredLine(line);
            // Anything typed after the blocked line in the same frame is dropped with
            // it: forwarding the tail would resume a command the operator has NOT seen
            // the refusal for.
            return;
          }
          if (chunk.length > 0) stream.write(chunk);
        }
        const tail = data.slice(offset);
        if (tail.length > 0) stream.write(tail);
      }

      // Shared shell-open logic used from both onOpen (stored creds) and
      // onMessage (client-supplied password after need_password prompt).
      function openShell(conn: { client: Client; target: SshTarget }, ws: { send: (data: any) => void; close: (code?: number, reason?: string) => void }) {
        client = conn.client;
        target = conn.target;

        client.shell({ term: "xterm-256color", cols: 80, rows: 24 }, (err, st) => {
          if (err || !client) {
            ws.send(enc.encode("\r\n*** Failed to open shell ***\r\n"));
            ws.close(1011, "shell failed");
            cleanup();
            return;
          }
          stream = st;
          startedAt = Date.now();

          writeAuditBestEffort({
            ctx,
            category: "data",
            action: "server.ssh_open",
            entity: "server",
            entityId: String(id),
            after: { hostname: target?.hostname ?? null, authBasis },
          });

          // Recording/command-filter setup runs OUT OF BAND: nothing a user types is
          // forwarded or judged until it resolves, which is what keeps a filtered
          // command from reaching the host in the window before the rules are loaded.
          void beginSession(conn, ws).then(() => {
            if (cleanedUp || !stream) return;
            // Rules and recording now exist: judge and release anything typed while
            // they were loading, before this session's first command can slip past.
            releasePendingInbound(ws);
            if (filterEnabled) {
              ws.send(
                JSON.stringify({
                  t: "filter",
                  enabled: true,
                  denyRules: filterRules.filter((r) => r.action === "block").length,
                  breakGlass,
                  disclaimer: FILTER_DISCLAIMER,
                }),
              );
            }
          }).catch((err) => {
            // beginSession swallows its own failures, so reaching here is a bug, not
            // an expected state. Unblocking the terminal is the right response to a
            // bug; freezing it with buffered keystrokes would be worse.
            console.error("[ssh] session setup rejected:", err);
            if (!cleanedUp && stream) releasePendingInbound(ws);
          });

          resetIdle(ws);
          // Restart the hard cap from the moment the shell actually opens. onOpen
          // already armed one so a socket that never reaches a shell is bounded too.
          if (maxTimer) clearTimeout(maxTimer);
          maxTimer = setTimeout(() => {
            closeReason = "max session duration";
            ws.close(4001, "max session duration");
          }, env.SSH_MAX_SESSION_MS);

          // Output is recorded, and it is also where full-screen programs are
          // detected: the alternate-screen switch is the only reliable signal that
          // what follows is a vim/less/top session with no shell command line.
          st.on("data", (d: Buffer) => {
            const text = d.toString("utf8");
            const screen = alternateScreenChange(text);
            if (screen === "enter" && !inAlternateScreen) {
              inAlternateScreen = true;
              inputTracker.reset();
              recorder?.note("full-screen program started (alternate screen): command filtering not in effect");
              try {
                ws.send(JSON.stringify({ t: "filter", enabled: false, reason: "alternate-screen" }));
              } catch { /* socket gone */ }
            } else if (screen === "leave" && inAlternateScreen) {
              inAlternateScreen = false;
              inputTracker.reset();
              recorder?.note("full-screen program exited: command filtering active again");
              if (filterEnabled) {
                try {
                  ws.send(JSON.stringify({ t: "filter", enabled: true, reason: "shell" }));
                } catch { /* socket gone */ }
              }
            }
            recorder?.output(text);
            ws.send(new Uint8Array(d));
          });
          st.stderr.on("data", (d: Buffer) => {
            recorder?.output(d.toString("utf8"));
            ws.send(new Uint8Array(d));
          });
          st.on("close", () => ws.close(1000, "shell closed"));
        });
      }

      return {
        onOpen: async (_evt, ws) => {
          const userActive = perUser.get(actor.id) ?? 0;
          if (activeCount >= env.SSH_MAX_CONCURRENT || userActive >= env.SSH_MAX_CONCURRENT) {
            ws.send(enc.encode("\r\n*** Too many active SSH sessions — try again later ***\r\n"));
            ws.close(1013, "too many sessions");
            return;
          }
          activeCount++;
          perUser.set(actor.id, userActive + 1);
          counted = true;

          // Bound the socket from the moment it opens, not from the moment a shell
          // appears: a client that never authenticates otherwise had no hard cap at
          // all (openShell was the only place that armed maxTimer).
          maxTimer = setTimeout(() => {
            closeReason = "max session duration";
            ws.close(4001, "max session duration");
          }, env.SSH_MAX_SESSION_MS);
          // Arm the idle timer before the shell exists too, so a socket sitting on a
          // "need_password" prompt that nobody answers is reaped in SSH_IDLE_TIMEOUT_MS
          // rather than lingering for the full SSH_MAX_SESSION_MS.
          resetIdle(ws);
          startReauthLoop(ws);

          try {
            const conn = await connectToServer(id);
            openShell(conn, ws);
          } catch (err) {
            const { message } = sshErrorToHttp(err);
            // For credential errors, prompt the client for a password instead of closing.
            // The WS stays open; the client sends {"t":"p","p":"..."} to retry.
            if (err instanceof Error && "kind" in err && (err as { kind: string }).kind === "no_credentials") {
              waitingForPassword = true;
              ws.send(JSON.stringify({ t: "need_password", message: "No password stored. Enter SSH password:" }));
            } else if (err instanceof Error && "kind" in err && (err as { kind: string }).kind === "vault_locked") {
              // The stored password exists but cannot be decrypted right now. A
              // typed password bypasses the vault entirely (connectToServer override).
              waitingForPassword = true;
              ws.send(
                JSON.stringify({
                  t: "need_password",
                  message: "The vault is locked, so the stored password is unavailable. Enter SSH password:",
                }),
              );
            } else if (err instanceof Error && "kind" in err && (err as { kind: string }).kind === "auth_failed") {
              if (recordAuthFailure("stored credentials rejected")) {
                ws.send(JSON.stringify({ t: "auth_error", message: "Too many failed SSH authentication attempts." }));
                closeReason = "too many auth attempts";
                ws.close(4003, "too many auth attempts");
                cleanup();
                return;
              }
              waitingForPassword = true;
              ws.send(
                JSON.stringify({
                  t: "need_password",
                  message: `Authentication failed. Enter SSH password (${MAX_SSH_AUTH_ATTEMPTS - authAttempts} attempt(s) left):`,
                }),
              );
            } else {
              ws.send(enc.encode(`\r\n*** ${message} ***\r\n`));
              closeReason = "ssh connect failed";
              ws.close(1011, "ssh connect failed");
              cleanup();
            }
            return;
          }
        },

        onMessage: async (evt, ws) => {
          if (typeof evt.data !== "string") return;
          let msg: { t?: string; d?: string; c?: number; r?: number; p?: string };
          try { msg = JSON.parse(evt.data); } catch { return; }

          // Two-phase connect: client is supplying a password
          if (waitingForPassword && msg.t === "p" && typeof msg.p === "string") {
            resetIdle(ws);
            waitingForPassword = false;
            try {
              const conn = await connectToServer(id, msg.p);
              openShell(conn, ws);
            } catch (err) {
              const { message } = sshErrorToHttp(err);
              // Allow retry on auth failure — but only within the attempt budget.
              if (err instanceof Error && "kind" in err && (err as { kind: string }).kind === "auth_failed") {
                if (recordAuthFailure("client-supplied password rejected")) {
                  ws.send(
                    JSON.stringify({
                      t: "auth_error",
                      message: `Too many failed SSH authentication attempts (${MAX_SSH_AUTH_ATTEMPTS}). Connection closed.`,
                    }),
                  );
                  closeReason = "too many auth attempts";
                  ws.close(4003, "too many auth attempts");
                  cleanup();
                  return;
                }
                waitingForPassword = true;
                ws.send(
                  JSON.stringify({
                    t: "auth_error",
                    message: `Wrong password — ${MAX_SSH_AUTH_ATTEMPTS - authAttempts} attempt(s) left:`,
                  }),
                );
              } else {
                ws.send(JSON.stringify({ t: "auth_error", message }));
                closeReason = "ssh connect failed";
                ws.close(1011, "ssh connect failed");
                cleanup();
              }
            }
            return;
          }

          if (!stream) return;
          // Only recognized traffic postpones the idle timer. Resetting it for any
          // inbound frame let a client hold a credential-less socket open forever
          // by dribbling junk at it.
          if (msg.t === "d" && typeof msg.d === "string") {
            resetIdle(ws);
            // Until beginSession has resolved there is no rule set to judge this
            // frame against. Hold it (bounded) rather than letting the first commands
            // of a session bypass a filter that is about to be applied to the rest.
            if (!filterReady) {
              if (pendingInbound.length < MAX_PENDING_INBOUND) {
                pendingInbound.push(msg.d);
                return;
              }
              // Overflow. There is no honest way to keep this session: the held
              // bytes cannot be judged (no rules yet), and forwarding them — plus
              // declaring the filter ready — would hand a paste longer than the cap
              // both an unfiltered prefix and a session with filtering disabled for
              // its remaining lifetime. That is a deny-list bypass any operator with
              // session access can trigger from the browser. Close instead; the rules
              // load in milliseconds, so a legitimate client simply reconnects.
              recorder?.note("input backlog exceeded the pre-filter cap: session closed unfiltered-input");
              closeReason = "input filter not ready";
              console.warn(
                `[ssh] session ${sessionId}: ${MAX_PENDING_INBOUND} frames buffered before the ` +
                  `command filter was ready; closing rather than forwarding unfiltered input.`,
              );
              ws.close(1013, "command filter not ready");
              cleanup();
              return;
            }
            handleInboundData(msg.d, ws);
          } else if (msg.t === "r") {
            resetIdle(ws);
            const rows = Number(msg.r) || 24;
            const cols = Number(msg.c) || 80;
            recorder?.resize(cols, rows);
            stream.setWindow(rows, cols, 0, 0);
          }
        },

        onClose: () => cleanup(),
        onError: () => cleanup(),
      };
    }),
  );

  return injectWebSocket;
}
