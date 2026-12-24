/**
 * Whether Task attempts work in worktrees of their own (ADR-0167): the value of
 * the `attemptWorktrees` key. The manifest parser reads it where the operator
 * declares it; where nobody does, population seals `OWN_WORKTREES` if attempts
 * can be isolated. This module also words what population says about that.
 */
import { engineOwnedPathClass, HARNESS_DIRECTORY_NAMES } from "./engine-owned-paths";
import type { ReviewPath } from "./review-packet";

/**
 * What a project that declares nothing gets: isolated attempts, with what Git
 * ignores in the tree they start from (null when Git could not list it), or the
 * reason they cannot be isolated.
 */
export type WorktreesDefault =
  | Readonly<{ use: "on"; ignored: readonly ReviewPath[] | null }>
  | Readonly<{ use: "off"; reason: string }>;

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

/** The one setting nobody declared: on, and no ignored file to copy. */
export type OwnWorktrees = Readonly<{ use: "on"; ignoredFiles: readonly [] }>;

/** What population freezes where a project declares nothing and its attempts can be isolated. */
export const OWN_WORKTREES: OwnWorktrees = Object.freeze({ use: "on", ignoredFiles: Object.freeze([] as const) });

export const isOwnWorktrees = ({ use, ignoredFiles }: AttemptWorktreesSetting): boolean => use === "on" && ignoredFiles.length === 0;

/** What a frozen manifest without a setting means: attempts share the main tree. */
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

/** How many ignored paths the notice names. */
const NAMED_PATHS = 12;

const NAME_WHAT_A_TASK_NEEDS =
  'If a Task needs a file that its build does not make, name it in the Verification Manifest before population: "attemptWorktrees": {"use": "on", "ignoredFiles": ["…"]}.';

/** What a worktree lacks of what Git ignores, and what to do about it; empty when it lacks nothing. */
function renderLacking(ignored: readonly ReviewPath[] | null): string {
  if (ignored === null) return ` It does not hold what Git ignores, which Loom could not list here. ${NAME_WHAT_A_TASK_NEEDS}`;
  const lacking = ignored.filter(mayCopyIntoAttempt);
  if (lacking.length === 0) return "";
  const more = lacking.length > NAMED_PATHS ? [`${lacking.length - NAMED_PATHS} more`] : [];
  return ` It does not hold what Git ignores, here: ${[...lacking.slice(0, NAMED_PATHS), ...more].join(", ")}. ${NAME_WHAT_A_TASK_NEEDS}`;
}

/** What population tells the operator about a setting they did not declare. */
export const renderWorktreesDefault = (decided: WorktreesDefault): string => decided.use === "off"
  ? `Task attempts share the main tree: ${decided.reason}.`
  : `Each Task attempt works in a Git worktree of its own (ADR-0167).${renderLacking(decided.ignored)}`;
