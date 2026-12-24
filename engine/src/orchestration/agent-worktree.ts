/**
 * Makes the worktree an agent will work in, for a harness that makes none
 * itself (ADR-0167). Claude Code makes its own; Loom makes Pi's before the
 * spawn, because the child's Write Grant is bound to the directory it starts in.
 *
 * The attempt is registered only after that, so for a moment the worktree is
 * no attempt's. Its Git lock then names the process that made it, and a sweep
 * clears one whose maker has exited (`core/attempt-worktree.ts`). Claiming it
 * for the attempt (`attempt-worktree.ts`) replaces the lock.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makerLabel } from "../core/attempt-worktree";
import { agentWorktreePath, projectOfAgentWorktree, type HarnessDirectoryName } from "../core/engine-owned-paths";
import { failure, success } from "../core/orchestration-contract/identity";
import { currentHostIdentity } from "../machine/host-process";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { git, type Step } from "./main-tree-copy";

/**
 * Have Git ignore the directory the agents' worktrees are in. A project need
 * not ignore it, and Git would then list each worktree in it as an untracked
 * directory, which no baseline of the main tree can hold.
 */
export function ignoreAgentWorktrees(worktree: string): void {
  if (projectOfAgentWorktree(worktree) === null) return;
  const ignore = join(dirname(worktree), ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
}

/** Make the worktree of the agent `id`, at the main tree's HEAD; its path. Nothing is left of one that could not be made. */
export function makeAgentWorktree(mainTree: CanonicalRepositoryRoot, harness: HarnessDirectoryName, id: string): Step<string> {
  const path = agentWorktreePath(mainTree, harness, id);
  try {
    mkdirSync(dirname(path), { recursive: true });
    ignoreAgentWorktrees(path);
  } catch (cause) {
    return failure(`preparing the directory of the agents' worktrees failed: ${describeCause(cause)}`);
  }
  const made = git(mainTree, ["worktree", "add", "--quiet", "--detach", "--lock", "--reason", makerLabel(currentHostIdentity()), path, "HEAD"]);
  return made.ok ? success(path) : made;
}
