import "./env.js"; // validate env at boot
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { env } from "./env.js";
import { prisma } from "./db.js";
import { createApp } from "./app.js";
import { startScheduler, stopScheduler } from "./services/scheduler.js";
import { scheduleBackup, stopBackup } from "./services/backup.service.js";
import { setupWebSocket } from "./ws/ssh.ws.js";
import { startAlertScheduler, stopAlertScheduler } from "./services/alert.service.js";
import { startAlertDispatcher, stopAlertDispatcher } from "./services/alerting/dispatcher.js";
import { startWebhookDispatcher, stopWebhookDispatcher } from "./services/webhooks/dispatcher.js";
import { syncEnvAlertChannels } from "./services/alert-channel.service.js";
import { startSslDailyScan, stopSslDailyScan } from "./services/ssl-daily-scan.js";
import { startHeartbeatScheduler, stopHeartbeatScheduler } from "./services/heartbeat.service.js";
import { startRunbookBackground, stopRunbookBackground } from "./services/runbook-background.js";
import { startPatchScheduler, stopPatchScheduler } from "./services/patch-scheduler.js";
import { startDriftScheduler, stopDriftScheduler } from "./services/drift-scheduler.js";
import { startAccessGrantSweeper, stopAccessGrantSweeper } from "./services/access-grant-sweeper.js";
import { startRotationScheduler, stopRotationScheduler } from "./services/rotation-scheduler.js";
import { startGpuScheduler, stopGpuScheduler } from "./services/gpu/gpu-sampler.service.js";
import { startContainerScheduler, stopContainerScheduler } from "./services/containers/scheduler.js";
import { startInferenceScheduler, stopInferenceScheduler } from "./services/gpu/inference-scheduler.js";
import { startMaintenanceSweeper, stopMaintenanceSweeper } from "./services/maintenance/windows.service.js";
import { startRecordingRetention, stopRecordingRetention } from "./services/ssh-session.service.js";
import { startForecastScheduler, stopForecastScheduler } from "./services/forecast/forecast-scheduler.js";
import { startReportScheduler, stopReportScheduler } from "./services/reports/scheduler.js";
import { startComplianceScheduler, stopComplianceScheduler } from "./services/compliance/scheduler.js";
import { startFilesVersionSweeper, stopFilesVersionSweeper } from "./services/files/prune.js";
import { closeFileSshPool } from "./lib/files/ssh-pool.js";
import { startBackupScheduler, stopBackupScheduler } from "./services/files/backup-scheduler.js";
import { autoInitVaultFromEnv } from "./services/vault.service.js";
import { autoInitLicenseFromEnv } from "./services/license.service.js";
import { initOtel, shutdownOtel } from "./lib/otel.js";
import type { Server } from "node:http";

async function main() {
  // Auto-initialize or unlock Master Credential Vault if VAULT_PASSPHRASE is configured in .env
  await autoInitVaultFromEnv();

  // Auto-initialize Licencia license if LICENCIA_LICENSE_KEY is configured in .env
  await autoInitLicenseFromEnv();

  // T3-OTEL: validate the trace exporter's config exactly once and say the
  // verdict out loud. Off by default; a bad endpoint disables export rather
  // than failing boot. No I/O happens here.
  initOtel();

  // Mirror NOTIFY_* env configuration into env-managed alert channels.
  await syncEnvAlertChannels().catch((err) => console.error("[alerts] env channel sync failed:", err));

  const app = await createApp();

  // Mount WebSocket route before catch-all
  const injectWebSocket = setupWebSocket(app);

  if (env.SERVE_STATIC_DIR) {
    app.use("/*", serveStatic({ root: env.SERVE_STATIC_DIR }));
  }

  const server = serve({ fetch: app.fetch, port: env.PORT }, () => {
    console.log(`API listening on http://localhost:${env.PORT}`);
    startScheduler();
    startAlertScheduler();
    scheduleBackup();
    startAlertDispatcher();
    // The T2-6 outbound event bus: same outbox design as the alert dispatcher, its own
    // loop and its own prune job lock, so a broken webhook receiver cannot stall
    // alert delivery (or vice versa).
    startWebhookDispatcher();
    startSslDailyScan();
    startHeartbeatScheduler();
    startRunbookBackground();
    startPatchScheduler();
    startDriftScheduler();
    startAccessGrantSweeper();
    startRotationScheduler();
    startGpuScheduler();
    startContainerScheduler();
    startInferenceScheduler();
    // Materialises window occurrences, advances escalation chains and re-arms
    // incidents whose window has closed. One loop for both, one job lock each.
    startMaintenanceSweeper();
    // Recording retention mirrors the status-history retention it sits beside:
    // a .cast is a record of everything typed on a production host, so it has to
    // expire on its own rather than by someone remembering to clean up.
    startRecordingRetention();
    // T2-7 derives forecasts from the disk/load series the metrics sweep records.
    // Its own job lock, its own cadence, and no SSH of its own.
    startForecastScheduler();
    // T2-5 scheduled reports: per-definition croner jobs reconciled from the DB,
    // plus a daily artifact-retention pass. REPORT_ENABLED=false disables it.
    startReportScheduler();
    // T2-4 compliance sweep. OFF unless COMPLIANCE_SCAN_ENABLED=true: a scheduled
    // fleet SSH sweep is a standing cost, and the score only pays it back if
    // someone reads it. Own job lock, same lease discipline as drift.
    startComplianceScheduler();
    // T5-FM-EDIT: version retention + blob GC (S3-lifecycle analogue). Own job
    // lock, own lease; nothing is armed unless FILES_ENABLED && FILES_EDIT_ENABLED.
    startFilesVersionSweeper();
    startBackupScheduler();
  });

  injectWebSocket(server as unknown as Server);

  // Stop claiming new work, fail this instance's in-flight runbook runs so they do
  // not wait for the reaper, then close the listener and the DB pool.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received`);
    stopScheduler();
    stopBackup();
    stopAlertScheduler();
    stopAlertDispatcher();
    stopWebhookDispatcher();
    stopSslDailyScan();
    stopHeartbeatScheduler();
    stopPatchScheduler();
    stopDriftScheduler();
    stopRotationScheduler();
    stopAccessGrantSweeper();
    stopGpuScheduler();
    stopContainerScheduler();
    stopInferenceScheduler();
    stopMaintenanceSweeper();
    stopRecordingRetention();
    stopForecastScheduler();
    stopReportScheduler();
    stopComplianceScheduler();
    stopBackupScheduler();
    stopFilesVersionSweeper();
    closeFileSshPool();
    await stopRunbookBackground({ markOwnFailed: true }).catch((err) => console.error("[shutdown] runbooks:", err));
    // Flush the last trace batch AFTER runbook shutdown, so the spans the
    // shutdown path just produced (hosts cancelled, runs marked lost) go out.
    // Bounded by one export timeout; never blocks shutdown longer than that.
    await shutdownOtel();
    (server as unknown as Server).close();
    // Best-effort writes (audit rows, MCP/API-key counters, the SSH session row
    // and its recording) are deliberately not awaited on the request path. They
    // settle in milliseconds, but a SIGTERM that races them used to `process.exit`
    // with the pool already closed, which left a permanent hole in audit_log and
    // mcp_token.callCount on every rolling restart. Give in-flight writes a bounded
    // grace, then disconnect; a wedged pool can still only cost this many ms.
    await new Promise((r) => setTimeout(r, env.SHUTDOWN_DRAIN_MS));
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  // Backstop, not a handler: every fire-and-forget call site is expected to catch
  // its own failure (see writeAuditBestEffort). On Node's default mode an
  // unhandled rejection aborts the process, which would take every live SSH
  // terminal, scheduler and dispatcher with it — so log loudly and stay up. The
  // rejection is still surfaced with its stack for alerting to pick up.
  process.on("unhandledRejection", (reason) => {
    console.error("[fatal] unhandled promise rejection (recovered):", reason);
  });
}

main().catch((e) => {
  console.error("Fatal startup error:", e);
  process.exit(1);
});
