/**
 * Where the State File that governs an invocation lives: one rule for the
 * engine (`config.ts` `findTaskGraphPathFrom`) and for the engine launcher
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
 * neither skips an unreadable graph for another one.
 */

import { join, resolve } from "node:path";
import type { NonEmpty } from "./orchestration-contract/identity";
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
export type StateFileProbes = Readonly<{
  /** Whether `path` is there. An unobservable path answers true (fail closed). */
  isPresent: (path: string) => boolean;
  /** The root of the repository holding `directory`, or null outside one. Asked only when no candidate is under it. */
  repositoryRootOf: (directory: string) => string | null;
}>;

/** The absolute path of the State File that governs `cwd`, or null when none is present. */
export function locateStateFile(
  cwd: string,
  candidates: NonEmpty<string>,
  probes: StateFileProbes,
): string | null {
  const here = candidates.map((candidate) => resolve(cwd, candidate)).find(probes.isPresent);
  if (here !== undefined) return here;
  const root = probes.repositoryRootOf(cwd);
  if (root === null) return null;
  return candidates.map((candidate) => join(root, candidate)).find(probes.isPresent) ?? null;
}
