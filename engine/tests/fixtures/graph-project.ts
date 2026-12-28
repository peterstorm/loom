/**
 * Test fixture: a process that runs elsewhere than the project of its TaskGraph
 * (loom#484). A graph's plan, spec, manifest and Task files belong to its
 * project, so a helper that reads one in the process's directory reads another
 * repository's, or none.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERIFICATION_MANIFEST_SOURCE_PATH } from "../../src/core/verification-manifest";
import { parseTaskGraph } from "../../src/state-manager";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "./canonical-temp-dir";
import { committedRepository } from "./git-repository";
import { value } from "./parse-result";

/**
 * Another Git repository, holding a file at each path a graph's project holds
 * one, and every one of them refused by whoever reads it: at `plan` a plan
 * whose LC-1 names no machine file, a `spec.md` that is no specification, a
 * manifest that is not JSON, and a test that pins `src/t1.ts`.
 */
export const repositoryElsewhere = (plan: string): string => committedRepository(canonicalTempDir("loom-other-repository-"), {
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

/** How every refusal of `graphOfUnknownProject`'s graph names its cause. */
export const unknownProjectOf = (statePath: string): string => `the project of the TaskGraph ${statePath} cannot be determined: git rev-parse failed`;
