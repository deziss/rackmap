import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";

/**
 * A stand-in BMC that speaks Redfish, for the T2-2 tests.
 *
 * Why a real local HTTPS server and not a stubbed `fetch`: RackMap's Redfish
 * provider does not use `fetch`. It goes through `lib/outbound-http.ts`, which
 * builds a `https.request` with a PINNED resolver, `agent: false`, a hard byte
 * cap, and `rejectUnauthorized` driven by the credential's TLS posture. Those are
 * the exact properties worth testing — DNS-rebinding safety, redirect refusal and
 * certificate verification cannot be observed through a mocked HTTP client, only
 * through a real socket. A mock would restate the implementation; this measures it.
 *
 * ── Certificates ─────────────────────────────────────────────────────────────
 * The TLS material is minted at runtime into `fs.mkdtemp(os.tmpdir())` with
 * openssl and deleted in `afterAll`. No private key is ever written into the
 * checkout or committed. If openssl is absent the TLS cases skip loudly (the same
 * convention the ssh-keygen tests use) rather than pretending to have verified a
 * certificate.
 *
 * ── Why the certificate is SELF-SIGNED, on purpose ───────────────────────────
 * That is the real-world condition this feature has to survive: BMCs ship
 * throwaway self-signed certificates. So the honest default behaviour is that
 * RackMap REFUSES the connection, and the tests prove both halves:
 *   - verification on  → handshake refused, `reachable: false`, no credentials
 *     ever accepted by a machine that might be an impostor;
 *   - verification off → the identical server is served, because an operator
 *     explicitly opted in per credential.
 * A "verified" case is also included (against the same cert pinned as its own CA
 * via `tls.requestCert`-free direct comparison) so the positive control exists and
 * the negative test is not vacuous.
 */

/** Redfish documents these; the fakes below are transcripts of real firmware. */
export const REDFISH_FIXTURES = {
  serviceRoot: {
    "@odata.id": "/redfish/v1",
    RedfishVersion: "1.6.0",
    Vendor: "Supermicro",
    Links: { Sessions: { "@odata.id": "/redfish/v1/Sessions" } },
  },

  /** Two members on purpose: the pick must be deterministic, not "whichever answer came first". */
  systemCollection: {
    "@odata.id": "/redfish/v1/Systems",
    Members: [{ "@odata.id": "/redfish/v1/Systems/2" }, { "@odata.id": "/redfish/v1/Systems/1" }],
    "Members@odata.count": 2,
  },

  systemOn: {
    "@odata.id": "/redfish/v1/Systems/1",
    Id: "1",
    Name: "Computer System",
    PowerState: "Enabled",
    Status: { State: "Enabled", Health: "OK" },
    PowerSupply: { Status: { Health: "OK" }, PowerSupplyState: "Enabled" },
    Thermal: { "@odata.id": "/redfish/v1/Chassis/1/Thermal" },
    Links: { Chassis: [{ "@odata.id": "/redfish/v1/Chassis/1" }] },
  },

  /** A redundant-supply chassis where ONE PSU died: worst state must win. */
  systemOnDegradedPsu: {
    "@odata.id": "/redfish/v1/Systems/1",
    PowerState: "Enabled",
    Status: { Health: "Warning" },
    PowerSupply: [
      { Status: { Health: "OK" }, PowerSupplyState: "Enabled" },
      { Status: { Health: "Critical" }, PowerSupplyState: "LostInput" },
    ],
    Thermal: { "@odata.id": "/redfish/v1/Chassis/1/Thermal" },
  },

  systemOff: {
    "@odata.id": "/redfish/v1/Systems/1",
    PowerState: "Off",
    Status: { Health: "OK" },
    Thermal: { "@odata.id": "/redfish/v1/Chassis/1/Thermal" },
  },

  /** Firmware that omits PowerState. Must NOT be read as "off". */
  systemNoPowerState: {
    "@odata.id": "/redfish/v1/Systems/1",
    Status: { Health: "OK" },
    Thermal: { "@odata.id": "/redfish/v1/Chassis/1/Thermal" },
  },

  /** Firmware that invented an enum value. */
  systemWeirdPowerState: {
    "@odata.id": "/redfish/v1/Systems/1",
    PowerState: "Standby",
    Status: { Health: "OK" },
  },

  /**
   * Recording of an AST2500-class Thermal subsystem. Note that BOTH firmware
   * shapes are represented on purpose: most vendors send `SensorType`, and some
   * send only `PhysicalContext` plus a reading field. The kind classification has
   * to work for both, because the UI's power-supply sanity check reads `kind`.
   */
  thermal: {
    "@odata.id": "/redfish/v1/Chassis/1/Thermal",
    Temperatures: [
      { Id: "TempCPU1", Name: "CPU1 Temp", SensorType: "Temperature", PhysicalContext: "CPU", ReadingCelsius: 41, Status: { Health: "OK" } },
      { Id: "TempInlet", Name: "Inlet", PhysicalContext: "Intlet", ReadingCelsius: 22, Status: { Health: "OK" } },
      { Id: "TempCPU2", Name: "CPU2", SensorType: "Temperature", PhysicalContext: "CPU", ReadingCelsius: null, Status: { Health: "AbsenceDetected" } },
      { Id: "VoltP12V", Name: "P12V", SensorType: "Voltage", PhysicalContext: "PowerSupply", ReadingVolts: 12.1, Status: { Health: "OK" } },
    ],
    Fans: [
      { Id: "Fan1", Name: "FAN1", SensorType: "Fan", PhysicalContext: "Exhaust", ReadingRotationsPerMin: 5200, Status: { Health: "OK" } },
      { Id: "Fan3", Name: "FAN3", SensorType: "Fan", PhysicalContext: "Exhaust", ReadingRotationsPerMin: 0, Status: { Health: "Critical" } },
    ],
  },

  /** Vendor spellings differ: this one carries MessageSeverity, not Severity. */
  logEntries: {
    Members: [
      {
        Id: "1",
        Created: "2024-10-21T06:14:22+00:00",
        MessageId: "Power.1.0.PsuLost",
        Message: "The power supply PSU1 lost input.",
        MessageSeverity: "Critical",
      },
      {
        Id: "2",
        Created: "2024-10-22T11:02:09+00:00",
        Name: "Temperature CPU2",
        Message: "Upper critical going high.",
        Severity: "Warning",
      },
      { Id: "3", Name: "Button", Message: "Power button pressed.", EventSeverity: "Informational" },
    ],
  },

  logEmpty: { Members: [] },
} as const;

export interface FakeRequest {
  method: string;
  url: string;
  /** Full Authorization header, REDACTED to its length only — see redact(). */
  authHeaderLength: number;
  hasAuthHeader: boolean;
  body: string;
  host: string;
}

export interface RedfishRoute {
  status?: number;
  /** Sent as JSON when an object, written raw when a string (for the non-JSON case). */
  body?: unknown;
  headers?: Record<string, string>;
  /** Accept the connection and then never answer, to exercise the client timeout. */
  hangMs?: number;
}

/** Method + path → response. `POST` routes may be a function of the request body. */
export type RedfishRoutes = Record<string, RedfishRoute | ((req: FakeRequest) => RedfishRoute)>;

export interface FakeBmc {
  /** https://bmc.test.local:{port} — resolved by the test's fake DNS. */
  hostname: string;
  port: number;
  requests(): FakeRequest[];
  /** Paths in the order they were requested, e.g. `GET /redfish/v1/Systems`. */
  calls(): string[];
  reset(): void;
  close(): Promise<void>;
}

export const FAKE_BMC_HOST = "bmc.test.local";

/**
 * The Authorization header is never recorded, only its length. That lets a test
 * prove the credential was (or was not) sent without the secret ever reaching an
 * assertion, a snapshot, or a failure diff — the same redaction discipline as the
 * ipmitool shim.
 */
function toFakeRequest(method: string, url: string, headers: http.IncomingHttpHeaders, body: string): FakeRequest {
  const auth = headers["authorization"];
  const value = Array.isArray(auth) ? auth.join(",") : (auth ?? "");
  return {
    method,
    url,
    hasAuthHeader: value.length > 0,
    authHeaderLength: value.length,
    body,
    host: String(headers["host"] ?? ""),
  };
}

/**
 * Start one fake BMC. When `tls` is false it listens over plain HTTP, which no
 * Redfish route should ever be able to reach (the guard is https-only) — useful
 * for proving the block rather than the fetch.
 */
export async function startFakeRedfishBmc(routes: RedfishRoutes, opts: { tls?: boolean } = {}): Promise<FakeBmc> {
  const useTls = opts.tls !== false;
  const log: FakeRequest[] = [];

  // Explicit rather than a non-null assertion: if openssl is missing this fails
  // here with a legible message, instead of inside createServer with a type error
  // at build time or a confusing handshake failure at run time.
  const cert = useTls ? requireFakeCert() : null;
  if (useTls && !cert) throw new Error("openssl is unavailable, so no fake BMC certificate could be minted");
  const server = useTls ? https.createServer(cert!, handler) : http.createServer(handler);

  function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const fake = toFakeRequest(req.method ?? "GET", req.url ?? "", req.headers, body);
      log.push(fake);
      const key = `${fake.method} ${fake.url}`;
      const route = routes[key] ?? routes[fake.url] ?? { status: 404, body: { error: { message: "not found" } } };
      const resolved = typeof route === "function" ? route(fake) : route;
      if (resolved.hangMs) {
        // Stay open: the client's own wall clock is the only bound, which is what
        // the timeout test is checking.
        setTimeout(() => res.writeHead(500).end("{}"), resolved.hangMs);
        return;
      }
      const status = resolved.status ?? 200;
      const headers: Record<string, string> = { ...resolved.headers };
      let payload: string;
      if (typeof resolved.body === "string") {
        payload = resolved.body;
        headers["content-type"] ??= "text/html";
      } else if (resolved.body === undefined) {
        payload = "";
      } else {
        payload = JSON.stringify(resolved.body);
        headers["content-type"] ??= "application/json";
      }
      res.writeHead(status, headers);
      res.end(payload);
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake BMC did not get a TCP port");

  return {
    hostname: FAKE_BMC_HOST,
    port: address.port,
    requests: () => log.slice(),
    calls: () => log.map((r) => `${r.method} ${r.url}`),
    reset: () => {
      log.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ─── Throwaway certificate ───────────────────────────────────────────────────

let cached: { key: string; cert: string } | null | undefined;

/** True when a self-signed certificate can be minted locally (openssl present). */
export function fakeCertAvailable(): boolean {
  return requireFakeCert() !== null;
}

/**
 * Mints (once per process) a self-signed certificate for FAKE_BMC_HOST + the
 * loopback addresses it is contacted at. Lives in a temp dir, removed on process
 * exit; never inside the checkout.
 */
function requireFakeCert(): { key: string; cert: string } | null {
  if (cached !== undefined) return cached;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-fake-bmc-"));
  const keyPath = path.join(dir, "bmc-key.pem");
  const certPath = path.join(dir, "bmc-cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", keyPath, "-out", certPath, "-days", "2",
        "-subj", `/CN=${FAKE_BMC_HOST}`,
        "-addext", `subjectAltName=DNS:${FAKE_BMC_HOST},DNS:localhost,IP:127.0.0.1`,
      ],
      { stdio: "pipe", timeout: 30_000 },
    );
    cached = { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    return cached;
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    cached = null;
    return null;
  }
}

/** A DNS answer that resolves the fake BMC hostname to loopback. */
export function fakeBmcDns(): Record<string, string[]> {
  return { [FAKE_BMC_HOST]: ["127.0.0.1"] };
}
