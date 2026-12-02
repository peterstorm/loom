import { parseGitSha, type GitSha } from "../../src/core/git-sha";

/** A fixture revision minted through the production parser; one that is no exact Git object id is a broken test. */
export function gitSha(revision: string): GitSha {
  const parsed = parseGitSha(revision);
  if (parsed === null) throw new Error(`fixture revision is no exact Git object id: ${revision}`);
  return parsed;
}
