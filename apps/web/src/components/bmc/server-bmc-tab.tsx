import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  BmcCredentialDto,
  BmcPowerAction,
  BmcPowerResultDto,
  BmcSensorDto,
  BmcStatusDto,
  ServerBmcConfigDto,
} from "@inv/shared";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  HelpCircle,
  KeyRound,
  Power,
  PowerOff,
  RefreshCw,
  RotateCw,
  Save,
  ShieldAlert,
  Thermometer,
  Wind,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ApiError, apiFetch } from "@/lib/api";
import { fetchMe, systemKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import {
  bmcErrorCodeHint,
  bmcKeys,
  fetchBmcCredentials,
  fetchBmcSel,
  fetchBmcStatus,
  fetchServerBmcConfig,
  requestBmcPower,
  requestBmcPowerApproval,
  setServerBmcConfig,
} from "@/lib/bmc-api";

/**
 * Out-of-band panel (T2-2): what the management processor says, independent of SSH.
 *
 * This tab exists for the case every other tab on the page fails at: the host is
 * down, and "down" is exactly when you need to know whether it has power, whether a
 * PSU died, and what the chassis logged. So the panel must never be gated on
 * reachability, and it must not borrow in-band certainty.
 *
 * Three rules the rendering follows — safety, not cosmetics:
 *
 * - `powerState: "unknown"` is displayed as unknown, never as "off". A BMC that
 *   cannot be reached says nothing about power, and showing "off" beside a machine
 *   that is serving traffic is how an operator ends up sending a power-on to a
 *   running host.
 * - Reachability failures are content, not error toasts: `reachable: false` renders
 *   as a card carrying the API's `reason` plus the setting that fixes it.
 * - off / cycle / reset are treated as what they are: a hard cut to a machine with
 *   no OS in the loop. They need a typed reason, a dialog that states the specific
 *   consequence, and server-side a single-use approval from a DIFFERENT admin.
 *
 * Probes are manual-on-click rather than auto-refreshing, on purpose. The API
 * allows 30 probes/min/user precisely so a dashboard cannot turn into a stream of
 * sessions against management processors, which drop sessions when hammered.
 */

export function useBmcPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return {
    canRead: !!can["bmc.read"],
    /** Send power actions; still needs an approval for off/cycle/reset. */
    canControl: !!can["bmc.control"],
    /** Rewire address/credential and edit the credential book. */
    canManage: !!can["bmc.manage"],
  };
}

const SEVERITY_STYLES: Record<string, string> = {
  ok: "bg-emerald-500/15 text-emerald-400 ring-emerald-500/25",
  warning: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  critical: "bg-red-500/15 text-red-300 ring-red-500/30",
  info: "bg-sky-500/10 text-sky-300 ring-sky-500/25",
  unknown: "bg-white/5 text-muted-foreground ring-white/10",
};

function StatePill({ value }: { value: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1",
        SEVERITY_STYLES[value] ?? SEVERITY_STYLES.unknown!,
      )}
    >
      {value}
    </span>
  );
}

function SensorIcon({ kind }: { kind: BmcSensorDto["kind"] }) {
  if (kind === "temperature") return <Thermometer className="h-3.5 w-3.5" />;
  if (kind === "fan") return <Wind className="h-3.5 w-3.5" />;
  if (kind === "voltage" || kind === "power") return <Zap className="h-3.5 w-3.5" />;
  return <Cpu className="h-3.5 w-3.5" />;
}

function ago(iso: string | null | undefined): string {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "never";
  if (ms < 45_000) return "just now";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return new Date(iso).toLocaleString();
}

/**
 * Per-action consequence text, shown in the confirmation dialog.
 *
 * Not generic "are you sure?" copy: an operator who reads that a cycle is a hard
 * cut-and-restore with no OS shutdown is an operator who notices they picked the
 * wrong one of four similar-looking buttons.
 */
const ACTION_COPY: Record<"off" | "cycle" | "reset", { title: string; verb: string; consequence: string }> = {
  off: {
    title: "Force power off",
    verb: "Power off",
    consequence:
      "This cuts power to the chassis — the equivalent of pulling the plug. No OS shutdown, no filesystem sync, running workloads die immediately.",
  },
  cycle: {
    title: "Force power cycle",
    verb: "Power cycle",
    consequence:
      "This cuts power and restores it. The operating system is not asked to shut down, so in-flight writes are lost and a filesystem check may run on boot.",
  },
  reset: {
    title: "Hard reset",
    verb: "Hard reset",
    consequence:
      "This resets the motherboard without a clean shutdown. Same data-loss risk as a cycle, and it will not help a machine that is hung below the BMC.",
  },
};

type DestructiveAction = keyof typeof ACTION_COPY;
const DESTRUCTIVE: DestructiveAction[] = ["off", "cycle", "reset"];

export function ServerBmcTab({ serverId }: { serverId: number }) {
  const perms = useBmcPermissions();
  const qc = useQueryClient();
  const [confirmAction, setConfirmAction] = useState<DestructiveAction | null>(null);
  const [reason, setReason] = useState("");
  const [askAction, setAskAction] = useState<DestructiveAction | null>(null);
  const [approvalNote, setApprovalNote] = useState("");
  const [lastResult, setLastResult] = useState<BmcPowerResultDto | null>(null);
  const [selLimit, setSelLimit] = useState(50);

  const config = useQuery({
    queryKey: bmcKeys.config(serverId),
    queryFn: () => fetchServerBmcConfig(serverId),
  });
  const credentials = useQuery({
    queryKey: bmcKeys.credentials,
    queryFn: () => fetchBmcCredentials(),
    enabled: perms.canManage,
  });
  // The operator's own requests, so the buttons can say whether they are currently
  // backed by an approval. This is convenience only — the server is the gate.
  const { data: myRequests } = useQuery({
    queryKey: ["access-requests", "mine"],
    queryFn: () => apiFetch<{ serverId: number; type: string; status: string; expiresAt: string | null }[]>("/api/v1/access-requests"),
    refetchInterval: 15_000,
  });

  // Held in mutation state rather than the query cache on purpose: a BMC answer is
  // only meaningful with the moment it was taken, so on remount it is simply absent
  // ("not probed yet") instead of silently presented as current.
  const probe = useMutation({ mutationFn: () => fetchBmcStatus(serverId) });
  const selProbe = useMutation({ mutationFn: () => fetchBmcSel(serverId, selLimit) });

  // The action is a mutation VARIABLE, never read back from `confirmAction` inside
  // the mutation function. React state in a closure is the value from the render the
  // handler was created in, so "Power on" clicked in the same tick as a dialog
  // closing could otherwise send the destructive action that dialog was opened for.
  // The two buttons are 40px apart; that mistake would cut power to a live host.
  const power = useMutation({
    mutationFn: (input: { action: BmcPowerAction; why?: string }) =>
      requestBmcPower(serverId, input.action, input.why?.trim() || undefined),
    onSuccess: (res) => {
      setLastResult(res);
      setConfirmAction(null);
      // The secret-free reason is consumed either way; clearing it stops a typed
      // justification for one action being reused for the next one by accident.
      setReason("");
      // The approval is single-use server-side, so any local "I have an approval"
      // is now stale. Refetch rather than let it mislead.
      qc.invalidateQueries({ queryKey: ["access-requests", "mine"] });
      if (res.verified) {
        toast.success(`BMC accepted "${res.action}" and the follow-up read agrees (power ${res.powerStateAfter}).`);
      } else {
        toast.error(res.reason || `BMC did not confirm "${res.action}". Read the result before assuming anything.`, {
          duration: 12_000,
        });
      }
    },
    onError: (e: Error) => {
      if (e instanceof ApiError && e.code === "SELF_APPROVAL") {
        toast.error("Your approval does not count for this, because you granted it. Ask a different admin.", { duration: 10_000 });
        return;
      }
      toast.error(e.message, { duration: 10_000 });
      if (e instanceof ApiError && e.code === "FORBIDDEN") {
        qc.invalidateQueries({ queryKey: ["access-requests", "mine"] });
      }
    },
  });

  const approvalTypes = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const a of config.data?.approvalTypes ?? []) m.set(a.action, a.requestType);
    return m;
  }, [config.data]);

  const askApproval = useMutation({
    mutationFn: () =>
      requestBmcPowerApproval(approvalTypes.get(askAction!)!, serverId, approvalNote.trim() || undefined),
    onSuccess: () => {
      toast.success("Approval requested. An admin other than you has to grant it — your own will not work.");
      setAskAction(null);
      setApprovalNote("");
      qc.invalidateQueries({ queryKey: ["access-requests", "mine"] });
    },
    onError: (e: Error) => toast.error(e.message, { duration: 8_000 }),
  });

  const rewire = useMutation({
    mutationFn: (v: { bmcAddress: string | null; bmcCredentialId: number | null }) => setServerBmcConfig(serverId, v),
    onSuccess: () => {
      toast.success("Out-of-band wiring saved.");
      qc.invalidateQueries({ queryKey: bmcKeys.config(serverId) });
    },
    onError: (e: Error) => toast.error(e.message, { duration: 8_000 }),
  });

  if (!perms.canRead) {
    return <p className="text-sm text-muted-foreground">You do not have permission to read out-of-band status (bmc:read).</p>;
  }
  if (config.isLoading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-16 w-full rounded-lg" />
        ))}
      </div>
    );
  }
  if (config.error || !config.data) {
    return <p className="text-sm text-red-400">{config.error?.message ?? "Could not load the out-of-band configuration."}</p>;
  }

  const cfg = config.data;
  const st: BmcStatusDto | undefined = probe.data;
  const sel = selProbe.data;
  /** The action the confirmation dialog was opened for, as of this render. */
  const sending = confirmAction;

  /**
   * Reads the operator's own requests to label a button "approved" / "pending".
   *
   * Optimistic in one direction only: an approval we lost sight of can leave a
   * button enabled and the server will still refuse it, but an approval we can see
   * is never used to skip the confirmation dialog.
   */
  /**
   * Closes the destructive dialog and drops the typed reason with it.
   *
   * A justification written for a power-off must not still be sitting in the form
   * when the operator next opens the power-cycle dialog — the audit row would then
   * carry a reason that was written about a different action.
   */
  function dismissConfirm() {
    setConfirmAction(null);
    setReason("");
  }

  function approvalStateFor(action: DestructiveAction): "none" | "pending" | "approved" {
    const type = approvalTypes.get(action) ?? null;
    if (!type || !myRequests) return "none";
    const now = Date.now();
    const mine = myRequests.filter((r) => r.serverId === serverId && r.type === type);
    if (mine.some((r) => r.status === "approved" && (r.expiresAt === null || new Date(r.expiresAt).getTime() > now)))
      return "approved";
    if (mine.some((r) => r.status === "pending")) return "pending";
    return "none";
  }

  return (
    <div className="space-y-4">
      <WiringCard
        serverId={serverId}
        config={cfg}
        credentials={credentials.data?.items ?? []}
        canManage={perms.canManage}
        onSave={(v) => rewire.mutate(v)}
        saving={rewire.isPending}
      />

      {/* ── Chassis status ──────────────────────────────────────────────────── */}
      <div className="rounded-xl border border-white/10 bg-card/60 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Chassis status</h3>
            <p className="text-xs text-muted-foreground">
              Read from the management processor over {cfg.credential?.provider ?? "—"}; probed {ago(st?.checkedAt)}.
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5 text-xs"
              onClick={() => probe.mutate()}
              disabled={!cfg.configured || probe.isPending}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", probe.isPending && "animate-spin")} />
              Probe now
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5 text-xs"
              onClick={() => selProbe.mutate()}
              disabled={!cfg.configured || selProbe.isPending}
            >
              <AlertTriangle className="h-3.5 w-3.5" /> Read event log
            </Button>
          </div>
        </div>

        {probe.error ? (
          <p className="text-xs text-red-400">{describeProbeError(probe.error)}</p>
        ) : !cfg.configured ? (
          <p className="text-xs text-muted-foreground">
            Nothing is wired up yet. Out-of-band management needs a BMC address the API server can route to, and a login
            for the management processor — set both above.
          </p>
        ) : !st ? (
          <p className="text-xs text-muted-foreground">Not probed yet. Nothing here is inferred from the SSH-side status.</p>
        ) : (
          <StatusBody st={st} />
        )}
      </div>

      {/* ── Power control ───────────────────────────────────────────────────── */}
      {perms.canControl && (
        <div className="rounded-xl border border-white/10 bg-card/60 p-4">
          <h3 className="text-sm font-semibold">Power control</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            Sent to the management processor, not the operating system. Power on needs the permission alone; the three
            destructive actions additionally need a single-use approval granted by a different admin, and the reason you
            type is stored in the audit log beside the action permanently.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5 border-emerald-500/40 text-xs text-emerald-300"
              disabled={!cfg.configured || power.isPending}
              onClick={() => power.mutate({ action: "on" })}
            >
              <Power className="h-3.5 w-3.5" /> Power on
            </Button>

            {DESTRUCTIVE.map((a) => {
              const state = approvalStateFor(a);
              const notConfigured = !cfg.configured;
              return (
                <div key={a} className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="destructive"
                    className="gap-1.5 text-xs"
                    disabled={notConfigured || state !== "approved" || power.isPending}
                    title={
                      notConfigured
                        ? "No BMC wired up."
                        : state === "pending"
                          ? "Waiting on an approval from another admin."
                          : state === "approved"
                            ? ACTION_COPY[a].consequence
                            : "Needs an approval from another admin first."
                    }
                    onClick={() => setConfirmAction(a)}
                  >
                    {a === "off" ? <PowerOff className="h-3.5 w-3.5" /> : <RotateCw className="h-3.5 w-3.5" />}
                    {ACTION_COPY[a].verb}
                  </Button>
                  <Badge variant={state === "approved" ? "success" : state === "pending" ? "warning" : "secondary"} className="text-[10px]">
                    {state === "approved" ? "approved" : state === "pending" ? "approval pending" : "needs approval"}
                  </Badge>
                  {state !== "approved" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 text-[11px] text-muted-foreground"
                      onClick={() => setAskAction(a)}
                    >
                      <KeyRound className="h-3 w-3" /> request
                    </Button>
                  )}
                </div>
              );
            })}
          </div>

          {lastResult && <PowerResult res={lastResult} />}
        </div>
      )}

      {/* ── System event log ────────────────────────────────────────────────── */}
      <div className="rounded-xl border border-white/10 bg-card/60 p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">System event log</h3>
            <p className="text-xs text-muted-foreground">
              What the chassis itself recorded: power losses, PSU and fan faults, threshold trips. BMC clocks are often
              wrong, so an entry without a trustworthy timestamp shows its raw text rather than a guessed date.
            </p>
          </div>
          <Select value={String(selLimit)} onValueChange={(v) => setSelLimit(Number(v))}>
            <SelectTrigger className="h-8 w-28 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[25, 50, 100, 200].map((n) => (
                <SelectItem key={n} value={String(n)} className="text-xs">
                  {n} entries
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {selProbe.error ? (
          <p className="text-xs text-red-400">{describeProbeError(selProbe.error)}</p>
        ) : selProbe.isPending ? (
          <Skeleton className="h-24 w-full rounded-lg" />
        ) : !sel ? (
          <p className="text-xs text-muted-foreground">Not read yet.</p>
        ) : !sel.ok ? (
          <FailureNote reason={sel.reason} code={null} />
        ) : sel.entries.length === 0 ? (
          <p className="text-xs text-muted-foreground">The log is empty. On some firmware that means cleared, not healthy.</p>
        ) : (
          <>
            <ul className="divide-y divide-white/5">
              {sel.entries.map((e, i) => (
                <li key={e.id ?? i} className="flex items-start gap-2 py-1.5">
                  <span className="mt-0.5 shrink-0">
                    <StatePill value={e.severity} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs">{e.message}</p>
                    <p className="text-[10px] text-muted-foreground">
                      {[e.id, e.sensor, e.timestamp ? new Date(e.timestamp).toLocaleString() : e.raw].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            {sel.truncated && <p className="mt-2 text-[11px] text-amber-300/80">Truncated at the server-side cap.</p>}
          </>
        )}
      </div>

      {/* ── Destructive confirmation ────────────────────────────────────────── */}
      <AlertDialog open={confirmAction !== null} onOpenChange={(o) => !o && dismissConfirm()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-red-400">
              <ShieldAlert className="h-4 w-4" />
              {confirmAction ? ACTION_COPY[confirmAction].title : ""}
            </AlertDialogTitle>
            <AlertDialogDescription className="space-y-2">
              <span className="block">{confirmAction ? ACTION_COPY[confirmAction].consequence : ""}</span>
              <span className="block">
                A second admin must already have approved this exact action on this exact server. Whichever action is
                sent uses that approval up — it is not valid for the others.
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="bmc-power-reason" className="text-xs">
              Reason (kept in the audit log beside the action)
            </Label>
            <Textarea
              id="bmc-power-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. kernel hung, console unresponsive after NFS outage; ticket INC-4211"
              className="min-h-16 text-xs"
              maxLength={500}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel className="text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600/80 text-xs text-white hover:bg-red-600"
              onClick={(e) => {
                e.preventDefault();
                // `sending` is the action this dialog was rendered for, captured from
                // this render — not re-read from state after the click.
                if (sending) power.mutate({ action: sending, why: reason });
              }}
            >
              {power.isPending ? "Sending…" : sending ? `Send ${ACTION_COPY[sending].verb}` : "Send"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Ask another admin ───────────────────────────────────────────────── */}
      <AlertDialog open={askAction !== null} onOpenChange={(o) => !o && setAskAction(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">Request approval: {askAction ?? ""}</AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              Goes to the Access Requests queue as{" "}
              <code className="rounded bg-white/5 px-1">{askAction ? approvalTypes.get(askAction) : ""}</code>. An admin
              who is not you has to grant it — a self-approval is refused when it is granted and again when it is used.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Textarea
            value={approvalNote}
            onChange={(e) => setApprovalNote(e.target.value)}
            placeholder="Why you need it, and the window you need it in (shown to the approver)"
            className="min-h-16 text-xs"
            maxLength={500}
          />
          <AlertDialogFooter>
            <AlertDialogCancel className="text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="text-xs"
              onClick={(e) => {
                e.preventDefault();
                askApproval.mutate();
              }}
            >
              {askApproval.isPending ? "Submitting…" : "Submit request"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/* ── Sub-components ──────────────────────────────────────────────────────── */

function FailureNote({ reason, code }: { reason: string | null; code: string | null }) {
  const hint = bmcErrorCodeHint(code);
  return (
    <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
      <p className="text-xs text-amber-200">{reason ?? "The BMC could not be reached."}</p>
      {hint && <p className="mt-1.5 text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

function StatusBody({ st }: { st: BmcStatusDto }) {
  const problems = st.sensors.filter((s) => s.status === "warning" || s.status === "critical");
  const noReading = st.sensors.filter((s) => s.status === "unknown");
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Power</span>
        <StatePill value={st.powerState} />
        <span className="ml-2 text-muted-foreground">Health</span>
        <StatePill value={st.health} />
        <span className="ml-2 text-muted-foreground">Power supplies</span>
        <StatePill value={st.powerSupplyState} />
        {!st.reachable && (
          <Badge variant="secondary" className="text-[10px]">
            unreachable{st.errorCode ? ` · ${st.errorCode}` : ""}
          </Badge>
        )}
      </div>

      {st.reason && <FailureNote reason={st.reason} code={st.errorCode} />}
      {!st.reachable && (
        <p className="text-xs text-amber-300/90">
          The chassis is unreachable. That says nothing about whether the machine is running — "cannot ask" is not "off".
        </p>
      )}

      {st.reachable &&
        (problems.length > 0 ? (
          <ul className="space-y-1">
            {problems.map((s, i) => (
              <li key={`${s.name}-${i}`} className="flex items-center gap-2 text-xs">
                <StatePill value={s.status} />
                <SensorIcon kind={s.kind} />
                <span className="truncate">{s.name}</span>
                <span className="text-muted-foreground">
                  {s.reading === null ? "no reading" : `${s.reading}${s.unit ? ` ${s.unit}` : ""}`}
                </span>
              </li>
            ))}
          </ul>
        ) : st.sensors.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            The BMC reported no sensors. On IPMI this usually means the SDR repository is still populating after a reset.
          </p>
        ) : (
          <p className="text-xs text-emerald-400/90">{st.sensors.length} sensors reported, none outside range.</p>
        ))}

      {st.reachable && noReading.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {noReading.length} sensor{noReading.length === 1 ? "" : "s"} gave no usable reading and count as unknown, not as
          healthy: {noReading.slice(0, 6).map((s) => s.name).join(", ")}
          {noReading.length > 6 ? ", …" : ""}
        </p>
      )}
    </div>
  );
}

function PowerResult({ res }: { res: BmcPowerResultDto }) {
  return (
    <div
      className={cn(
        "mt-3 rounded-lg border p-3",
        res.verified ? "border-emerald-500/25 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5",
      )}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
        {res.verified ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> : <ShieldAlert className="h-3.5 w-3.5 text-red-400" />}
        {res.verified ? "Confirmed by the BMC" : "Not confirmed"}
        <span className="font-normal text-muted-foreground">
          {res.action}: power {res.powerStateBefore} → {res.powerStateAfter}
        </span>
      </div>
      {res.reason && <p className="mt-1 text-xs text-muted-foreground">{res.reason}</p>}
      <p className="mt-1 text-[10px] text-muted-foreground">
        {res.audited ? "Audited" : "Audit write FAILED — record this action manually"}
        {res.approvalId !== null ? ` · consumed approval #${res.approvalId}` : ""}
      </p>
    </div>
  );
}

/**
 * The wiring form.
 *
 * It stores an address and picks an existing credential from a dropdown. It never
 * receives, displays or sends a secret: a credential's password is written only in
 * the credential book (Settings → BMC credentials) and the API has no endpoint that
 * returns one. The address is validated and allowlisted server-side, so a successful
 * save still does not mean "reachable" — that is what the probe is for.
 */
function WiringCard({
  serverId,
  config,
  credentials,
  canManage,
  onSave,
  saving,
}: {
  serverId: number;
  config: ServerBmcConfigDto;
  credentials: BmcCredentialDto[];
  canManage: boolean;
  onSave: (v: { bmcAddress: string | null; bmcCredentialId: number | null }) => void;
  saving: boolean;
}) {
  const [draftAddr, setDraftAddr] = useState<string | null>(null);
  const [draftCred, setDraftCred] = useState<string>("none");

  const editing = draftAddr !== null;
  const addr = editing ? draftAddr : config.bmcAddress ?? "";
  const credId = editing ? draftCred : config.credential ? String(config.credential.id) : "none";
  const selected = credentials.find((c) => String(c.id) === credId);

  function startEditing() {
    setDraftAddr(config.bmcAddress ?? "");
    setDraftCred(config.credential ? String(config.credential.id) : "none");
  }

  return (
    <div className="rounded-xl border border-white/10 bg-card/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Out-of-band wiring</h3>
          <p className="text-xs text-muted-foreground">
            Management-processor address and login for this host. Neither one changes the SSH address.
          </p>
        </div>
        {canManage &&
          (editing ? (
            <Button size="sm" variant="ghost" className="text-xs" onClick={() => setDraftAddr(null)} disabled={saving}>
              Cancel
            </Button>
          ) : (
            <Button size="sm" variant="outline" className="gap-1.5 text-xs" onClick={startEditing}>
              Edit
            </Button>
          ))}
      </div>

      {!editing ? (
        <dl className="grid gap-3 text-xs sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">BMC address</dt>
            <dd className="font-medium">{config.bmcAddress ?? <span className="text-muted-foreground">not set</span>}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Credential</dt>
            <dd className="font-medium">
              {config.credential ? (
                <>
                  {config.credential.name}
                  <span className="ml-1 text-muted-foreground">({config.credential.provider})</span>
                </>
              ) : (
                <span className="text-muted-foreground">not set</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">TLS verification</dt>
            <dd className="font-medium">
              {config.credential ? (config.credential.tlsMode === "insecure" ? "off for this credential" : "on") : "—"}
            </dd>
          </div>
        </dl>
      ) : (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`bmc-addr-${serverId}`} className="text-xs">
                BMC address or hostname
              </Label>
              <Input
                id={`bmc-addr-${serverId}`}
                value={addr}
                onChange={(e) => setDraftAddr(e.target.value)}
                placeholder="bmc-dc1-04.example.net"
                className="h-8 text-xs"
              />
              <p className="text-[10px] text-muted-foreground">
                Must be reachable from the API server and allowed by BMC_OUTBOUND_ALLOWLIST.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Credential</Label>
              <Select value={credId} onValueChange={setDraftCred}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Pick a BMC credential" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none" className="text-xs">
                    — none —
                  </SelectItem>
                  {credentials.map((c) => (
                    <SelectItem key={c.id} value={String(c.id)} className="text-xs">
                      {c.name} · {c.provider}
                      {c.hasPassword ? "" : " (no password)"} · used by {c.serverCount}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {selected && !selected.hasPassword && (
                <p className="flex items-center gap-1 text-[10px] text-amber-300/90">
                  <HelpCircle className="h-3 w-3" /> No password stored for this credential — add one under Settings → BMC
                  credentials.
                </p>
              )}
            </div>
          </div>
          <div className="flex justify-end">
            <Button
              size="sm"
              className="gap-1.5 text-xs"
              disabled={saving}
              onClick={() =>
                onSave({
                  bmcAddress: addr.trim() ? addr.trim() : null,
                  bmcCredentialId: credId === "none" ? null : Number(credId),
                })
              }
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? "Saving…" : "Save wiring"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function describeProbeError(e: unknown): string {
  if (e instanceof ApiError && e.code === "VAULT_LOCKED") {
    return "The secret vault is locked — unlock it from the Servers page, then probe again.";
  }
  if (e instanceof ApiError && e.code === "NO_BMC_ADDRESS") {
    return "Set a BMC address and credential above first.";
  }
  if (e instanceof ApiError && e.status === 429) {
    return "Probe rate limit reached for your user. Wait a minute — this is deliberate, management processors are not built for polling.";
  }
  return (e as Error).message || "The probe failed.";
}
