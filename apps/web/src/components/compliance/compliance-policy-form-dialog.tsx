import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  COMPLIANCE_CHECK_KINDS,
  COMPLIANCE_SCOPES,
  COMPLIANCE_SEVERITIES,
  CompliancePolicyCreate,
  SSHD_POLICY_OPTIONS,
  type CompliancePolicyCheck,
  type CompliancePolicyDto,
  type ComplianceScope,
  type ComplianceSeverity,
  type SshdPolicyOption,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { fetchLocationsList, fetchTagsList } from "@/lib/runbooks-api";
import { complianceKeys, createCompliancePolicy, updateCompliancePolicy } from "@/lib/compliance-api";
import { CHECK_KIND_COMMANDS } from "./compliance-bits";

/**
 * Create or edit a compliance policy (T2-4).
 *
 * The check is a CLOSED set: the form can only pick one of the three kinds and
 * the option/timezone it constrains. It is impossible to write shell here —
 * the engine runs fixed read-only commands chosen by the kind, which is what
 * makes the fleet-wide automation safe.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy?: CompliancePolicyDto | null;
}

const SCOPE_LABELS: Record<ComplianceScope, string> = {
  all: "Every server",
  tag: "Servers with a tag",
  environment: "Servers in an environment",
  location: "Servers in a location",
};

/** Allowed `expected` values per sshd option — mirrors the API grammar. */
const SSHD_EXPECTED: Record<SshdPolicyOption, readonly string[]> = {
  PermitRootLogin: ["yes", "no", "prohibit-password", "forced-commands-only"],
  PasswordAuthentication: ["yes", "no"],
  PermitEmptyPasswords: ["yes", "no"],
  X11Forwarding: ["yes", "no"],
};

export function CompliancePolicyFormDialog({ open, onOpenChange, policy: existing }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<(typeof COMPLIANCE_CHECK_KINDS)[number]>("sshd_option");
  const [option, setOption] = useState<SshdPolicyOption>("PermitRootLogin");
  const [expected, setExpected] = useState("no");
  const [timezone, setTimezone] = useState("UTC");
  const [scope, setScope] = useState<ComplianceScope>("all");
  const [scopeValuesText, setScopeValuesText] = useState("");
  const [severity, setSeverity] = useState<ComplianceSeverity>("warning");
  const [enabled, setEnabled] = useState(true);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setValidationError(null);
    setName(existing?.name ?? "");
    setDescription(existing?.description ?? "");
    const c = existing?.check;
    setKind(c?.kind ?? "sshd_option");
    if (c?.kind === "sshd_option") {
      setOption(c.option as SshdPolicyOption);
      setExpected(c.expected);
    }
    if (c?.kind === "timezone") setTimezone(c.timezone);
    setScope(existing?.scope ?? "all");
    setScopeValuesText((existing?.scopeValues ?? []).join(", "));
    setSeverity(existing?.severity ?? "warning");
    setEnabled(existing?.enabled ?? true);
  }, [open, existing]);

  const tags = useQuery({ queryKey: ["tags", "compliance-picker"], queryFn: fetchTagsList, enabled: open, staleTime: 60_000 });
  const locations = useQuery({ queryKey: ["lookups", "locations", "compliance-picker"], queryFn: fetchLocationsList, enabled: open, staleTime: 60_000 });
  const suggestions = useMemo(() => {
    if (scope === "tag") return (tags.data ?? []).map((t) => t.name);
    if (scope === "location") return (locations.data ?? []).map((l) => l.name);
    if (scope === "environment") return ["on-premise", "cloud"];
    return [];
  }, [scope, tags.data, locations.data]);

  const check = ((): CompliancePolicyCheck => {
    if (kind === "sshd_option") return { kind, option, expected };
    if (kind === "ntp_synchronized") return { kind };
    return { kind: "timezone", timezone: timezone.trim() };
  })();

  const save = useMutation({
    mutationFn: (input: CompliancePolicyCreate) => (isEdit && existing ? updateCompliancePolicy(existing.id, input) : createCompliancePolicy(input)),
    onSuccess: () => {
      toast.success(isEdit ? "Policy updated" : "Policy created");
      qc.invalidateQueries({ queryKey: complianceKeys.all });
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const submit = () => {
    const scopeValues = scopeValuesText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const parsed = CompliancePolicyCreate.safeParse({
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      check,
      scope,
      scopeValues,
      severity,
      enabled,
    });
    if (!parsed.success) {
      setValidationError(parsed.error.issues.map((i) => i.message)[0] ?? "Invalid policy");
      return;
    }
    setValidationError(null);
    save.mutate(parsed.data);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit policy" : "New compliance policy"}</DialogTitle>
          <DialogDescription>
            A policy states one thing that must be true. Checks are fixed read-only probes — you choose what must hold, never what to run.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 max-h-[65vh] overflow-auto pr-1">
          <div className="space-y-1">
            <Label htmlFor="cmp-name">Name</Label>
            <Input id="cmp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. SSHD: no root login" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="cmp-desc">Description (optional)</Label>
            <Textarea id="cmp-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Why this must be true, e.g. CIS 5.2.19" />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>Check</Label>
              <Select value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COMPLIANCE_CHECK_KINDS.map((k) => (
                    <SelectItem key={k} value={k}>
                      {k === "sshd_option" ? "SSH daemon option" : k === "ntp_synchronized" ? "NTP synchronized" : "Timezone"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Severity</Label>
              <Select value={severity} onValueChange={(v) => setSeverity(v as ComplianceSeverity)}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...COMPLIANCE_SEVERITIES].map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {kind === "sshd_option" && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Option</Label>
                <Select
                  value={option}
                  onValueChange={(v) => {
                    const next = v as SshdPolicyOption;
                    setOption(next);
                    setExpected((cur) => (SSHD_EXPECTED[next].includes(cur) ? cur : SSHD_EXPECTED[next][0]!));
                  }}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SSHD_POLICY_OPTIONS.map((o) => (
                      <SelectItem key={o} value={o}>
                        {o}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Must equal</Label>
                <Select value={expected} onValueChange={setExpected}>
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SSHD_EXPECTED[option].map((v) => (
                      <SelectItem key={v} value={v}>
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
          {kind === "timezone" && (
            <div className="space-y-1">
              <Label htmlFor="cmp-tz">Expected IANA timezone</Label>
              <Input id="cmp-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Kolkata" />
            </div>
          )}
          <p className="text-[11px] text-muted-foreground -mt-1">Runs: <span className="font-mono">{CHECK_KIND_COMMANDS[kind]}</span></p>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>Applies to</Label>
              <Select value={scope} onValueChange={(v) => setScope(v as ComplianceScope)}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COMPLIANCE_SCOPES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {SCOPE_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {scope !== "all" && (
              <div className="space-y-1">
                <Label htmlFor="cmp-scope">Values (comma separated)</Label>
                <Input
                  id="cmp-scope"
                  list="cmp-scope-suggestions"
                  value={scopeValuesText}
                  onChange={(e) => setScopeValuesText(e.target.value)}
                  placeholder={suggestions.slice(0, 3).join(", ") || "names"}
                />
                <datalist id="cmp-scope-suggestions">
                  {suggestions.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between rounded-md border border-white/10 px-3 py-2">
            <Label htmlFor="cmp-enabled" className="cursor-pointer">
              Enabled
            </Label>
            <Switch id="cmp-enabled" checked={enabled} onCheckedChange={setEnabled} />
          </div>

          {validationError && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-[11px] text-destructive">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-px" />
              <span>{validationError}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={save.isPending || name.trim().length < 2}>
            {save.isPending ? "Saving…" : isEdit ? "Save" : "Create policy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
