/**
 * The Fix Round rules a v2 standalone disposition keeps (loom#412, ADR-0158).
 *
 * A v2 record names the Fix Round it closes and carries the engine's
 * convergence report over the branch's rounds. When that report defaults the
 * round's advisories to `deferred`, an accepted advisory must quote the
 * operator's explicit instruction. Accepting everything stops being silent:
 * each acceptance becomes a claim anyone can check against the operator.
 *
 * The rules a record keeps on its own are part of its schema
 * (`standalone-lineage-contract.ts`), so every reader gets only records that
 * keep them. The correction rule needs the corrected revision too, which the
 * reader supplies.
 *
 * Pure: the shell computes the convergence and reads the corrected revision.
 * Each rule states only the fields it reads, so the contract depends on this
 * module and never the reverse.
 */
import type { ConvergenceReport } from "./fix-round-convergence";
import { canonicalStructuralEquals, failure, success, type DomainResult } from "./orchestration-contract/identity";

export type FixRoundDispositionError = Readonly<{ message: string }>;

const refuse = (message: string): DomainResult<never, FixRoundDispositionError> => failure(Object.freeze({ message }));

/** How many uninstructed acceptances a refusal names before it only counts them. */
const NAMED_ORIGINS = 3;

/** A round's review source, as far as the rules read it; equality still compares the whole reference. */
type RoundSource = Readonly<{ locator: string; runId: string }>;

/** A recorded convergence: the branch's rounds, oldest first, and the report over them. */
type RecordedConvergence = Readonly<{ rounds: readonly RoundSource[]; report: ConvergenceReport }>;

/** Each round once, and a report over exactly the recorded rounds, in order. */
export function checkRecordedConvergence<C extends RecordedConvergence>(convergence: C): DomainResult<C, FixRoundDispositionError> {
  const { rounds, report } = convergence;
  if (new Set(rounds.map(round => round.locator)).size !== rounds.length) return refuse("A Fix Round appears twice in the disposition's convergence.");
  if (report.rounds.length !== rounds.length || report.rounds.some((round, index) => round.runId !== rounds[index]?.runId)) {
    return refuse("The convergence report must cover exactly the rounds the disposition records, in order.");
  }
  return success(convergence);
}

/** The fields of a v2 record its own Fix Round rules read. */
type FixRoundRecord = Readonly<{
  source: RoundSource;
  round: Readonly<{ kind: "first" | "later" }>;
  convergence: RecordedConvergence;
  entries: readonly Readonly<{ origin: string; decision: "accepted" | "deferred" | "dismissed"; instruction: string | null }>[];
}>;

/**
 * The rules a v2 record keeps on its own: its convergence ends with the round
 * it closes, a first round covers only itself and a later one earlier rounds
 * too, and under a deferred default every acceptance quotes the operator.
 */
export function checkFixRoundRecord<R extends FixRoundRecord>(record: R): DomainResult<R, FixRoundDispositionError> {
  const { rounds, report } = record.convergence;
  if (!canonicalStructuralEquals(rounds.at(-1), record.source)) {
    return refuse("A disposition's convergence must end with the round it closes: its last round is not this disposition's source.");
  }
  if ((record.round.kind === "first") !== (rounds.length === 1)) {
    return refuse(record.round.kind === "first"
      ? "A first Fix Round's convergence covers only that round."
      : "A later Fix Round's convergence covers the rounds before it as well.");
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

/** The revision a correction corrects: a v1 one recorded no Fix Round, a v2 one its round and convergence. */
type CorrectedRevision = Readonly<{ schemaVersion: 1 }> | Readonly<{ schemaVersion: 2; round: unknown; convergence: unknown }>;

/** A correction of a v2 revision keeps its Fix Round and its convergence; a v1 revision recorded neither. */
export function checkFixRoundCorrection<R extends Readonly<{ round: unknown; convergence: unknown }>>(record: R, corrected: CorrectedRevision | null,
): DomainResult<R, FixRoundDispositionError> {
  if (corrected?.schemaVersion === 2 && !(canonicalStructuralEquals(corrected.round, record.round) &&
      canonicalStructuralEquals(corrected.convergence, record.convergence))) {
    return refuse("A correction keeps the Fix Round and the convergence of the revision it corrects.");
  }
  return success(record);
}
