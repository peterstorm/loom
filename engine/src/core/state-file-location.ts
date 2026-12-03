/**
 * Where the State File that governs an invocation lives: one rule for the
 * engine (`config.ts` `locateDeclaredTaskGraph`) and for the engine launcher
 * (`engine-launch.ts`), which must pick the same graph before any other
 * engine module loads (ADR-0115).
 *
 * The candidates are the one `LOOM_STATE_PATH` names, else the harness's
 * State File paths in order of preference. Each is tried under the working
 * directory, then at the root of the repository holding it; the first one
 * present governs. Directories between the two are never searched.
 *
 * Pure: presence and the repository root are probes the caller supplies, so
 * each shell keeps its own I/O. The engine asks Git for the root; the
 * launcher, which spawns nothing, walks up to the nearest `.git`. Both treat
 * a candidate whose presence cannot be observed as present (fail closed), so
 * neither skips an unreadable graph for another one. A root that cannot be
 * observed is the probe's typed failure, returned as the location's failure:
 * no repository-root graph is ever mistaken for no graph, and nothing throws.
 */

import { join, resolve } from "node:path";
import { success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { canonicalTaskGraphPath } from "./engine-owned-paths";

/** The State File override, honoured by every harness. */
export const STATE_PATH_VARIABLE = "LOOM_STATE_PATH";

const PI_TASK_GRAPH_PATH = canonicalTaskGraphPath(".pi");
const CLAUDE_TASK_GRAPH_PATH = canonicalTaskGraphPath(".claude");

/**
 * The State File candidates, in order: an explicit override alone; else, on
 * Pi, its native path, then the Claude-compatible one sessions created before
 * the Pi state split still use; else the Claude Code path. The first is where
 * a graph is created when none exists.
 */
export function stateFileCandidates(
  env: Readonly<Record<string, string | undefined>>,
  harness: "claude" | "pi",
): NonEmpty<string> {
  const override = env[STATE_PATH_VARIABLE];
  if (override !== undefined && override !== "") return [override];
  return harness === "pi" ? [PI_TASK_GRAPH_PATH, CLAUDE_TASK_GRAPH_PATH] : [CLAUDE_TASK_GRAPH_PATH];
}

/** What locating a State File reads: whether a path may exist, and the repository a directory sits in. */
export type StateFileProbes<E> = Readonly<{
  /** Whether `path` is there. An unobservable path answers true (fail closed). */
  isPresent: (path: string) => boolean;
  /** The root of the repository holding `directory`, null outside one, or the
   *  failure to observe it. Asked only when no candidate is under it. */
  repositoryRootOf: (directory: string) => DomainResult<string | null, E>;
}>;

/** The absolute path of the State File that governs `cwd`, null when none is
 *  present, or the root probe's failure when the repository-root candidates
 *  cannot be reached. */
export function locateStateFile<E>(
  cwd: string,
  candidates: NonEmpty<string>,
  probes: StateFileProbes<E>,
): DomainResult<string | null, E> {
  const here = candidates.map((candidate) => resolve(cwd, candidate)).find(probes.isPresent);
  if (here !== undefined) return success(here);
  const root = probes.repositoryRootOf(cwd);
  if (!root.ok || root.value === null) return root;
  const atRoot = root.value;
  return success(candidates.map((candidate) => join(atRoot, candidate)).find(probes.isPresent) ?? null);
}
