/**
 * Whether the attempts of a project that says nothing about it work in
 * worktrees of their own (ADR-0167): they do wherever they can. Population asks
 * once and freezes the answer, so a TaskGraph never changes its mind, and one
 * frozen before the default existed keeps sharing the main tree.
 */
import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { observeSharedRepositoryRoot } from "../attempt-workspace";
import type { WorktreesDefault } from "../core/attempt-worktrees-setting";
import { projectRootOfCanonicalStatePath } from "../core/engine-owned-paths";
import { parseReviewPath, type ReviewPath } from "../core/review-packet";
import { STATE_PATH_VARIABLE } from "../core/state-file-location";
import { describeCause } from "../utils/describe-cause";
import { GIT_PROBE_OUTPUT_LIMIT, runGit } from "../utils/git-execution-policy";

const off = (reason: string): WorktreesDefault => Object.freeze({ use: "off", reason });

/**
 * Whether an agent's hooks, started inside a worktree of `root`, will find this
 * State File. A relative `LOOM_STATE_PATH` names another file there.
 */
export function governsAgentWorktrees(statePath: string, root: string): boolean {
  const override = process.env[STATE_PATH_VARIABLE];
  return override ? isAbsolute(override) : projectRootOfCanonicalStatePath(resolve(statePath)) === root;
}

/** What Git prints in `root`, or null when it fails. */
const answers = (root: string, args: readonly string[]): string | null => {
  try {
    return runGit(args, { output: "text", cwd: root, maxBuffer: GIT_PROBE_OUTPUT_LIMIT * 64 });
  } catch {
    return null;
  }
};

/** A main tree whose Git directory lies elsewhere and does not name it back: Claude Code isolates no agent there. */
const gitDirectoryLosesItsTree = (root: string): boolean =>
  !lstatSync(join(root, ".git")).isDirectory()
  && answers(root, ["rev-parse", "--git-dir"]) === answers(root, ["rev-parse", "--git-common-dir"])
  && answers(root, ["config", "--get", "core.worktree"]) === null;

/** Why a worktree would lack files this project tracks, or null: Git leaves a submodule's directory empty in one. */
function incompleteWorktree(root: string): string | null {
  const tracked = answers(root, ["ls-files", "--stage"]);
  if (tracked === null) return "Git cannot list the files it tracks";
  return /^160000 /mu.test(tracked) ? "a new worktree does not hold the files of the repository's submodules" : null;
}

/** What the project of the TaskGraph at `statePath` gets when it declares nothing. */
export function observeWorktreesDefault(statePath: string): WorktreesDefault {
  const main = observeSharedRepositoryRoot(statePath);
  if (!main.ok) return off(main.reason);
  if (!governsAgentWorktrees(statePath, main.root)) return off("an agent in a worktree would not find this TaskGraph");
  if (answers(main.root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) === null) return off("the repository has no commit to start a worktree from");
  const incomplete = incompleteWorktree(main.root);
  if (incomplete !== null) return off(incomplete);
  try {
    return gitDirectoryLosesItsTree(main.root)
      ? off("the repository's Git directory lies elsewhere and does not name this tree")
      : Object.freeze({ use: "on" });
  } catch (cause) {
    return off(`the repository's Git directory cannot be looked at: ${describeCause(cause)}`);
  }
}

/** What Git ignores in the main tree, a wholly ignored directory as one path, or null when Git cannot say. */
export const ignoredPaths = (root: string): readonly ReviewPath[] | null =>
  answers(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
    ?.split("\0").flatMap((path) => {
      const parsed = parseReviewPath(path.replace(/\/$/, ""));
      return parsed.ok ? [parsed.value] : [];
    }) ?? null;
