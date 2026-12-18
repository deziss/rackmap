import { describe, it, expect } from "vitest";
import { parseNet } from "../services/metrics.service.js";

// Two /proc/net/dev samples 1 s apart (rx bytes = col 1, tx bytes = col 9).
const S1 = [
  "  eth0: 1000000 1000 0 0 0 0 0 0 2000000 2000 0 0 0 0 0 0",
  "     lo: 500 5 0 0 0 0 0 0 500 5 0 0 0 0 0 0",
  "veth123: 4096 32 0 0 0 0 0 0 8192 64 0 0 0 0 0 0",
];
const S2 = [
  // eth0: +125 MB rx, +61 MB tx in one second (~1 Gb/s in, ~490 Mb/s out)
  "  eth0: 126000000 9000 0 0 0 0 0 0 81000000 9000 0 0 0 0 0 0",
  "     lo: 900 9 0 0 0 0 0 0 900 9 0 0 0 0 0 0",
  // veth123 counters went backwards (interface recreated) -> clamped to 0
  "veth123: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0",
  // appeared only in the second sample: no baseline, so no rate
  "newif0: 4242 42 0 0 0 0 0 0 4242 42 0 0 0 0 0 0",
];
const SPEEDS = ["eth0 1000", "veth123 -1"];

describe("parseNet", () => {
  it("computes per-second deltas, totals and link speed per interface", () => {
    const net = parseNet(S1, S2, SPEEDS);
    const eth0 = net.find((n) => n.iface === "eth0")!;
    expect(eth0.rxBytesPerSec).toBe(125_000_000);
    expect(eth0.txBytesPerSec).toBe(79_000_000);
    expect(eth0.rxBytesTotal).toBe(126_000_000);
    expect(eth0.txBytesTotal).toBe(81_000_000);
    expect(eth0.speedMbps).toBe(1000);
  });

  it("excludes loopback and interfaces with no baseline sample", () => {
    const ifaces = parseNet(S1, S2, SPEEDS).map((n) => n.iface);
    expect(ifaces).toContain("eth0");
    expect(ifaces).toContain("veth123");
    expect(ifaces).not.toContain("lo");
    expect(ifaces).not.toContain("newif0");
  });

  it("clamps counter resets to zero and reports unknown speed as null", () => {
    const veth = parseNet(S1, S2, SPEEDS).find((n) => n.iface === "veth123")!;
    expect(veth.rxBytesPerSec).toBe(0);
    expect(veth.txBytesPerSec).toBe(0);
    // "-1" (driver does not report) is not a speed.
    expect(veth.speedMbps).toBeNull();
  });

  it("tolerates a missing speed section entirely", () => {
    const net = parseNet(S1, S2, []);
    expect(net.every((n) => n.speedMbps === null)).toBe(true);
  });
});
