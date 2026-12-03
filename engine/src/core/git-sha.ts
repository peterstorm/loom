/** Exact lowercase Git object id grammar for SHA-1 and SHA-256 repositories. */
const EXACT_GIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function isExactGitSha(raw: unknown): raw is string {
  return typeof raw === "string" && EXACT_GIT_SHA.test(raw);
}

declare const GIT_SHA: unique symbol;

/** An exact Git object id (`isExactGitSha`). Only `parseGitSha` mints one, so a value typed `GitSha` was parsed. */
export type GitSha = string & { readonly [GIT_SHA]: true };

/** `raw` as an exact Git object id, or null when it is none. */
export function parseGitSha(raw: unknown): GitSha | null {
  return isExactGitSha(raw) ? (raw as GitSha) : null;
}
