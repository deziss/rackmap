import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  WEBHOOK_MATCH_FIELDS,
  PAYLOAD_PATH_PATTERN,
  webhookSourceWiringIssues,
  type WebhookMatchField,
  type WebhookSourceDto,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { AlertCircle, Loader2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { fetchRunbooks, fetchTagsList, runbookKeys, setRunbookWebhookDispatchable } from "@/lib/runbooks-api";
import { fetchMe, systemKeys } from "@/lib/queries";
import { createSource, updateSource, webhookKeys } from "@/lib/webhooks-api";

/**
 * Create or edit an inbound webhook source (T2-6).
 *
 * The whole point of this form is that an inbound payload can never choose what
 * it does. The admin picks, here, the ONLY things a payload may influence:
 * which payload path is read to match a server, what text gets appended to that
 * server's remark, which tags are added, and (optionally) which runbook runs and
 * which payload paths feed its parameters. A payload supplies VALUES for paths
 * named here and nothing else - it cannot name a runbook, a server, or an action.
 *
 * So that wiring cannot be quietly widened by whoever holds the ingest token,
 * the runbook half is deliberately conservative:
 *  - the runbook must separately be marked webhook-dispatchable by an admin, on
 *    the runbook itself; this form only reports the current truth,
 *  - enabling a runbook here grants nothing new - the runbook's own approval
 *    rules still apply, and a webhook run has no requester who could approve it.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source?: WebhookSourceDto | null;
  /** Called with (token, signingSecret) after create, the only time both exist readably. */
  onCreated?: (token: string, signingSecret: string | null, source: WebhookSourceDto) => void;
}

const NONE = "__none__";

const MATCH_HINT: Record<WebhookMatchField, string> = {
  none: "Do not match any server. The payload is only recorded.",
  hostname: "Match the server whose hostname equals the value at the path below.",
  ip: "Match the server whose IP equals the value at the path below.",
  domain: "Match the server whose domain equals the value at the path below.",
};

export function SourceFormDialog({ open, onOpenChange, source: existing, onCreated }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [requireSignature, setRequireSignature] = useState(false);
  const [secret, setSecret] = useState("");
  const [dropSecret, setDropSecret] = useState(false);
  const [matchField, setMatchField] = useState<WebhookMatchField>("none");
  const [matchPath, setMatchPath] = useState("");
  const [noteTemplate, setNoteTemplate] = useState("");
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [dedupePath, setDedupePath] = useState("");
  const [maxBodyBytes, setMaxBodyBytes] = useState("");
  const [runbookId, setRunbookId] = useState<string>(NONE);
  const [runbookParams, setRunbookParams] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? "");
    setDescription(existing?.description ?? "");
    setEnabled(existing?.enabled ?? true);
    setRequireSignature(existing?.requireSignature ?? false);
    setSecret("");
    setDropSecret(false);
    setMatchField(existing?.matchField ?? "none");
    setMatchPath(existing?.matchPath ?? "");
    setNoteTemplate(existing?.noteTemplate ?? "");
    setTagIds(existing?.tagIds ?? []);
    setDedupePath(existing?.dedupePath ?? "");
    setMaxBodyBytes(existing?.maxBodyBytes == null ? "" : String(existing.maxBodyBytes));
    setRunbookId(existing?.runbookId == null ? NONE : String(existing.runbookId));
    setRunbookParams(existing?.runbookParams ?? {});
  }, [open, existing]);

  const tagsQ = useQuery({ queryKey: ["tags", "webhook-source"], queryFn: fetchTagsList, enabled: open });
  const runbooksQ = useQuery({ queryKey: runbookKeys.list, queryFn: fetchRunbooks, enabled: open, staleTime: 30_000 });

  // Flipping the runbook's own webhook-dispatchable mark is a separate, higher
  // decision than wiring a source: it is guarded by `runbook:update`, not
  // `webhook:manage`, and audited as a security event. It is offered here because
  // this is where an admin discovers it is missing, and only when the caller has
  // that permission.
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const canMarkDispatchable = !!((me?.can ?? {}) as Record<string, boolean>)["runbook.update"];

  const toggleDispatchable = useMutation({
    mutationFn: (p: { id: number; enabled: boolean }) => setRunbookWebhookDispatchable(p.id, p.enabled),
    onSuccess: () => {
      toast.success("Runbook updated");
      qc.invalidateQueries({ queryKey: runbookKeys.list });
      qc.invalidateQueries({ queryKey: webhookKeys.sources() });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const selectedRunbook = useMemo(
    () => (runbooksQ.data?.items ?? []).find((r) => r.id === Number(runbookId)) ?? null,
    [runbooksQ.data, runbookId],
  );

  const errors = (() => {
    const out: string[] = [];
    if (!name.trim()) out.push("A name is required");
    if (secret && secret.trim().length < 16) out.push("An HMAC secret must be at least 16 characters, or blank");
    if (secret && dropSecret) out.push("Enter a new secret or remove the existing one, not both");
    if (matchPath && !PAYLOAD_PATH_PATTERN.test(matchPath.trim())) out.push("Match path must be a dotted path like labels.instance");
    if (dedupePath && !PAYLOAD_PATH_PATTERN.test(dedupePath.trim())) out.push("Dedupe path must be a dotted path");
    if (maxBodyBytes && (+maxBodyBytes < 0 || +maxBodyBytes > 262_144)) out.push("Max body bytes is between 0 and 262144 (0 = no per-source cap)");
    if (selectedRunbook) {
      for (const p of selectedRunbook.parameters) {
        const v = (runbookParams[p.name] ?? "").trim();
        if (!v && p.required) out.push(`Runbook parameter ${p.name} is required, so it needs a payload path`);
        if (v && !PAYLOAD_PATH_PATTERN.test(v)) out.push(`Parameter ${p.name} needs a dotted payload path, not "${v}"`);
      }
    }
    out.push(...webhookSourceWiringIssues({ matchField, matchPath: matchPath.trim() || null, noteTemplate: noteTemplate.trim() || null, tagIds }));
    return out;
  })();

  const mutation = useMutation({
    mutationFn: async () => {
      const wired = {
        name: name.trim(),
        // Create's input has no nullable description; edit's does. One shape for
        // both, so blank clears on edit and is simply absent on create.
        description: description.trim() || null,
        enabled,
        requireSignature,
        matchField,
        matchPath: matchPath.trim() || null,
        noteTemplate: noteTemplate.trim() || null,
        tagIds,
        dedupePath: dedupePath.trim() || null,
        maxBodyBytes: maxBodyBytes === "" ? null : +maxBodyBytes,
        runbookId: runbookId === NONE ? null : Number(runbookId),
        runbookParams:
          runbookId === NONE
            ? {}
            : Object.fromEntries(Object.entries(runbookParams).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v.length > 0)),
      };
      if (isEdit) {
        // Omitted = keep the stored signing secret; explicit null removes it.
        const secretPatch = secret.trim() ? { secret: secret.trim() } : dropSecret ? { secret: null } : {};
        const res = await updateSource(existing!.id, { ...wired, ...secretPatch });
        toast.success("Source saved");
        return res;
      }
      const { description: desc, ...rest } = wired;
      const res = await createSource({
        ...rest,
        ...(desc ? { description: desc } : {}),
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      });
      toast.success("Source created");
      onCreated?.(res.token ?? "", res.signingSecret ?? null, res);
      return res;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: webhookKeys.all }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? `Edit source - ${existing?.name}` : "New inbound source"}</DialogTitle>
          <DialogDescription>
            An anonymous caller POSTs a JSON payload to this source's URL. You decide here what a matching payload is allowed to do;
            the payload itself cannot choose.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="whs-name">Name</Label>
              <Input id="whs-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Uptime Robot, Grafana, partner ops" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="whs-body">Max body bytes (optional)</Label>
              <Input id="whs-body" type="number" min={0} max={262144} value={maxBodyBytes} onChange={(e) => setMaxBodyBytes(e.target.value)} placeholder="server default" />
              <p className="text-[11px] text-muted-foreground">May only lower the server-wide cap.</p>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="whs-desc">Description</Label>
            <Textarea id="whs-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Who calls this, and what the payload means" />
          </div>

          <div className="space-y-2 rounded-lg border border-white/10 p-3">
            <div className="font-medium text-sm">Credentials</div>
            {!isEdit && (
              <p className="text-[11px] text-muted-foreground">
                The ingest URL is created with the source and shown once. The token in it is a bearer secret: anyone holding it can
                post as this source.
              </p>
            )}
            {isEdit && existing && (
              <p className="text-[11px] text-muted-foreground">
                Token prefix <code>{existing.tokenPrefix ?? "none"}</code>. Use Rotate for a leaked token; Reveal to see the current one.
                {existing.hasSecret ? " A signing secret is stored; it cannot be read back." : " No signing secret is stored."}
              </p>
            )}
            <div className="space-y-1">
              <Label htmlFor="whs-secret">HMAC signing secret (optional)</Label>
              <Input
                id="whs-secret"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={isEdit && existing?.hasSecret ? "blank keeps the existing secret" : "at least 16 characters"}
              />
              <p className="text-[11px] text-muted-foreground">
                When set, the sender must send <code>X-RackMap-Signature: sha256=HMAC(secret, timestamp + "." + body)</code> plus{" "}
                <code>X-RackMap-Timestamp</code>. A valid signature proves the sender knows this secret - it does not identify them.
              </p>
            </div>
            {isEdit && existing?.hasSecret && (
              <label className="flex items-center gap-2 text-xs">
                <Checkbox checked={dropSecret} onCheckedChange={(v) => setDropSecret(v === true)} />
                Remove the stored signing secret
              </label>
            )}
            <label className="flex items-center justify-between gap-3">
              <span className="text-sm">Require a valid signature</span>
              <Switch checked={requireSignature} onCheckedChange={setRequireSignature} />
            </label>
            {!requireSignature && (
              <p className="text-[11px] text-amber-400">
                Off, this source accepts any unsigned POST that carries the ingest token. Turn it on unless the sender genuinely cannot sign.
              </p>
            )}
          </div>

          <div className="space-y-3 rounded-lg border border-white/10 p-3">
            <div className="font-medium text-sm">Matching a server</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Match by</Label>
                <Select value={matchField} onValueChange={(v) => setMatchField(v as WebhookMatchField)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {WEBHOOK_MATCH_FIELDS.map((f) => (
                      <SelectItem key={f} value={f}>
                        {f}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">{MATCH_HINT[matchField]}</p>
              </div>
              {matchField !== "none" && (
                <div className="space-y-1">
                  <Label htmlFor="whs-matchpath">Payload path</Label>
                  <Input id="whs-matchpath" value={matchPath} onChange={(e) => setMatchPath(e.target.value)} placeholder="labels.instance" />
                </div>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="whs-note">Append to the matched server's remark (optional)</Label>
              <Textarea
                id="whs-note"
                rows={2}
                value={noteTemplate}
                onChange={(e) => setNoteTemplate(e.target.value)}
                placeholder="Reported down by partner monitor; ticket {{labels.alertname}}"
              />
              <p className="text-[11px] text-muted-foreground">
                Always appended to the existing remark, never written over it, and cleaned of control characters.{" "}
                <code>{"{{dotted.path}}"}</code> pulls a value from the payload.
              </p>
            </div>
            <div className="space-y-1">
              <Label>Tags to add on a match</Label>
              <div className="flex flex-wrap gap-2">
                {(tagsQ.data ?? []).map((t) => (
                  <label key={t.id} className="flex items-center gap-1.5 text-xs rounded border border-white/10 px-2 py-1 cursor-pointer">
                    <Checkbox checked={tagIds.includes(t.id)} onCheckedChange={(v) => setTagIds((ids) => (v === true ? [...ids, t.id] : ids.filter((x) => x !== t.id)))} />
                    {t.name}
                  </label>
                ))}
                {tagsQ.data?.length === 0 && <span className="text-[11px] text-muted-foreground">No tags defined.</span>}
              </div>
            </div>
          </div>

          <div className="space-y-3 rounded-lg border border-white/10 p-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="font-medium text-sm">Dispatch a runbook</div>
                <p className="text-[11px] text-muted-foreground">The runbook must be marked webhook-dispatchable on the runbook itself.</p>
              </div>
              <Select value={runbookId} onValueChange={setRunbookId}>
                <SelectTrigger className="w-56">
                  <SelectValue placeholder="None" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>None</SelectItem>
                  {(runbooksQ.data?.items ?? []).map((r) => (
                    <SelectItem key={r.id} value={String(r.id)}>
                      {r.name}
                      {r.webhookDispatchable ? "" : " (not dispatchable)"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {selectedRunbook && !selectedRunbook.webhookDispatchable && (
              <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/15 p-3 text-xs text-amber-400">
                <div className="flex items-start gap-2">
                  <ShieldAlert className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  <span>
                    <b>{selectedRunbook.name}</b> is not marked webhook-dispatchable, so every POST here will be refused with{" "}
                    <code>runbook_blocked</code>. Saving anyway is allowed and safe: the mark is re-read on every request, so
                    revoking it is an immediate kill switch.
                  </span>
                </div>
                {canMarkDispatchable ? (
                  <div className="flex items-center justify-between gap-3 pl-5">
                    <span>Mark {selectedRunbook.name} webhook-dispatchable now</span>
                    <Switch
                      checked={false}
                      disabled={toggleDispatchable.isPending}
                      onCheckedChange={(v) => toggleDispatchable.mutate({ id: selectedRunbook.id, enabled: v === true })}
                      aria-label="Mark webhook-dispatchable"
                    />
                  </div>
                ) : (
                  <p className="pl-5 text-[11px]">An admin with runbook-edit permission must enable that on the runbook first.</p>
                )}
              </div>
            )}
            {selectedRunbook?.webhookDispatchable && canMarkDispatchable && (
              <div className="flex items-center justify-between gap-3 rounded-md border border-white/10 p-2.5 text-xs">
                <span className="text-muted-foreground">
                  {selectedRunbook.name} is marked webhook-dispatchable. Turning this off refuses every POST here from the next
                  request onward.
                </span>
                <Switch
                  checked
                  disabled={toggleDispatchable.isPending}
                  onCheckedChange={() => toggleDispatchable.mutate({ id: selectedRunbook.id, enabled: false })}
                  aria-label="Revoke webhook-dispatchable"
                />
              </div>
            )}
            {selectedRunbook?.webhookDispatchable && (
              <p className="text-[11px] text-muted-foreground">
                {selectedRunbook.requireApproval || selectedRunbook.runAs === "root"
                  ? "Runs dispatched from this source will land in the approval queue, as they would for any unattended trigger."
                  : "Runs dispatched from this source will queue immediately. Its own approval rules still apply - this form cannot waive them."}
              </p>
            )}

            {selectedRunbook && selectedRunbook.parameters.length > 0 && (
              <div className="space-y-2">
                <Label>Runbook parameters</Label>
                {selectedRunbook.parameters.map((p) => (
                  <div key={p.name} className="grid grid-cols-1 sm:grid-cols-[1fr_1.2fr] gap-2 items-center">
                    <div className="text-xs">
                      <code>{p.name}</code>
                      {p.required && <span className="text-destructive"> *</span>}
                      <span className="text-muted-foreground"> ({p.type})</span>
                    </div>
                    <Input
                      value={runbookParams[p.name] ?? ""}
                      onChange={(e) => setRunbookParams((m) => ({ ...m, [p.name]: e.target.value }))}
                      placeholder="dotted payload path, e.g. server.hostname"
                      aria-label={`Path for ${p.name}`}
                    />
                  </div>
                ))}
                <p className="text-[11px] text-muted-foreground">
                  Each parameter reads one path you name here. A payload cannot add a parameter you did not list, and a value that fails
                  the runbook's own validation blocks the dispatch instead of running.
                </p>
              </div>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor="whs-dedupe">Dedupe path (optional)</Label>
            <Input id="whs-dedupe" value={dedupePath} onChange={(e) => setDedupePath(e.target.value)} placeholder="Commonly: id or fingerprint" />
            <p className="text-[11px] text-muted-foreground">
              Within a source, a second POST with the same value here is recorded as a duplicate and its actions are not re-run. Without
              one, the <code>X-RackMap-Event-Id</code> header is used when the sender sets it.
            </p>
          </div>

          <div className="flex items-center justify-between rounded-lg border border-white/10 p-3">
            <div className="text-sm">Enabled</div>
            <Switch checked={enabled} onCheckedChange={setEnabled} />
          </div>

          {errors.length > 0 && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
              {errors.map((e) => (
                <p key={e} className="flex items-start gap-2">
                  <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  {e}
                </p>
              ))}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Badge variant="outline" className="mr-auto text-[10px]">
            Inbound POSTs are recorded either way; maintenance windows do not suppress them
          </Badge>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={errors.length > 0 || mutation.isPending}>
            {mutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
            {isEdit ? "Save" : "Create source"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
