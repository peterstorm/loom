/**
 * What one reviewed file is, and how its change is classed (ADR-0094,
 * ADR-0149): the one file classifier (`reviewedFileClass`), a file's content
 * as a view holds it, its `CommentFingerprint`, and the per-file Change Class
 * rule over two fingerprints (`fingerprintChangeClass`). The Wave Gate's
 * roster narrowing (`review-change`) and a comments-only reopening's Proof
 * (`reopen-scope`) both class a file through it.
 *
 * A leaf: it imports nothing of the roster or the TaskGraph, so the State
 * File root (`types`), which stores a comments-only scope's fingerprints,
 * reaches it without a cycle.
 *
 * Conservative: anything it cannot read with certainty is source, and a
 * change to it is a code change.
 *
 * Pure: no I/O, no clock, no randomness.
 */
import { commentStrippedSourceOf } from "./comment-lexer";
import { isSha256Hex, sha256Bytes, sha256Hex } from "./digest";
import { fail, ok, type ParseResult } from "./parse-result";
import { isRecord } from "./plain-record";
import { isTestFileBySuffixes } from "./test-file-classification";

/** A reviewed file's content as the view holds it. */
export type ReviewFileContent =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "binary"; base64: string }>;

/** Documentation files: a change to one is a doc change, and only they may carry a documentation-only waiver. */
export const DOC_SUFFIXES: readonly string[] = Object.freeze([".md", ".mdx", ".markdown", ".rst", ".adoc", ".txt"]);

const endsWithAny = (path: string, suffixes: readonly string[]): boolean => {
  const lower = path.toLowerCase();
  return suffixes.some((suffix) => lower.endsWith(suffix));
};

/**
 * What one reviewed file is: a test file by the frozen Test-File
 * Classification, else a documentation file by suffix, else source. Config,
 * build files, binaries and anything unrecognised are source.
 */
export type ReviewedFileClass = "test" | "doc" | "source";

/** The class of the reviewed file at `path` (see `ReviewedFileClass`): the one file classifier. */
export function reviewedFileClass(path: string, testFileSuffixes: readonly string[]): ReviewedFileClass {
  if (isTestFileBySuffixes(path, testFileSuffixes)) return "test";
  return endsWithAny(path, DOC_SUFFIXES) ? "doc" : "source";
}

/**
 * The class of one file's change: `test` or `doc` by the file's class,
 * `comment` for a source whose comment-stripped form is unchanged, else
 * `code`. The Change Class's per-file values (`ChangeClass` in
 * `review-change` is the same union).
 */
export type FileChangeClass = Exclude<ReviewedFileClass, "source"> | "comment" | "code";

/**
 * What a Change Class judgement reads of one side of a file (ADR-0149): the
 * file is absent; something other than a regular file is there, which is
 * never read; or the file's bytes, by their SHA-256, with the SHA-256 of
 * their comment-stripped form when a comment lexer reads the file's language
 * (`commentStrippedSourceOf`), else null. A comments-only reopening keeps the
 * Review Basis side of each implementation file as one of these, so settlement
 * judges a change without the basis bytes.
 */
export type CommentFingerprint =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "not-a-file" }>
  | Readonly<{ kind: "file"; sha256: string; stripped: string | null }>;

const ABSENT_FINGERPRINT: CommentFingerprint = Object.freeze({ kind: "absent" });

/** The fingerprint of `content`, the file at `path` as a view holds it. */
export function commentFingerprint(path: string, content: ReviewFileContent): CommentFingerprint {
  switch (content.kind) {
    case "absent":
      return ABSENT_FINGERPRINT;
    case "text": {
      const stripped = commentStrippedSourceOf(path, content.text);
      return Object.freeze({ kind: "file", sha256: sha256Hex(content.text), stripped: stripped === null ? null : sha256Hex(stripped) });
    }
    case "binary":
      return Object.freeze({ kind: "file", sha256: sha256Bytes(Buffer.from(content.base64, "base64")), stripped: null });
    default:
      return assertNever(content);
  }
}

function assertNever(value: never): never {
  throw new Error(`unreachable file content: ${JSON.stringify(value)}`);
}

/**
 * A file's bytes as a view holds them: absent for none, text when they are
 * UTF-8 (a byte-order mark kept as text, so the text re-encodes to exactly
 * the bytes), else binary. The one decoder of observed bytes.
 */
export function reviewFileContentOfBytes(bytes: Uint8Array | null): ReviewFileContent {
  if (bytes === null) return Object.freeze({ kind: "absent" });
  try {
    return Object.freeze({ kind: "text", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) });
  } catch {
    return Object.freeze({ kind: "binary", base64: Buffer.from(bytes).toString("base64") });
  }
}

/** Whether two fingerprints are of the same content: both absent, or the same bytes. Unread content is never the same. */
const sameContent = (before: CommentFingerprint, after: CommentFingerprint): boolean =>
  (before.kind === "absent" && after.kind === "absent") ||
  (before.kind === "file" && after.kind === "file" && before.sha256 === after.sha256);

/**
 * The class of one file's change from its two fingerprints, or null when its
 * content is unchanged: a test file by the frozen Test-File Classification is
 * `test`, a documentation file `doc`, and a source whose comment-stripped
 * form, when a lexer read it, is unchanged `comment`. Anything else is `code`,
 * a file created, deleted or not read included. The one rule of the Change
 * Class (ADR-0094) and of a comments-only reopening's Proof (ADR-0149).
 */
export function fingerprintChangeClass(
  path: string,
  before: CommentFingerprint,
  after: CommentFingerprint,
  testFileSuffixes: readonly string[],
): FileChangeClass | null {
  if (sameContent(before, after)) return null;
  const fileClass = reviewedFileClass(path, testFileSuffixes);
  if (fileClass !== "source") return fileClass;
  return before.kind === "file" && after.kind === "file" && before.stripped !== null && before.stripped === after.stripped
    ? "comment"
    : "code";
}

const FINGERPRINT_FIELDS: Readonly<Record<CommentFingerprint["kind"], readonly string[]>> = Object.freeze({
  absent: ["kind"],
  "not-a-file": ["kind"],
  file: ["kind", "sha256", "stripped"],
});

const isFingerprintKind = (raw: unknown): raw is CommentFingerprint["kind"] =>
  raw === "absent" || raw === "not-a-file" || raw === "file";

/** Parse a stored fingerprint: exactly the fields its kind carries, each digest a SHA-256. */
export function parseCommentFingerprint(raw: unknown, path: string): ParseResult<CommentFingerprint> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (!isFingerprintKind(raw.kind)) return fail([`${path}.kind must be absent, not-a-file or file`]);
  const allowed = FINGERPRINT_FIELDS[raw.kind];
  const surplus = Object.keys(raw).filter((key) => !allowed.includes(key)).sort();
  if (surplus.length > 0) return fail([`${path} contains unexpected field(s): ${surplus.join(", ")}`]);
  if (raw.kind !== "file") return ok(raw.kind === "absent" ? ABSENT_FINGERPRINT : Object.freeze({ kind: "not-a-file" as const }));
  const { sha256, stripped } = raw;
  if (!isSha256Hex(sha256)) return fail([`${path}.sha256 must be a SHA-256 hex digest`]);
  if (stripped !== null && !isSha256Hex(stripped)) return fail([`${path}.stripped must be a SHA-256 hex digest or null`]);
  return ok(Object.freeze({ kind: "file" as const, sha256, stripped }));
}

