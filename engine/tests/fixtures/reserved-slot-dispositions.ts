/**
 * Reserved-slot reconciliation as settlement (`pi/subagent-stop.ts`) composes
 * it: the raw `details.results` parsed, each reserved slot answered by
 * position, every slot disposed under the batch's dispatch refusal (if any),
 * and the `missing` slots classified by category.
 */

import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { judgeChildDispatch, openBatchDispatch, type BatchDispatchRefusal } from "../../src/core/checkout-move";
import { disposeBatchSlots } from "../../src/core/slot-disposition";
import {
  classifyMissingReservedResults,
  reservedSlotsAnswered,
  type MissingReservedResults,
  type ReservedResultItem,
} from "../../../pi/reserved-results";
import { parsePiSubagentResults } from "../../../pi/subagent-result-batch";

const ADMITTED = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const MOVED = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const ADOPT = "bun /loom/engine/src/cli.ts helper orchestration adopt-engine-revision --reason \"<why this engine>\"";

/** The refusal a batch's dispatch guard builds when the checkout moved before
 *  the children at `indexes` (parallel slots, in that order) started. */
export function checkoutMoveRefusalOf(indexes: readonly number[]): BatchDispatchRefusal {
  const [first, ...rest] = indexes;
  if (first === undefined) throw new Error("a refusal refuses at least one slot");
  const opened = judgeChildDispatch(
    openBatchDispatch(ADMITTED),
    { kind: "parallel", index: first },
    () => ({ kind: "observed", revision: MOVED }),
  );
  if (opened.kind !== "refused") throw new Error("a moved checkout refuses");
  return rest.reduce((refusal, index) => {
    const next = judgeChildDispatch(refusal, { kind: "parallel", index }, () => ({ kind: "observed", revision: MOVED }));
    if (next.kind !== "refused") throw new Error("a refused batch stays refused");
    return next.refusal;
  }, opened.refusal);
}

/** The reserved slots of `items` that `rawResults` leaves missing, by category. */
export function missingReservedResultsOf<T extends ReservedResultItem>(
  items: readonly T[],
  rawResults: readonly unknown[],
  orchestrationRunBound: boolean,
  refusal: BatchDispatchRefusal | null = null,
): MissingReservedResults<T> {
  const answered = reservedSlotsAnswered(items, parsePiSubagentResults(rawResults));
  return classifyMissingReservedResults(items, disposeBatchSlots(answered, refusal, ADOPT).slots, orchestrationRunBound);
}
