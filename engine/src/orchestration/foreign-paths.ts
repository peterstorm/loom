/**
 * What lies in a project's folder and is no part of the project (imperative shell):
 * what Git ignores there, such as build output, and the repository's other
 * checkouts, where other Agents work. A search of the project leaves it out.
 */

import { existsSync, realpathSync } from "node:fs";
import { success } from "../core/orchestration-contract/identity";
import { absolute, git, registeredWorktrees, type Step } from "./main-tree-copy";

const NO_REPOSITORY = "not a git repository";
/** An entry of the index that is a submodule, in `ls-files --stage`. */
const SUBMODULE = /^160000 [^\t]*\t(.+)$/s;

function listed(directory: string, ...options: readonly string[]): Step<readonly string[]> {
  const output = git(directory, ["ls-files", "-z", ...options]);
  return output.ok ? success(output.value.toString("utf8").split("\0").filter((entry) => entry !== "")) : output;
}

/** What Git ignores below `directory`, a folder as a whole. A submodule ignores by rules of its own. */
function ignoredBelow(directory: string): Step<readonly string[]> {
  const ignored = listed(directory, "--others", "--ignored", "--exclude-standard", "--directory");
  if (!ignored.ok) return ignored;
  const tracked = listed(directory, "--stage");
  if (!tracked.ok) return tracked;
  const found = ignored.value.map((path) => absolute(directory, path.replace(/\/$/, "")));
  for (const entry of tracked.value) {
    const path = SUBMODULE.exec(entry)?.[1];
    if (path === undefined) continue;
    const submodule = absolute(directory, path);
    // In one that is not checked out, Git would answer for the repository around it.
    if (!existsSync(absolute(submodule, ".git"))) continue;
    const nested = ignoredBelow(submodule);
    if (!nested.ok) return nested;
    found.push(...nested.value);
  }
  return success(found);
}

/** The paths, absolute and below the project's real path; none where there is no repository. */
export function foreignPaths(project: string): Step<readonly string[]> {
  const root = realpathSync.native(project);
  const worktrees = registeredWorktrees(root);
  if (!worktrees.ok) return worktrees.error.includes(NO_REPOSITORY) ? success([]) : worktrees;
  const ignored = ignoredBelow(root);
  return ignored.ok ? success(Object.freeze([...worktrees.value.map(({ path }) => path), ...ignored.value])) : ignored;
}
