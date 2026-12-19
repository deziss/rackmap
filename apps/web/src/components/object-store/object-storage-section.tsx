import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  sseCombinationError,
  type ObjectStoreConfigDto,
  type ObjectStoreConfigInput,
  type ObjectStoreTestResultDto,
  type RetentionPruneResultDto,
} from "@inv/shared";
import {
  AlertTriangle,
  BadgeCheck,
  CloudUpload,
  Download,
  HardDrive,
  KeyRound,
  ListChecks,
  Loader2,
  PlugZap,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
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
import { fetchMe, systemKeys } from "@/lib/queries";
import {
  fetchCopyRecords,
  fetchObjectStoreConfig,

  fetchRemoteBackups,
  fetchShippingSummary,
  objectStoreKeys,
  remoteBackupDownloadUrl,
  runRetention,
  saveObjectStoreConfig,
  shipNow,
  testObjectStoreConnection,
  type CopyRecordDto,
  type ShippingSummaryDto,
} from "@/lib/object-store-api";

/**
 * Settings → Object storage (T3-B).
 *
 * The point of this panel is one number: how many verified copies of a database
 * dump exist OFF the database's own volume. Everything else here exists so that
 * number can be trusted:
 *
 *  - The secret is write-only. There is no reveal control because the API has no
 *    endpoint that could answer one; a lost secret is replaced at the provider and
 *    retyped here.
 *  - `verified` is shown as confirmed only when the API says HEAD agreed. An
 *    `uploaded` row shows as unconfirmed, never as a green tick.
 *  - Retention defaults to a dry run, and the destructive variant sits behind a
 *    confirmation, because a wrong prefix deletes somebody else's objects.
 *  - A plain-HTTP endpoint is not hidden behind a green result: it is shown as a
 *    warning, because a dump holds every credential RackMap has.
 */

function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

function whenIso(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/**
 * Presets for the providers an operator actually points RackMap at. Each fills
 * endpoint/region/pathStyle with the values that provider requires; every field
 * stays editable afterwards, because a self-hosted MinIO, Ceph gateway or
 * `s3.`-reverse-proxy is just as valid as the managed clouds. Nothing here is
 * validated against a live vendor list — it is a form-filler, not a registry.
 */
const S3_PRESETS = [
  { id: "custom", label: "Custom endpoint", endpoint: "", region: "us-east-1", pathStyle: true },
  { id: "minio", label: "MinIO (self-hosted)", endpoint: "http://minio.internal:9000", region: "us-east-1", pathStyle: true },
  { id: "aws", label: "AWS S3", endpoint: "https://s3.us-east-1.amazonaws.com", region: "us-east-1", pathStyle: false },
  { id: "wasabi", label: "Wasabi", endpoint: "https://s3.us-east-2.wasabisys.com", region: "us-east-2", pathStyle: true },
  { id: "b2", label: "Backblaze B2", endpoint: "https://s3.us-west-004.backblazeb2.com", region: "us-west-004", pathStyle: true },
  { id: "r2", label: "Cloudflare R2", endpoint: "https://<account-id>.r2.cloudflarestorage.com", region: "auto", pathStyle: true },
  { id: "spaces", label: "DigitalOcean Spaces", endpoint: "https://fra1.digitaloceanspaces.com", region: "fra1", pathStyle: false },
  { id: "vultr", label: "Vultr Object Storage", endpoint: "https://ewr1.vultrobjectstorage.com", region: "ewr1", pathStyle: false },
  { id: "hetzner", label: "Hetzner Object Storage", endpoint: "https://fsn1.your-objectstorage.com", region: "fsn1", pathStyle: true },
  { id: "scaleway", label: "Scaleway Object Storage", endpoint: "https://s3.nl-ams.scw.cloud", region: "nl-ams", pathStyle: true },
  { id: "ceph", label: "Ceph RGW / SeaweedFS / Garage", endpoint: "https://s3.internal.example.com", region: "us-east-1", pathStyle: true },
] as const;

export function ObjectStorageSection() {
  const qc = useQueryClient();
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (key: string) => Boolean(me?.can?.[key]);
  const canRead = can("objectStore.read");
  const canTest = can("objectStore.test");
  const canManage = can("objectStore.manage");
  const canPrune = can("objectStore.prune");

  const configQ = useQuery({ queryKey: objectStoreKeys.config, queryFn: fetchObjectStoreConfig, enabled: canRead });
  const summaryQ = useQuery({ queryKey: objectStoreKeys.summary, queryFn: fetchShippingSummary, enabled: canRead });
  const cfg = configQ.data;
  const invalidateAll = () => qc.invalidateQueries({ queryKey: objectStoreKeys.all });

  return (
    <div className="space-y-6">
      <ObjectStoreConfigCard
        config={cfg}
        loading={configQ.isLoading}
        error={configQ.error as Error | null}
        canManage={canManage}
        canTest={canTest}
        onSaved={invalidateAll}
      />
      {canRead && <ShippingSummaryCard summary={summaryQ.data} loading={summaryQ.isLoading} canTest={canTest} onShipped={invalidateAll} />}
      {canRead && <RemoteBackupsCard canTest={canTest} />}
      {canRead && <CopyRecordsCard />}
      {canRead && <RetentionCard canPrune={canPrune} configured={Boolean(cfg?.configured && cfg.enabled)} />}
    </div>
  );
}

// ── Configuration ────────────────────────────────────────────────────────────

function ObjectStoreConfigCard({
  config,
  loading,
  error,
  canManage,
  canTest,
  onSaved,
}: {
  config: ObjectStoreConfigDto | undefined;
  loading: boolean;
  error: Error | null;
  canManage: boolean;
  canTest: boolean;
  onSaved: () => void;
}) {
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [region, setRegion] = useState("us-east-1");
  const [bucket, setBucket] = useState("");
  const [pathStyle, setPathStyle] = useState(true);
  const [prefix, setPrefix] = useState("backups");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [storageClass, setStorageClass] = useState("");
  const [sse, setSse] = useState<"" | "AES256" | "aws:kms">("");
  const [kmsKeyId, setKmsKeyId] = useState("");
  const [retentionDays, setRetentionDays] = useState("0");

  // Seeded from the DTO, which has no secret field — so `secret` is never prefilled.
  useEffect(() => {
    if (!config) return;
    setEnabled(config.enabled);
    setEndpoint(config.endpoint);
    setRegion(config.region || "us-east-1");
    setBucket(config.bucket);
    setPathStyle(config.pathStyle);
    setPrefix(config.prefix);
    setAccessKeyId(config.accessKeyId);
    setStorageClass(config.storageClass);
    setSse(config.serverSideEncryption === "aws:kms" ? "aws:kms" : config.serverSideEncryption === "AES256" ? "AES256" : "");
    setKmsKeyId(config.ssekmsKeyId);
    setRetentionDays(String(config.retentionDays ?? 0));
    setSecret("");
  }, [config]);

  const sseProblem = sseCombinationError({ serverSideEncryption: sse, ssekmsKeyId: kmsKeyId.trim() });

  // The dropdown is a FORM-FILLER, not new state saved anywhere: a config
  // stores endpoint/region/pathStyle exactly like before. We reverse-match the
  // stored endpoint to a preset so an existing MinIO row shows as "MinIO".
  const [providerId, setProviderId] = useState<string>("custom");
  useEffect(() => {
    if (!config) return;
    const hit = S3_PRESETS.find((p) => p.endpoint && p.endpoint === config.endpoint);
    setProviderId(hit?.id ?? "custom");
  }, [config]);
  const applyPreset = (id: string) => {
    setProviderId(id);
    const p = S3_PRESETS.find((x) => x.id === id);
    if (!p || p.id === "custom") return;
    setEndpoint(p.endpoint);
    setRegion(p.region);
    setPathStyle(p.pathStyle);
  };

  const save = useMutation({
    mutationFn: (): Promise<ObjectStoreConfigDto> => {
      const body: ObjectStoreConfigInput = {
        enabled,
        endpoint: endpoint.trim(),
        region: region.trim(),
        bucket: bucket.trim(),
        pathStyle,
        prefix: prefix.trim(),
        accessKeyId: accessKeyId.trim(),
        // Blank means "keep the stored secret", so the field is omitted entirely
        // rather than sent as "" (which the schema rejects).
        ...(secret ? { secretAccessKey: secret } : {}),
        storageClass: storageClass.trim(),
        serverSideEncryption: sse,
        ssekmsKeyId: kmsKeyId.trim(),
        retentionDays: Number(retentionDays) || 0,
      };
      return saveObjectStoreConfig(body);
    },
    onSuccess: () => {
      toast.success("Object storage settings saved");
      setSecret("");
      onSaved();
    },
    onError: (e: Error) => toast.error(e.message || "Could not save object storage settings", { duration: 9_000 }),
  });

  const test = useMutation({
    mutationFn: () => testObjectStoreConnection(),
    onSuccess: (r) => {
      if (r.ok) toast.success(r.message);
      else toast.error(r.message, { duration: 9_000 });
      onSaved();
    },
    onError: (e: Error) => toast.error(e.message, { duration: 9_000 }),
  });

  const result = test.data;
  const plaintext = result ? !result.tls : endpoint.trim().startsWith("http://");

  if (loading) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-muted-foreground">
          <Loader2 className="inline h-4 w-4 animate-spin" />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-lg flex items-center gap-2">
            <HardDrive className="h-5 w-5 text-sky-400" /> Object storage (S3-compatible)
          </CardTitle>
          <CardDescription>
            Where nightly database dumps are copied, so a lost disk does not take the backups with it. Any
            S3-compatible endpoint works: AWS S3, MinIO, Backblaze B2, Cloudflare R2, Wasabi.
          </CardDescription>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {config?.configured ? (
            <Badge variant={config.enabled ? "success" : "secondary"}>{config.enabled ? "Enabled" : "Configured, off"}</Badge>
          ) : (
            <Badge variant="outline">Not configured</Badge>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {error && <p className="text-xs text-destructive">{error.message}</p>}

        <div className="flex items-start gap-2 rounded-lg border border-white/10 bg-white/3 px-3.5 py-2.5 text-[11px] text-muted-foreground">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            The secret access key cannot be read back out of RackMap — no endpoint returns it, so there is no reveal
            button here. Leave the field blank to keep the stored key. Use a key scoped to this one bucket and prefix.
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-lg border border-white/10 px-3.5 py-3">
          <div className="space-y-0.5">
            <Label className="text-sm">Ship dumps to this destination</Label>
            <p className="text-[11px] text-muted-foreground">
              Nothing is uploaded while this is off. Turn it on after a passing connection test.
            </p>
          </div>
          <Switch checked={enabled} onCheckedChange={setEnabled} disabled={!canManage} />
        </div>

        <div className="space-y-1.5">
          <Label className="text-sm">Provider</Label>
          <div className="flex flex-wrap gap-1.5">
            {S3_PRESETS.map((p) => (
              <Button
                key={p.id}
                type="button"
                size="sm"
                variant={providerId === p.id ? "default" : "outline"}
                className="h-7 px-2.5 text-[11px]"
                disabled={!canManage}
                onClick={() => applyPreset(p.id)}
              >
                {p.label}
              </Button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">
            A preset fills endpoint, region and path-style — every field stays editable, so any other S3-compatible
            service works too. Self-hosted endpoints on a private network need
            <code className="mx-1">OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE=true</code> or their host in
            <code className="mx-1">OBJECTSTORE_OUTBOUND_ALLOWLIST</code>; plain <code className="mx-1">http://</code> needs
            <code className="ml-1">OBJECTSTORE_OUTBOUND_ALLOW_HTTP=true</code>.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Endpoint URL" hint="Full URL including scheme and port.">
            <Input
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://s3.eu-central-1.amazonaws.com or http://minio.lan:9000"
              disabled={!canManage}
            />
          </Field>
          <Field label="Region" hint="Requests are sigv4-signed for it; MinIO accepts us-east-1.">
            <Input value={region} onChange={(e) => setRegion(e.target.value)} disabled={!canManage} />
          </Field>
          <Field label="Bucket">
            <Input value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="rackmap-backups" disabled={!canManage} />
          </Field>
          <Field label="Prefix" hint="Everything RackMap writes lives under this path. Retention only ever deletes inside it.">
            <Input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="backups" disabled={!canManage} />
          </Field>
          <Field label="Access key id">
            <Input value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} disabled={!canManage} />
          </Field>
          <Field
            label="Secret access key"
            hint={
              config?.hasSecret
                ? "Stored. Leave blank to keep it; type a new one only to replace it."
                : "Write-only. Sealed with the app key at rest."
            }
          >
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={config?.hasSecret ? "•••••••• (unchanged)" : "write-only"}
              disabled={!canManage}
            />
          </Field>
          <Field label="Storage class" hint="Empty = the bucket default.">
            <Input
              value={storageClass}
              onChange={(e) => setStorageClass(e.target.value)}
              placeholder="STANDARD, STANDARD_IA, GLACIER_IR…"
              disabled={!canManage}
            />
          </Field>
          <Field label="Server-side encryption" hint="Sent as a request header; the endpoint must support it.">
            <select
              value={sse}
              onChange={(e) => setSse(e.target.value as "" | "AES256" | "aws:kms")}
              disabled={!canManage}
              className="h-9 w-full rounded-md border border-white/10 bg-white/5 px-2.5 text-sm"
            >
              <option value="">None</option>
              <option value="AES256">AES256 (SSE-S3)</option>
              <option value="aws:kms">aws:kms (SSE-KMS)</option>
            </select>
          </Field>
          {sse === "aws:kms" && (
            <Field label="KMS key id" hint="Required with aws:kms.">
              <Input value={kmsKeyId} onChange={(e) => setKmsKeyId(e.target.value)} disabled={!canManage} />
            </Field>
          )}
          <Field label="Retention days" hint="0 disables RackMap-run deletes. Prefer the bucket's own lifecycle rule where you have one.">
            <Input
              type="number"
              min={0}
              max={3650}
              value={retentionDays}
              onChange={(e) => setRetentionDays(e.target.value)}
              disabled={!canManage}
            />
          </Field>
        </div>

        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={pathStyle} onChange={(e) => setPathStyle(e.target.checked)} disabled={!canManage} />
            Path-style addressing
            <span className="text-[10px]">(required by MinIO and most self-hosted endpoints)</span>
          </label>
        </div>

        {config && (config.lastVerifyStatus || config.lastVerifyMessage) && (
          <div className="space-y-1 rounded-lg border border-white/10 bg-white/3 px-3.5 py-2.5 text-[11px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">Last test</span>
              <Badge variant={config.lastVerifyStatus === "ok" ? "success" : "warning"}>{config.lastVerifyStatus ?? "never"}</Badge>
              <span className="text-muted-foreground">{whenIso(config.lastVerifiedAt)}</span>
              {config.lastVerifyWritable === true && <span className="text-emerald-400">writable</span>}
              {config.lastVerifyWritable === false && <span className="text-amber-400">NOT writable</span>}
            </div>
            <p className="text-muted-foreground">{config.lastVerifyMessage || "—"}</p>
            <p className="text-muted-foreground">
              Effective retention: {config.effectiveRetentionDays} days
              {config.retentionDays !== config.effectiveRetentionDays ? " (from OBJECTSTORE_RETENTION_DAYS)" : ""} · updated{" "}
              {whenIso(config.updatedAt)}
            </p>
          </div>
        )}

        {result && <TestResultBlock result={result} />}
        {plaintext && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3.5 py-2.5 text-[11px] text-amber-300">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              This endpoint is plain <code>http://</code>. A database dump contains every credential RackMap stores
              (vault-sealed, but still): the bytes would cross the network readable. Use <code>https://</code>, or put TLS
              in front of the endpoint. RackMap allows plain HTTP only when OBJECTSTORE_OUTBOUND_ALLOW_HTTP is turned on.
            </span>
          </div>
        )}
        {sseProblem && <p className="text-[11px] text-amber-300">{sseProblem}</p>}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button size="sm" onClick={() => save.mutate()} disabled={!canManage || save.isPending || sseProblem !== null}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Save settings
          </Button>
          <Button size="sm" variant="outline" onClick={() => test.mutate()} disabled={!canTest || test.isPending}>
            {test.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlugZap className="h-4 w-4" />}
            Test connection
          </Button>
          {!canManage && <span className="text-[11px] text-muted-foreground">Saving needs objectStore:manage (admin).</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
      {hint && <p className="text-[10px] leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

function TestResultBlock({ result }: { result: ObjectStoreTestResultDto }) {
  return (
    <div className="space-y-1 rounded-lg border border-white/10 bg-white/3 px-3.5 py-2.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={result.ok ? "success" : result.status === "blocked" ? "secondary" : "destructive"}>{result.status}</Badge>
        <span className="font-mono text-[10px] text-muted-foreground">{result.code}</span>
        {result.latencyMs !== null && <span className="text-muted-foreground">{result.latencyMs} ms</span>}
        <span className="text-muted-foreground">{whenIso(result.checkedAt)}</span>
      </div>
      <p className="text-foreground">{result.message}</p>
      <p className="text-muted-foreground">
        {result.writable === true
          ? "A probe object was written, read back and deleted: the bucket accepts this key."
          : result.writable === false
            ? "The bucket rejected the write probe — uploads will fail with AccessDenied."
            : "Writability unknown: the probe never ran."}
        {result.tls ? " · connection used TLS" : " · NO TLS"}
      </p>
    </div>
  );
}

// ── Shipping ─────────────────────────────────────────────────────────────────

function ShippingSummaryCard({
  summary,
  loading,
  canTest,
  onShipped,
}: {
  summary: ShippingSummaryDto | undefined;
  loading: boolean;
  canTest: boolean;
  onShipped: () => void;
}) {
  const ship = useMutation({
    mutationFn: () => shipNow(),
    onSuccess: (r) => {
      if (r.skipped) toast.info(r.skipped, { duration: 9_000 });
      else if (r.failed > 0)
        toast.error(`${r.verified} verified, ${r.failed} failed. ${r.details.find((d) => !d.ok)?.note ?? ""}`, { duration: 12_000 });
      else if (r.verified === 0) toast.info("Nothing new to ship — every local dump already has a verified copy.");
      else toast.success(`${r.verified} cop${r.verified === 1 ? "y" : "ies"} verified off-volume.`);
      onShipped();
    },
    onError: (e: Error) => toast.error(e.message, { duration: 10_000 }),
  });

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-lg flex items-center gap-2">
            <BadgeCheck className="h-5 w-5 text-emerald-400" /> Off-volume copies
          </CardTitle>
          <CardDescription>
            Verified in the last 7 days means a fresh HEAD at the store confirmed the byte size. Failed attempts are
            counted separately — 0 verified with 7 failed is an outage, not an idle week.
          </CardDescription>
        </div>
        <Button size="sm" onClick={() => ship.mutate()} disabled={!canTest || ship.isPending}>
          {ship.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudUpload className="h-4 w-4" />}
          Ship now
        </Button>
      </CardHeader>
      <CardContent>
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Verified (7d)" value={summary?.verifiedLast7d ?? 0} tone="good" />
            <Stat label="Failed (7d)" value={summary?.failedLast7d ?? 0} tone={summary?.failedLast7d ? "bad" : "muted"} />
            <Stat label="Unverified (7d)" value={summary?.unverifiedLast7d ?? 0} tone={summary?.unverifiedLast7d ? "warn" : "muted"} />
            <Stat label="Destination" value={summary?.enabled ? "S3" : summary?.configured ? "off" : "none"} />
            <div className="col-span-2 text-[11px] text-muted-foreground sm:col-span-4">
              Last verified copy: {whenIso(summary?.lastVerifiedCopyAt ?? null)}
              {summary?.lastVerifiedFile ? (
                <>
                  {" · "}
                  <span className="font-mono">{summary.lastVerifiedFile}</span>
                </>
              ) : null}
            </div>
          </div>
        )}
        {ship.data && ship.data.details.length > 0 && (
          <ul className="mt-3 space-y-1 text-[11px]">
            {ship.data.details.map((d) => (
              <li key={d.fileName} className="flex items-start gap-2">
                {d.ok ? (
                  <BadgeCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                )}
                <span className="font-mono">{d.fileName}</span>
                <span className="text-muted-foreground">
                  {formatBytes(d.bytes)} — {d.note}
                </span>
              </li>
            ))}
          </ul>
        )}
        {ship.data?.skipped && <p className="mt-3 text-[11px] text-muted-foreground">{ship.data.skipped}</p>}
      </CardContent>
    </Card>
  );
}

function Stat({ label, value, tone = "muted" }: { label: string; value: string | number; tone?: "good" | "bad" | "warn" | "muted" }) {
  const colour =
    tone === "good" ? "text-emerald-400" : tone === "bad" ? "text-destructive" : tone === "warn" ? "text-amber-400" : "text-foreground";
  return (
    <div className="rounded-lg border border-white/10 px-3 py-2.5">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={`text-xl font-semibold ${colour}`}>{value}</div>
    </div>
  );
}

// ── The bucket listing ───────────────────────────────────────────────────────

function RemoteBackupsCard({ canTest }: { canTest: boolean }) {
  const qc = useQueryClient();
  const [asked, setAsked] = useState(false);
  const listQ = useQuery({ queryKey: objectStoreKeys.backups, queryFn: fetchRemoteBackups, enabled: asked });
  const items = listQ.data ?? [];

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-lg flex items-center gap-2">
            <ListChecks className="h-5 w-5 text-sky-400" /> In the bucket
          </CardTitle>
          <CardDescription>
            A live listing of the configured prefix — not a database read. Every dump download is rate-limited and
            audited. To restore, use the recipe in docs/deployment.md.
          </CardDescription>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setAsked(true);
            void qc.invalidateQueries({ queryKey: objectStoreKeys.backups });
          }}
          disabled={listQ.isFetching}
        >
          <RefreshCw className={`h-4 w-4 ${listQ.isFetching ? "animate-spin" : ""}`} /> List bucket
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {!asked ? (
          <p className="text-[11px] text-muted-foreground">
            The bucket is only listed when you ask, because a listing is a live round trip outside the box. Nothing here
            shows objects outside the configured prefix.
          </p>
        ) : listQ.isLoading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : listQ.error ? (
          <p className="text-xs text-destructive">{(listQ.error as Error).message}</p>
        ) : items.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">No objects under the configured prefix yet.</p>
        ) : (
          <div className="overflow-auto rounded-lg border border-white/10">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/8 bg-white/3 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <th className="px-3 py-2.5">Object</th>
                  <th className="px-3 py-2.5">Size</th>
                  <th className="px-3 py-2.5">Modified</th>
                  <th className="px-3 py-2.5">Copy record</th>
                  <th className="px-3 py-2.5 text-right">Download</th>
                </tr>
              </thead>
              <tbody>
                {items.map((o) => (
                  <tr key={o.key} className="border-b border-white/5 align-top last:border-0">
                    <td className="px-3 py-2 font-mono text-xs">{o.fileName}</td>
                    <td className="px-3 py-2 text-xs">{formatBytes(o.bytes)}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">{whenIso(o.lastModified)}</td>
                    <td className="px-3 py-2 text-xs">
                      {!o.copy ? (
                        <span className="text-muted-foreground">no local record</span>
                      ) : (
                        <span className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={o.copy.status === "verified" ? "success" : "secondary"}>{o.copy.status}</Badge>
                          {o.copy.sizeMatches === true && <span className="text-emerald-400">size matches</span>}
                          {o.copy.sizeMatches === false && <span className="text-destructive">size MISMATCH</span>}
                          {o.copy.sizeMatches === null && <span className="text-muted-foreground">size unconfirmed</span>}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <a href={remoteBackupDownloadUrl(o.fileName)} className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
                        <Download className="h-3.5 w-3.5" /> save
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!canTest && <p className="text-[11px] text-muted-foreground">Shipping and testing need objectStore:test.</p>}
      </CardContent>
    </Card>
  );
}

// ── Copy records ─────────────────────────────────────────────────────────────

function CopyRecordsCard() {
  const copiesQ = useQuery({ queryKey: objectStoreKeys.copies, queryFn: fetchCopyRecords });
  const rows: CopyRecordDto[] = copiesQ.data ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">Copy records</CardTitle>
        <CardDescription>
          What RackMap recorded about each upload attempt, newest first. <code>verified</code> is a confirmed copy;
          everything else is only an attempt.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {copiesQ.isLoading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : copiesQ.error ? (
          <p className="text-xs text-destructive">{(copiesQ.error as Error).message}</p>
        ) : rows.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">No copy records yet.</p>
        ) : (
          <div className="overflow-auto rounded-lg border border-white/10">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/8 bg-white/3 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <th className="px-3 py-2.5">Dump</th>
                  <th className="px-3 py-2.5">Key</th>
                  <th className="px-3 py-2.5">Size</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Verified</th>
                  <th className="px-3 py-2.5">Deleted remotely</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.key}-${r.createdAt}`} className="border-b border-white/5 align-top last:border-0">
                    <td className="px-3 py-2 font-mono text-xs">{r.fileName}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground">{r.key}</td>
                    <td className="px-3 py-2 text-xs">{formatBytes(r.bytes)}</td>
                    <td className="px-3 py-2 text-xs">
                      <Badge
                        variant={
                          r.status === "verified" ? "success" : r.status === "failed" || r.status === "blocked" ? "destructive" : "secondary"
                        }
                      >
                        {r.status}
                      </Badge>
                      {r.error && <div className="mt-1 max-w-sm text-[10px] text-destructive/90">{r.error}</div>}
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">{whenIso(r.verifiedAt)}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">{whenIso(r.remoteDeletedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Retention ────────────────────────────────────────────────────────────────

function RetentionCard({ canPrune, configured }: { canPrune: boolean; configured: boolean }) {
  const qc = useQueryClient();
  const [olderThanDays, setOlderThanDays] = useState("");
  const [maxDeletes, setMaxDeletes] = useState("50");
  const [result, setResult] = useState<RetentionPruneResultDto | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const run = useMutation({
    mutationFn: (dryRun: boolean) =>
      runRetention({
        dryRun,
        ...(olderThanDays.trim() ? { olderThanDays: Number(olderThanDays) } : {}),
        ...(maxDeletes.trim() ? { maxDeletes: Number(maxDeletes) } : {}),
      }),
    onSuccess: (r) => {
      setResult(r);
      if (!r.dryRun) {
        toast.success(`${r.deleted.length} object${r.deleted.length === 1 ? "" : "s"} deleted${r.failed.length ? `, ${r.failed.length} failed` : ""}`);
        void qc.invalidateQueries({ queryKey: objectStoreKeys.all });
      }
    },
    onError: (e: Error) => toast.error(e.message, { duration: 10_000 }),
  });

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-lg flex items-center gap-2">
            <Trash2 className="h-5 w-5 text-amber-400" /> Retention
          </CardTitle>
          <CardDescription>
            Deletes objects under the configured prefix that are older than the cutoff. It never deletes outside the
            prefix, and a prefix that could mean the whole bucket is refused outright. If your provider has lifecycle
            rules, use those instead — they keep working when RackMap is down.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Older than (days)" hint="Blank = the configured retention. A one-day floor always applies.">
            <Input type="number" min={0} value={olderThanDays} onChange={(e) => setOlderThanDays(e.target.value)} placeholder="configured" />
          </Field>
          <Field label="Max deletions this run" hint="A misread configuration costs at most this many objects.">
            <Input type="number" min={1} value={maxDeletes} onChange={(e) => setMaxDeletes(e.target.value)} />
          </Field>
          <div className="flex items-end gap-2">
            <Button size="sm" variant="outline" onClick={() => run.mutate(true)} disabled={!configured || run.isPending}>
              {run.isPending && run.variables === true ? <Loader2 className="h-4 w-4 animate-spin" /> : <ListChecks className="h-4 w-4" />}
              Dry run
            </Button>
            <Button size="sm" variant="destructive" onClick={() => setConfirmOpen(true)} disabled={!canPrune || !configured || run.isPending}>
              {run.isPending && run.variables === false ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              Delete now
            </Button>
          </div>
        </div>

        {!canPrune && (
          <p className="text-[11px] text-muted-foreground">
            Dry runs need objectStore:read. Deleting objects needs objectStore:prune, which only the admin role has.
          </p>
        )}

        {result && (
          <div className="space-y-2 rounded-lg border border-white/10 bg-white/3 px-3.5 py-3 text-[11px]">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={result.dryRun ? "secondary" : "destructive"}>
                {result.dryRun ? "dry run — nothing deleted" : "deletions performed"}
              </Badge>
              <span className="font-mono text-[10px] text-muted-foreground">prefix: {result.prefix || "(refused)"}</span>
              <span className="text-muted-foreground">older than {whenIso(result.olderThan)}</span>
            </div>
            {result.refused && <p className="text-amber-300">Refused: {result.refused}</p>}
            {result.candidates.length === 0 && result.deleted.length === 0 && !result.refused ? (
              <p className="text-muted-foreground">No candidates older than the cutoff.</p>
            ) : null}
            {result.candidates.length > 0 && (
              <ul className="max-h-52 space-y-0.5 overflow-auto">
                {result.candidates.map((c) => (
                  <li key={c.key} className="flex items-center gap-2">
                    <span className="font-mono">{c.key}</span>
                    <span className="text-muted-foreground">
                      {formatBytes(c.bytes)} · {whenIso(c.lastModified)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {result.deleted.length > 0 && (
              <p className="text-emerald-400">
                Deleted {result.deleted.length}: <span className="font-mono">{result.deleted.slice(0, 5).join(", ")}</span>
                {result.deleted.length > 5 ? " …" : ""}
              </p>
            )}
            {result.failed.length > 0 && (
              <ul className="space-y-0.5 text-destructive">
                {result.failed.map((f) => (
                  <li key={f.key}>
                    <span className="font-mono">{f.key}</span> — {f.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete objects from the bucket?</AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              RackMap will delete objects under the configured prefix that are older than the cutoff, up to the per-run
              cap. This cannot be undone from RackMap. Run a dry run first if you have not today.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOpen(false);
                run.mutate(false);
              }}
            >
              Delete for real
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
