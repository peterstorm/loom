/**
 * In-flight feedback for a refactor reopening's green baseline (ADR-0151,
 * under ADR-0124's contract): what an implementation Agent under a refactor
 * scope is told while it works, at the moment its green-first order would
 * break, rather than at stop.
 *
 * - Before a call, `decideRefactorWrite` refuses the write that would be the
 *   epoch's first write to a scope implementation file while no bound green
 *   is recorded: after it, every continuation of the epoch fails
 *   `green-missing`.
 * - After a call, `greenBaselineNoticeAfter` names the write that broke the
 *   order where the refusal could not run.
 *
 * Both read the epoch only through `readGreenBaseline`, the fold the stop
 * verdict (`judgeGreenBaseline`) is derived from, and name the failure kind
 * that verdict gives at that event: the feedback and the verdict cannot
 * disagree. Pure, and free of presentation: the words the Agent reads are
 * `green-baseline-wording.ts`'s.
 */

import {
  greenBaselineFailureKind,
  greenBaselineVerdict,
  readGreenBaseline,
  type GreenBaselineFailureKind,
  type GreenBaselineReading,
  type RefactorFiles,
} from "./green-baseline";
import type { RedThenGreenTrustedRun } from "./red-then-green-feedback";
import type { Evidence, PendingWrites } from "../machine/types";

/** One refactor-scoped Task's frozen facts, as settlement would judge its attempt: the scope's files, the root and the run its policy counts. */
export type GreenBaselineFeedbackContext = Readonly<{
  files: RefactorFiles;
  repositoryRoot: string;
  trustedRun: RedThenGreenTrustedRun;
}>;

/**
 * Before a call: admit it, or refuse the implementation write that would
 * break the order, naming the failure kind stop would then mint and whether
 * the epoch already holds a run that did not count.
 */
export type RefactorWriteDecision =
  | Readonly<{ kind: "admit" }>
  | Readonly<{
      kind: "refuse";
      implementationWrite: string;
      stopVerdict: GreenBaselineFailureKind;
      untrustedRunSeen: boolean;
    }>;

export type RefactorWriteRefusal = Extract<RefactorWriteDecision, { kind: "refuse" }>;

/** After a call: the write it recorded broke the order, with the failure kind stop would mint now. */
export type GreenBaselineNotice = Readonly<{ kind: "order-broken"; implementationWrite: string; stopVerdict: GreenBaselineFailureKind }>;

const ADMIT: RefactorWriteDecision = Object.freeze({ kind: "admit" });

const reading = (events: readonly Evidence[], context: GreenBaselineFeedbackContext): GreenBaselineReading =>
  readGreenBaseline(events, context.files, context.repositoryRoot, context.trustedRun.policy);

/** The failure kind the stop verdict gives a reading, or null when it shows the baseline. An attempt's live evidence is never Pi-structured. */
function stopVerdictOf(read: GreenBaselineReading): GreenBaselineFailureKind | null {
  const verdict = greenBaselineVerdict(read, false);
  return verdict.kind === "unproven" ? greenBaselineFailureKind(verdict.gap) : null;
}

/**
 * Refuse exactly the call whose FileWrite facts move the epoch from
 * `green-owed` to `order-broken`. `pendingWrites` are the facts the minting
 * rule would append if the call succeeds (`pendingWriteFacts`, their only
 * producer).
 */
export function decideRefactorWrite(
  events: readonly Evidence[],
  pendingWrites: PendingWrites,
  context: GreenBaselineFeedbackContext,
): RefactorWriteDecision {
  const before = reading(events, context);
  if (before.progress.kind !== "green-owed") return ADMIT;
  const after = reading([...events, ...pendingWrites], context);
  const stopVerdict = stopVerdictOf(after);
  if (after.progress.kind !== "order-broken" || stopVerdict === null) return ADMIT;
  return Object.freeze({
    kind: "refuse",
    implementationWrite: after.progress.implementationWrite,
    stopVerdict,
    untrustedRunSeen: before.holdsUntrustedRun,
  });
}

/**
 * The notice one call's appended facts (`minted`, after the epoch's `before`)
 * owe the Agent, or null: only the write that breaks the order. A green, a
 * test-file write and every write after the order is decided owe nothing.
 */
export function greenBaselineNoticeAfter(
  before: readonly Evidence[],
  minted: readonly Evidence[],
  context: GreenBaselineFeedbackContext,
): GreenBaselineNotice | null {
  if (minted.length === 0) return null;
  const was = reading(before, context).progress;
  const now = reading([...before, ...minted], context);
  const stopVerdict = stopVerdictOf(now);
  if (now.progress.kind !== "order-broken" || was.kind === "order-broken" || stopVerdict === null) return null;
  return Object.freeze({ kind: "order-broken", implementationWrite: now.progress.implementationWrite, stopVerdict });
}
