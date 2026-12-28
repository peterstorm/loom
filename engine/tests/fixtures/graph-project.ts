/**
 * Test fixture: a process that runs elsewhere than the project of its TaskGraph
 * (loom#484). A graph's plan, spec, manifest and Task files belong to its
 * project, so a helper that reads one in the process's directory reads another
 * repository's, or none.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERIFICATION_MANIFEST_SOURCE_PATH } from "../../src/core/verification-manifest";
import { parseTaskGraph } from "../../src/state-manager";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "./canonical-temp-dir";
import { committedRepository } from "./git-repository";
import { value } from "./parse-result";

/** Another Git repository, holding `files`: the reviewed bytes, say, of a project edited since. */
export const repositoryHolding = (files: Readonly<Record<string, string>>): string =>
  committedRepository(canonicalTempDir("loom-other-repository-"), files);

/**
 * Another Git repository, holding a file at each path a graph's project holds
 * one, each either refused by its reader or different from the project's own,
 * so a read of the wrong repository shows: at `plan` a plan whose LC-1 names
 * no machine file, a `spec.md` that is no specification, a manifest that is
 * not JSON, another `src/t1.ts`, and a test that pins it.
 */
export const repositoryElsewhere = (plan: string): string => repositoryHolding({
  [plan]: "# Another plan\n\n## Lifecycles\n\n### LC-1: Order\n\nNo machine file.\n",
  "spec.md": "# Not a specification\n",
  [VERIFICATION_MANIFEST_SOURCE_PATH]: "{not-json",
  "src/t1.ts": "export const other = true;\n",
  "tests/pins-t1.test.ts": "readFileSync(join(__dirname, \"../src/t1.ts\"), \"utf8\");\n",
});

function recordAs(statePath: string, recorded: Partial<Pick<TaskGraph, "plan_file" | "spec_file">>): void {
  const graph = value(parseTaskGraph(JSON.parse(readFileSync(statePath, "utf-8"))));
  // The engine leaves the State File read-only.
  chmodSync(statePath, 0o644);
  writeFileSync(statePath, JSON.stringify({ ...graph, ...recorded }));
}

/** The TaskGraph at `statePath` records its plan as `planFile`, whatever wrote it before. */
export const recordPlanAs = (statePath: string, planFile: string): void => recordAs(statePath, { plan_file: planFile });

/** The same for its spec. */
export const recordSpecAs = (statePath: string, specFile: string): void => recordAs(statePath, { spec_file: specFile });

/** `graph` saved where Git cannot say which repository holds it: its `.git` is a file Git refuses to parse. */
export function graphOfUnknownProject(graph: unknown): Readonly<{ dir: string; statePath: string }> {
  const dir = canonicalTempDir("loom-unknown-project-");
  writeFileSync(join(dir, ".git"), "no gitfile\n");
  const statePath = join(dir, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(graph));
  return { dir, statePath };
}

/** Run `body` while Git cannot say that the repository at `root` holds anything: its `.git` is a file Git refuses to parse. */
export async function whileProjectUnknown<T>(root: string, body: () => T | Promise<T>): Promise<T> {
  const gitDirectory = join(root, ".git");
  const held = join(root, ".git-held");
  renameSync(gitDirectory, held);
  writeFileSync(gitDirectory, "no gitfile\n");
  try {
    return await body();
  } finally {
    rmSync(gitDirectory);
    renameSync(held, gitDirectory);
  }
}

/** How a refusal names its cause when the project of the graph at `statePath` is made unknown as above. */
export const unknownProjectOf = (statePath: string): string => `the project of the TaskGraph ${statePath} cannot be determined: git rev-parse failed`;
