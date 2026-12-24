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
import { GIT_PROBE_OUTPUT_LIMIT, spawnGit } from "../utils/git-execution-policy";
import { describeGitOutcome, gitCleanNegative, gitExitedWith, gitStdoutText, type GitSpawnOutcome } from "../utils/git-spawn-outcome";

const off = (reason: string): WorktreesDefault => Object.freeze({ use: "off", reason });

/**
 * Whether an agent's hooks, started inside a worktree of `root`, will find this
 * State File. A relative `LOOM_STATE_PATH` names another file there.
 */
export function governsAgentWorktrees(statePath: string, root: string): boolean {
  const override = process.env[STATE_PATH_VARIABLE];
  return override ? isAbsolute(override) : projectRootOfCanonicalStatePath(resolve(statePath)) === root;
}

const ask = (root: string, args: readonly string[]) => spawnGit(args, { cwd: root, maxBuffer: GIT_PROBE_OUTPUT_LIMIT * 64 });

const unanswered = (args: readonly string[], outcome: GitSpawnOutcome): Error => new Error(`git ${args.join(" ")} ${describeGitOutcome(outcome)}`);

/** What Git prints in `root`. Throws, with Git's own diagnosis, when it does not answer. */
function answer(root: string, args: readonly string[]): string {
  const outcome = ask(root, args);
  if (!gitExitedWith(outcome, [0])) throw unanswered(args, outcome);
  return gitStdoutText(outcome);
}

/** Whether Git has what `args` asks for, where a silent exit 1 is its "no". Throws like `answer` on any other failure. */
function has(root: string, args: readonly string[]): boolean {
  const outcome = ask(root, args);
  const present = gitExitedWith(outcome, [0]);
  if (!present && !gitCleanNegative(outcome)) throw unanswered(args, outcome);
  return present;
}

const withoutCommit = (root: string): string | null =>
  has(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) ? null : "the repository has no commit to start a worktree from";

/** Git leaves a submodule's directory empty in a new worktree. */
const withSubmodules = (root: string): string | null =>
  /^160000 /mu.test(answer(root, ["ls-files", "--stage"])) ? "a new worktree does not hold the files of the repository's submodules" : null;

/** Claude Code isolates no agent in a main tree whose Git directory lies elsewhere and does not name it back. */
const withLostGitDirectory = (root: string): string | null =>
  !lstatSync(join(root, ".git")).isDirectory()
  && answer(root, ["rev-parse", "--git-dir"]) === answer(root, ["rev-parse", "--git-common-dir"])
  && !has(root, ["config", "--get", "core.worktree"])
    ? "the repository's Git directory lies elsewhere and does not name this tree"
    : null;

/** Why the attempts of the repository at `root` cannot be isolated, or null when they can. */
function obstacle(root: string): string | null {
  try {
    return withoutCommit(root) ?? withSubmodules(root) ?? withLostGitDirectory(root);
  } catch (cause) {
    return `Loom could not tell whether attempts can be isolated: ${describeCause(cause)}`;
  }
}

/** What Git ignores in the main tree, a wholly ignored directory as one path, or null when Git cannot say. */
function ignoredPaths(root: string): readonly ReviewPath[] | null {
  const listed = ask(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  if (!gitExitedWith(listed, [0])) return null;
  return gitStdoutText(listed).split("\0").flatMap((path) => {
    const parsed = parseReviewPath(path.replace(/\/$/, ""));
    return parsed.ok ? [parsed.value] : [];
  });
}

/** What the project of the TaskGraph at `statePath` gets when it declares nothing. */
export function observeWorktreesDefault(statePath: string): WorktreesDefault {
  const main = observeSharedRepositoryRoot(statePath);
  if (!main.ok) return off(main.reason);
  if (!governsAgentWorktrees(statePath, main.root)) return off("an agent in a worktree would not find this TaskGraph");
  const reason = obstacle(main.root);
  return reason === null ? Object.freeze({ use: "on", ignored: ignoredPaths(main.root) }) : off(reason);
}
