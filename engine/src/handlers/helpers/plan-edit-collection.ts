/**
 * The question a plan edit owes the affected runner (ADR-0175), shared by
 * `rescope-task` and `add-task`: does the runner collect each test file the
 * edit adds? Asked of the previewed edit, outside the lock, because it runs
 * the runner. Under the lock the pure `judgePlanEditCollection` judges the
 * edit that is written, and refuses one that outgrew what was asked.
 */

import { observeTaskGraphProjectBoundary } from "../../config";
import { NOTHING_ASKED, planEditCollectionQuestion, type CollectionObservation } from "../../core/test-collection";
import { probeCollection, type ProbeCollection } from "../../orchestration/test-collection-probe";
import type { TaskGraph } from "../../types";

/** What the runner answers about the edit from `before` to its preview `after`, null when the preview was refused or writes nothing. */
export async function observePlanEditCollection(
  statePath: string,
  before: TaskGraph,
  after: TaskGraph | null,
  probe: ProbeCollection = probeCollection,
): Promise<CollectionObservation> {
  const question = after === null ? null : planEditCollectionQuestion(before, after);
  if (question === null) return NOTHING_ASKED;
  return probe(observeTaskGraphProjectBoundary(statePath).root, question.collecting, question.tests.map(({ file }) => file));
}
