/**
 * What lies in a project's folder and is no part of the project (imperative shell):
 * what Git ignores there, such as build output, and the repository's other
 * checkouts, where other Agents work. A search of the project leaves it out.
 */

import { existsSync, realpathSync } from "node:fs";
import { failure, success } from "../core/orchestration-contract/identity";
import { describeCause } from "../utils/describe-cause";
import { absolute, git, registeredWorktrees, type Step } from "./main-tree-copy";

const NO_REPOSITORY = "not a git repository";
/** An entry of the index that is a submodule, in `ls-files --stage`. */
const SUBMODULE = /^160000 [^\t]*\t(.+)$/s;

/** Throws what Git said when it cannot list. */
function listed(directory: string, ...options: readonly string[]): readonly string[] {
  const output = git(directory, ["ls-files", "-z", ...options]);
  if (!output.ok) throw new Error(output.error);
  return output.value.toString("utf8").split("\0").filter((entry) => entry !== "");
}

/** The submodules of `directory` that are checked out. In another one Git would answer for the repository around it. */
const submodulesOf = (directory: string): readonly string[] => listed(directory, "--stage")
  .flatMap((entry) => SUBMODULE.exec(entry)?.slice(1) ?? [])
  .map((path) => absolute(directory, path))
  .filter((submodule) => existsSync(absolute(submodule, ".git")));

/** What Git ignores below `directory`, a folder as a whole. A submodule ignores by rules of its own. */
const ignoredBelow = (directory: string): readonly string[] => [
  ...listed(directory, "--others", "--ignored", "--exclude-standard", "--directory").map((path) => absolute(directory, path.replace(/\/$/, ""))),
  ...submodulesOf(directory).flatMap(ignoredBelow),
];

/** The paths, absolute and below the project's real path; none where there is no repository. */
export function foreignPaths(project: string): Step<readonly string[]> {
  try {
    const root = realpathSync.native(project);
    const worktrees = registeredWorktrees(root);
    if (!worktrees.ok) return worktrees.error.includes(NO_REPOSITORY) ? success([]) : worktrees;
    return success(Object.freeze([...worktrees.value.map(({ path }) => path), ...ignoredBelow(root)]));
  } catch (cause) {
    return failure(describeCause(cause));
  }
}
