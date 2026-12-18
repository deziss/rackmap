import { describe, it, expect } from "vitest";
import { diffContainerScans } from "../services/containers/collect.service.js";
import type { ParsedContainerRow } from "../services/containers/parse.js";

/** Change-log diff (T2-13): added/removed/restarted, and what is NOT a change. */

function row(over: Partial<ParsedContainerRow> & Pick<ParsedContainerRow, "containerId">): ParsedContainerRow {
  return {
    name: "c",
    runtime: "docker",
    image: "img:1",
    imageBase: "img",
    imageTag: "1",
    state: "running",
    statusLine: null,
    health: null,
    restarts: 0,
    startedAt: null,
    createdAt: null,
    ports: [],
    mounts: [],
    composeProject: null,
    composeDir: null,
    ...over,
  };
}

describe("diffContainerScans", () => {
  it("sees added, removed and restarted", () => {
    const prev = [row({ containerId: "aaaa", name: "keep", restarts: 2 }), row({ containerId: "bbbb", name: "gone", restarts: 0 })];
    const next = [row({ containerId: "aaaa", name: "keep", restarts: 5 }), row({ containerId: "cccc", name: "new", restarts: 0 })];
    const events = diffContainerScans(prev, next);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "restarted", containerId: "aaaa", restartDelta: 3 }),
        expect.objectContaining({ kind: "added", containerId: "cccc", restartDelta: null }),
        expect.objectContaining({ kind: "removed", containerId: "bbbb" }),
      ]),
    );
    expect(events).toHaveLength(3);
  });

  it("null restarts never produce a restart event (runtime did not answer)", () => {
    const events = diffContainerScans([row({ containerId: "aaaa", restarts: null })], [row({ containerId: "aaaa", restarts: 7 })]);
    expect(events).toHaveLength(0);
    const back = diffContainerScans([row({ containerId: "aaaa", restarts: 7 })], [row({ containerId: "aaaa", restarts: null })]);
    expect(back).toHaveLength(0);
  });

  it("a re-created container (new id) is added+removed, never a big restart", () => {
    const events = diffContainerScans([row({ containerId: "aaaa", name: "x", restarts: 3 })], [row({ containerId: "dddd", name: "x", restarts: 3 })]);
    expect(events.map((e) => e.kind).sort()).toEqual(["added", "removed"]);
  });

  it("same id under a different runtime is a different identity", () => {
    const events = diffContainerScans([row({ containerId: "aaaa", runtime: "docker" })], [row({ containerId: "aaaa", runtime: "podman" })]);
    expect(events.map((e) => e.kind).sort()).toEqual(["added", "removed"]);
  });

  it("restarting DOWN (kept id, reset counter) yields nothing, not a negative", () => {
    const events = diffContainerScans([row({ containerId: "aaaa", restarts: 9 })], [row({ containerId: "aaaa", restarts: 0 })]);
    expect(events).toHaveLength(0);
  });
});
