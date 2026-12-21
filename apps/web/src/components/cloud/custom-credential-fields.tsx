import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Credential-bag keys the `custom` dialect understands, in form order.
 * Mirrors CUSTOM_SYNC_KEYS in @inv/shared — a name here the adapter doesn't
 * read would silently do nothing, so keep the two in step. */
export const CUSTOM_CREDENTIAL_KEYS = [
  "url",
  "token",
  "authHeader",
  "authValue",
  "itemsPath",
  "idPath",
  "namePath",
  "publicIpPath",
  "privateIpPath",
  "statePath",
  "regionPath",
  "typePath",
  "pageParam",
  "pageSize",
  "pageSizeParam",
  "pageStart",
  "regionParam",
  "extraQuery",
  "headers",
] as const;

const FIELDS: { key: string; label: string; placeholder: string; secret?: boolean }[] = [
  { key: "url", label: "API endpoint (url)", placeholder: "https://api.example.com/servers" },
  { key: "token", label: "Token", placeholder: "secret", secret: true },
  { key: "authHeader", label: "Auth header (optional)", placeholder: "Authorization" },
  { key: "authValue", label: "Auth value template (optional)", placeholder: "Bearer {{token}}" },
  { key: "itemsPath", label: "Items path", placeholder: "servers" },
  { key: "idPath", label: "ID path", placeholder: "id" },
  { key: "namePath", label: "Name path", placeholder: "name" },
  { key: "publicIpPath", label: "Public IP path", placeholder: "public_net.ipv4.ip" },
  { key: "privateIpPath", label: "Private IP path", placeholder: "private_net.0.ip" },
  { key: "statePath", label: "State path", placeholder: "status" },
  { key: "regionPath", label: "Region path", placeholder: "datacenter.name" },
  { key: "typePath", label: "Type path", placeholder: "server_type.name" },
  { key: "pageParam", label: "Page param (optional)", placeholder: "page" },
  { key: "pageSize", label: "Page size (optional)", placeholder: "100" },
  { key: "pageSizeParam", label: "Page size param (optional)", placeholder: "per_page" },
  { key: "pageStart", label: "Page start (optional)", placeholder: "1" },
  { key: "regionParam", label: "Region param (optional)", placeholder: "region" },
  { key: "extraQuery", label: "Extra query (optional)", placeholder: "type=instance" },
  { key: "headers", label: "Extra headers JSON (optional)", placeholder: '{"x-account":"prod"}' },
];

/**
 * Inputs for the `custom` (generic REST) cloud-sync dialect. The field mapping
 * IS part of the credential — it lives in the same sealed bag — so every
 * field flows through the caller's `values` object. Blank inputs are dropped
 * by compactCustomBag(); the adapter then applies the hetzner-shaped defaults
 * named in each placeholder.
 */
export function CustomCredentialFields({
  idPrefix,
  values,
  onChange,
}: {
  idPrefix: string;
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        {FIELDS.map((f) => (
          <div key={f.key} className="space-y-1">
            <Label htmlFor={`${idPrefix}-${f.key}`} className="text-xs">
              {f.label}
            </Label>
            <Input
              id={`${idPrefix}-${f.key}`}
              type={f.secret ? "password" : "text"}
              autoComplete="off"
              placeholder={f.placeholder}
              value={values[f.key] ?? ""}
              onChange={(e) => onChange(f.key, e.target.value)}
            />
          </div>
        ))}
      </div>
      <details className="rounded-md border border-white/10 bg-white/5 px-3 py-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">How the mapping works</summary>
        <ul className="mt-2 list-disc space-y-1 pl-4">
          <li>
            Request: GET url with <code>Authorization: Bearer &lt;token&gt;</code>. Override via the optional auth
            header / value fields; <code>{"{{token}}"}</code> in the value expands to the token.
          </li>
          <li>
            Paths are dot-separated into the JSON response; a numeric segment indexes an array, e.g.{" "}
            <code>data.items.0.public_ip</code>.
          </li>
          <li>
            Empty fields fall back to the Hetzner shape (<code>servers</code> / <code>id</code> / <code>name</code>,
            no paging). A wrong items path fails the sync loudly rather than importing zero servers.
          </li>
          <li>Paging stops at a short page, a repeated id, or 50 pages.</li>
          <li>The URL must be https and passes the same CLOUD_SYNC allowlist as the built-in providers.</li>
        </ul>
      </details>
    </div>
  );
}

/** Drop keys the operator left blank; returns null when nothing was filled. */
export function compactCustomBag(values: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const key of CUSTOM_CREDENTIAL_KEYS) {
    const v = (values[key] ?? "").trim();
    if (v !== "") out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}
