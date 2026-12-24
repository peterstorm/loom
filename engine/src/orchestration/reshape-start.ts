/**
 * The repository read behind a Task's start with Type Reshapes (loom#375,
 * ADR-0168): it reads what `reshapeStartReadScope` names below the
 * repository's root and hands it to the pure `reshapeStartRefusals`.
 *
 * Shared by both harnesses, through the one registration of an implementation
 * batch. A repository that cannot be read refuses the start: which files the
 * change breaks is then unknown.
 */

import { reshapeStartReadScope, reshapeStartRefusals } from "../core/reshape-start";
import type { TaskGraph } from "../types";
import { readRemovalSources } from "../utils/removal-scan";

/** Why the Tasks `taskIds` may not start in the repository at `root`, or null when they may. */
export function reshapeStartRefusal(root: string, graph: TaskGraph, taskIds: readonly string[]): string | null {
  const read = readRemovalSources(root, reshapeStartReadScope(graph, taskIds));
  if (!read.ok) return `the repository cannot be read for the types ${taskIds.join(", ")} reshape: ${read.error}`;
  return reshapeStartRefusals(graph, taskIds, read.value)?.join(" ") ?? null;
}
