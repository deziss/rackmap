import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ALERT_EVENT_TYPES,
  EscalationPolicyCreateInput,
  type EscalationPolicyCreateInput as CreateInput,
  type EscalationPolicyDto,
  type EscalationPolicyUpdateInput as UpdateInput,
  type EscalationStepInput,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertCircle, ArrowDown, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { fetchAlertChannels } from "@/lib/alerts-api";
import { createEscalationPolicy, escalationKeys, updateEscalationPolicy } from "@/lib/escalation-api";

/**
 * Create or edit an escalation chain: person → person → channel.
 *
 * Steps are ordered and each carries its own delay. With `afterMinutes` left at
 * 0 the gap defaults to the policy's step timeout, so a chain can be written
 * without doing arithmetic — the API resolves the timeline either way and this
 * form previews the same resolution the engine uses.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy?: EscalationPolicyDto | null;
  onSaved?: (p: EscalationPolicyDto) => void;
}

type DraftStep = { targetKind: "user" | "channel"; userId: string; channelId: string; afterMinutes: string };

const emptyStep = (): DraftStep => ({ targetKind: "user", userId: "", channelId: "", afterMinutes: "0" });

export function EscalationPolicyFormDialog({ open, onOpenChange, policy: existing, onSaved }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [initialDelayMinutes, setInitialDelayMinutes] = useState("5");
  const [stepTimeoutMinutes, setStepTimeoutMinutes] = useState("15");
  const [maxCycles, setMaxCycles] = useState("1");
  const [respectMaintenance, setRespectMaintenance] = useState(true);
  const [eventTypes, setEventTypes] = useState<string[]>(["server_down", "service_down", "heartbeat_fail"]);
  const [steps, setSteps] = useState<DraftStep[]>([emptyStep()]);

  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? "");
    setDescription(existing?.description ?? "");
    setEnabled(existing?.enabled ?? true);
    setInitialDelayMinutes(String(existing?.initialDelayMinutes ?? 5));
    setStepTimeoutMinutes(String(existing?.stepTimeoutMinutes ?? 15));
    setMaxCycles(String(existing?.maxCycles ?? 1));
    setRespectMaintenance(existing?.respectMaintenance ?? true);
    setEventTypes(existing?.eventTypes ?? ["server_down", "service_down", "heartbeat_fail"]);
    setSteps(
      existing?.steps.length
        ? existing.steps.map((s) => ({
            targetKind: s.targetKind,
            userId: s.userId ?? "",
            channelId: s.channelId ? String(s.channelId) : "",
            afterMinutes: String(s.afterMinutes),
          }))
        : [emptyStep()],
    );
  }, [open, existing]);

  // Only admins can create or edit a policy, and only admins may list users —
  // so this query is always permitted where the dialog itself is reachable.
  const users = useQuery({
    queryKey: ["users", "escalation-picker"],
    queryFn: async () => {
      const res = await authClient.admin.listUsers({ query: { limit: 100 } });
      return (res.data?.users ?? []) as { id: string; name: string; email: string }[];
    },
    enabled: open,
    staleTime: 60_000,
  });

  const channels = useQuery({
    queryKey: ["alert-channels", "escalation-picker"],
    queryFn: () => fetchAlertChannels(),
    enabled: open,
    staleTime: 60_000,
  });

  const parsedSteps: EscalationStepInput[] = steps.map((s) =>
    s.targetKind === "user"
      ? { targetKind: "user", userId: s.userId, afterMinutes: Math.round(Number(s.afterMinutes) || 0) }
      : { targetKind: "channel", channelId: Number(s.channelId), afterMinutes: Math.round(Number(s.afterMinutes) || 0) },
  );

  const payload = {
    name: name.trim(),
    description: description.trim() || null,
    enabled,
    initialDelayMinutes: Math.round(Number(initialDelayMinutes) || 0),
    stepTimeoutMinutes: Math.round(Number(stepTimeoutMinutes) || 15),
    maxCycles: Math.round(Number(maxCycles) || 0),
    respectMaintenance,
    eventTypes,
    steps: parsedSteps,
  };

  const errors = (() => {
    const out: string[] = [];
    if (steps.some((s) => (s.targetKind === "user" ? !s.userId : !s.channelId))) out.push("Every step needs a person or a channel");
    if (eventTypes.length === 0) out.push("Choose at least one event that should trigger this chain");
    if (out.length === 0) {
      const parsed = EscalationPolicyCreateInput.safeParse(payload);
      if (!parsed.success) out.push(parsed.error.issues[0]?.message ?? "Invalid input");
    }
    return out;
  })();

  const mutation = useMutation({
    mutationFn: async () => {
      const input = EscalationPolicyCreateInput.parse(payload) as CreateInput;
      return isEdit && existing
        ? updateEscalationPolicy(existing.id, input as unknown as UpdateInput)
        : createEscalationPolicy(input);
    },
    onSuccess: (p) => {
      toast.success(isEdit ? "Escalation policy updated" : "Escalation policy created");
      qc.invalidateQueries({ queryKey: escalationKeys.all });
      onSaved?.(p);
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const label = (s: DraftStep) => {
    if (s.targetKind === "user") {
      const u = users.data?.find((x) => x.id === s.userId);
      return u ? `${u.name || u.email}` : "Choose a person";
    }
    const c = channels.data?.items.find((x) => String(x.id) === s.channelId);
    return c ? c.name : "Choose a channel";
  };

  const stepTimeout = Math.round(Number(stepTimeoutMinutes) || 15);
  const initial = Math.round(Number(initialDelayMinutes) || 0);
  const preview = useMemo(() => {
    // Mirrors the API's rule: an explicit delay wins, otherwise each step lands
    // one step-timeout after the previous one.
    let cursor = initial;
    return parsedSteps.map((s, i) => {
      if (i > 0) {
        const explicit = s.afterMinutes ?? 0;
        cursor = explicit > 0 ? Math.max(cursor, initial + explicit) : cursor + stepTimeout;
      } else {
        cursor = initial + (s.afterMinutes ?? 0);
      }
      return { i, at: cursor, kind: s.targetKind, text: label(steps[i]) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedSteps, initial, stepTimeout, users.data, channels.data, steps]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit escalation policy" : "New escalation policy"}</DialogTitle>
          <DialogDescription>
            An unanswered alert walks down the list — one person, then the next, then a channel. Anyone acknowledging the
            incident stops it.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Name</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Core infrastructure" />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Step timeout (minutes)</Label>
              <Input type="number" min={1} value={stepTimeoutMinutes} onChange={(e) => setStepTimeoutMinutes(e.target.value)} />
              <p className="text-[11px] text-muted-foreground">How long each step waits before the next one fires.</p>
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Description</Label>
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Trigger on</Label>
            <div className="flex flex-wrap gap-2">
              {(ALERT_EVENT_TYPES as readonly string[]).map((t) => (
                <label key={t} className="flex items-center gap-1.5 text-xs rounded-md border border-border/60 px-2 py-1 cursor-pointer">
                  <Checkbox
                    checked={eventTypes.includes(t)}
                    onCheckedChange={(on) => setEventTypes((prev) => (on ? [...prev, t] : prev.filter((x) => x !== t)))}
                  />
                  {t.replace(/_/g, " ")}
                </label>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Grace before step 1 (minutes)</Label>
              <Input type="number" min={0} value={initialDelayMinutes} onChange={(e) => setInitialDelayMinutes(e.target.value)} />
              <p className="text-[11px] text-muted-foreground">So a 30-second blip never pages anyone.</p>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Repeat the whole chain (0 = once)</Label>
              <Input type="number" min={0} value={maxCycles} onChange={(e) => setMaxCycles(e.target.value)} />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs">Chain</Label>
              <Button size="sm" variant="outline" onClick={() => setSteps((s) => [...s, emptyStep()])}>
                <Plus className="h-3.5 w-3.5 mr-1" /> Add step
              </Button>
            </div>
            <div className="space-y-2">
              {steps.map((s, i) => (
                <div key={i} className="rounded-md border border-border/60 p-2.5 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground w-5">{i + 1}</span>
                    <Select
                      value={s.targetKind}
                      onValueChange={(v) =>
                        setSteps((prev) => prev.map((x, j) => (j === i ? { ...x, targetKind: v as "user" | "channel" } : x)))
                      }
                    >
                      <SelectTrigger className="w-32 h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="user">Person</SelectItem>
                        <SelectItem value="channel">Channel</SelectItem>
                      </SelectContent>
                    </Select>
                    <div className="flex-1">
                      {s.targetKind === "user" ? (
                        <Select
                          value={s.userId}
                          onValueChange={(v) => setSteps((prev) => prev.map((x, j) => (j === i ? { ...x, userId: v } : x)))}
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue placeholder="Choose a person" />
                          </SelectTrigger>
                          <SelectContent>
                            {(users.data ?? []).map((u) => (
                              <SelectItem key={u.id} value={u.id}>
                                {u.name || u.email}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Select
                          value={s.channelId}
                          onValueChange={(v) => setSteps((prev) => prev.map((x, j) => (j === i ? { ...x, channelId: v } : x)))}
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue placeholder="Choose a channel" />
                          </SelectTrigger>
                          <SelectContent>
                            {(channels.data?.items ?? []).map((ch) => (
                              <SelectItem key={ch.id} value={String(ch.id)}>
                                {ch.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </div>
                    <Input
                      className="w-20 h-8 text-xs"
                      type="number"
                      min={0}
                      value={s.afterMinutes}
                      onChange={(e) => setSteps((prev) => prev.map((x, j) => (j === i ? { ...x, afterMinutes: e.target.value } : x)))}
                      title="Minutes after the incident (0 = wait for the previous step)"
                    />
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      disabled={steps.length === 1}
                      onClick={() => setSteps((prev) => prev.filter((_, j) => j !== i))}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  {preview[i] && (
                    <p className="text-[11px] text-muted-foreground flex items-center gap-1 pl-7">
                      <ArrowDown className="h-3 w-3" />
                      {preview[i].at === 0 ? "Immediately" : `After ${preview[i].at} min`} · {label(s)}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-2 rounded-md border border-border/60 p-3">
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={respectMaintenance} onCheckedChange={setRespectMaintenance} className="mt-0.5" />
              <span className="text-sm">
                Respect maintenance windows
                <span className="block text-[11px] text-muted-foreground">
                  A window covering the target freezes the chain instead of cancelling it; it resumes when the window ends.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={enabled} onCheckedChange={setEnabled} className="mt-0.5" />
              <span className="text-sm">Enabled</span>
            </label>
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

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={errors.length > 0 || mutation.isPending}>
            {mutation.isPending ? "Saving…" : isEdit ? "Save" : "Create policy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
