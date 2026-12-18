// apps/api/scripts/fetch-object.ts
// Fetch ONE object from an S3-compatible endpoint and write it to disk. Uses
// RackMap's own SigV4 signer and the same outbound guard as the app, so no SDK
// and no database are involved. The app's endpoint policy still applies: a
// private endpoint needs OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE=true, plain http
// needs OBJECTSTORE_OUTBOUND_ALLOW_HTTP=true.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { signRequest } from "../src/lib/aws-sigv4.js";
import { objectRequest } from "../src/lib/outbound-http.js";
import { uriEncodeKeyPath } from "../src/lib/object-store.js";

const [endpoint, region, bucket, key, out] = process.argv.slice(2);
if (!endpoint || !region || !bucket || !key || !out) {
  console.error("usage: tsx scripts/fetch-object.ts <endpoint> <region> <bucket> <key> <out-file>");
  process.exit(2);
}
const accessKeyId = process.env.RM_S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.RM_S3_SECRET_ACCESS_KEY;
if (!accessKeyId || !secretAccessKey) {
  console.error("RM_S3_ACCESS_KEY_ID and RM_S3_SECRET_ACCESS_KEY must be set");
  process.exit(2);
}

// Path-style (`endpoint/bucket/key`), like the app's default. For a virtual-host
// endpoint, use `${bucket}.${host}` as the authority and drop the path's bucket.
const base = new URL(endpoint.endsWith("/") ? endpoint : `${endpoint}/`);
const canonicalPath = `/${bucket}/${uriEncodeKeyPath(key)}`;
const authority = `${base.hostname}${base.port ? `:${base.port}` : ""}`;
// Build the href from the STRICTLY encoded path and only then parse it: assigning
// an already-encoded string to `url.pathname` makes WHATWG re-encode the `%`, and
// the signature would then cover `%2520` where the wire says `%20`.
const url = new URL(`${base.protocol}//${authority}${canonicalPath}`);

const signed = signRequest({
  method: "GET",
  url,
  region,
  service: "s3",
  accessKeyId,
  secretAccessKey,
  canonicalPath,
  canonicalQuery: "",
});

const res = await objectRequest(url.href, "GET", null, {
  headers: signed.headers,
  // Read the body as exact bytes, and FAIL rather than truncate if it is bigger
  // than the cap — a short dump restores into a short database.
  binary: true,
  maxResponseBytes: 2 * 1024 * 1024 * 1024,
});

if (res.maxBytesExceeded) {
  console.error("object is larger than maxResponseBytes; nothing was written");
  process.exit(1);
}
if (res.status !== 200) {
  console.error(`GET failed: HTTP ${res.status} ${res.body.slice(0, 500)}`);
  process.exit(1);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, res.bodyBuffer!);
console.log(`wrote ${out} (${res.bodyBuffer!.length} bytes)`);
