import { describe, it, expect, beforeEach, vi } from "vitest";
import { GPU_COLLECT_MAX_OUTPUT_BYTES } from "../services/gpu/vendor-script.js";

/**
 * Transport-level behaviour of the GPU collector.
 *
 * The parsers are covered by gpu-vendor-fixtures.test.ts against captured text;
 * what is covered here is the SSH layer around them, which is where "graceful
 * degradation" actually lives: a host whose tools hang, scream into stderr,
 * answer with 500 MB of noise or have no GPU at all must never crash the
 * sampler or produce a reading that looks like a healthy 0%-busy GPU.
 *
 * The SSH client is a fake that replays bytes; no socket is opened.
 */

const mocks = vi.hoisted(() => ({ connectToServer: vi.fn() }));
vi.mock("../services/ssh.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ssh.service.js")>();
  return { ...actual, connectToServer: mocks.connectToServer };
});

const { collectGpus, parseGpuCollectOutput } = await import("../services/gpu/collect.service.js");
const { SshError } = await import("../services/ssh.service.js");

const NOW = "2026-03-04T12:00:00.000Z";
const CAP_NVIDIA = ["NVML=1", "DCGM=0", "ROCM_SMI=0", "AMD_SMI=0", "INTEL_GPU_TOP=0", "XPU_SMI=0", "AMD_SYSFS=0"].join("\n");
const NVML = `LEVEL=3
0, GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01, 0321920147234, 00000000:3B:00.0, NVIDIA H100 80GB HBM3, 87, 61234, 81559, 61, 74, 412.77, 700.00, N/A, P0, 1980, 2619, Enabled, 550.54.14, Disabled`;

interface Scripted {
  /** Chunks of stdout, in order. */
  stdout?: (string | Buffer)[];
  /** Text for stderr (dropped by the collector; scripted to prove it is). */
  stderr?: string;
  /** Fire the exec() callback with an error instead of a stream. */
  execError?: Error;
  /** Never emit close — models a hung vendor tool. */
  hang?: boolean;
}

function fakeClient(script: Scripted) {
  const ended: number[] = [];
  const commands: string[] = [];
  const client = {
    exec: (cmd: string, cb: (err: Error | undefined, stream: unknown) => void) => {
      commands.push(cmd);
      if (script.execError) {
        cb(script.execError, undefined);
        return;
      }
      const handlers: Record<string, (arg?: unknown) => void> = {};
      const stderrHandlers: Record<string, (arg?: unknown) => void> = {};
      const stream = {
        on: (ev: string, fn: (arg?: unknown) => void) => {
          handlers[ev] = fn;
          return stream;
        },
        stderr: { on: (ev: string, fn: (arg?: unknown) => void) => { stderrHandlers[ev] = fn; return stream; } },
      };
      cb(undefined, stream);
      setImmediate(() => {
        for (const c of script.stderr ?? "") stderrHandlers["data"]?.(Buffer.from(c));
        for (const chunk of script.stdout ?? []) {
          handlers["data"]?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (!script.hang) handlers["close"]?.();
      });
    },
    end: () => {
      ended.push(Date.now());
    },
  };
  return { client, ended, commands };
}

function serve(script: Scripted, target: Record<string, unknown> = {}) {
  const f = fakeClient(script);
  mocks.connectToServer.mockResolvedValue({
    client: f.client,
    password: "ssh-pw-not-in-the-script",
    target: { id: 1, hostname: "gpu-host.example.com", ip: "192.0.2.70", username: "ops", sshPort: 22, ...target },
  });
  return f;
}

beforeEach(() => {
  mocks.connectToServer.mockReset();
});

describe("collectGpus — graceful degradation over SSH", () => {
  it("returns readings for a normal NVIDIA host and closes the client", async () => {
    const f = serve({ stdout: [`===GPUCAP===\n${CAP_NVIDIA}\n`, `===GPUNVML===\n${NVML}\n`, "===END===\n"] });
    const res = await collectGpus(1, {});
    expect(res.gpus).toHaveLength(1);
    expect(res.gpus[0]).toMatchObject({ name: "NVIDIA H100 80GB HBM3", utilPct: 87, vendor: "nvidia" });
    expect(res.noGpuReason).toBeNull();
    expect(f.ended.length).toBeGreaterThan(0);
  });

  it("sends one fixed read-only script with no server data interpolated into it", async () => {
    const f = serve({ stdout: [`===GPUCAP===\n${CAP_NVIDIA}\n`, "===END===\n"] });
    await collectGpus(1, {});
    expect(f.commands).toHaveLength(1);
    const script = f.commands[0]!;
    expect(script).toContain("===GPUCAP===");
    // Nothing about the host or its credential can reach the shell string: the
    // script is a constant, so there is no injection surface at all.
    expect(script).not.toContain("192.0.2.");
    expect(script).not.toContain("ssh-pw");
    expect(script).not.toContain("gpu-host");
    expect(script).not.toContain("ops");
  });

  it("treats a host with no GPU as a result, not an error", async () => {
    serve({
      stdout: [
        "===GPUCAP===\nNVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0\n",
        "===GPUNVML===\n",
        // The probe always looks at PCI display functions; an empty answer there
        // is what lets it say "this host has no GPU" instead of "something broke".
        "===GPUPCI===\n",
        "===END===\n",
      ],
    });
    const res = await collectGpus(1, {});
    expect(res.gpus).toEqual([]);
    expect(res.noGpuReason).toBe("no_gpu_devices");
  });

  it("drops a vendor tool's stderr on the floor instead of reporting it as a reading", async () => {
    serve({
      stdout: [`===GPUCAP===\n${CAP_NVIDIA}\n`, "===GPUNVML===\n", "===END===\n"],
      stderr: "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver\n",
    });
    const res = await collectGpus(1, {});
    expect(JSON.stringify(res)).not.toMatch("couldn't communicate");
    expect(res.gpus).toEqual([]);
  });

  it("keeps the complete sections when a vendor tool hangs and the deadline fires", async () => {
    serve({
      stdout: [`===GPUCAP===\n${CAP_NVIDIA}\n===GPUNVML===\n${NVML}\n`],
      hang: true,
    });
    const res = await collectGpus(1, { timeoutMs: 50 });
    expect(res.gpus).toHaveLength(1);
    expect(res.noGpuReason).toBeNull();
    expect(res.notes.join(" ")).toMatch(/exceeded .* bytes and was cut short/);
  });

  it("throws SshError when nothing usable arrived before the deadline", async () => {
    // No GPUCAP section means the script never got anywhere: reporting that as
    // "0 GPUs" would mislabel a broken host as a healthy CPU-only one.
    serve({ stdout: ["bash: line 1: /tmp/.x: Permission denied\n"], hang: true });
    await expect(collectGpus(1, { timeoutMs: 50 })).rejects.toBeInstanceOf(SshError);
  });

  it("flags output_truncated when the transcript exceeds the byte cap", async () => {
    // A chatty/broken tool that keeps printing must not grow the process heap.
    const chunks: (string | Buffer)[] = [`===GPUCAP===\n${CAP_NVIDIA}\n===GPUNVML===\n`];
    while (chunks.reduce((a, c) => a + (typeof c === "string" ? c.length : c.byteLength), 0) < GPU_COLLECT_MAX_OUTPUT_BYTES + 128 * 1024) {
      chunks.push(Buffer.from("z".repeat(64 * 1024) + "\n"));
    }
    serve({ stdout: chunks });
    const r = await collectGpus(1, {});
    expect(r.notes.join(" ")).toMatch(/exceeded .* bytes and was cut short/);
    // The cap holds, and no GPU is invented out of the noise.
    expect(r.gpus).toEqual([]);
    expect(r.noGpuReason).not.toBeNull();
  });

  it("parses garbage as nothing, not as a zero-utilization GPU", async () => {
    serve({
      stdout: [
        "===GPUCAP===\nNVML=1\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0\n",
        "===GPUNVML===\n\u0000\u0000 binary noise \x1b[31m@@@\x1b[0m\nnot,a,gpu,at,all\n",
        "===END===\n",
      ],
    });
    const res = await collectGpus(1, {});
    expect(res.gpus).toEqual([]);
    expect(res.noGpuReason).not.toBeNull();
  });

  it("propagates an exec failure as SshError so the sampler records the failure", async () => {
    serve({ execError: new Error("exec: no channel") });
    await expect(collectGpus(1, {})).rejects.toBeInstanceOf(SshError);
  });

  it("propagates a transport failure from connectToServer unchanged", async () => {
    mocks.connectToServer.mockRejectedValue(new SshError("unreachable", "connect ETIMEDOUT"));
    await expect(collectGpus(1, {})).rejects.toBeInstanceOf(SshError);
  });

  it("never emits a reading whose every number is a made-up zero", async () => {
    // Header row alone: a tool that answered the query but had nothing to say.
    serve({
      stdout: [
        `===GPUCAP===\n${CAP_NVIDIA}\n`,
        "===GPUNVML===\nLEVEL=3\nERROR: No running WMI instance\n",
        "===END===\n",
      ],
    });
    const res = await collectGpus(1, {});
    expect(res.gpus).toEqual([]);
  });
});

describe("parseGpuCollectOutput — defensive on malformed input", () => {
  const opts = { collectedAt: NOW };

  it("reports a tool error when even the capability section is missing", () => {
    const res = parseGpuCollectOutput("total nonsense, no sections at all", opts);
    expect(res.gpus).toEqual([]);
    expect(res.noGpuReason).toBe("tool_error");
  });

  it("ignores a fake section marker embedded in vendor output", () => {
    // A section marker must be the whole line; a trailing space or prefix kills it.
    const raw = [`===GPUCAP===\n${CAP_NVIDIA}`, "lorem ===GPUNVML=== ipsum", "a,b,c", "===GPUCAP===\nNVML=1"].join("\n");
    const res = parseGpuCollectOutput(raw, opts);
    expect(res.gpus).toEqual([]);
  });

  it("caps the number of GPUs at a sane bound instead of unbounded memory", () => {
    const rows = Array.from({ length: 4000 }, (_, i) => `${i}, GPU-${i}-uuid, S${i}, 0000:3b:0${i}.0, Fake GPU, ${i % 100}, 1, 2, 40, N/A, 100, 700, N/A, P0, 1000, 2000, Enabled, 550.0, Disabled`).join("\n");
    const res = parseGpuCollectOutput(`===GPUCAP===\n${CAP_NVIDIA}\n===GPUNVML===\nLEVEL=3\n${rows}`, opts);
    expect(res.gpus.length).toBeGreaterThan(0);
    expect(res.gpus.length).toBeLessThanOrEqual(256);
  });
});
