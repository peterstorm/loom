/**
 * The Fix Round rules a v2 standalone disposition keeps (loom#412, ADR-0158).
 *
 * A v2 record names the Fix Round it closes and carries the engine's
 * convergence report over the branch's rounds. When that report defaults the
 * round's advisories to `deferred`, an accepted advisory must quote the
 * operator's explicit instruction. Accepting everything stops being silent:
 * each acceptance becomes a claim anyone can check against the operator.
 *
 * Pure: the shell computes the convergence record and reads the revision a
 * correction corrects; this checks the record against them.
 */
import { canonicalStructuralEquals, failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { StandaloneDispositionRecord, StandaloneDispositionRecordV2 } from "./standalone-lineage-contract";

export type FixRoundDispositionError = Readonly<{ message: string }>;

const refuse = (message: string): DomainResult<never, FixRoundDispositionError> => failure(Object.freeze({ message }));

/** How many uninstructed acceptances a refusal names before it only counts them. */
const NAMED_ORIGINS = 3;

export function checkFixRoundDisposition(record: StandaloneDispositionRecordV2, corrected: StandaloneDispositionRecord | null,
): DomainResult<StandaloneDispositionRecordV2, FixRoundDispositionError> {
  const { rounds, report } = record.convergence;
  if (!canonicalStructuralEquals(rounds.at(-1), record.source)) {
    return refuse("A disposition's convergence must end with the round it closes: its last round is not this disposition's source.");
  }
  if (new Set(rounds.map(round => round.locator)).size !== rounds.length) return refuse("A Fix Round appears twice in the disposition's convergence.");
  if (report.rounds.length !== rounds.length || report.rounds.some((round, index) => round.runId !== rounds[index]?.runId)) {
    return refuse("The convergence report must cover exactly the rounds the disposition records, in order.");
  }
  if ((record.round.kind === "first") !== (rounds.length === 1)) {
    return refuse(record.round.kind === "first"
      ? "A first Fix Round's convergence covers only that round."
      : "A later Fix Round's convergence covers the rounds before it as well.");
  }
  if (corrected?.schemaVersion === 2 && !(canonicalStructuralEquals(corrected.round, record.round) &&
      canonicalStructuralEquals(corrected.convergence, record.convergence))) {
    return refuse("A correction keeps the Fix Round and the convergence of the revision it corrects.");
  }
  if (report.advisoryDefault === "deferred") {
    const uninstructed = record.entries.filter(entry => entry.decision === "accepted" && entry.instruction === null).map(entry => entry.origin);
    if (uninstructed.length > 0) {
      const named = uninstructed.slice(0, NAMED_ORIGINS).join(", ");
      const more = uninstructed.length > NAMED_ORIGINS ? ` and ${uninstructed.length - NAMED_ORIGINS} more` : "";
      return refuse(`This Fix Round defaults its advisories to deferred (${report.summary}). ${uninstructed.length} accepted `
        + `advisor${uninstructed.length === 1 ? "y has" : "ies have"} no operator instruction: ${named}${more}. Defer them, `
        + "or quote the operator's explicit word to accept each one in its entry's instruction.");
    }
  }
  return success(record);
}
