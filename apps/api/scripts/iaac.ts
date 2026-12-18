// apps/api/scripts/iaac.ts
// RackMap Infrastructure-as-Code CLI. Sends a rackmap.yaml file to the API's
// /api/v1/iaac endpoints: plan (dry run, always first), apply (needs --yes),
// and --pull (export the live inventory to a secret-free rackmap.yaml).
//
//   RM_API_URL=https://rackmap.example.com RM_API_KEY=rm_live_xxx \
//     pnpm iaac plan rackmap.yaml
//     pnpm iaac apply rackmap.yaml --prune --yes
//     pnpm iaac pull --out rackmap.yaml [--location DC1] [--tag web]
//
// Env: RM_API_URL (default http://localhost:3000), RM_API_KEY (required; a
// Bearer API key whose user needs iaac.read / iaac.plan / iaac.apply).
// The file never holds secrets: credentials are `vault:` references by name.
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const API_URL = (process.env.RM_API_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const API_KEY = process.env.RM_API_KEY;

function usage(msg?: string): never {
  if (msg) console.error(`iaac: ${msg}`);
  console.error(
    [
      "usage:",
      "  iaac plan  <file.yaml> [--prune]",
      "  iaac apply <file.yaml> [--prune] --yes",
      "  iaac pull  [--out file.yaml] [--location NAME] [--tag TAG]",
      "  iaac runs",
      "",
      "env: RM_API_URL (default http://localhost:3000), RM_API_KEY (required)",
    ].join("\n"),
  );
  process.exit(2);
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = new Set(argv.filter((a) => a.startsWith("--")));
function flagValue(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
const positional = argv.slice(1).filter((a) => !a.startsWith("--"));
// A --out value is not a positional file argument.
if (flagValue("out")) {
  const idx = positional.indexOf(flagValue("out") as string);
  if (idx >= 0) positional.splice(idx, 1);
}

if (!API_KEY) usage("RM_API_KEY must be set");
if (!cmd || !["plan", "apply", "pull", "runs"].includes(cmd)) usage();

async function api(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  return res;
}

async function jsonOrExit<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    let pretty = text;
    try {
      const j = JSON.parse(text) as { error?: string; message?: string };
      pretty = j.error ?? j.message ?? text;
    } catch {
      /* keep raw */
    }
    console.error(`iaac: ${res.status} ${res.statusText} — ${pretty}`);
    process.exit(1);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    console.error("iaac: expected JSON, got non-JSON response");
    process.exit(1);
  }
}

interface PlanView {
  planId: string;
  counts: Record<string, number>;
  warnings: string[];
  items: { kind: string; key: string; plan: string; reason: string | null }[];
}

const PLAN_LABEL: Record<string, string> = {
  create: "+ create",
  update: "~ update",
  restore: "~ restore",
  delete: "- DELETE",
  protected: "# keep",
  "no-op": "= noop",
  skip: "! skip",
};

function printPlan(p: PlanView): void {
  const shown = p.items.filter((i) => i.plan !== "no-op");
  for (const it of shown) {
    const label = PLAN_LABEL[it.plan] ?? it.plan;
    const reason = it.reason ? `  (${it.reason})` : "";
    console.log(`  ${label.padEnd(9)} ${it.kind.padEnd(17)} ${it.key}${reason}`);
  }
  const c = p.counts;
  console.log(
    `\n  total: ${c.create ?? 0} to create, ${c.update ?? 0} to update, ` +
      `${c.restore ?? 0} to restore, ${c.delete ?? 0} to delete, ` +
      `${c.protected ?? 0} kept (prune off), ${c.skip ?? 0} skipped, ${c.noop ?? 0} unchanged.`,
  );
  for (const w of p.warnings ?? []) console.error(`iaac warning: ${w}`);
  console.log(`  plan id: ${p.planId}`);
}

function readFileArg(): string {
  const file = positional[0];
  if (!file) usage("a rackmap.yaml file argument is required");
  try {
    return readFileSync(resolve(file), "utf8");
  } catch {
    console.error(`iaac: cannot read ${file}`);
    process.exit(1);
  }
}

if (cmd === "plan") {
  const body: Record<string, unknown> = { text: readFileArg() };
  if (flags.has("--prune")) body.prune = true;
  const res = await api("/api/v1/iaac/plan", { method: "POST", body: JSON.stringify(body) });
  printPlan(await jsonOrExit<PlanView>(res));
} else if (cmd === "apply") {
  if (!flags.has("--yes")) {
    usage("apply is a mutating operation; pass --yes to confirm you intend to change the database");
  }
  const body: Record<string, unknown> = { text: readFileArg(), confirm: true };
  if (flags.has("--prune")) body.prune = true;
  const planRes = await api("/api/v1/iaac/plan", { method: "POST", body: JSON.stringify(body) });
  const plan = await jsonOrExit<PlanView>(planRes);
  printPlan(plan);
  if ((plan.counts.delete ?? 0) > 0 && !flags.has("--prune")) {
    console.error("iaac: this plan deletes rows. Add --prune to allow deletions.");
    process.exit(1);
  }
  const res = await api("/api/v1/iaac/apply", {
    method: "POST",
    body: JSON.stringify({ planId: plan.planId, confirm: true, prune: flags.has("--prune") || undefined }),
  });
  const run = await jsonOrExit<{
    status: string;
    counts: Record<string, number>;
    results: { kind: string; key: string; status: string; reason: string | null; plan: string }[];
  }>(res);
  const bad = run.results.filter((i) => i.status !== "applied" && i.plan !== "no-op");
  for (const it of bad) {
    console.error(`  ${it.status}  ${it.kind} ${it.key}${it.reason ? `  (${it.reason})` : ""}`);
  }
  console.log(`\n  run ${run.status}: ${JSON.stringify(run.counts)}`);
  process.exit(run.status === "completed" ? 0 : 1);
} else if (cmd === "pull") {
  const q = new URLSearchParams();
  const loc = flagValue("location");
  const tag = flagValue("tag");
  if (loc) q.set("location", loc);
  if (tag) q.set("tag", tag);
  const res = await api(`/api/v1/iaac/export${q.size ? `?${q}` : ""}`, { method: "GET" });
  if (!res.ok) await jsonOrExit(res);
  const text = await res.text();
  const out = flagValue("out") ?? "rackmap.yaml";
  writeFileSync(resolve(out), text, "utf8");
  console.log(`iaac: wrote ${basename(resolve(out))} (${Buffer.byteLength(text)} bytes). Export is secret-free.`);
} else if (cmd === "runs") {
  const res = await api("/api/v1/iaac/runs");
  const page = await jsonOrExit<{
    items: { planId: string; status: string; requestedByEmail: string | null; startedAt: string }[];
    total: number;
  }>(res);
  for (const r of page.items) {
    console.log(`${r.planId}  ${r.startedAt}  ${(r.requestedByEmail ?? "?").padEnd(28)} ${r.status}`);
  }
  if (page.items.length === 0) console.log("(no IaC runs recorded)");
}
