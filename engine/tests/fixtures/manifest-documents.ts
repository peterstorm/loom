/**
 * A schema-2 operator manifest document built from a few keys, as a source
 * parse sees it, as population freezes it, and as a State File stores it.
 * The manifest key suites share these builders.
 */

import {
  freezeVerificationManifest,
  parseVerificationManifest,
  type FrozenVerificationManifest,
} from "../../src/core/verification-manifest";
import { isPlainRecord } from "../../src/core/plain-record";

/** An empty schema-2 operator manifest with `document`'s keys. */
export const sourceDocument = (document: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  ({ schemaVersion: 2, kind: "loom-verification-manifest", checks: [], ...document });

/** `document` frozen as population freezes the operator file's bytes; a refusal is a broken fixture. */
export const frozenDocument = (document: Readonly<Record<string, unknown>>): FrozenVerificationManifest => {
  const result = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify(sourceDocument(document))));
  if (!result.ok) throw new Error(result.error.errors.join("; "));
  return result.value;
};

/** The source parse's refusals of `document`; none when it parses. */
export const sourceRefusal = (document: Readonly<Record<string, unknown>>): readonly string[] => {
  const result = parseVerificationManifest(sourceDocument(document));
  return result.ok ? [] : result.error.errors;
};

/** A frozen manifest as its State File stores it: a plain JSON record. */
export const storedManifest = (manifest: FrozenVerificationManifest): Record<string, unknown> => {
  const raw: unknown = JSON.parse(JSON.stringify(manifest));
  if (!isPlainRecord(raw)) throw new Error("a frozen manifest serializes to a JSON object");
  return { ...raw };
};
