import { describe, it, expect } from "vitest";
import {
  parseContainerScan,
  parseCrictlJson,
  parseLabelString,
  parseRuntimeTimestamp,
  parseNonNegInt,
  splitImageRef,
  classifyRuntimeFailure,
  CONTAINER_MAX_STORED_ROWS,
  CONTAINER_MAX_MOUNTS,
} from "../services/containers/parse.js";

/**
 * Fixtures for the container/workload probe (T2-13).
 *
 * These handwritten transcripts — not any live host — are the contract: the
 * dev environment has no docker/podman/CRI fleet, and production hosts answer
 * with whatever their runtime release prints. The properties that MUST survive
 * any refactor: a missing tool or a refusal yields zero rows PLUS a reason
 * (never a plausible "0 containers"), only an answered list may report a true
 * zero, truncated input is reported instead of silently shortened, and a row
 * we cannot trust is dropped, not guessed.
 *
 * Hostnames/IPs are RFC 2606/5737 documentation values per CONTRIBUTING.md.
 * Image names are real registries/images but fictional deployments.
 */

/** Builds a transcript the way the probe prints one: header + ONE b64 line. */
function transcript(parts: Record<string, string | string[]>, opts: { end?: boolean } = {}): string {
  const body = Object.entries(parts)
    .map(([name, payload]) => {
      const text = Array.isArray(payload) ? payload.join("\n") : payload;
      const b64 = Buffer.from(text, "utf8").toString("base64");
      return `===${name}===\n${b64}`;
    })
    .join("\n");
  return `${body}\n${opts.end === false ? "" : "===END===\n"}`;
}

/**
 * All-127 (binary absent) baseline so each fixture restates only its delta,
 * exactly like the GPU fixtures restate only the vendor blocks they care about.
 */
const absent = (up: "DOCKER" | "PODMAN") => ({
  [`${up}_P`]: "",
  [`${up}_RC`]: "127\n",
  [`${up}_PRC`]: "127\n",
  [`${up}_ERR`]: "",
  [`${up}_T`]: "",
  [`${up}_PS`]: "",
  [`${up}_INSPECT`]: "",
});
const absentCri = { CRI_P: "", CRI_RC: "127\n", CRI_ERR: "", CRI_T: "", CRI_JSON: "" };

/** One `docker ps` projection line (the probe uses --no-trunc, so 64-hex ids). */
function psLine(f: {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: string;
  ports?: string;
  labels?: string;
}): string {
  return [f.id, f.name, f.image, f.state, f.status, f.created, f.ports ?? "", f.labels ?? ""].join("\t");
}

/** One inspect projection line: Id, RestartCount, json(State), json(Mounts). */
function inspectLine(o: {
  id: string;
  restarts: number | string;
  startedAt?: string | null;
  health?: string | null;
  exitCode?: number;
  mounts?: unknown[];
}): string {
  const state: Record<string, unknown> = {
    Status: "running",
    Running: true,
    StartedAt: o.startedAt === undefined ? "2026-03-04T08:00:00.123456789Z" : o.startedAt,
    ExitCode: o.exitCode ?? 0,
  };
  if (o.health) state.Health = { Status: o.health, FailingStreak: 0, Log: [{ ExitCode: 0, Output: "check output nobody asked for" }] };
  return [o.id, String(o.restarts), JSON.stringify(state), JSON.stringify(o.mounts ?? [])].join("\t");
}

const ID_A = "9f2b7c4de17a2210fb41c8a6e0d3b5c7a9e1f3054b6c8d0e2f4a6b8c0d2e4f60";
const ID_B = "4c1d8e0a3b5f7c91d3e5a7b9c1d3e5f7092a4c6e8f0b2d4e6a8c0e2f4a6b8c0d";
const ID_C = "b7a9e2c40613f5d7b91c3e5a7f2d4b6c8e0a2c4e6f80b2d4f6a8c0e2f4b6d8fa";

const LABELS_PLAIN = "maintainer=ACME,org.opencontainers.image.version=1.2.3";
const LABELS_COMPOSE =
  "com.docker.compose.project=home_automation,com.docker.compose.project.working_dir=/opt/stacks/home_automation,com.docker.compose.project.config_files=/opt/stacks/home_automation/docker-compose.yml,/opt/stacks/home_automation/monitoring.yml,com.docker.compose.service=postgres,com.docker.compose.version=2.29.7";

describe("parseContainerScan — docker host with containers", () => {
  const ps = [
    psLine({
      id: ID_A,
      name: "postgres-primary",
      image: "docker.io/library/postgres:16.4",
      state: "running",
      status: "Up 3 days (healthy)",
      created: "2026-03-01 09:14:22 +0000 UTC",
      ports: "0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp",
      labels: LABELS_COMPOSE,
    }),
    psLine({
      id: ID_B,
      name: "cache",
      image: "redis:7",
      state: "exited",
      status: "Exited (0) 5 hours ago",
      created: "2026-02-14 18:02:11 +0000 UTC",
      labels: LABELS_PLAIN,
    }),
  ].join("\n");
  const inspect = [
    inspectLine({
      id: ID_A,
      restarts: 2,
      health: "healthy",
      mounts: [
        { Type: "volume", Name: "home_automation_pgdata", Source: "/var/lib/docker/volumes/home_automation_pgdata/_data", Destination: "/var/lib/postgresql/data", RW: true },
        { Type: "bind", Source: "/opt/stacks/home_automation/init.sql", Destination: "/docker-entrypoint-initdb.d/init.sql", RW: false, Mode: "ro" },
      ],
    }),
    inspectLine({ id: ID_B, restarts: 41, startedAt: "0001-01-01T00:00:00Z", exitCode: 0 }),
  ].join("\n");

  const scan = parseContainerScan(
    transcript({
      UID: "0\n",
      DOCKER_P: "/usr/bin/docker\n",
      DOCKER_RC: "0\n",
      DOCKER_PRC: "0\n",
      DOCKER_ERR: "",
      DOCKER_T: "",
      DOCKER_PS: `${ps}\n`,
      DOCKER_INSPECT: `${inspect}\n`,
      ...absent("PODMAN"),
      ...absentCri,
    }),
  );

  it("stores one row per container with the fields the UI needs", () => {
    expect(scan.rows).toHaveLength(2);
    const pg = scan.rows.find((r) => r.name === "postgres-primary");
    expect(pg).toBeTruthy();
    expect(pg!.containerId).toBe(ID_A.slice(0, 12));
    expect(pg!.runtime).toBe("docker");
    expect(pg!.image).toBe("docker.io/library/postgres:16.4");
    expect(pg!.imageBase).toBe("docker.io/library/postgres");
    expect(pg!.imageTag).toBe("16.4");
    expect(pg!.state).toBe("running");
    expect(pg!.statusLine).toBe("Up 3 days (healthy)");
    expect(pg!.restarts).toBe(2);
    expect(pg!.health).toBe("healthy");
    expect(pg!.ports).toEqual(["0.0.0.0:5432->5432/tcp", "[::]:5432->5432/tcp"]);
    expect(pg!.mounts).toHaveLength(2);
    expect(pg!.mounts[0]).toEqual({
      type: "volume",
      source: "/var/lib/docker/volumes/home_automation_pgdata/_data",
      destination: "/var/lib/postgresql/data",
    });
    expect(pg!.createdAt).toBeInstanceOf(Date);
    expect(pg!.createdAt!.toISOString()).toBe("2026-03-01T09:14:22.000Z");
  });

  it("maps the container back to its compose project and directory from labels", () => {
    const pg = scan.rows.find((r) => r.name === "postgres-primary")!;
    expect(pg.composeProject).toBe("home_automation");
    expect(pg.composeDir).toBe("/opt/stacks/home_automation");
    // A plain container has neither.
    expect(scan.rows.find((r) => r.name === "cache")!.composeProject).toBeNull();
  });

  it("treats the runtime zero time as 'never started', not a timestamp", () => {
    const cache = scan.rows.find((r) => r.name === "cache")!;
    expect(cache.startedAt).toBeNull();
    expect(cache.restarts).toBe(41); // the restart count is still real
  });

  it("reports runtimes that ANSWERED, gives no reason, caps nothing", () => {
    expect(scan.outcomes.find((o) => o.runtime === "docker")!.answered).toBe(true);
    expect(scan.outcomes.find((o) => o.runtime === "podman")!.answered).toBe(false);
    expect(scan.reason).toBeNull();
    expect(scan.reasonDetail).toBeNull();
    expect(scan.storedTruncated).toBe(false);
    expect(scan.outputTruncated).toBe(false);
    expect(scan.uid).toBe(0);
  });
});

describe("parseContainerScan — the honest zero and the honest failure", () => {
  it("a running daemon with no containers is a true zero WITHOUT a reason", () => {
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "",
        DOCKER_PS: "",
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    expect(scan.rows).toHaveLength(0);
    expect(scan.reason).toBeNull();
    expect(scan.outcomes.find((o) => o.runtime === "docker")!.answered).toBe(true);
  });

  it("no runtime at all ⇒ no_runtime_found, and says it is not a failure", () => {
    const scan = parseContainerScan(transcript({ UID: "1000\n", ...absent("DOCKER"), ...absent("PODMAN"), ...absentCri }));
    expect(scan.rows).toHaveLength(0);
    expect(scan.reason).toBe("no_runtime_found");
    expect(scan.reasonDetail).toMatch(/docker, podman and crictl/);
    expect(scan.reasonDetail).toMatch(/not a scan failure/);
  });

  it('daemon socket the user cannot open ⇒ permission_denied naming the "docker group" fix', () => {
    const denied = parseContainerScan(
      transcript({
        UID: "1000\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "1\n",
        DOCKER_PRC: "127\n",
        DOCKER_ERR:
          'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.45/containers/json?all=1": dial unix /var/run/docker.sock: connect: permission denied\n',
        DOCKER_T: "",
        DOCKER_PS: "",
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    expect(denied.rows).toHaveLength(0);
    expect(denied.reason).toBe("permission_denied");
    expect(denied.reasonDetail).toContain("docker group");
    // The tool's own words are quoted, not paraphrased away.
    expect(denied.reasonDetail).toContain("permission denied");
  });

  it('"Is the docker daemon running?" with the binary present ⇒ daemon_unreachable', () => {
    const scan = parseContainerScan(
      transcript({
        UID: "1000\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "1\n",
        DOCKER_PRC: "127\n",
        DOCKER_ERR: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n",
        DOCKER_T: "",
        DOCKER_PS: "",
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    expect(scan.reason).toBe("daemon_unreachable");
    expect(scan.reasonDetail).toMatch(/daemon may not be running/);
    expect(scan.reasonDetail).toContain("Is the docker daemon running?");
  });

  it("rootless podman (version answers, list fails) is NOT a true zero", () => {
    const scan = parseContainerScan(
      transcript({
        UID: "1001\n",
        ...absent("DOCKER"),
        PODMAN_P: "/usr/bin/podman\n",
        PODMAN_RC: "0\n",
        PODMAN_PRC: "125\n",
        PODMAN_ERR: "Error: cannot connect, backend died: could not reach a remote destination\n",
        PODMAN_T: "",
        PODMAN_PS: "",
        PODMAN_INSPECT: "",
        ...absentCri,
      }),
    );
    expect(scan.rows).toHaveLength(0);
    expect(scan.outcomes.find((o) => o.runtime === "podman")!.answered).toBe(false);
    expect(scan.reason).toBe("daemon_unreachable");
    expect(scan.reasonDetail).toContain("podman");
  });

  it("a transcript cut in transit (no END) cannot masquerade as a zero", () => {
    const scan = parseContainerScan(
      transcript(
        {
          UID: "0\n",
          DOCKER_P: "/usr/bin/docker\n",
          DOCKER_RC: "0\n",
          DOCKER_PRC: "0\n",
          DOCKER_ERR: "",
          DOCKER_T: "",
          // half a line, then death
          DOCKER_PS: `${ID_A}\tnginx`,
        },
        { end: false },
      ),
    );
    expect(scan.rows).toHaveLength(0);
    expect(scan.transcriptTruncated).toBe(true);
    expect(scan.reason).toBe("output_truncated");
    expect(scan.reasonDetail).toMatch(/cut off/);
  });

  it("FATAL from the prelude is probe_failed with an actionable sentence", () => {
    const raw = `===FATAL:NO_BASE64===\n${transcript({})}`;
    const scan = parseContainerScan(raw);
    expect(scan.fatal).toBe("NO_BASE64");
    expect(scan.reason).toBe("probe_failed");
    expect(scan.reasonDetail).toMatch(/base64/);
  });

  it("every runtime answered with zero rows while caps fired ⇒ output_truncated", () => {
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "ps\n",
        DOCKER_PS: "",
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    expect(scan.rows).toHaveLength(0);
    expect(scan.reason).toBe("output_truncated");
    expect(scan.outputTruncated).toBe(true);
  });
});

describe("parseContainerScan — hostile and oversized output", () => {
  it("skips malformed rows, counts them in a note, and keeps the good ones", () => {
    const ps = [
      "this is not a projection line at all",
      "zzzz\tnot-hex-id\timg\trunning\tUp\tx\t\t",
      psLine({ id: ID_C, name: "good", image: "busybox:latest", state: "running", status: "Up 2 hours", created: "2026-03-04 10:00:00 +0000 UTC" }),
    ].join("\n");
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "",
        DOCKER_PS: `${ps}\n`,
        DOCKER_INSPECT: "not json at all\tzz\n",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    const docker = scan.outcomes.find((o) => o.runtime === "docker")!;
    expect(scan.rows.map((r) => r.name)).toEqual(["good"]);
    expect(docker.malformedRows).toBe(2);
    expect(scan.notes.join(" ")).toMatch(/malformed/);
  });

  it("a container that PRINTS section headers cannot forge a section", () => {
    const forging = "===CRI_JSON=== fake payload";
    const ps = [
      psLine({ id: ID_A, name: "printer", image: "example.com/echo:1", state: "running", status: `Up (logs: ${forging})`, created: "2026-03-04 10:00:00 +0000 UTC" }),
      psLine({ id: ID_B, name: "forged-name", image: forging, state: "running", status: forging, created: "2026-03-04 10:00:00 +0000 UTC" }),
    ].join("\n");
    // The forging text travels INSIDE base64 payloads, one line each.
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "",
        DOCKER_PS: `${ps}\n`,
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    expect(scan.rows).toHaveLength(2);
    expect(scan.outcomes.find((o) => o.runtime === "cri")!.installed).toBe(false);
    expect(scan.rows.find((r) => r.name === "forged-name")!.statusLine).toContain("===CRI_JSON===");
  });

  it("hundreds of containers: everything is kept, mounts clip, restarts merge", () => {
    const N = 320;
    const psLines: string[] = [];
    const inspectLines: string[] = [];
    for (let i = 0; i < N; i++) {
      const id = i.toString(16).padStart(12, "0").padEnd(64, "0"); // distinct in the SHORT id (first 12)
      psLines.push(
        psLine({
          id,
          name: `worker-${i}`,
          image: `registry.example.com/acme/worker:${i}`,
          state: i % 7 === 0 ? "exited" : "running",
          status: "Up 1 hour",
          created: "2026-03-04 10:00:00 +0000 UTC",
          labels: i % 3 === 0 ? `com.docker.compose.project=batch,com.docker.compose.service=worker${i}` : "",
        }),
      );
      inspectLines.push(
        inspectLine({
          id,
          restarts: i % 11,
          health: i % 5 === 0 ? "unhealthy" : null,
          mounts: Array.from({ length: 40 }, (_, m) => ({ Type: "bind", Source: `/srv/x${m}`, Destination: `/in/${m}` })),
        }),
      );
    }
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "",
        DOCKER_PS: `${psLines.join("\n")}\n`,
        DOCKER_INSPECT: `${inspectLines.join("\n")}\n`,
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    expect(scan.rows).toHaveLength(N);
    expect(scan.storedTruncated).toBe(false);
    const first = scan.rows.find((r) => r.name === "worker-1")!;
    expect(first.restarts).toBe(1);
    expect(first.mounts).toHaveLength(CONTAINER_MAX_MOUNTS); // 40 reported, capped
    expect(scan.rows.find((r) => r.name === "worker-35")!.health).toBe("unhealthy");
  });

  it("beyond the store cap: rows clip AND storedTruncated is set (never a silent short list)", () => {
    const N = CONTAINER_MAX_STORED_ROWS + 60;
    const psLines: string[] = [];
    for (let i = 0; i < N; i++) {
      psLines.push(
        psLine({
          id: i.toString(16).padStart(12, "0").padEnd(64, "f"),
          name: `c${i}`,
          image: `img:${i}`,
          state: "running",
          status: "Up",
          created: "2026-03-04 10:00:00 +0000 UTC",
        }),
      );
    }
    const started = process.hrtime.bigint();
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "",
        DOCKER_PS: `${psLines.join("\n")}\n`,
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        ...absentCri,
      }),
    );
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    expect(scan.rows).toHaveLength(CONTAINER_MAX_STORED_ROWS);
    expect(scan.storedTruncated).toBe(true);
    expect(scan.notes.join(" ")).toContain(String(CONTAINER_MAX_STORED_ROWS));
    expect(ms).toBeLessThan(4000); // must not blow up on a couple thousand rows
  });
});

describe("parseContainerScan — podman-only and CRI hosts", () => {
  it("podman-only host with a compose-labelled rootless container", () => {
    const ps = psLine({
      id: ID_C,
      name: "home_automation-mosquitto-1",
      image: "docker.io/library/eclipse-mosquitto:2.0",
      state: "running",
      status: "Up 4 days",
      created: "2026-02-28 06:30:00 +0000 UTC",
      ports: "0.0.0.0:1883->1883/tcp",
      labels: "io.podman.compose.project=home_automation,io.podman.compose.project.working_dir=/home/deploy/stacks/home_automation",
    });
    const scan = parseContainerScan(
      transcript({
        UID: "1001\n",
        ...absent("DOCKER"),
        PODMAN_P: "/usr/bin/podman\n",
        PODMAN_RC: "0\n",
        PODMAN_PRC: "0\n",
        PODMAN_ERR: "",
        PODMAN_T: "",
        PODMAN_PS: `${ps}\n`,
        PODMAN_INSPECT: `${inspectLine({ id: ID_C, restarts: 0 })}\n`,
        ...absentCri,
      }),
    );
    expect(scan.rows).toHaveLength(1);
    expect(scan.rows[0]!.runtime).toBe("podman");
    expect(scan.rows[0]!.composeProject).toBe("home_automation");
    expect(scan.rows[0]!.composeDir).toBe("/home/deploy/stacks/home_automation");
    expect(scan.outcomes.find((o) => o.runtime === "docker")!.installed).toBe(false);
    // The non-root caveat ships in notes: other users' containers are invisible.
    expect(scan.notes.join(" ")).toContain("non-root user");
  });

  it("crictl host: containerd records become rows with CONTAINER_ states normalized", () => {
    const criJson = JSON.stringify({
      containers: [
        {
          id: ID_A,
          podSandboxID: "e0b1c2d3",
          name: "nginx-proxy",
          image: { image: "docker.io/library/nginx:1.27-alpine" },
          state: "CONTAINER_RUNNING",
          created: "1772611200123456789",
          labels: { "io.kubernetes.pod.name": "edge-nginx-7d9", "io.kubernetes.pod.namespace": "ingress" },
        },
        {
          id: ID_B,
          name: "fluent-bit",
          image: { image: "ghcr.io/fluent/fluent-bit:3.1" },
          state: "CONTAINER_EXITED",
          created: 1772600000000000000,
        },
      ],
    });
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        ...absent("DOCKER"),
        ...absent("PODMAN"),
        CRI_P: "/usr/bin/crictl\n",
        CRI_RC: "0\n",
        CRI_ERR: "",
        CRI_T: "",
        CRI_JSON: criJson,
      }),
    );
    expect(scan.rows).toHaveLength(2);
    const rows = scan.rows.filter((r) => r.runtime === "cri");
    expect(rows.map((r) => r.state).sort()).toEqual(["exited", "running"]);
    expect(rows.find((r) => r.name === "nginx-proxy")!.image).toBe("docker.io/library/nginx:1.27-alpine");
    expect(rows.find((r) => r.name === "fluent-bit")!.createdAt).toBeInstanceOf(Date);
    // No Kubernetes modelling beyond the runtime records themselves.
    expect(scan.reason).toBeNull();
  });

  it("crictl present but refusing counts as a refusal and drives the reason", () => {
    const scan = parseContainerScan(
      transcript({
        UID: "1000\n",
        ...absent("DOCKER"),
        ...absent("PODMAN"),
        CRI_P: "/usr/bin/crictl\n",
        CRI_RC: "1\n",
        CRI_ERR: "unable to determine runtime API version: rpc error: connection refused. Is the CRI process running?\n",
        CRI_T: "",
        CRI_JSON: "",
      }),
    );
    expect(scan.rows).toHaveLength(0);
    expect(scan.outcomes.find((o) => o.runtime === "cri")!.answered).toBe(false);
    expect(scan.reason).toBe("daemon_unreachable");
    expect(scan.reasonDetail).toContain("crictl");
  });

  it("crictl garbage JSON ⇒ no CRI rows, but docker rows survive independently", () => {
    const ps = psLine({ id: ID_A, name: "solo", image: "alpine:3.20", state: "running", status: "Up 1 min", created: "2026-03-04 10:00:00 +0000 UTC" });
    const scan = parseContainerScan(
      transcript({
        UID: "0\n",
        DOCKER_P: "/usr/bin/docker\n",
        DOCKER_RC: "0\n",
        DOCKER_PRC: "0\n",
        DOCKER_ERR: "",
        DOCKER_T: "",
        DOCKER_PS: `${ps}\n`,
        DOCKER_INSPECT: "",
        ...absent("PODMAN"),
        CRI_P: "/usr/bin/crictl\n",
        CRI_RC: "0\n",
        CRI_ERR: "",
        CRI_T: "",
        CRI_JSON: "flag provided but not defined: -o\n",
      }),
    );
    expect(scan.rows.map((r) => r.runtime)).toEqual(["docker"]);
    expect(scan.notes.join(" ")).toMatch(/not valid JSON/);
  });
});

describe("parse helpers — the semantics tests must fail if these change", () => {
  it("parseNonNegInt: only clean non-negative integers", () => {
    expect(parseNonNegInt("0")).toBe(0);
    expect(parseNonNegInt(" 42 ")).toBe(42);
    expect(parseNonNegInt("-1")).toBeNull();
    expect(parseNonNegInt("1.5")).toBeNull();
    expect(parseNonNegInt("4a")).toBeNull();
    expect(parseNonNegInt("")).toBeNull();
  });

  it("parseRuntimeTimestamp: all three shapes, zero-time rejected", () => {
    expect(parseRuntimeTimestamp("2026-03-04T08:00:00.123456789Z")?.toISOString()).toBe("2026-03-04T08:00:00.123Z");
    expect(parseRuntimeTimestamp("2026-03-01 09:14:22 +0000 UTC")?.toISOString()).toBe("2026-03-01T09:14:22.000Z");
    expect(parseRuntimeTimestamp("2026-03-01 09:14:22 +0530 UTC")?.toISOString()).toBe("2026-03-01T03:44:22.000Z");
    expect(parseRuntimeTimestamp(1772611200123456789)?.getTime()).toBeCloseTo(1772611200123, -1);
    expect(parseRuntimeTimestamp("0001-01-01T00:00:00Z")).toBeNull();
    expect(parseRuntimeTimestamp("3 days ago")).toBeNull();
    expect(parseRuntimeTimestamp(null)).toBeNull();
    expect(parseRuntimeTimestamp(0)).toBeNull();
  });

  it("splitImageRef: registry ports are not tags, digests have no tag", () => {
    expect(splitImageRef("redis:7")).toEqual({ imageBase: "redis", imageTag: "7" });
    expect(splitImageRef("localhost:5000/app")).toEqual({ imageBase: null, imageTag: null });
    expect(splitImageRef("localhost:5000/app:2.1")).toEqual({ imageBase: "localhost:5000/app", imageTag: "2.1" });
    expect(splitImageRef("busybox@sha256:aaa")).toEqual({ imageBase: "busybox", imageTag: null });
    expect(splitImageRef("nginx")).toEqual({ imageBase: null, imageTag: null });
    expect(splitImageRef("")).toEqual({ imageBase: null, imageTag: null });
  });

  it("parseLabelString: comma-inside-value survives for the keys we need", () => {
    const l = parseLabelString(LABELS_COMPOSE);
    expect(l["com.docker.compose.project"]).toBe("home_automation");
    expect(l["com.docker.compose.project.working_dir"]).toBe("/opt/stacks/home_automation");
    // The config_files value keeps its second path appended (lossy join, no key loss).
    expect(l["com.docker.compose.project.config_files"]).toContain("/opt/stacks/home_automation/monitoring.yml");
  });

  it("classifyRuntimeFailure: membership beats daemon phrasing, timeouts are probe_failed", () => {
    expect(classifyRuntimeFailure("Got permission denied while trying to connect to the Docker daemon socket", 1).reason).toBe("permission_denied");
    expect(classifyRuntimeFailure("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", 1).reason).toBe("daemon_unreachable");
    expect(classifyRuntimeFailure("", 124).reason).toBe("probe_failed");
    expect(classifyRuntimeFailure("command not found", 127).reason).toBe("probe_failed");
  });

  it("parseCrictlJson: garbage yields no rows plus a note (never a plausible zero)", () => {
    const r = parseCrictlJson("{ not json");
    expect(r.rows).toHaveLength(0);
    expect(r.note).toMatch(/not valid JSON/);
  });
});
