import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The restore recipe in docs/deployment.md is not prose you can trust by reading
 * it: it is the only documented way to get a dump back out of a bucket on a
 * machine where RackMap's own database is gone. So the script it prints is a real
 * file in the repo (`apps/api/scripts/fetch-object.ts`, typechecked with the rest
 * of the API) and this test asserts the documentation still prints THAT file.
 *
 * It caught drift once while being written. A recipe that has silently diverged
 * from the code is worse than no recipe, because it is followed with confidence.
 */

// src/tests → apps/api → apps → repository root.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const scriptPath = path.join(repoRoot, "apps/api/scripts/fetch-object.ts");
const docPath = path.join(repoRoot, "docs/deployment.md");

function documentedScript(): string {
  const doc = readFileSync(docPath, "utf8");
  const m = doc.match(/```ts\n(\/\/ apps\/api\/scripts\/fetch-object\.ts.*?)\n```/s);
  if (!m) throw new Error("docs/deployment.md no longer contains the fetch-object.ts block");
  return `${m[1]}\n`;
}

describe("the documented restore script", () => {
  it("exists in the repo", () => {
    expect(readFileSync(scriptPath, "utf8").length).toBeGreaterThan(500);
  });

  it("is printed verbatim in docs/deployment.md", () => {
    expect(documentedScript()).toBe(readFileSync(scriptPath, "utf8"));
  });

  it("uses the guarded request path and RackMap's signer, never fetch or an SDK", () => {
    const src = readFileSync(scriptPath, "utf8");
    // The point of the script being an app script is that it goes through the ONE
    // outbound guard: a version that used global fetch would bypass the address
    // checks and quietly teach operators a dangerous recipe.
    expect(src).toContain('from "../src/lib/outbound-http.js"');
    expect(src).toContain('from "../src/lib/aws-sigv4.js"');
    expect(src).toContain("objectRequest(");
    expect(src).toContain("signRequest(");
    expect(src).not.toMatch(/\bfetch\(/);
    expect(src).not.toMatch(/@aws-sdk|aws-sdk/);
    // Signed bytes must be wire bytes: no UNSIGNED-PAYLOAD escape hatch.
    expect(src).not.toContain("UNSIGNED-PAYLOAD");
  });

  it("cannot write a truncated dump", () => {
    const src = readFileSync(scriptPath, "utf8");
    expect(src).toContain("maxBytesExceeded");
    expect(src).toContain("binary: true");
    // Both a size overflow and a non-200 must exit before writeFileSync.
    const write = src.indexOf("writeFileSync(out");
    expect(src.indexOf("maxBytesExceeded")).toBeLessThan(write);
    expect(src.indexOf("res.status !== 200")).toBeLessThan(write);
  });
});
