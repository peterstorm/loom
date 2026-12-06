/**
 * The canonical repository-relative path (`ReviewPath`) and its one parser.
 *
 * A leaf with no runtime import, so a module that must stay free of Node
 * (the Guarded Skill Machine's closure: the evidence ledger's TestRun Run
 * Scope, ADR-0127) parses paths by the same rule as the Review Packet that
 * re-exports it. Pure.
 */

import { fail, ok, type ParseResult } from "./parse-result";

declare const REVIEW_PATH: unique symbol;
/** Canonical repository-relative POSIX path produced only by parseReviewPath. */
export type ReviewPath = string & { readonly [REVIEW_PATH]: true };

const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

const refused = (error: string): ParseResult<ReviewPath> => fail([error]);

/**
 * A packet path is already canonical repo-relative POSIX syntax. We reject
 * aliases instead of normalizing them: otherwise two spellings could name the
 * same file while producing different packet identities.
 */
export function parseReviewPath(raw: unknown, label = "path"): ParseResult<ReviewPath> {
  if (typeof raw !== "string" || raw.length === 0) return refused(`${label} must be non-empty`);
  if (raw.trim() !== raw) return refused(`${label} must not have surrounding whitespace`);
  if (/[\r\n\0]/.test(raw)) return refused(`${label} must be a single line without NUL`);
  if (raw.startsWith("/") || WINDOWS_ABSOLUTE.test(raw)) {
    return refused(`${label} must be repository-relative, not absolute`);
  }
  if (raw.includes("\\")) return refused(`${label} must use POSIX '/' separators`);
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return refused(`${label} must be canonical and must not contain traversal segments`);
  }
  return ok(raw as ReviewPath);
}
