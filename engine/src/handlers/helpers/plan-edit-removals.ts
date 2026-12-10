/**
 * The repository read a plan edit owes for its Removals (loom#365, ADR-0143),
 * shared by `rescope-task`, `add-task` and `withdraw-task`.
 *
 * Each command previews its edit on the graph it loaded, outside the lock,
 * and reads what that edit owes (`planEditReadScope`): nothing for an edit
 * that cannot leave a reference out of scope, every repository text file
 * otherwise. Under the lock it decides again and hands the locked graph, the
 * graph it would write and this read to the pure `planEditRemovalRefusal`,
 * which also refuses a read the locked edit outgrew.
 *
 * A repository that cannot be read is the engine's failure: the command fails
 * without changing state, naming the file.
 */

import { observeTaskGraphProjectBoundary } from "../../config";
import { planEditReadScope } from "../../core/plan-edit-removals";
import { readsNothing, removalReadScope } from "../../core/removals";
import type { TaskGraph } from "../../types";
import { nothingRead, readRemovalSources, type RemovalRead } from "../../utils/removal-scan";

/**
 * What the edit from `before` to its preview `after` owes, read below the
 * TaskGraph's project root; no read when `after` is null (the preview was
 * refused, so the locked decision will be too) or the edit owes none.
 */
export function observePlanEditRemovals(statePath: string, before: TaskGraph, after: TaskGraph | null): RemovalRead {
  const scope = after === null ? removalReadScope([]) : planEditReadScope(before, after);
  if (readsNothing(scope)) return nothingRead(scope);
  const read = readRemovalSources(observeTaskGraphProjectBoundary(statePath).root, scope);
  return read.ok ? read : { ok: false, error: `the repository cannot be read for the TaskGraph's Declared Deletions: ${read.error}` };
}
