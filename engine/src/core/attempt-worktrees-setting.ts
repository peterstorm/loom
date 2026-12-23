/**
 * The operator's switch for Task attempts in worktrees of their own
 * (ADR-0167): the value of the optional `attemptWorktrees` key of a schema-2
 * verification manifest. The manifest parser is the only producer.
 */
import { engineOwnedPathClass, HARNESS_DIRECTORY_NAMES } from "./engine-owned-paths";
import type { ReviewPath } from "./review-packet";

/** What a project that declares nothing gets, and why its attempts cannot be isolated when they are not. */
export type WorktreesDefault = Readonly<{ use: "on" }> | Readonly<{ use: "off"; reason: string }>;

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

/** What population freezes where a project declares nothing and its attempts can be isolated. */
export const OWN_WORKTREES: AttemptWorktreesSetting = Object.freeze({ use: "on", ignoredFiles: Object.freeze([]) });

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

/** Which of the paths Git ignores a worktree lacks, as a sentence; empty when it lacks none. */
function renderLacking(ignored: readonly ReviewPath[] | null): string {
  if (ignored === null) return " It does not hold what Git ignores, which Loom could not list here.";
  const lacking = ignored.filter(mayCopyIntoAttempt);
  if (lacking.length === 0) return "";
  const more = lacking.length > NAMED_PATHS ? [`${lacking.length - NAMED_PATHS} more`] : [];
  return ` It does not hold what Git ignores, here: ${[...lacking.slice(0, NAMED_PATHS), ...more].join(", ")}.`;
}

/** What population tells the operator about a setting they did not declare. `ignored`: what Git ignores in the main tree, null when unknown. */
export function renderWorktreesDefault(decided: WorktreesDefault, ignored: readonly ReviewPath[] | null): string {
  if (decided.use === "off") return `Task attempts share the main tree: ${decided.reason}.`;
  const lacking = renderLacking(ignored);
  return `Each Task attempt works in a Git worktree of its own (ADR-0167).${lacking}` + (lacking === "" ? "" :
    ' If a Task needs a file that its build does not make, name it in the Verification Manifest before population: "attemptWorktrees": {"use": "on", "ignoredFiles": ["…"]}.');
}
