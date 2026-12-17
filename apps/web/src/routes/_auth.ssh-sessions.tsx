import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import {
  AlertTriangle,
  Archive,
  ClipboardList,
  Download,
  FileClock,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  fetchFilterRules,
  fetchSessionDetail,
  fetchSessionSearch,
  fetchSessions,
  purgeSession,
  sshSessionKeys,
  commandFilterKeys,
  useSshGovernancePermissions,
  type CommandHit,
  type SessionDetail,
  type SessionDto,
  type SessionListParams,
  type SessionSearchParams,
} from "@/lib/ssh-governance-api";
import { fetchServers, serverKeys } from "@/lib/queries";
import { useDebounce } from "@/hooks/use-debounce";
import { cn } from "@/lib/utils";
import { CastPlayer } from "@/components/ssh-governance/cast-player";
import {
  captureCaveats,
  CopyButton,
  Field,
  Panel,
  SessionStatusBadge,
  describeRuleAction,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatSec,
  unfilteredCommandCount,
  verdictClass,
} from "@/components/ssh-governance/governance-bits";

export const Route = createFileRoute("/_auth/ssh-sessions")({
  validateSearch: z.object({
    serverId: z.coerce.number().int().positive().optional(),
    /** Deep link straight into one recording, e.g. from a search result. */
    sessionId: z.coerce.number().int().positive().optional(),
    /** Pre-fills the transcript search box. */
    q: z.string().max(200).optional(),
  }),
  component: SshSessionsPage,
});

/**
 * Recorded SSH sessions.
 *
 * Everything on this page is the API's own data, including the parts that do not
 * flatter the feature: the command filter is a deny-list (the disclaimer text
 * comes from `GET /api/v1/ssh-command-filter`, not from copy we wrote here), a
 * row can report that the filter never inspected a line at all, and a session can
 * have an `endReason` that says the capture is partial.
 *
 * Scope is not a UI concern: `listSessions`/`getSessionDetail` in
 * apps/api/src/services/ssh-session.service.ts narrow a caller without
 * `sshSession.manage` to their own rows, so there is deliberately no "show all"
 * control here — a non-admin cannot widen this view, only shrink it.
 */

/** `status` values the list endpoint accepts (`all` = everything but `deleted`). */
const STATUSES = ["all", "recording", "closed", "failed", "deleted"] as const;
type StatusFilter = (typeof STATUSES)[number];

/** `action` values the search endpoint accepts. */
const ACTIONS = ["any", "allow", "block", "bypass"] as const;
type ActionFilter = (typeof ACTIONS)[number];

/**
 * The one URL the page builds by hand: the raw asciicast download, which the API
 * serves as an attachment under `sshSession.download`. It is an <a>, not a fetch,
 * so the browser keeps the server's own filename (derived from the DB slug).
 */
function castUrl(id: number): string {
  return `/api/v1/ssh-sessions/${id}/cast`;
}

function SshSessionsPage() {
  const perms = useSshGovernancePermissions();
  const search = Route.useSearch();
  // One piece of state owns the detail dialog, so a list row and a search hit open
  // the same recording through the same door.
  const [detailId, setDetailId] = useState<number | null>(search.sessionId ?? null);
  const [purging, setPurging] = useState<SessionDto | null>(null);

  if (perms.loaded && !perms.sessionRead) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        You do not have permission to view recorded SSH sessions.
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-6xl w-full">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2">
            <FileClock className="h-6 w-6 text-primary" /> SSH session recordings
          </h1>
          <p className="text-muted-foreground text-sm mt-0.5 max-w-3xl">
            Every terminal session opened through RackMap is written to an asciicast file, and the commands typed in it
            are captured separately with the filter verdict for each line. A recording contains everything that was
            typed and everything that was printed — treat these rows as evidence, not as logs.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Button asChild size="sm" variant="outline" className="gap-2">
            <Link to="/ssh">
              <Terminal className="h-4 w-4" /> SSH terminal
            </Link>
          </Button>
          {perms.caRead && (
            <Button asChild size="sm" variant="outline" className="gap-2">
              <Link to="/ssh-ca">
                <ShieldCheck className="h-4 w-4" /> Certificate authority
              </Link>
            </Button>
          )}
        </div>
      </div>

      <TranscriptSearch
        enabled={perms.sessionSearch}
        canSeeAll={perms.sessionManage}
        initialQuery={search.q ?? ""}
        initialServerId={search.serverId}
        onOpenSession={setDetailId}
      />

      <SessionTable
        enabled={perms.sessionRead}
        canSeeAll={perms.sessionManage}
        canDownload={perms.sessionDownload}
        canManage={perms.sessionManage}
        initialServerId={search.serverId}
        onOpenSession={setDetailId}
        onRequestPurge={setPurging}
      />

      <RetentionPurgeCard canPurge={perms.sessionPurge} enabled={perms.sessionRead} />

      <CommandFilterNote enabled={perms.filterRead} />

      <SessionDetailDialog
        sessionId={perms.sessionRead ? detailId : null}
        canDownload={perms.sessionDownload}
        canManage={perms.sessionManage}
        onClose={() => setDetailId(null)}
        onRequestPurge={(s) => {
          setDetailId(null);
          setPurging(s);
        }}
      />

      <PurgeAlertDialog purging={purging} onClose={() => setPurging(null)} />
    </div>
  );
}

// ── Delete one recording ────────────────────────────────────────────────────

/**
 * `DELETE /api/v1/ssh-sessions/:id` — gated by `sshSession.manage`.
 *
 * The wording mirrors what the service actually does (`purgeRecording`): the files
 * go, the row stays with `status = "deleted"`, and an open session is refused with
 * 409. It is a two-step confirm because this is the one action on the page that
 * destroys evidence.
 */
function PurgeAlertDialog({ purging, onClose }: { purging: SessionDto | null; onClose: () => void }) {
  const qc = useQueryClient();
  const purge = useMutation({
    mutationFn: (id: number) => purgeSession(id),
    onSuccess: (res) => {
      toast.success(`Recording deleted. ${formatBytes(res.bytesFreed)} freed; the row and its command list remain.`);
      onClose();
      qc.invalidateQueries({ queryKey: sshSessionKeys.all });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <AlertDialog open={!!purging} onOpenChange={(o) => !purge.isPending && !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this recording?</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-mono">{purging?.slug}</span> — the .cast file and its side files are removed from disk
            ({formatBytes(purging?.sizeBytes)} recorded). The row stays with status <span className="font-mono">deleted</span>{" "}
            together with who, when, and the commands that were captured, so “there was a session here, the video is
            gone” remains answerable. This cannot be undone and the file is not copied anywhere first.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={purge.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              e.preventDefault();
              if (purging) purge.mutate(purging.id);
            }}
            disabled={purge.isPending}
          >
            {purge.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />} Delete the recording
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// ── Transcript search ───────────────────────────────────────────────────────

/**
 * `GET /api/v1/ssh-sessions/search` — searched over the captured command lines,
 * which is a relational index rather than a grep over the .cast files.
 *
 * The API returns the whole matched `line`; it does not return a snippet or the
 * offsets of the match, so the highlight below is drawn client-side over the
 * returned line and labelled as such rather than presented as something the
 * server marked.
 */
function TranscriptSearch({
  enabled,
  canSeeAll,
  initialQuery,
  initialServerId,
  onOpenSession,
}: {
  enabled: boolean;
  canSeeAll: boolean;
  initialQuery: string;
  initialServerId?: number;
  onOpenSession: (sessionId: number) => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [serverId, setServerId] = useState<string>(initialServerId ? String(initialServerId) : "all");
  const [action, setAction] = useState<ActionFilter>("any");
  const [submitted, setSubmitted] = useState<{ q: string; serverId?: number; action: ActionFilter } | null>(null);
  const debounced = useDebounce(query.trim(), 500);

  const servers = useQuery({
    queryKey: serverKeys.list({ limit: 100 }),
    queryFn: () => fetchServers({ limit: 100 }),
    enabled,
  });

  // Search runs when you press Enter/click and then whenever the box settles —
  // the same `contains` query the API would have run either way, and every run of
  // it is audited server-side, so it is not a keystroke-by-keystroke grep.
  useEffect(() => {
    if (!enabled) return;
    const q = debounced.trim();
    if (q.length === 0) {
      setSubmitted(null);
      return;
    }
    setSubmitted({ q, serverId: serverId !== "all" ? Number(serverId) : undefined, action });
  }, [enabled, debounced, serverId, action]);

  const params: SessionSearchParams | null = useMemo(
    () =>
      submitted
        ? {
            q: submitted.q,
            ...(submitted.serverId ? { serverId: submitted.serverId } : {}),
            ...(submitted.action !== "any" ? { action: submitted.action } : {}),
            take: 50,
          }
        : null,
    [submitted],
  );

  const hits = useQuery({
    queryKey: sshSessionKeys.search(params ?? {}),
    queryFn: () => fetchSessionSearch(params as SessionSearchParams),
    enabled: enabled && !!params,
  });

  if (!enabled) return null;

  const rows: CommandHit[] = hits.data?.items ?? [];

  return (
    <Panel
      title="Search command transcripts"
      icon={<Search className="h-4 w-4 text-primary" />}
      subtitle={
        canSeeAll
          ? "Matches captured command lines across every recorded session."
          : "Matches captured command lines of your own sessions: the API scopes this to your user id unless you hold sshSession.manage, so no filter here can widen it."
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-56">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="substring of a command, e.g. tcpdump"
            className="h-8 pl-8 pr-2 text-xs font-mono"
            maxLength={200}
          />
        </div>
        <Select value={serverId} onValueChange={setServerId}>
          <SelectTrigger className="h-8 w-52 text-xs">
            <SelectValue placeholder="All servers" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All servers</SelectItem>
            {(servers.data?.items ?? []).map((s) => (
              <SelectItem key={s.id} value={String(s.id)}>
                {s.hostname}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={action} onValueChange={(v) => setAction(v as ActionFilter)}>
          <SelectTrigger className="h-8 w-36 text-xs">
            <SelectValue placeholder="Any verdict" />
          </SelectTrigger>
          <SelectContent>
            {ACTIONS.map((a) => (
              <SelectItem key={a} value={a}>
                {a === "any" ? "Any verdict" : a}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => hits.refetch()} disabled={hits.isFetching || !params}>
          <RefreshCw className={`h-3.5 w-3.5 ${hits.isFetching ? "animate-spin" : ""}`} /> Search again
        </Button>
      </div>

      {!params ? (
        <p className="text-xs text-muted-foreground">
          Type at least one character. The query is a plain substring match on the command line; the search is over the
          captured command list, so a line the filter never read still appears here.
        </p>
      ) : hits.isLoading ? (
        <div className="space-y-1.5">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      ) : hits.isError ? (
        <div className="px-3.5 py-2.5 rounded-lg bg-red-500/15 border border-red-500/35 text-xs text-red-900 dark:text-red-200 font-medium">
          {(hits.error as Error).message}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No captured command matched “{submitted?.q}”. A command typed inside a full-screen program, or one that was
          never captured, cannot be found here.
        </p>
      ) : (
        <>
          <div className="text-[11px] text-muted-foreground">
            {rows.length} of {hits.data?.total ?? rows.length} matching command line{hits.data?.total === 1 ? "" : "s"}
            {" · "}match marked in the browser over the line the API returned
          </div>
          <ul className="max-h-72 overflow-y-auto divide-y divide-white/5 -mx-5 -mb-5 border-t border-white/10">
            {rows.map((h, idx) => (
              <li key={`${h.sessionId}-${h.offsetSec}-${idx}`} className="px-5 py-2.5 hover:bg-white/4">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="font-mono text-xs hover:underline text-left"
                    title="Open this session"
                    onClick={() => onOpenSession(h.sessionId)}
                  >
                    {h.sessionSlug}
                  </button>
                  <span className="text-[11px] text-muted-foreground">{formatDateTime(h.startedAt)}</span>
                  {h.hostname && <span className="text-[11px] font-mono text-muted-foreground">{h.hostname}</span>}
                  {h.targetUser && <span className="text-[11px] font-mono text-muted-foreground">as {h.targetUser}</span>}
                  {h.actorEmail && <span className="text-[11px] text-muted-foreground">{h.actorEmail}</span>}
                  <span className="text-[11px] font-mono text-muted-foreground">{h.authBasis}</span>
                  {/* The search DTO carries `action` but not `ruleAction`, so the
                      per-hit label is the verdict only; opening the session is what
                      shows whether the filter actually read the line. */}
                  <span className={cn("text-[11px] font-medium ml-auto", verdictClass(h.action === "block" ? "bad" : h.action === "bypass" ? "warn" : "ok"))}>
                    {h.action}
                  </span>
                  <Button size="sm" variant="outline" className="h-6 px-2 text-[11px] gap-1" onClick={() => onOpenSession(h.sessionId)}>
                    <Play className="h-3 w-3" /> Open
                  </Button>
                </div>
                <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">
                  <span className="text-muted-foreground">{formatSec(h.offsetSec)} </span>
                  <Highlighted text={h.line} query={submitted?.q ?? ""} />
                </pre>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}

/** Client-side case-insensitive highlight of the search term inside a returned line. */
function Highlighted({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: React.ReactNode[] = [];
  let from = 0;
  let at = lower.indexOf(needle, from);
  let k = 0;
  while (at !== -1) {
    if (at > from) out.push(<span key={`p${k++}`}>{text.slice(from, at)}</span>);
    out.push(
      <mark key={`m${k++}`} className="bg-amber-400/30 text-inherit rounded-sm px-0.5">
        {text.slice(at, at + q.length)}
      </mark>,
    );
    from = at + q.length;
    at = lower.indexOf(needle, from);
  }
  if (from < text.length) out.push(<span key={`p${k++}`}>{text.slice(from)}</span>);
  return <>{out}</>;
}

// ── Session list ────────────────────────────────────────────────────────────

function SessionTable({
  enabled,
  canSeeAll,
  canDownload,
  canManage,
  initialServerId,
  onOpenSession,
  onRequestPurge,
}: {
  enabled: boolean;
  canSeeAll: boolean;
  canDownload: boolean;
  canManage: boolean;
  initialServerId?: number;
  onOpenSession: (sessionId: number) => void;
  onRequestPurge: (session: SessionDto) => void;
}) {
  const [serverId, setServerId] = useState<string>(initialServerId ? String(initialServerId) : "all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [authBasis, setAuthBasis] = useState("");
  const [userId, setUserId] = useState("");
  const [take, setTake] = useState(25);
  const [cursor, setCursor] = useState<number | undefined>(undefined);
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");

  const servers = useQuery({
    queryKey: serverKeys.list({ limit: 100 }),
    queryFn: () => fetchServers({ limit: 100 }),
    enabled,
  });

  const params = useMemo<SessionListParams>(
    () => ({
      ...(serverId !== "all" ? { serverId: Number(serverId) } : {}),
      ...(status !== "all" ? { status } : {}),
      ...(authBasis.trim() ? { authBasis: authBasis.trim() } : {}),
      ...(canSeeAll && userId.trim() ? { userId: userId.trim() } : {}),
      take,
      ...(cursor ? { cursor } : {}),
    }),
    [serverId, status, authBasis, canSeeAll, userId, take, cursor],
  );

  const list = useQuery({
    queryKey: sshSessionKeys.list(params),
    queryFn: () => fetchSessions(params),
    enabled,
  });

  useEffect(() => {
    setCursor(undefined);
  }, [serverId, status, authBasis, userId, take]);

  const all = list.data?.items ?? [];
  const rows = useMemo(() => {
    const fromMs = from ? new Date(`${from}T00:00:00`).getTime() : null;
    const untilMs = until ? new Date(`${until}T23:59:59.999`).getTime() : null;
    if (fromMs === null && untilMs === null) return all;
    return all.filter((r) => {
      const t = new Date(r.startedAt).getTime();
      if (fromMs !== null && t < fromMs) return false;
      if (untilMs !== null && t > untilMs) return false;
      return true;
    });
  }, [all, from, until]);

  // Mirrors the sibling page: nothing is fetched and nothing renders until
  // sshSession.read is known to be held.
  if (!enabled) return null;

  return (
    <Panel
      title="Recorded sessions"
      icon={<Archive className="h-4 w-4 text-primary" />}
      right={
        <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => list.refetch()} disabled={list.isFetching}>
          <RefreshCw className={`h-3.5 w-3.5 ${list.isFetching ? "animate-spin" : ""}`} /> Refresh
        </Button>
      }
      subtitle={
        canSeeAll
          ? "Every recorded session in the fleet. Deletion is the only destructive action here, and it leaves the row behind as proof the session existed."
          : "You see only your own recordings: the API scopes this list by your user id unless you hold sshSession.manage, so no filter here can widen it."
      }
    >
      <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Server</div>
          <Select value={serverId} onValueChange={setServerId}>
            <SelectTrigger className="h-8 w-full text-xs">
              <SelectValue placeholder="All servers" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All servers</SelectItem>
              {(servers.data?.items ?? []).map((s) => (
                <SelectItem key={s.id} value={String(s.id)}>
                  {s.hostname}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Status</div>
          <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
            <SelectTrigger className="h-8 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUSES.map((s) => (
                <SelectItem key={s} value={s}>
                  {s === "all" ? "All (except deleted)" : s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Rows per page</div>
          <Select value={String(take)} onValueChange={(v) => setTake(Number(v))}>
            <SelectTrigger className="h-8 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[25, 50, 100, 200].map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n} rows
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Auth basis (exact)</div>
          <Input
            value={authBasis}
            onChange={(e) => setAuthBasis(e.target.value)}
            placeholder="e.g. request:12 or grant:4"
            className="h-8 text-xs font-mono"
            maxLength={32}
          />
        </div>
        {canSeeAll && (
          <div className="space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Actor user id (exact)</div>
            <Input
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              placeholder="user id"
              className="h-8 text-xs font-mono"
              maxLength={64}
            />
          </div>
        )}
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Started between</div>
          <div className="flex items-center gap-1.5">
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 text-xs" />
            <span className="text-xs text-muted-foreground">–</span>
            <Input type="date" value={until} onChange={(e) => setUntil(e.target.value)} className="h-8 text-xs" />
          </div>
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Server, status, auth basis and actor are applied by the API; <span className="font-mono">authBasis</span> and{" "}
        <span className="font-mono">userId</span> are exact matches, not searches. Note that{" "}
        <span className="font-mono">toSessionDto</span> relabels a stored{" "}
        <span className="font-mono">role</span> as <span className="font-mono">role:admin</span> on the way out, so filter
        that one with <span className="font-mono">role</span>. The date range is applied here to the rows on this page
        only — <span className="font-mono">GET /api/v1/ssh-sessions</span> exposes no <span className="font-mono">since</span>/
        <span className="font-mono">until</span>, so this narrows what is shown, it does not narrow what was fetched.
        {from || until ? ` ${rows.length} of ${all.length} rows on this page match the dates.` : ""}
      </p>

      <div className="rounded-xl border border-white/10 bg-card/60 overflow-hidden -mx-5 -mb-5 border-0 border-t rounded-none">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/8 bg-white/3">
                {[
                  "Started",
                  "Session",
                  "Host",
                  "Target user",
                  "Acting user",
                  "Auth basis",
                  "Duration",
                  "Commands",
                  "Blocked",
                  "Status",
                  "",
                ].map((h) => (
                  <th
                    key={h}
                    className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider whitespace-nowrap"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {list.isLoading &&
                Array.from({ length: 4 }).map((_, i) => (
                  <tr key={i} className="border-b border-white/5">
                    {Array.from({ length: 11 }).map((__, j) => (
                      <td key={j} className="px-3 py-3">
                        <Skeleton className="h-4 w-full" />
                      </td>
                    ))}
                  </tr>
                ))}

              {!list.isLoading && list.isError && (
                <tr>
                  <td colSpan={11} className="px-3 py-8">
                    <div className="px-3.5 py-2.5 rounded-lg bg-red-500/15 border border-red-500/35 text-xs text-red-900 dark:text-red-200 font-medium flex flex-wrap items-center gap-3">
                      {(list.error as Error).message}
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => list.refetch()}>
                        Try again
                      </Button>
                    </div>
                  </td>
                </tr>
              )}

              {!list.isLoading && !list.isError && rows.length === 0 && (
                <tr>
                  <td colSpan={11} className="px-3 py-12 text-center text-muted-foreground text-sm">
                    {all.length === 0
                      ? canSeeAll
                        ? "No recordings yet. Sessions started from the SSH terminal are recorded when SSH_RECORDING_ENABLED is on."
                        : "You have no recorded sessions yet. Sessions you open from the SSH terminal are recorded here."
                      : `${all.length} row${all.length === 1 ? "" : "s"} fetched, then hidden by the date filter above.`}
                  </td>
                </tr>
              )}

              {rows.map((s) => (
                <tr key={s.id} className="border-b border-white/5 last:border-0 hover:bg-white/4 align-top">
                  <td className="px-3 py-2.5 text-xs whitespace-nowrap" title={s.startedAt}>
                    {formatDateTime(s.startedAt)}
                  </td>
                  <td className="px-3 py-2.5 text-xs">
                    <button type="button" className="font-mono hover:underline text-left" onClick={() => onOpenSession(s.id)}>
                      {s.slug}
                    </button>
                    <div className="text-[10px] text-muted-foreground font-mono">#{s.id}</div>
                  </td>
                  <td className="px-3 py-2.5 text-xs">
                    {s.serverId ? (
                      <Link to="/servers/$serverId" params={{ serverId: String(s.serverId) }} className="hover:underline">
                        {s.hostname ?? `server ${s.serverId}`}
                      </Link>
                    ) : (
                      <span className={cn("font-mono", !s.hostname && "text-muted-foreground font-sans")}>
                        {s.hostname ?? s.targetHost ?? "—"}
                      </span>
                    )}
                    {s.serverId && (s.targetHost || s.serverUsername) && (
                      <div className="text-[10px] text-muted-foreground font-mono">{s.targetHost ?? s.serverUsername}</div>
                    )}
                    {!s.hasRecording && s.status !== "deleted" && (
                      <div className="text-[10px] text-amber-400">no recording file</div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-xs font-mono">{s.targetUser ?? <span className="text-muted-foreground">—</span>}</td>
                  <td className="px-3 py-2.5 text-xs">
                    {s.actorEmail ?? <span className="text-muted-foreground">{s.actorId ?? "deleted user"}</span>}
                    {s.actorRole && <div className="text-[10px] text-muted-foreground">{s.actorRole}</div>}
                  </td>
                  <td className="px-3 py-2.5 text-xs font-mono" title="The approval the connection was authorised by">
                    {s.authBasis ?? <span className="text-muted-foreground">—</span>}
                    {s.accessRequestId && (
                      <div className="text-[10px] text-muted-foreground">access request #{s.accessRequestId}</div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-xs font-mono tabular-nums whitespace-nowrap">
                    {formatDuration(s.durationSec)}
                    {s.status === "recording" && <div className="text-[10px] text-amber-400">still open</div>}
                  </td>
                  <td className="px-3 py-2.5 text-xs font-mono tabular-nums">{s.commandCount}</td>
                  <td className="px-3 py-2.5 text-xs font-mono tabular-nums">
                    <span className={s.blockedCount > 0 ? "text-destructive" : "text-muted-foreground"}>{s.blockedCount}</span>
                  </td>
                  <td className="px-3 py-2.5">
                    <SessionStatusBadge status={s.status} />
                    {s.endReason && (
                      <div className="text-[10px] text-muted-foreground mt-1 max-w-40" title={s.endReason}>
                        {s.endReason}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center justify-end gap-1.5">
                      {/* getSessionDetail returns nothing for a purged row, so there is
                          no detail to open: this row IS everything that survived. */}
                      {s.status === "deleted" ? (
                        <span
                          className="text-[11px] text-muted-foreground"
                          title="GET /api/v1/ssh-sessions/:id returns not-found for a purged row, so there is no transcript left to open — who, when and how many commands are all this row keeps."
                        >
                          recording purged
                        </span>
                      ) : (
                        <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={() => onOpenSession(s.id)}>
                          Open
                        </Button>
                      )}
                      {canDownload && s.hasRecording && (
                        <Button asChild size="sm" variant="outline" className="h-6 px-2 text-[11px] gap-1" title="Download the .cast file">
                          <a href={castUrl(s.id)} download>
                            <Download className="h-3 w-3" /> .cast
                          </a>
                        </Button>
                      )}
                      {canManage && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px] gap-1 text-destructive hover:text-destructive"
                          title={
                            s.status === "recording"
                              ? "Still running — close it first"
                              : s.status === "deleted"
                                ? "Already purged — there is no file left to delete"
                                : "Delete this recording"
                          }
                          disabled={s.status === "recording" || s.status === "deleted"}
                          onClick={() => onRequestPurge(s)}
                        >
                          <Trash2 className="h-3 w-3" /> Purge
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-t border-white/10">
          <div className="text-[11px] text-muted-foreground">
            {list.data?.nextCursor ? "Older rows are available." : rows.length ? "End of this page." : ""}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {cursor && (
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setCursor(undefined)}>
                Newest page
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={!list.data?.nextCursor}
              onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
            >
              Older
            </Button>
          </div>
        </div>
      </div>
    </Panel>
  );
}

/**
 * Retention, said plainly.
 *
 * `sshSession.purge` is the permission whose name suggests a "run retention now"
 * button, and there is no such endpoint: retention is an hourly job inside the API
 * (`startRecordingRetention` → `pruneRecordings` in
 * apps/api/src/services/ssh-session.service.ts) and `POST /api/v1/ssh-sessions/purge`
 * does not exist. So this card reports the configured window and states what is
 * missing rather than offering a button that would have to lie about what it did.
 *
 * `retentionDays` is only ever published on a list response, so this reads it from
 * the default list query — the same key the table starts on, hence no extra request.
 */
function RetentionPurgeCard({ canPurge, enabled }: { canPurge: boolean; enabled: boolean }) {
  // Same key/params the table starts on, so the common case is one request, not two.
  const list = useQuery({
    queryKey: sshSessionKeys.list({ take: 25 }),
    queryFn: () => fetchSessions({ take: 25 }),
    enabled,
  });
  const retentionDays = list.data?.retentionDays;

  return (
    <Panel
      title="Retention"
      icon={<Archive className="h-4 w-4 text-primary" />}
      subtitle={
        canPurge
          ? "You hold sshSession.purge: in the API that widens every list on this page to all rows (see scopeOf), but no endpoint is wired to it."
          : undefined
      }
    >
      <ul className="space-y-1.5 text-xs text-muted-foreground list-disc pl-4">
        <li>
          {retentionDays !== undefined ? (
            <>
              Recordings older than <span className="font-mono">{retentionDays}</span> days (or past the total byte cap)
              are deleted by an hourly sweep that runs inside the API.{" "}
            </>
          ) : (
            "The API reports the retention window with each list request; it has not answered yet. "
          )}
          Only <span className="font-mono">closed</span> sessions are eligible, and the row survives as{" "}
          <span className="font-mono">deleted</span> with who/when/commands intact.
        </li>
        <li>
          The one deletion this page performs is a single recording, by{" "}
          <span className="font-mono">DELETE /api/v1/ssh-sessions/:id</span>, and it needs{" "}
          <span className="font-mono">sshSession.manage</span>. A session that is still recording cannot be deleted.
        </li>
        <li>
          There is no endpoint to run the retention sweep on demand, so no such button is offered here.
        </li>
      </ul>
    </Panel>
  );
}

// ── Detail dialog ───────────────────────────────────────────────────────────

function SessionDetailDialog({
  sessionId,
  canDownload,
  canManage,
  onClose,
  onRequestPurge,
}: {
  sessionId: number | null;
  canDownload: boolean;
  canManage: boolean;
  onClose: () => void;
  onRequestPurge: (s: SessionDetail) => void;
}) {
  const detail = useQuery({
    queryKey: sshSessionKeys.detail(sessionId ?? 0),
    queryFn: () => fetchSessionDetail(sessionId as number),
    enabled: sessionId !== null,
  });

  const s = detail.data;

  return (
    <Dialog
      open={sessionId !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{s?.slug ?? `session ${sessionId}`}</span>
            {s && <SessionStatusBadge status={s.status} />}
            {s && <Badge variant="outline" className="text-[10px] font-mono">{s.authBasis}</Badge>}
          </DialogTitle>
          <DialogDescription>
            {s
              ? `Session #${s.id} · ${s.actorEmail ?? "unknown actor"} → ${s.targetUser ?? "?"}@${s.hostname ?? s.targetHost ?? "unknown host"}`
              : "Loading what this session recorded."}
          </DialogDescription>
        </DialogHeader>

        {detail.isLoading && <Skeleton className="h-40 w-full" />}
        {detail.isError && (
          <div className="px-3.5 py-2.5 rounded-lg bg-red-500/15 border border-red-500/35 text-xs text-red-900 dark:text-red-200 font-medium">
            {(detail.error as Error).message}
          </div>
        )}

        {s && (
          <Tabs key={s.id} defaultValue="overview">
            <TabsList className="flex-wrap h-auto">
              <TabsTrigger value="overview">Metadata</TabsTrigger>
              <TabsTrigger value="commands">
                Commands ({s.commands.length})
                {s.blockedCount > 0 && <span className="ml-1 text-destructive">{s.blockedCount} blocked</span>}
              </TabsTrigger>
              <TabsTrigger value="transcript">Transcript</TabsTrigger>
              <TabsTrigger value="replay" disabled={!canDownload}>
                Replay
              </TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Started" mono>
                  {formatDateTime(s.startedAt)}
                </Field>
                <Field label="Ended" mono>
                  {formatDateTime(s.endedAt)}
                </Field>
                <Field label="Duration" mono>
                  {formatDuration(s.durationSec)}
                </Field>
                <Field label="Host">{s.hostname ?? <span className="text-muted-foreground">not recorded</span>}</Field>
                <Field label="Target host" mono>
                  {s.targetHost ?? <span className="text-muted-foreground">—</span>}
                </Field>
                <Field label="Target user" mono>
                  {s.targetUser ?? <span className="text-muted-foreground">—</span>}
                </Field>
                <Field label="Acting user">
                  {s.actorEmail ?? <span className="text-muted-foreground">{s.actorId ?? "deleted user"}</span>}
                  {s.actorRole ? <span className="text-muted-foreground"> · {s.actorRole}</span> : null}
                </Field>
                <Field label="Server username" mono>
                  {s.serverUsername ?? <span className="text-muted-foreground">—</span>}
                </Field>
                <Field label="Client IP" mono>
                  {s.ip ?? <span className="text-muted-foreground">—</span>}
                </Field>
                <Field label="Auth basis" mono>
                  {s.authBasis}
                  {s.accessRequestId ? <span className="text-muted-foreground"> · access request #{s.accessRequestId}</span> : null}
                </Field>
                <Field label="End reason" mono>
                  {s.endReason ?? <span className="text-muted-foreground">none recorded</span>}
                </Field>
                <Field label="Terminal size" mono>
                  {s.width}×{s.height}
                </Field>
                <Field label="Commands captured" mono>
                  {s.commandCount}
                </Field>
                <Field label="Commands blocked" mono>
                  {s.blockedCount}
                </Field>
                <Field label="Input / output" mono>
                  {formatBytes(s.inputBytes)} in · {formatBytes(s.outputBytes)} out
                </Field>
                <Field label="Recording file" mono>
                  {s.hasRecording ? formatBytes(s.sizeBytes) : <span className="text-destructive">no file</span>}
                </Field>
                <Field label="Output events in file" mono>
                  {s.events}
                </Field>
              </div>

              {s.serverId && (
                <div className="text-xs">
                  <Link to="/servers/$serverId" params={{ serverId: String(s.serverId) }} className="hover:underline">
                    Open this server
                  </Link>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <CopyButton text={s.slug} label="Copy recording slug" />
                <CopyButton text={s.commands.map((c) => c.line).join("\n")} label="Copy captured commands" />
              </div>

              {captureCaveats(s).length > 0 && (
                <ul className="space-y-1.5">
                  {captureCaveats(s).map((c, i) => (
                    <li key={i} className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
                      <span>{c}</span>
                    </li>
                  ))}
                </ul>
              )}

              {unfilteredCommandCount(s) > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                  <ShieldOff className="h-3.5 w-3.5 shrink-0 mt-px" />
                  <span>
                    <span className="font-semibold">{unfilteredCommandCount(s)} captured line(s) the filter never read.</span>{" "}
                    They are marked on the Commands tab. A deny-list cannot see text inside a full-screen program or a
                    session recorded with filtering off.
                  </span>
                </div>
              )}
            </TabsContent>

            <TabsContent value="commands">
              {s.commands.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No command lines were captured for this session. That is not the same as “no commands were run”:
                  capture depends on a parsable shell prompt, so a session in a full-screen program can legitimately
                  have none.
                </p>
              ) : (
                <ul className="divide-y divide-white/5 rounded-lg border border-white/10 overflow-hidden">
                  {s.commands.map((c, i) => {
                    const verdict = describeRuleAction(c.action, c.ruleAction);
                    return (
                      <li key={`${c.offsetSec}-${i}`} className="px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[10px] text-muted-foreground tabular-nums w-16 shrink-0">
                            {formatSec(c.offsetSec)}
                          </span>
                          <span className={cn("text-[11px] font-semibold", verdictClass(verdict.tone))}>{verdict.label}</span>
                          {c.ruleAction && (
                            <Badge variant={verdict.tone === "ok" ? "outline" : "warning"} className="text-[10px] font-mono">
                              {c.ruleAction}
                            </Badge>
                          )}
                          {c.matchedRuleIds.length > 0 && (
                            <span className="text-[10px] font-mono text-muted-foreground" title="Rules that matched this line">
                              rules: {c.matchedRuleIds.join(", ")}
                            </span>
                          )}
                        </div>
                        <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[11px] text-foreground pl-16">
                          {c.line}
                        </pre>
                        <p className="mt-0.5 pl-16 text-[10px] text-muted-foreground">{verdict.detail}</p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </TabsContent>

            <TabsContent value="transcript" className="space-y-2">
              {s.transcript ? (
                <>
                  <p className="text-[11px] text-muted-foreground">
                    Rendered from the recording's output events ({s.events} events).
                    {s.transcriptTruncated && " It is truncated — the full bytes are in the .cast file."}
                  </p>
                  <pre className="max-h-[420px] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] leading-[1.35] whitespace-pre-wrap break-all text-zinc-200">
                    {s.transcript}
                  </pre>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No text could be rendered. {s.hasRecording ? "The recording exists but produced no readable output events." : "There is no recording file for this row."}
                </p>
              )}
            </TabsContent>

            <TabsContent value="replay" className="space-y-2">
              {!canDownload ? (
                <p className="text-xs text-muted-foreground">
                  Replay reads the raw <span className="font-mono">.cast</span> file, which the API serves only under{" "}
                  <span className="font-mono">sshSession.download</span>. The Metadata, Commands and Transcript tabs use{" "}
                  <span className="font-mono">sshSession.read</span>, which you do have.
                </p>
              ) : !s.hasRecording ? (
                <p className="text-xs text-muted-foreground">
                  There is no recording file for this session, so there is nothing to replay. The command list and
                  transcript remain.
                </p>
              ) : (
                <CastPlayer sessionId={s.id} />
              )}
            </TabsContent>
          </Tabs>
        )}

        {s && (
          <DialogFooter className="gap-2 sm:justify-between">
            <div className="text-[11px] text-muted-foreground">
              Every view of this recording is audited server-side (<span className="font-mono">ssh_session.read</span> /{" "}
              <span className="font-mono">download</span>).
            </div>
            <div className="flex items-center gap-2">
              {canDownload && s.hasRecording && (
                <Button asChild variant="outline" size="sm" className="gap-1.5">
                  <a href={castUrl(s.id)} download>
                    <Download className="h-3.5 w-3.5" /> Download .cast
                  </a>
                </Button>
              )}
              {canManage && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5 text-destructive hover:text-destructive"
                  disabled={s.status === "recording"}
                  title={s.status === "recording" ? "Still running — close it first" : undefined}
                  onClick={() => onRequestPurge(s)}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete recording
                </Button>
              )}
            </div>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Filter policy note ──────────────────────────────────────────────────────

/**
 * Shows the filter's own disclaimer, verbatim from `GET /api/v1/ssh-command-filter`
 * (`disclaimer`, which is the API's `FILTER_DISCLAIMER`), rather than a
 * shorter/stronger sentence written here.
 */
function CommandFilterNote({ enabled }: { enabled: boolean }) {
  const rules = useQuery({
    queryKey: commandFilterKeys.rules,
    queryFn: fetchFilterRules,
    enabled,
    staleTime: 300_000,
  });

  if (!enabled) return null;

  return (
    <Panel
      title="What the command filter did and did not do"
      icon={<ClipboardList className="h-4 w-4 text-primary" />}
      subtitle="The wording below is the API's own, returned by GET /api/v1/ssh-command-filter — it is deliberately not rewritten here."
    >
      {rules.isLoading && <Skeleton className="h-10 w-full" />}
      {rules.isError && (
        <div className="px-3.5 py-2.5 rounded-lg bg-red-500/15 border border-red-500/35 text-xs text-red-900 dark:text-red-200 font-medium">
          {(rules.error as Error).message}
        </div>
      )}
      {rules.data && (
        <>
          <p className="text-xs text-muted-foreground italic">&ldquo;{rules.data.disclaimer}&rdquo;</p>
          <div className="flex flex-wrap gap-2 text-[11px]">
            <Badge variant="destructive" className="text-[10px]">
              {rules.data.denyCount} deny rules
            </Badge>
            <Badge variant="warning" className="text-[10px]">
              {rules.data.bypassCount} bypass rules
            </Badge>
            <Badge variant={rules.data.enabledByEnv ? "success" : "secondary"} className="text-[10px]">
              {rules.data.enabledByEnv ? "filtering enabled" : "filtering disabled by env"}
            </Badge>
          </div>
          <p className="text-[11px] text-muted-foreground">{rules.data.bypassHint}</p>
          <p className="text-[11px] text-muted-foreground">
            A row on this page whose command carries <span className="font-mono">ruleAction</span> of{" "}
            <span className="font-mono">alternate-screen</span>, <span className="font-mono">filter-disabled</span> or{" "}
            <span className="font-mono">history-recall</span> is a line the filter did not read. The blocked count on a
            row is the number of refusals, not a measure of how much was checked.
          </p>
        </>
      )}
    </Panel>
  );
}
