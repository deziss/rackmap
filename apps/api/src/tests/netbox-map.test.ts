import { describe, it, expect } from "vitest";
import {
  NEW_REF,
  isNewRef,
  netboxFace,
  payloadEquals,
  planDevice,
  planIpAddress,
  planRack,
  planService,
  planSite,
  planTag,
  serverAddressKind,
  siteNameOf,
  sortOps,
  tagSlug,
  type RemoteRef,
  type SyncSourceRow,
} from "../services/netbox/netbox.map.js";

/**
 * The mapping contract (T3-A): each RackMap shape → the EXACT payload NetBox
 * would receive, and the exact skip reason when there is no honest mapping.
 * These are the assertions a NetBox admin should read before trusting a sync.
 */

const SITE: RemoteRef = { id: 7 };
const ROLE: RemoteRef = { id: 3 };
const TYPE: RemoteRef = { id: 11 };

describe("siteNameOf / face / slug / address kind", () => {
  it("honours the per-location site mapping, falls back to the Location name", () => {
    expect(siteNameOf("Mumbai DC", 4, null)).toBe("Mumbai DC");
    expect(siteNameOf("Mumbai DC", 4, { "4": "DC-MUM-01" })).toBe("DC-MUM-01");
    expect(siteNameOf("Mumbai DC", 4, { "5": "Other" })).toBe("Mumbai DC");
    expect(siteNameOf("Mumbai DC", 4, { "4": "  " })).toBe("Mumbai DC");
  });
  it("maps rackFace: back→rear, everything else→front (both has no equivalent)", () => {
    expect(netboxFace("back")).toBe("rear");
    expect(netboxFace("front")).toBe("front");
    expect(netboxFace("both")).toBe("front");
    expect(netboxFace(null)).toBe("front");
  });
  it("slugifies tag names; nothing survives as an empty slug", () => {
    expect(tagSlug("Kubernetes")).toBe("kubernetes");
    expect(tagSlug("GPU Node!!")).toBe("gpu-node");
    expect(tagSlug("!!!")).toBeNull();
  });
  it("classifies v4/v6 and refuses hostnames", () => {
    expect(serverAddressKind("10.0.0.5")).toBe("v4");
    expect(serverAddressKind("fe80::1")).toBe("v6");
    expect(serverAddressKind("srv01.corp.local")).toBeNull();
    expect(serverAddressKind(" 10.0.0.5 ")).toBe("v4");
  });
});

describe("planSite", () => {
  it("unmapped → create with exactly {name}", () => {
    const op = planSite("Mumbai DC", "site:4", "Mumbai DC", null, null);
    expect(op).toMatchObject({ planned: "create", payload: { name: "Mumbai DC" }, remoteId: null, order: 1 });
  });
  it("mapped+matching → no-op; mapped+different name → update; mapped+404 → re-create", () => {
    expect(planSite("Mumbai DC", "site:4", "Mumbai DC", SITE, { name: "Mumbai DC" }).planned).toBe("no-op");
    const up = planSite("Mumbai DC-2", "site:4", "Mumbai DC-2", SITE, { name: "Mumbai DC" });
    expect(up).toMatchObject({ planned: "update", payload: { name: "Mumbai DC-2" }, remoteId: 7 });
    const re = planSite("Mumbai DC", "site:4", "Mumbai DC", SITE, null);
    expect(re.planned).toBe("create");
    expect(re.reason).toMatch(/no longer exists/i);
  });
});

describe("planTag (adoption, never duplicates)", () => {
  it("existing remote tag with no map row → adopted as no-op pointing at it", () => {
    const op = planTag("gpu", "tag:9", null, null, { id: 42, name: "gpu" });
    expect(op).toMatchObject({ planned: "no-op", remoteId: 42 });
  });
  it("unmapped and nonexistent remotely → create with exactly {name}", () => {
    expect(planTag("gpu", "tag:9", null, null, null)).toMatchObject({ planned: "create", payload: { name: "gpu" } });
  });
});

describe("planRack", () => {
  const row: SyncSourceRow = { kind: "rack", id: 3, label: "R04", data: { name: "R04", code: "R04x", heightU: 42, locationId: 4 } };
  it("maps name/facility_id/u_height/site; second identical run is a no-op", () => {
    const create = planRack(row, null, null, SITE);
    expect(create).toMatchObject({ planned: "create", order: 2 });
    expect(create!.payload).toEqual({ name: "R04", facility_id: "R04x", u_height: 42, site: { id: 7 } });
    const noop = planRack(row, SITE, { name: "R04", facility_id: "R04x", u_height: 42, site: { id: 7 } }, SITE);
    expect(noop.planned).toBe("no-op");
  });
  it("carries a same-run create marker as the site FK in the payload", () => {
    const op = planRack(row, null, null, NEW_REF("site:4"));
    expect(op.payload).toMatchObject({ site: { $rackmap_new: "site:4" } });
  });
  it("no site → skip with a stated reason (never an orphan rack)", () => {
    const op = planRack(row, null, null, null);
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/no NetBox site/i);
  });
});

describe("planDevice (never invents types/roles; tags only on create)", () => {
  const input = {
    serverId: 5,
    hostname: "web01",
    rackUnitStart: 12,
    rackSize: 2,
    rackFace: "front",
    tagNames: ["GPU Node", "Kubernetes"],
    serverTypeName: "PowerEdge R750",
  };
  it("create payload is the exact contract", () => {
    const op = planDevice(input, { id: 20 }, TYPE, ROLE, null, null, SITE, { id: 30 }, true);
    expect(op.planned).toBe("create");
    expect(op.payload).toEqual({
      name: "web01",
      device_type: { id: 11 },
      device_role: { id: 3 },
      site: { id: 7 },
      rack: { id: 20 },
      position: 12,
      face: "front",
      primary_ip4: { id: 30 },
      tags: ["gpu-node", "kubernetes"],
    });
  });
  it("matching remote → no-op (idempotency); renamed remote → update without tags", () => {
    const remote = {
      name: "web01",
      device_type: { id: 11 },
      device_role: { id: 3 },
      rack: { id: 20 },
      position: 12,
      face: "front",
      primary_ip4: { id: 30 },
    };
    expect(planDevice(input, { id: 20 }, TYPE, ROLE, { id: 50 }, remote, SITE, { id: 30 }, true).planned).toBe("no-op");
    const up = planDevice({ ...input, hostname: "web01-new" }, { id: 20 }, TYPE, ROLE, { id: 50 }, remote, SITE, { id: 30 }, true);
    expect(up.planned).toBe("update");
    expect(up.payload).not.toHaveProperty("tags"); // a human's NetBox-side tags are never clobbered
  });
  it("missing device_type → skip that says RackMap does not invent device types", () => {
    const op = planDevice(input, { id: 20 }, null, ROLE, null, null, SITE, null, true);
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/does not invent device types/);
    expect(op.reason).toMatch(/PowerEdge R750/);
  });
  it("missing device_role → skip, explicitly not created", () => {
    const op = planDevice(input, { id: 20 }, TYPE, null, null, null, SITE, null, true);
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/device_role does not exist/i);
  });
  it("rack assigned but unplannable → skip rather than an unplaced device", () => {
    const op = planDevice(input, null, TYPE, ROLE, null, null, SITE, null, true);
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/could not be planned/i);
  });
  it("no rack at all → created unplaced with position/face null", () => {
    const op = planDevice(input, null, TYPE, ROLE, null, null, SITE, null, false);
    expect(op.planned).toBe("create");
    expect(op.payload).toMatchObject({ rack: null, position: null, face: null });
  });
  it("no asset_tag is ever sent (RackMap models none; the plan stays honest)", () => {
    const op = planDevice(input, null, TYPE, ROLE, null, null, SITE, null, false);
    expect(op.payload).not.toHaveProperty("asset_tag");
  });
});

describe("planIpAddress (immutability is the rule)", () => {
  const input = { serverId: 5, hostname: "web01", ip: "10.0.0.5", dnsName: "web01.corp.local" };
  it("create uses a /32 for v4, /128 for v6, with dns_name", () => {
    expect(planIpAddress(input, null, null, null).payload).toEqual({ address: "10.0.0.5/32", dns_name: "web01.corp.local" });
    expect(planIpAddress({ ...input, ip: "fe80::2" }, null, null, null).payload).toMatchObject({ address: "fe80::2/128" });
  });
  it("hostname address → skip, not fiction", () => {
    const op = planIpAddress({ ...input, ip: "srv.example.com" }, null, null, null);
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/hostname, not an IP/i);
  });
  it("changed mapped address → skip citing immutability, never an update or twin", () => {
    const op = planIpAddress(input, { id: 30 }, { address: "10.0.0.9/32" }, "10.0.0.9/32");
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/immutable/i);
    expect(op.reason).toMatch(/10\.0\.0\.9.*10\.0\.0\.5/s);
  });
  it("dns_name drift alone → update of dns_name only", () => {
    const op = planIpAddress(input, { id: 30 }, { address: "10.0.0.5", dns_name: "old.corp.local" }, "10.0.0.5/32");
    expect(op).toMatchObject({ planned: "update", payload: { dns_name: "web01.corp.local" }, remoteId: 30 });
  });
  it("matching remote (404-stripped /32 form) → no-op", () => {
    expect(planIpAddress(input, { id: 30 }, { address: "10.0.0.5", dns_name: "web01.corp.local" }, "10.0.0.5/32").planned).toBe("no-op");
  });
});

describe("planService", () => {
  const input = { serviceId: 8, serviceName: "postgres", serverIp: "10.0.0.5", port: "5432" };
  it("create payload is the exact contract, name prefixed to collide less", () => {
    const op = planService(input, null, null, { id: 30 }, 4);
    expect(op.payload).toEqual({ name: "service-postgres", ip: { id: 30 }, ports: [5432] });
  });
  it("non-numeric or list port → stated skip", () => {
    expect(planService({ ...input, port: "80,443" }, null, null, { id: 30 }, 4).planned).toBe("skip");
    expect(planService({ ...input, port: null }, null, null, { id: 30 }, 4).planned).toBe("skip");
  });
  it("no host IP / no ip mapping → stated skips", () => {
    expect(planService({ ...input, serverIp: null }, null, null, { id: 30 }, 4).reason).toMatch(/no server address/i);
    expect(planService(input, null, null, null, 4).reason).toMatch(/No NetBox ip-address maps/i);
  });
  it("NetBox 3.x → every service skipped with the model difference as reason", () => {
    const op = planService(input, null, null, { id: 30 }, 3);
    expect(op.planned).toBe("skip");
    expect(op.reason).toMatch(/3\.x/);
  });
  it("matching remote → no-op; drift → update", () => {
    expect(planService(input, { id: 40 }, { name: "service-postgres", ip: { id: 30 }, ports: [5432] }, { id: 30 }, 4).planned).toBe("no-op");
    expect(planService({ ...input, port: "5433" }, { id: 40 }, { name: "service-postgres", ip: { id: 30 }, ports: [5432] }, { id: 30 }, 4).planned).toBe("update");
  });
});

describe("ordering and markers", () => {
  it("apply order puts every parent before its children", () => {
    const ops = [
      planService({ serviceId: 1, serviceName: "x", serverIp: "10.0.0.1", port: "80" }, null, null, { id: 9 }, 4),
      planDevice({ serverId: 1, hostname: "a", rackUnitStart: null, rackSize: 1, rackFace: "front", tagNames: [], serverTypeName: "t" }, null, TYPE, ROLE, null, null, SITE, null, false),
      planSite("L", "site:1", "L", null, null),
      planTag("t", "tag:1", null, null, null),
      planIpAddress({ serverId: 1, hostname: "a", ip: "10.0.0.1", dnsName: null }, null, null, null),
      planRack({ kind: "rack", id: 1, label: "r", data: { name: "r", code: null, heightU: 42, locationId: 1 } }, null, null, SITE),
    ];
    sortOps(ops);
    expect(ops.map((o) => o.objectType)).toEqual(["tag", "site", "rack", "ip_address", "device", "service"]);
  });
  it("markers round-trip through isNewRef", () => {
    expect(isNewRef(NEW_REF("site:4"))).toBe(true);
    expect(isNewRef({ id: 4 })).toBe(false);
    expect(isNewRef(null)).toBe(false);
  });
  it("payloadEquals is key-order-insensitive and treats undefined fields honestly", () => {
    expect(payloadEquals({ a: 1, b: [1, 2], c: { d: 1, e: 2 } }, { c: { e: 2, d: 1 }, b: [1, 2], a: 1 })).toBe(true);
    expect(payloadEquals({ a: 1 }, { a: 1, b: null })).toBe(false);
  });
});
