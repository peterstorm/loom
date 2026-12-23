/**
 * The operator's switch for Task attempts in worktrees of their own
 * (ADR-0167): the value of the optional `attemptWorktrees` key of a schema-2
 * verification manifest. The manifest parser is the only producer.
 */
import { engineOwnedPathClass, HARNESS_DIRECTORY_NAMES } from "./engine-owned-paths";
import type { ReviewPath } from "./review-packet";

export const ATTEMPT_WORKTREES_USES = ["on", "off"] as const;

export type AttemptWorktreesSetting = Readonly<{
  use: (typeof ATTEMPT_WORKTREES_USES)[number];
  /**
   * Files and directories Git ignores that an attempt needs, such as generated
   * code: each is copied into its worktree. Kept while the switch is off, so
   * switching it does not lose the list.
   */
  ignoredFiles: readonly ReviewPath[];
}>;

/** What a manifest that declares nothing means: attempts share the main tree. */
export const SHARED_MAIN_TREE: AttemptWorktreesSetting = Object.freeze({ use: "off", ignoredFiles: Object.freeze([]) });

/** Directories that hold paths of Loom's or the harness's own beside the project's: a file in one may be copied, the whole may not. */
const MIXED_DIRECTORIES: ReadonlySet<string> = new Set([...HARNESS_DIRECTORY_NAMES, ".loom"]);

/** Never the project's own content, at any depth: Git's metadata, and what the worktree links for itself. */
const NEVER_COPIED: ReadonlySet<string> = new Set([".git", "node_modules"]);

/** Whether `path` may be copied into an attempt's worktree: never Loom's records, Git's metadata, installed packages or other worktrees. */
export function mayCopyIntoAttempt(path: ReviewPath): boolean {
  const segments = path.split("/");
  const [first = "", second] = segments;
  return engineOwnedPathClass(path) === null
    && !segments.some((segment) => NEVER_COPIED.has(segment))
    && !(MIXED_DIRECTORIES.has(first) && (second === undefined || second === "worktrees"));
}
