/**
 * One document a Wave's packets name (its specification or its plan), as a
 * shell observed it: the path and the digest of the whole file, or neither when
 * the Wave has none. The batch, the review epoch and a review's seal
 * (core/review-subject) all store this one shape, read back through this one
 * parser.
 *
 * A leaf: it imports only the shared kernel's digest brand.
 *
 * Pure: no I/O.
 */
import { parseArtifactDigest, type ArtifactDigest } from "./orchestration-contract/identity";

export type WaveSpecCheckDocumentAuthority =
  | Readonly<{ path: null; contentDigest: null }>
  | Readonly<{ path: string; contentDigest: ArtifactDigest }>;

/** The same document: the same path, holding the same bytes. */
export const sameWaveDocument = (left: WaveSpecCheckDocumentAuthority, right: WaveSpecCheckDocumentAuthority): boolean =>
  left.path === right.path && left.contentDigest === right.contentDigest;

export type WaveSpecCheckDocumentRejection =
  | Readonly<{ kind: "not-an-object" }>
  | Readonly<{ kind: "unknown-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "missing-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "path-not-string-or-null" }>
  | Readonly<{ kind: "path-blank" }>
  | Readonly<{ kind: "null-lockstep" }>
  | Readonly<{ kind: "invalid-digest"; message: string }>;

export type WaveSpecCheckDocumentParse =
  | Readonly<{ ok: true; value: WaveSpecCheckDocumentAuthority }>
  | Readonly<{ ok: false; rejection: WaveSpecCheckDocumentRejection }>;

/** The three field-set rejections the two authority levels share. */
export type WaveSpecCheckFieldsRejection =
  | Readonly<{ kind: "not-an-object" }>
  | Readonly<{ kind: "unknown-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "missing-fields"; fields: readonly string[] }>;

export const specCheckDocumentFieldRejection = (
  raw: unknown,
  required: readonly string[],
): WaveSpecCheckFieldsRejection | null => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Object.freeze({ kind: "not-an-object" });
  }
  const record = raw as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((field) => !required.includes(field));
  if (unknownFields.length > 0) return Object.freeze({ kind: "unknown-fields", fields: Object.freeze(unknownFields) });
  const missingFields = required.filter((field) => !Object.hasOwn(record, field));
  if (missingFields.length > 0) return Object.freeze({ kind: "missing-fields", fields: Object.freeze(missingFields) });
  return null;
};

export function parseWaveSpecCheckDocumentAuthority(raw: unknown): WaveSpecCheckDocumentParse {
  const shape = specCheckDocumentFieldRejection(raw, ["path", "contentDigest"]);
  if (shape !== null) return { ok: false, rejection: shape };
  const record = raw as Record<string, unknown>;
  if (record.path !== null && typeof record.path !== "string") {
    return { ok: false, rejection: Object.freeze({ kind: "path-not-string-or-null" }) };
  }
  // A blank path can never name a document: the shell mints this authority
  // from a real read at a real path, and `null` is the explicit no-document
  // state — so blank is only hand-edit or corruption, not an alternate
  // spelling of either legitimate arm.
  if (typeof record.path === "string" && record.path.trim() === "") {
    return { ok: false, rejection: Object.freeze({ kind: "path-blank" }) };
  }
  if ((record.path === null) !== (record.contentDigest === null)) {
    return { ok: false, rejection: Object.freeze({ kind: "null-lockstep" }) };
  }
  if (record.path === null) {
    return { ok: true, value: Object.freeze({ path: null, contentDigest: null }) };
  }
  const digest = parseArtifactDigest(record.contentDigest);
  return digest.ok
    ? { ok: true, value: Object.freeze({ path: record.path, contentDigest: digest.value }) }
    : { ok: false, rejection: Object.freeze({ kind: "invalid-digest", message: digest.error.message }) };
}
