import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import crypto from "node:crypto";
const maybe = fakeCloudCertAvailable() ? describe : describe.skip;

import {
  canonicalQuery,
  canonicalUri,
  generateRsaKeyPairPem,
  gcpJwt,
  gcpTokenBody,
  ovhHeaders,
  ovhSignature,
  signSigV4,
  uriEncode,
  verifyRs256,
} from "../services/cloud/signing.js";
import { missingKeys, getAdapter } from "../services/cloud/providers.js";
import {
  fakeCloudCertAvailable,
  fakeCloudPolicy,
  startFakeCloud,
  type FakeCloud,
} from "./cloud-fake-provider.js";

/**
 * The signing helpers are the only part of the AWS/GCP path that CI can verify
 * against ground truth, so they are tested against published/derived vectors
 * byte-for-byte rather than "it produced a string that looks like a signature".
 */

describe("AWS Signature Version 4", () => {
  /**
   * Vector from the AWS docs' "Examples of the complete Version 4 signing
   * process" walkthrough: GET on an S3 object with a Range header and a query
   * string. The credential and date are the documented ones.
   */
  const vector = () =>
    signSigV4({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/testFILE with spaces.txt",
      query: "max-keys=2&prefix=J",
      headers: {
        range: "bytes=0-9",
        "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "x-amz-date": "20130524T000000Z",
      },
      body: "",
      region: "us-east-1",
      service: "s3",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      amzDate: "20130524T000000Z",
    });

  it("builds the canonical request the documented way", () => {
    const got = vector().canonicalRequest;
    // The shape AWS specifies, in order: method, encoded path, canonical query,
    // canonical headers, signed headers, payload hash.
    const expected = [
      "GET",
      "/testFILE%20with%20spaces.txt",
      "max-keys=2&prefix=J",
      [
        "host:examplebucket.s3.amazonaws.com",
        "range:bytes=0-9",
        "x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "x-amz-date:20130524T000000Z",
        "",
      ].join("\n"),
      "host;range;x-amz-content-sha256;x-amz-date",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ].join("\n");
    expect(got).toBe(expected);
  });

  it("builds the string to sign from the canonical request's hash", () => {
    const signed = vector();
    const canonicalHash = crypto.createHash("sha256").update(signed.canonicalRequest, "utf8").digest("hex");
    expect(signed.stringToSign).toBe(
      ["AWS4-HMAC-SHA256", "20130524T000000Z", "20130524/us-east-1/s3/aws4_request", canonicalHash].join("\n"),
    );
  });

  it("derives the signing key the documented way, and is stable", () => {
    const signed = vector();
    // Recompute the 4-step key derivation independently: if signSigV4's chain
    // order changes, this diverges.
    const hmac = (k: crypto.BinaryLike, d: string) => crypto.createHmac("sha256", k).update(d, "utf8").digest();
    const secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
    const kSigning = hmac(hmac(hmac(hmac(`AWS4${secret}`, "20130524"), "us-east-1"), "s3"), "aws4_request");
    const expected = crypto.createHmac("sha256", kSigning).update(signed.stringToSign, "utf8").digest("hex");
    expect(signed.signature).toBe(expected);
    // Pinned so a silent change to the derivation shows up as a diff, not a
    // different-but-also-self-consistent value.
    // Pinned regression value: the derivation above proves the ALGORITHM, this
    // proves nobody changed it quietly. (The AWS docs publish the canonical
    // request and string-to-sign for this request, which the two assertions
    // above compare byte-for-byte; they do not publish a final signature for
    // these credentials, so no doc-equality is claimed for this hex.)
    expect(signed.signature).toBe("3db63a24b36e8702ed876c7b486dfccda2b4e9f7e8bc92457e06cdbff62b9ab9");
  });

  it("emits an Authorization header with credential scope, signed headers and signature", () => {
    const auth = vector().headers["authorization"] ?? "";
    expect(auth).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        `Signature=${vector().signature}`,
    );
    // A session token must be SIGNED, otherwise AWS rejects the request.
    const withToken = signSigV4({
      method: "GET",
      host: "ec2.us-east-1.amazonaws.com",
      path: "/",
      query: "",
      headers: {},
      body: "",
      region: "us-east-1",
      service: "ec2",
      accessKeyId: "AKID",
      secretAccessKey: "secret",
      sessionToken: "SESSION",
      amzDate: "20240101T000000Z",
    });
    expect(withToken.headers["x-amz-security-token"]).toBe("SESSION");
    // The payload hash and the session token must BOTH be in SignedHeaders: an
    // unsigned x-amz-security-token is a header an attacker could swap.
    expect(withToken.headers["authorization"]).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token",
    );
  });

  it("URI-encodes the way AWS defines it", () => {
    expect(uriEncode("a b/c~d")).toBe("a%20b%2Fc~d");
    expect(uriEncode("!*'()")).toBe("%21%2A%27%28%29");
    expect(uriEncode("a/b", false)).toBe("a/b");
    // Canonical URI encodes SEGMENTS, so the separators survive; a value encoded
    // with the default does not keep them. Getting this backwards is the single
    // most common SigV4 bug and it produces an unmatchable signature.
    expect(canonicalUri("/a b/c")).toBe("/a%20b/c");
    expect(canonicalUri("")).toBe("/");
    expect(canonicalUri("/testFILE with spaces.txt")).toBe("/testFILE%20with%20spaces.txt");
    expect(uriEncode("2013-05-24 00:00:00")).toBe("2013-05-24%2000%3A00%3A00");
  });

  it("sorts the canonical query by encoded BYTES, re-encoding from decoded input", () => {
    // Byte order: uppercase before lowercase, `%2D`-style encoded punctuation in
    // the middle. `localeCompare` would put "a" before "Z" and break this.
    expect(canonicalQuery("a=1&Z=2&B=3")).toBe("B=3&Z=2&a=1");
    // Already-encoded input must come out identical (idempotence, i.e. encoding
    // decoded values, not double-encoding).
    expect(canonicalQuery("max-keys=2&prefix=J")).toBe("max-keys=2&prefix=J");
    expect(canonicalQuery("prefix=a%20b")).toBe("prefix=a%20b");
    expect(canonicalQuery("prefix=a b")).toBe("prefix=a%20b");
    // Same key twice: sort by value. Key with no value gets "=".
    expect(canonicalQuery("tag=2&tag=1&flag")).toBe("flag=&tag=1&tag=2");
    expect(canonicalQuery("")).toBe("");
  });
});

describe("OVH $1$ signature", () => {
  const input = {
    applicationSecret: "app-secret",
    consumerKey: "cons-key",
    method: "GET" as const,
    url: "https://eu.api.ovh.com/1.0/cloud/project",
    body: "",
    timeSeconds: 1_700_000_000,
  };

  it("hashes appSecret$consumerKey$METHOD$url$body$timestamp, in that order", () => {
    const expectedHex = crypto
      .createHash("sha1")
      .update("app-secret$cons-key$GET$https://eu.api.ovh.com/1.0/cloud/project$$1700000000", "utf8")
      .digest("hex");
    expect(ovhSignature(input)).toBe(`$1$${expectedHex}`);
  });

  it("changes when ANY signed element changes, including the URL's query", () => {
    const base = ovhSignature(input);
    expect(ovhSignature({ ...input, timeSeconds: input.timeSeconds + 1 })).not.toBe(base);
    expect(ovhSignature({ ...input, method: "POST" })).not.toBe(base);
    expect(ovhSignature({ ...input, url: `${input.url}?a=b` })).not.toBe(base);
    expect(ovhSignature({ ...input, body: "{}" })).not.toBe(base);
  });

  it("sends the application KEY in a header and hashes only the SECRET", () => {
    const headers = ovhHeaders({ ...input, applicationKey: "app-key" });
    expect(headers).toMatchObject({
      "X-Ovh-Application": "app-key",
      "X-Ovh-Consumer": "cons-key",
      "X-Ovh-Timestamp": "1700000000",
    });
    expect(headers["X-Ovh-Signature"]).toBe(`$1$${crypto.createHash("sha1").update(["app-secret", "cons-key", "GET", input.url, "", "1700000000"].join("$"), "utf8").digest("hex")}`);
    expect(JSON.stringify(headers)).not.toContain("app-secret");
  });
});

describe("GCP service-account JWT", () => {
  const keys = generateRsaKeyPairPem();

  it("mints an RS256 assertion that verifies and carries the right claims", () => {
    const jwt = gcpJwt({
      clientEmail: "sync@proj.iam.gserviceaccount.com",
      privateKeyPem: keys.privateKey,
      scopes: ["https://www.googleapis.com/auth/compute.readonly", "openid"],
      tokenUri: "https://oauth2.googleapis.com/token",
      nowSeconds: 1_700_000_000,
    });
    const verified = verifyRs256(jwt, keys.publicKey);
    expect(verified).not.toBeNull();
    expect(verified?.header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(verified?.payload).toEqual({
      iss: "sync@proj.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/compute.readonly openid",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_700_000_000,
      // 900s is Google's maximum and the default; a longer assertion is rejected.
      exp: 1_700_000_900,
    });
  });

  it("rejects a token signed with a different key", () => {
    const other = generateRsaKeyPairPem();
    const jwt = gcpJwt({
      clientEmail: "a@b.c",
      privateKeyPem: other.privateKey,
      scopes: ["s"],
      nowSeconds: 1_700_000_000,
    });
    expect(verifyRs256(jwt, keys.publicKey)).toBeNull();
    expect(verifyRs256("not.a.jwt", keys.publicKey)).toBeNull();
  });

  it("accepts a PKCS#1 key with literal \\n escapes, as a JSON service account stores it", () => {
    const escaped = keys.privateKey.replace(/\n/g, "\\n");
    const jwt = gcpJwt({ clientEmail: "a@b.c", privateKeyPem: escaped, scopes: ["s"] });
    expect(verifyRs256(jwt, keys.publicKey)).not.toBeNull();
  });

  it("uses the assertion-only grant for the token exchange", () => {
    const body = gcpTokenBody("assert/ion.");
    expect(body).toBe("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=assert%2Fion.");
    expect(body).not.toContain("client_secret");
  });
});

describe("credential key requirements", () => {
  it("reports missing keys per dialect instead of letting the provider 401", () => {
    expect(missingKeys({ token: "t" }, ["token"])).toEqual([]);
    expect(missingKeys({ token: "  " }, ["token"])).toEqual(["token"]);
    expect(missingKeys({ token: null }, ["token"])).toEqual(["token"]);
    expect(
      missingKeys({ applicationKey: "a", consumerKey: "c" }, ["applicationKey", "applicationSecret", "consumerKey"]),
    ).toEqual(["applicationSecret"]);
    expect(getAdapter("aws").requiredCredentialKeys).toEqual(["accessKeyId", "secretAccessKey", "region"]);
    expect(getAdapter("gcp").requiredCredentialKeys).toEqual(["clientEmail", "privateKey", "project"]);
  });
});

maybe("aws + gcp adapters against the fake provider (XML + token exchange)", () => {
  let cloud: FakeCloud;

  beforeAll(async () => {
    cloud = await startFakeCloud({
      // EC2 query API: form-encoded POST, XML answer, one page then done.
      "/": (req) => {
        // Only the exact access key id is known to this "account"; a different id
        // is the 403 EC2 gives an unknown/revoked key.
        if (!/^AWS4-HMAC-SHA256 Credential=AKID\//.test(req.headers["authorization"] ?? "")) {
          return { status: 403, body: "<Client><Message>The security token included in the request is invalid</Message></Client>" };
        }
        const body = req.body;
        if (!body.includes("Action=DescribeInstances")) return { status: 400, body: "<error>unsupported action</error>" };
        const page2 = body.includes("NextToken=TOKEN2");
        const instances = page2
          ? `<instancesSet><item><instanceId>i-2</instanceId><instanceType>t3.micro</instanceType><privateIpAddress>10.0.0.2</privateIpAddress><tagSet><item><key>Name</key><value>ec2-two &amp; more</value></item><item><key>Role</key><value>worker</value></item></tagSet><placement><availabilityZone>eu-central-1b</availabilityZone></placement><state><name>stopped</name></state></item></instancesSet><nextToken></nextToken>`
          : `<instancesSet><item><instanceId>i-1</instanceId><ipAddress>203.0.113.20</ipAddress><privateIpAddress>10.0.0.1</privateIpAddress><instanceType>t3.small</instanceType><placement><availabilityZone>eu-central-1a</availabilityZone></placement><state><name>running</name></state><tagSet><item><key>Name</key><value>ec2-one</value></item></tagSet></item></instancesSet><nextToken>TOKEN2</nextToken>`;
        return { body: `<?xml version="1.0"?><DescribeInstancesResponse>${instances}</DescribeInstancesResponse>` };
      },
      "/token": (req) => {
        const form = new URLSearchParams(req.body);
        if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
          return { status: 400, body: { error: "unsupported_grant_type" } };
        }
        const verified = verifyRs256(form.get("assertion") ?? "", GCP_KEYS.publicKey);
        if (!verified) return { status: 401, body: { error: "invalid_grant" } };
        GCP_CLAIMS = verified.payload;
        return { body: { access_token: "ya29.fake", expires_in: 3600, token_type: "Bearer" } };
      },
      "/compute/projects/demo/aggregated/instances": (req) => {
        if (req.headers["authorization"] !== "Bearer ya29.fake") return { status: 401, body: { error: "bad token" } };
        const p = req.query.get("pageToken");
        return p === "GP"
          ? {
              body: {
                items: [
                  {
                    id: "9002",
                    name: "gcp-two",
                    status: "STOPPED",
                    zone: "https://www.googleapis.com/compute/v1/projects/demo/zones/europe-west1-b",
                    machineType: "https://www.googleapis.com/compute/v1/projects/demo/zones/europe-west1-b/machineTypes/e2-small",
                    networkInterfaces: [{ networkIP: "10.0.0.12" }],
                  },
                ],
                nextPageToken: null,
              },
            }
          : {
              body: {
                items: [
                  {
                    id: "9001",
                    name: "gcp-one",
                    status: "RUNNING",
                    zone: "https://www.googleapis.com/compute/v1/projects/demo/zones/europe-west1-a",
                    machineType: "https://www.googleapis.com/compute/v1/projects/demo/machineTypes/e2-medium",
                    networkInterfaces: [{ networkIP: "10.0.0.11", accessConfigs: [{ natIP: "203.0.113.21", type: "ONE_TO_ONE_NAT" }] }],
                  },
                ],
                nextPageToken: "GP",
              },
            };
      },
    });
  });

  afterAll(async () => {
    await cloud?.close();
  });

  const GCP_KEYS = generateRsaKeyPairPem();
  let GCP_CLAIMS: Record<string, unknown> = {};

  it("signs an EC2 DescribeInstances POST and parses both pages of XML", async () => {
    const adapter = getAdapter("aws");
    const instances = await adapter.listInstances(
      {
        accessKeyId: "AKID",
        secretAccessKey: "sekret-that-must-not-travel",
        region: "eu-central-1",
        __endpoint: cloud.origin,
      },
      undefined,
      { policy: fakeCloudPolicy(), nowSeconds: 1_700_000_000 },
    );
    // Paging was followed, and the empty <nextToken> terminated it.
    expect(cloud.requests.map((r) => r.body.includes("NextToken=TOKEN2"))).toEqual([false, true]);
    expect(instances.map((i) => i.instanceId)).toEqual(["i-1", "i-2"]);
    expect(instances[0]).toMatchObject({
      name: "ec2-one",
      address: "203.0.113.20", // public preferred
      state: "running",
      instanceType: "t3.small",
      region: "eu-central-1", // AZ minus its trailing letter
    });
    /* page 2 deliberately puts tagSet in the MIDDLE of the item: fields after it
     * must survive. Stopped instance with no public address, XML-escaped name. */
    expect(instances[1]).toMatchObject({ name: "ec2-two & more", address: "10.0.0.2", state: "stopped", region: "eu-central-1", instanceType: "t3.micro" });
    // The signing key never reaches the wire.
    expect(JSON.stringify(cloud.requests)).not.toContain("sekret-that-must-not-travel");
    const auth = cloud.requests[0]?.headers["authorization"] ?? "";
    expect(auth).toContain("Credential=AKID/20231114/eu-central-1/ec2/aws4_request");
    expect(auth).toContain("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date");
  });

  it("fails an AWS call with AUTH_FAILED when the signature is rejected", async () => {
    const r = await getAdapter("aws").testConnection(
      { accessKeyId: "AKIDREVOKED", secretAccessKey: "sekret", region: "eu-central-1", __endpoint: cloud.origin },
      undefined,
      { policy: fakeCloudPolicy() },
    );
    expect(r.ok).toBe(false);
    // 403 from EC2 means the credential; the body (which could echo the URL) is
    // not surfaced.
    expect(r.errorCode).toBe("AUTH_FAILED");
    expect(r.reason).not.toContain("security token");
  });

  it("exchanges a signed JWT-bearer assertion for a Compute token and follows pageToken", async () => {
    const adapter = getAdapter("gcp");
    const instances = await adapter.listInstances(
      {
        clientEmail: "sync@demo.iam.gserviceaccount.com",
        privateKey: GCP_KEYS.privateKey,
        project: "demo",
        tokenUri: `${cloud.origin}/token`,
        apiEndpoint: `${cloud.origin}/compute`,
      },
      undefined,
      { policy: fakeCloudPolicy(), nowSeconds: 1_700_000_000 },
    );
    // The fake verified the RS256 signature with the matching public key, which
    // is the strongest statement CI can make about the minted assertion.
    expect(GCP_CLAIMS).toMatchObject({
      iss: "sync@demo.iam.gserviceaccount.com",
      aud: `${cloud.origin}/token`,
      scope: "https://www.googleapis.com/auth/compute.readonly",
      iat: 1_700_000_000,
    });
    expect(instances.map((i) => i.instanceId)).toEqual(["9001", "9002"]);
    // External NAT address wins over internal; zone/machineType are the last path segment.
    expect(instances[0]).toMatchObject({ address: "203.0.113.21", region: "europe-west1-a", instanceType: "e2-medium", state: "RUNNING" });
    expect(instances[1]).toMatchObject({ address: "10.0.0.12", state: "STOPPED" });
  });

  it("reports NO access_token as AUTH_FAILED rather than sending an anonymous call", async () => {
    const r = await getAdapter("gcp").testConnection(
      {
        clientEmail: "x@y.z",
        privateKey: GCP_KEYS.privateKey,
        project: "demo",
        tokenUri: `${cloud.origin}/nope`,
        apiEndpoint: `${cloud.origin}/compute`,
      },
      undefined,
      { policy: fakeCloudPolicy() },
    );
    // `/nope` has no handler → 404 from the token endpoint.
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe("NOT_FOUND");
  });

  it("refuses locally when gcp credentials have no project (no forged URL)", async () => {
    await expect(
      getAdapter("gcp").listInstances(
        { clientEmail: "x@y.z", privateKey: GCP_KEYS.privateKey, tokenUri: `${cloud.origin}/token` },
        undefined,
        { policy: fakeCloudPolicy() },
      ),
    ).rejects.toThrow(/project/);
  });
});


describe("AWS SigV4 — full chain against an independent derivation", () => {
  /**
   * The two S3 walkthrough tests above pin the canonical request and the string
   * to sign against the text the AWS docs publish, and re-derive the signature
   * with a hand-written key chain. This one does the same for a request whose
   * credential/date differ, so the chain is checked twice with different inputs.
   *
   * Why the published `get-vanilla` suite vector is NOT used here: it signs only
   * `host;x-amz-date`, while this implementation always signs
   * `x-amz-content-sha256` too. That is deliberate — signing the payload hash is
   * required for S3 and harmless (and safer) everywhere else, and an UNSIGNED
   * payload-hash header is one an on-path attacker could rewrite — but it means
   * the final hex of a vector that omits the header is not reproducible here.
   */
  it("reproduces an independently derived signature for a second vector", () => {
    const signed = signSigV4({
      method: "POST",
      host: "ec2.eu-central-1.amazonaws.com",
      path: "/",
      query: "",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "Action=DescribeInstances&Version=2016-11-15",
      region: "eu-central-1",
      service: "ec2",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      amzDate: "20150830T123600Z",
    });
    const c = crypto;
    const hmac = (k: crypto.BinaryLike, d: string) => c.createHmac("sha256", k).update(d, "utf8").digest();
    const bodyHash = c.createHash("sha256").update("Action=DescribeInstances&Version=2016-11-15", "utf8").digest("hex");
    const canonical = [
      "POST",
      "/",
      "",
      [
        "content-type:application/x-www-form-urlencoded",
        "host:ec2.eu-central-1.amazonaws.com",
        `x-amz-content-sha256:${bodyHash}`,
        "x-amz-date:20150830T123600Z",
        "",
      ].join("\n"),
      "content-type;host;x-amz-content-sha256;x-amz-date",
      bodyHash,
    ].join("\n");
    expect(signed.canonicalRequest).toBe(canonical);
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      "20150830T123600Z",
      "20150830/eu-central-1/ec2/aws4_request",
      c.createHash("sha256").update(canonical, "utf8").digest("hex"),
    ].join("\n");
    expect(signed.stringToSign).toBe(stringToSign);
    const secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
    const kSigning = hmac(hmac(hmac(hmac(`AWS4${secret}`, "20150830"), "eu-central-1"), "ec2"), "aws4_request");
    expect(signed.signature).toBe(c.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex"));
    // The body hash that gets signed is the body's own hash, not the empty-body one.
    expect(signed.headers["x-amz-content-sha256"]).toBe(bodyHash);
  });

  it("encodes a multi-segment path per segment (canonical URI) but a query value with %2F", () => {
    const signed = signSigV4({
      method: "GET",
      host: "example.amazonaws.com",
      path: "/a b/c~d",
      query: "Prefix=a/b&X=1",
      headers: {},
      body: "",
      region: "us-east-1",
      service: "s3",
      accessKeyId: "AKID",
      secretAccessKey: "sk",
      amzDate: "20150830T123600Z",
    });
    const lines = signed.canonicalRequest.split("\n");
    expect(lines[1]).toBe("/a%20b/c~d"); // slashes between segments survive
    expect(lines[2]).toBe("Prefix=a%2Fb&X=1"); // slash inside a value does not
  });
});
