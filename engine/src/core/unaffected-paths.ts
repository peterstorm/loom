/**
 * The paths an operator declares cannot affect a completion check
 * (`unaffectedBy` in the verification manifest, ADR-0192). Each entry is a
 * repository-relative path, which names itself and everything beneath it, or
 * `*.<suffix>`, which names every path that ends so. Pure.
 */

import type { DomainResult, NonEmpty } from "./orchestration-contract";
import { isNonEmpty } from "./orchestration-contract";
import { parseReviewPath } from "./review-packet";

/** One declared entry in canonical form. Minted only by `parseUnaffectedBy`. */
export type UnaffectedPath = string & { readonly __brand: "UnaffectedPath" };

const SUFFIX_ENTRY = /^\*\.[^/*\\]+$/u;

const isCanonicalEntry = (raw: unknown): raw is UnaffectedPath =>
  typeof raw === "string" && (SUFFIX_ENTRY.test(raw) || (!raw.includes("*") && parseReviewPath(raw, "path").ok));

/** Parse a check's `unaffectedBy`: a non-empty list of distinct entries. */
export function parseUnaffectedBy(raw: unknown, path: string): DomainResult<NonEmpty<UnaffectedPath>, readonly string[]> {
  if (!Array.isArray(raw)) return Object.freeze({ ok: false as const, error: [`${path} must be a non-empty array`] });
  const listed: readonly unknown[] = raw;
  const entries = listed.filter(isCanonicalEntry);
  const errors = [
    ...listed.flatMap((entry, index) => isCanonicalEntry(entry) ? [] : [`${path}[${index}] must be a repository-relative path or *.<suffix>`]),
    ...(new Set(entries).size === entries.length ? [] : [`${path} repeats an entry`]),
  ];
  if (errors.length > 0) return Object.freeze({ ok: false as const, error: errors });
  return isNonEmpty(entries)
    ? Object.freeze({ ok: true as const, value: Object.freeze(entries) })
    : Object.freeze({ ok: false as const, error: [`${path} must be a non-empty array`] });
}

/** Whether `path` is one the declaration names. */
export const isUnaffectedBy = (declared: readonly UnaffectedPath[], path: string): boolean =>
  declared.some((entry) => entry.startsWith("*") ? path.endsWith(entry.slice(1)) : path === entry || path.startsWith(`${entry}/`));
