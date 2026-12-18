import { describe, it, expect } from "vitest";
import { findSecretKeys, validateRackmapDocument } from "@inv/shared";
import {
  canonicalJson,
  documentHash,
  intakeRackmapText,
  intakeRackmapValue,
  IacDocumentError,
} from "../services/iaac/iaac.store.js";

/**
 * rackmap.yaml intake: parse → secret scan → Zod, in that order (T4-IaC).
 *
 * The property that matters commercially: an inventory file is meant to be
 * committed to Git, so the intake layer is what keeps it safe to commit. No
 * password may pass, no rejected value may be echoed back, and the shape
 * errors must name the PATH so a human can fix line-level mistakes.
 */

const ok = (s: string) => intakeRackmapText(s).doc;

const issuesOf = (fn: () => unknown): { path: string; message: string }[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof IacDocumentError) return e.issues;
    throw e;
  }
  throw new Error("expected IacDocumentError");
};

const MINIMAL = `
version: 1
locations:
- name: dc1
`;

describe("rackmap intake: version + shape", () => {
  it("accepts the smallest possible file and defaults the six lists", () => {
    const doc = ok(MINIMAL);
    expect(doc.version).toBe(1);
    expect(doc.locations).toEqual([{ name: "dc1" }]);
    expect(doc.servers).toEqual([]);
    expect(doc.tags).toEqual([]);
    expect(doc.services).toEqual([]);
    expect(doc.racks).toEqual([]);
    expect(doc.maintenanceWindows).toEqual([]);
  });

  it("rejects a missing or wrong version instead of guessing", () => {
    expect(issuesOf(() => ok("locations: []"))).toHaveLength(0 === 0 ? 1 : 1);
    expect(issuesOf(() => ok("version: 2")).length).toBeGreaterThan(0);
  });

  it("rejects a non-mapping document", () => {
    expect(() => ok("- a\n- b")).toThrow(/mapping/i);
    expect(() => intakeRackmapValue("nonsense" as never)).toThrow(/mapping/i);
    expect(() => intakeRackmapValue(null)).toThrow(/mapping/i);
  });

  it("unknown TOP-LEVEL keys warn but still apply (a v2 file must not break a v1 apply)", () => {
    const r = intakeRackmapText(`version: 1\ntags: []\nfutureThing:\n  enabled: true\n`);
    expect(r.warnings.join(" ")).toMatch(/futureThing/);
    // the doc is still usable and clean
    expect(r.doc.tags).toEqual([]);
  });

  it("unknown INNER keys are ignored, not refused — a deliberate forward-compat call", () => {
    // Documented in the schema header: strict object mode is OFF on purpose so
    // a v2 field never bricks a v1 install. The cost (a typo'd field is
    // silently ignored) is stated in docs/iac.md.
    const r = intakeRackmapValue({ version: 1, tags: [{ name: "t", colr: "#fff000" }] });
    expect(r.doc.tags).toEqual([{ name: "t" }]); // color stays absent (nullish)
  });

  it("duplicate reconciliation keys are refused with the key named", () => {
    const i = issuesOf(() =>
      ok(`version: 1
servers:
- hostname: a.example.com
  ip: 10.0.0.1
- hostname: a.example.com
  ip: 10.0.0.2
`),
    );
    expect(JSON.stringify(i)).toMatch(/a\.example\.com/);
  });

  it("rack keys collide per location but not across locations", () => {
    expect(() =>
      ok(`version: 1
locations:
- name: a
- name: b
racks:
- name: r1
  location: a
- name: r1
  location: b
`),
    ).not.toThrow();
    expect(issuesOf(() =>
      ok(`version: 1
locations:
- name: a
racks:
- name: r1
  location: a
- name: r1
  location: a
`),
    ).length).toBeGreaterThan(0);
  });
});

describe("rackmap intake: field rules", () => {
  it("a server needs hostname and ip; defaults fill the rest", () => {
    const doc = ok(`version: 1
servers:
- hostname: h1
  ip: 10.0.0.5
`);
    expect(doc.servers[0]).toMatchObject({ hostname: "h1", ip: "10.0.0.5", username: "root", sshPort: 22, environment: "on-premise" });
  });

  it("sshPort and heightU ranges are enforced", () => {
    expect(issuesOf(() => ok("version: 1\nservers:\n- hostname: h\n  ip: 1.1.1.1\n  sshPort: 0")).length).toBeGreaterThan(0);
    expect(issuesOf(() => ok("version: 1\nlocations:\n- name: l\nracks:\n- name: r\n  location: l\n  heightU: 999")).length).toBeGreaterThan(0);
  });

  it("tag colors must be #rrggbb", () => {
    expect(() => ok('version: 1\ntags:\n- name: t\n  color: "#0a1B2c"')).not.toThrow();
    expect(issuesOf(() => ok('version: 1\ntags:\n- name: t\n  color: "red"')).length).toBeGreaterThan(0);
    expect(issuesOf(() => ok('version: 1\ntags:\n- name: t\n  color: "#fff"')).length).toBeGreaterThan(0);
  });

  it("the credential field accepts vault: refs only", () => {
    const doc = ok('version: 1\nservers:\n- hostname: h\n  ip: 1.1.1.1\n  credential: "vault:ssh/h1"');
    expect(doc.servers[0]!.credential).toBe("vault:ssh/h1");
    expect(issuesOf(() => ok('version: 1\nservers:\n- hostname: h\n  ip: 1.1.1.1\n  credential: "hunter2"')).length).toBeGreaterThan(0);
  });

  it("window kind/date semantics are the PLANNER's job, not the schema's (stated split)", () => {
    const oneOffNoEnd = validateRackmapDocument({ version: 1, maintenanceWindows: [{ name: "w", kind: "one_off", startsAt: "2026-01-01T00:00:00Z", scope: "all" }] });
    expect(oneOffNoEnd.ok).toBe(true); // planner turns this into a skip with a reason
    const badDate = validateRackmapDocument({ version: 1, maintenanceWindows: [{ name: "w", kind: "recurring", recurrence: "daily at 03:00", startsAt: "notadate", scope: "all" }] });
    expect(badDate.ok).toBe(true); // "is this a date" is also the planner's answer
  });
});

describe("rackmap intake: secrets never pass", () => {
  const cases: [string, string][] = [
    ["password", "password: hunter2"],
    ["Password capitalised", "Password: x"],
    ["passwd", "passwd: x"],
    ["sshPassword", "sshPassword: x"],
    ["api_key", "api_key: x"],
    ["apiKey", "apiKey: x"],
    ["private_key", "private_key: x"],
    ["token", "token: x"],
    ["authToken", "authToken: x"],
    ["bearer", "bearer: x"],
    ["passphrase", "passphrase: x"],
    ["secret", "dbSecret: x"],
    ["otp", "otp: x"],
    ["pin", "pin: 1234"],
    ["dek", "dek: x"],
  ];

  for (const [label, line] of cases) {
    it(`refuses a ${label} anywhere in the tree`, () => {
      expect(issuesOf(() => intakeRackmapValue({ version: 1, servers: [{ hostname: "h", ip: "1.1.1.1", [line.split(":")[0]!]: "s3cr3t" }] })).length).toBeGreaterThan(0);
      expect(findSecretKeys({ x: { y: { [line.split(":")[0]!]: 1 } } }).length).toBeGreaterThan(0);
    });
  }

  it("names the PATH, never the value", () => {
    const issues = issuesOf(() =>
      intakeRackmapValue({ version: 1, servers: [{ hostname: "h", ip: "1.1.1.1", password: "SuperSecret123!" }] }),
    );
    const serialized = JSON.stringify({ issues });
    expect(serialized).toMatch(/servers\.0\.password/);
    expect(serialized).not.toMatch(/SuperSecret123/);
  });

  it("the secret scan runs BEFORE the schema, so a typo'd secret is still refused", () => {
    // `password` on a tag is not even a schema field; the deny-list is what stops it.
    const issues = issuesOf(() => intakeRackmapValue({ version: 1, tags: [{ name: "t", password: "x" }] }));
    expect(JSON.stringify(issues)).toMatch(/password/);
  });

  it("a word containing a pattern inside a VALUE is harmless", () => {
    expect(() =>
      intakeRackmapText(`version: 1\ntags:\n- name: token-service\n  description: "handles password rotation"\n`),
    ).not.toThrow();
  });

  it("vault: refs are the sanctioned way to reference a credential", () => {
    const doc = intakeRackmapValue({ version: 1, servers: [{ hostname: "h", ip: "1.1.1.1", credential: "vault:ssh/h" }] });
    expect(doc.doc.servers[0]!.credential).toBe("vault:ssh/h");
  });
});

describe("rackmap intake: hashing + canonical JSON", () => {
  it("key order and list order are normalised in the hash input", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [1, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[1,{"y":2,"z":1}],"d":2},"b":1}',
    );
  });

  it("two documents that mean the same hash the same", () => {
    const a = documentHash(ok("version: 1\nlocations:\n- name: dc1\n"));
    const b = documentHash(ok("version: 1\n# a comment changes nothing\nlocations:\n- name: dc1\n"));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("one changed field changes the hash", () => {
    const a = documentHash(ok("version: 1\nlocations:\n- name: dc1\n"));
    const b = documentHash(ok("version: 1\nlocations:\n- name: dc2\n"));
    expect(a).not.toBe(b);
  });
});
