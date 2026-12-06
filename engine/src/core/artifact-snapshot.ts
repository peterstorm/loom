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

/** A directory artifact snapshots as `sha256` over its tree digest, so the
 *  persisted shape is the same for file and directory artifacts. */
export type ArtifactSnapshot =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "sha256"; digest: string }>;

const SHA256 = /^[a-f0-9]{64}$/;

export function parseArtifactSnapshot(raw: unknown, path: string): ParseResult<ArtifactSnapshot> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "missing") return ok(Object.freeze({ kind: "missing" as const }));
  if (raw.kind === "sha256" && typeof raw.digest === "string" && SHA256.test(raw.digest)) {
    return ok(Object.freeze({ kind: "sha256" as const, digest: raw.digest }));
  }
  return fail([`${path} must be {kind:"missing"} or {kind:"sha256", digest:<64 lowercase hex chars>}`]);
}

/** Whether two snapshots record the same bytes. Meaningful only for two
 *  snapshots hashed under one digest scheme. */
export const snapshotEquals = (left: ArtifactSnapshot, right: ArtifactSnapshot): boolean =>
  left.kind === right.kind && (left.kind === "missing" || (right.kind === "sha256" && left.digest === right.digest));
