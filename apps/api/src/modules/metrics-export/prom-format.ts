/**
 * The Prometheus text exposition format (version 0.0.4), as a tiny renderer.
 *
 * Split out of metrics-export.routes.ts so the GPU/inference series live in
 * their own module without duplicating the escaping rules — getting an
 * unescaped quote into a label value breaks the *whole* scrape, not one metric.
 */

export type Sample = { labels?: Record<string, string>; value: number };

/** Escape a Prometheus label value per the exposition format. */
export function escapeLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"')
    // The format defines no other escapes; a raw CR or NUL confuses some parsers.
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ");
}

/**
 * One `# HELP` / `# TYPE` block plus its samples. Non-finite values are dropped
 * rather than rendered: `NaN` is not valid in the exposition format and one bad
 * line makes every subsequent line unusable to the scraper.
 */
export function renderMetric(name: string, help: string, type: "gauge" | "counter", samples: Sample[]): string {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  for (const { labels, value } of samples) {
    if (!Number.isFinite(value)) continue;
    const labelPart =
      labels && Object.keys(labels).length > 0
        ? "{" + Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",") + "}"
        : "";
    lines.push(`${name}${labelPart} ${value}`);
  }
  return lines.join("\n");
}

/**
 * One sample per known status, zero-filled, plus any status the database holds
 * that the constants do not know yet. A status that drops to zero then reads 0
 * rather than vanishing, so dashboards and alerts on it keep working.
 */
export function byStatus(known: readonly string[], rows: Array<{ status: string; _count: { _all: number } }>): Sample[] {
  const counts = new Map<string, number>(known.map((s) => [s, 0]));
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + row._count._all);
  return [...counts].map(([status, value]) => ({ labels: { status }, value }));
}

/** Drops blocks that have a header but no samples, keeping the scrape tidy. */
export function dropEmpty(blocks: string[]): string[] {
  return blocks.filter((b) => b.split("\n").length > 2);
}
