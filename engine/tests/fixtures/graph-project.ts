/**
 * Test fixture: a process that runs elsewhere than the project of its TaskGraph
 * (loom#484). A graph records its plan relative to its project, so a helper that
 * reads it in the process's directory reads another plan, or none.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalTempDir } from "./canonical-temp-dir";

/** A directory whose file at `plan` is a plan every binding check refuses: its LC-1 names no machine file. */
export function directoryWithRefusedPlan(plan: string): string {
  const dir = canonicalTempDir("loom-other-checkout-");
  mkdirSync(dirname(join(dir, plan)), { recursive: true });
  writeFileSync(join(dir, plan), "# Another plan\n\n## Lifecycles\n\n### LC-1: Order\n\nNo machine file.\n");
  return dir;
}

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
