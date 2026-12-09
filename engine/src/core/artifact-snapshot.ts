/**
 * What one artifact's bytes were at a capture (`ArtifactSnapshot`), its one
 * parser and its equality.
 *
 * A leaf with no runtime import, so the evidence ledger's closure (the
 * Guarded Skill Machine's, which must stay free of Node) reads a Run Scope's
 * snapshots by the same rule as `artifact-baseline.ts`, which re-exports it
 * (ADR-0127). Pure.
 */

import { fail, ok, type ParseResult } from "./parse-result";
import { isRecord } from "./plain-record";

/**
 * One artifact at one capture:
 *
 * - `missing`: nothing is at the path.
 * - `sha256`: a regular file's bytes, or a directory's tree digest, so the
 *   persisted shape is the same for file and directory artifacts.
 * - `symlink`: the path's last component is a symbolic link (ADR-0141).
 *   `digest` is the SHA-256 of its target text, the bytes `readlink` returns
 *   and Git stores in the mode-120000 blob. The link is never followed, so a
 *   dangling link and one that points outside the repository snapshot like
 *   any other, and the kind keeps a link apart from a file holding the same
 *   bytes as its target text.
 */
export type ArtifactSnapshot =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "sha256"; digest: string }>
  | Readonly<{ kind: "symlink"; digest: string }>;

const SHA256 = /^[a-f0-9]{64}$/;

const SHAPES = '{kind:"missing"}, {kind:"sha256", digest:<64 lowercase hex chars>} or {kind:"symlink", digest:<64 lowercase hex chars>}';

/** The kinds that carry a digest. */
const DIGEST_KINDS = ["sha256", "symlink"] as const;

const isDigestKind = (kind: unknown): kind is (typeof DIGEST_KINDS)[number] =>
  DIGEST_KINDS.some((digestKind) => digestKind === kind);

export function parseArtifactSnapshot(raw: unknown, path: string): ParseResult<ArtifactSnapshot> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "missing") return ok(Object.freeze({ kind: "missing" as const }));
  const { kind, digest } = raw;
  if (isDigestKind(kind) && typeof digest === "string" && SHA256.test(digest)) return ok(Object.freeze({ kind, digest }));
  return fail([`${path} must be ${SHAPES}`]);
}

/** Whether two snapshots record the same thing: the same kind and, for a
 *  file, directory or link, the same digest. Meaningful only for two
 *  snapshots hashed under one digest scheme. */
export function snapshotEquals(left: ArtifactSnapshot, right: ArtifactSnapshot): boolean {
  switch (left.kind) {
    case "missing":
      return right.kind === "missing";
    case "sha256":
      return right.kind === "sha256" && left.digest === right.digest;
    case "symlink":
      return right.kind === "symlink" && left.digest === right.digest;
    default: {
      const unreachable: never = left;
      return unreachable;
    }
  }
}
