import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MCP_SCOPES, type McpScope, type McpTokenDto } from "@inv/shared";
import { Check, Copy, Loader2, Plug, Plus, ShieldAlert, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { createMcpToken, fetchMcpSettings, fetchMcpTokens, mcpKeys, revokeMcpToken } from "@/lib/mcp-api";

/**
 * Settings → MCP (T4-MCP).
 *
 * What this panel is honest about:
 *  - The feature flags (MCP_ENABLED, dispatch switch, rate limit) come from env.
 *    They are shown read-only; there is no save button that would lie.
 *  - The plaintext token appears exactly once, here, at creation. The dialog
 *    holds until the user confirms they saved it.
 *  - A token's real power is min(scope, scopeRole, owner's live RBAC, env
 *    switches). The table shows scope + role cap; the description restates the
 *    other two ceilings so nobody is surprised at 3 a.m.
 */

const SCOPE_LABELS: Record<McpScope, string> = {
  "mcp:read": "Read — inventory, metrics, alerts, runbook history",
  "mcp:operate": "Operate — collect metrics, add server, maintenance windows, ack alerts",
  "mcp:runbook": "Runbook — dispatch runbooks (still requires the env switch ON)",
};

function fmtDate(s: string | null): string {
  if (!s) return "—";
  return new Date(s).toLocaleString();
}

export function McpSettingsSection() {
  const qc = useQueryClient();
  const settingsQ = useQuery({ queryKey: mcpKeys.settings, queryFn: fetchMcpSettings, staleTime: 30_000 });
  const tokensQ = useQuery({ queryKey: mcpKeys.tokens, queryFn: fetchMcpTokens, staleTime: 10_000 });

  const [createOpen, setCreateOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<McpTokenDto | null>(null);

  const revoke = useMutation({
    mutationFn: (id: string) => revokeMcpToken(id),
    onSuccess: () => {
      toast.success("Token revoked");
      setRevokeTarget(null);
      qc.invalidateQueries({ queryKey: mcpKeys.all });
    },
    onError: (e: Error) => toast.error(e.message || "Revoke failed"),
  });

  const tokens = tokensQ.data ?? [];
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const configSnippet = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            rackmap: {
              command: "npx",
              args: [
                "-y",
                "mcp-remote",
                `${origin}/api/v1/mcp`,
                "--header",
                "Authorization: Bearer <your-mcp-token>",
              ],
            },
          },
        },
        null,
        2,
      ),
    [origin],
  );

  return (
    <div className="space-y-6">
      {/* Status card — env-derived, read-only by design */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Plug className="h-4 w-4 text-emerald-500" />
            MCP server
          </CardTitle>
          <CardDescription>
            Model Context Protocol endpoint for AI agents at{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">{settingsQ.data?.endpoint ?? "/api/v1/mcp"}</code>.
            Feature flags live in environment variables, not in this panel.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {settingsQ.isLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading…
            </div>
          ) : settingsQ.error ? (
            <div className="text-sm text-destructive">Could not load MCP settings.</div>
          ) : settingsQ.data ? (
            <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <div className="text-xs text-muted-foreground">Endpoint</div>
                {settingsQ.data.enabled ? (
                  <Badge variant="outline" className="mt-1 border-emerald-500/40 text-emerald-600">
                    enabled
                  </Badge>
                ) : (
                  <Badge variant="outline" className="mt-1 border-amber-500/40 text-amber-600">
                    disabled (MCP_ENABLED=false)
                  </Badge>
                )}
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Runbook dispatch</div>
                {settingsQ.data.runbookDispatchEnabled ? (
                  <Badge variant="outline" className="mt-1 border-emerald-500/40 text-emerald-600">
                    allowed
                  </Badge>
                ) : (
                  <Badge variant="outline" className="mt-1">
                    needs MCP_RUNBOOK_DISPATCH_ENABLED=true
                  </Badge>
                )}
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Rate limit</div>
                <div className="mt-1 font-medium">{settingsQ.data.maxCallsPerMinute} tool calls / min / token</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">llms.txt</div>
                <div className="mt-1 font-medium">{settingsQ.data.llmsTxtEnabled ? "served at /llms.txt" : "disabled"}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Active tokens</div>
                <div className="mt-1 font-medium">{settingsQ.data.tokenCount}</div>
              </div>
              <div className="lg:col-span-3">
                <div className="mb-1 text-xs text-muted-foreground">mcp-remote config (paste into your MCP client)</div>
                <pre className="overflow-x-auto whitespace-pre rounded-md border bg-muted/50 p-3 text-xs">{configSnippet}</pre>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Token book */}
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div className="space-y-1.5">
            <CardTitle className="text-base">MCP tokens</CardTitle>
            <CardDescription>
              A token acts as its owner, narrowed by the token's scope and role cap — and by the owner's current RBAC.
              Demote or delete the owner and every token they minted shrinks or dies with them.
            </CardDescription>
          </div>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="mr-1 h-4 w-4" /> New token
          </Button>
        </CardHeader>
        <CardContent>
          {tokensQ.isLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading…
            </div>
          ) : tokens.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No tokens yet. The MCP endpoint refuses every request until one exists — that is intentional.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Name</th>
                    <th className="py-2 pr-4 font-medium">Token</th>
                    <th className="py-2 pr-4 font-medium">Scopes</th>
                    <th className="py-2 pr-4 font-medium">Role cap</th>
                    <th className="py-2 pr-4 font-medium">Owner</th>
                    <th className="py-2 pr-4 font-medium">Calls</th>
                    <th className="py-2 pr-4 font-medium">Last used</th>
                    <th className="py-2 pr-4 font-medium">Expires</th>
                    <th className="py-2 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => (
                    <tr key={t.id} className={`border-b last:border-0 ${t.revokedAt ? "opacity-50" : ""}`}>
                      <td className="py-2 pr-4 font-medium">{t.name}</td>
                      <td className="py-2 pr-4 font-mono text-xs">{t.start}…</td>
                      <td className="py-2 pr-4">
                        <div className="flex flex-wrap gap-1">
                          {t.scopes.map((s) => (
                            <Badge key={s} variant="secondary" className="text-[10px]">
                              {s.replace("mcp:", "")}
                            </Badge>
                          ))}
                        </div>
                      </td>
                      <td className="py-2 pr-4">{t.scopeRole ?? "owner's role"}</td>
                      <td className="py-2 pr-4">{t.createdBy.name}</td>
                      <td className="py-2 pr-4 tabular-nums">{t.callCount}</td>
                      <td className="py-2 pr-4 text-xs">{fmtDate(t.lastUsedAt)}</td>
                      <td className="py-2 pr-4 text-xs">{t.expiresAt ? fmtDate(t.expiresAt) : "never"}</td>
                      <td className="py-2 text-right">
                        {t.revokedAt ? (
                          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                            <XCircle className="h-3.5 w-3.5" /> revoked
                          </span>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-destructive"
                            onClick={() => setRevokeTarget(t)}
                          >
                            Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <CreateTokenDialog open={createOpen} onOpenChange={setCreateOpen} />

      <AlertDialog open={!!revokeTarget} onOpenChange={(o) => !o && setRevokeTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-destructive" /> Revoke “{revokeTarget?.name}”?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The token stops working immediately. Audit history is kept. Revoking is permanent — a mistake means
              creating a new token.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => revokeTarget && revoke.mutate(revokeTarget.id)} disabled={revoke.isPending}>
              {revoke.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────

const ROLE_OPTIONS = ["viewer", "editor", "admin"] as const;

function CreateTokenDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { open, onOpenChange } = props;
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<McpScope[]>(["mcp:read"]);
  const [scopeRole, setScopeRole] = useState<"" | (typeof ROLE_OPTIONS)[number]>("viewer");
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const create = useMutation({
    mutationFn: () =>
      createMcpToken({
        name: name.trim(),
        scopes,
        ...(scopeRole ? { scopeRole } : {}),
        ...(expiresInDays.trim() ? { expiresInDays: Number(expiresInDays) } : {}),
      }),
    onSuccess: (res) => {
      setPlaintext(res.plaintext);
      qc.invalidateQueries({ queryKey: mcpKeys.all });
    },
    onError: (e: Error) => toast.error(e.message || "Could not create token"),
  });

  function close() {
    setName("");
    setScopes(["mcp:read"]);
    setScopeRole("viewer");
    setExpiresInDays("90");
    setPlaintext(null);
    setCopied(false);
    create.reset();
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New MCP token</DialogTitle>
          <DialogDescription>
            A token can only ever do what its owner can do. Scopes and the role cap only narrow that.
          </DialogDescription>
        </DialogHeader>

        {plaintext ? (
          <div className="space-y-4">
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
              <b>This is the only time the token is shown.</b> It is stored as a hash — closing this dialog loses the
              plaintext forever, and a mistake means minting a new token.
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 break-all rounded-md border bg-muted/50 p-2 font-mono text-xs">{plaintext}</code>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(plaintext);
                    setCopied(true);
                  } catch {
                    toast.error("Clipboard unavailable — copy manually");
                  }
                }}
              >
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              </Button>
            </div>
            <DialogFooter>
              <Button onClick={close}>Done — I saved it</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="mcp-name">Name</Label>
              <Input
                id="mcp-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="claude-desktop"
                maxLength={100}
              />
            </div>
            <div className="space-y-2">
              <Label>Scopes</Label>
              {MCP_SCOPES.map((s) => (
                <label key={s} className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={scopes.includes(s)}
                    onCheckedChange={(v) => setScopes((cur) => (v === true ? [...cur, s] : cur.filter((x) => x !== s)))}
                  />
                  <span>{SCOPE_LABELS[s]}</span>
                </label>
              ))}
              {scopes.length === 0 && <p className="text-xs text-destructive">Pick at least one scope.</p>}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="mcp-role">Role cap</Label>
                <select
                  id="mcp-role"
                  className="h-9 w-full rounded-md border bg-transparent px-3 text-sm"
                  value={scopeRole}
                  onChange={(e) => setScopeRole(e.target.value as typeof scopeRole)}
                >
                  <option value="">owner's role</option>
                  {ROLE_OPTIONS.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="mcp-exp">Expires in (days)</Label>
                <Input
                  id="mcp-exp"
                  type="number"
                  min={1}
                  max={3650}
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                  placeholder="blank = never"
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button onClick={() => create.mutate()} disabled={create.isPending || !name.trim() || scopes.length === 0}>
                {create.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Create token
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
