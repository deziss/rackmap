import { z } from "zod";

export const ErrorCode = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "INTERNAL",
  "CRON_CONFLICT",
  "VAULT_LOCKED",
  "SELF_APPROVAL",
  "NOT_LICENSED",
  "PAYLOAD_TOO_LARGE",
  "PUBLIC_BASE_URL_UNSET",
  "NOT_IMPLEMENTED",
  /** T4-AUTH: an upstream identity provider (discovery/token/JWKS) failed or
   *  refused. Distinct from INTERNAL so the UI can say "your IdP is down"
   *  rather than blaming RackMap, and so ops grep it separately. */
  "UPSTREAM",
  /** T5-FM-EDIT: compare-and-set refused — the file moved under the editor.
   *  Carries {yourHash, currentHash, currentVerId} in the body so the UI can
   *  offer keep-mine / reload-theirs / download-mine. */
  "FILE_CONFLICT",
  /** T5-FM-EDIT: content has a NUL in the first 8 kB; the editor refuses it. */
  "BINARY_CONTENT",
  /** T5-FM-EDIT: above FILES_TEXT_MAX_BYTES; download or transfer instead. */
  "EDITOR_TOO_LARGE",
  /** T5-FM-OPS: a FILES_MAX_ARCHIVE_* / FILES_MAX_EXTRACTED_* / *_ENTRIES /
   *  *_DIRS / *_DEPTH / *_MEMBER_NAME_BYTES / *_DEADLINE cap was hit while
   *  packing or unpacking. Carries {cap} so the UI can name the knob to raise
   *  and the API does not have to phrase eight different 413s. Deliberately
   *  distinct from PAYLOAD_TOO_LARGE, which is "your upload was bigger than
   *  FILES_MAX_UPLOAD_MB" — a request-size problem, not a bomb. */
  "ARCHIVE_LIMIT",
  /** T5-FM-OPS: the bytes are not the format they claim (bad header checksum,
   *  truncated member, non-512-multiple tar). 422 — retry cannot help. */
  "ARCHIVE_FORMAT",
  /** T5-FM-OPS: valid archive, but a feature RackMap refuses by policy —
   *  foreign tar dialects, pax/GNU extended headers, base-256 sizes, sparse
   *  entries, symlink members, or an archive without the RACKMAP-TAR-V1
   *  sentinel. 422, because the archive is fine for `tar`; it is our jail that
   *  says no, and the user deserves to know which. */
  "ARCHIVE_UNSUPPORTED",
  /** T1-2: compare-and-set on a rotation policy's `version` refused — somebody
   *  else rotated (or edited the policy) since the caller last read it. 412, so
   *  a doubled "Rotate now" click cannot rotate the same host twice. */
  "PRECONDITION_FAILED",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorResponse = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const IdParam = z.object({
  id: z.coerce.number().int().positive(),
});
export type IdParam = z.infer<typeof IdParam>;

export const CursorQuery = z.object({
  cursor: z.coerce.number().int().positive().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(50),
  sortBy: z.string().max(50).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});
export type CursorQuery = z.infer<typeof CursorQuery>;

export const OkResponse = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponse>;
