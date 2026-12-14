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
 * Both name one transition (`orderBreakingWrite`) over the epoch read only
 * through `readGreenBaseline`, the fold the stop verdict
 * (`judgeGreenBaseline`) is derived from, and the kind that verdict gives a
 * broken order: the feedback and the verdict cannot disagree. Pure, and free
 * of presentation: the words the Agent reads are `green-baseline-wording.ts`'s.
 */

import {
  readGreenBaseline,
  type GreenBaselineFailureKind,
  type GreenBaselineProgress,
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
 * The one kind the stop verdict gives a broken order (`greenBaselineVerdict`
 * on `order-broken`): a missing green, whichever runs were seen.
 */
export type GreenMissingKind = Extract<GreenBaselineFailureKind, "proof:green-baseline-unproven:green-missing">;

const GREEN_MISSING: GreenMissingKind = "proof:green-baseline-unproven:green-missing";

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
      stopVerdict: GreenMissingKind;
      untrustedRunSeen: boolean;
    }>;

export type RefactorWriteRefusal = Extract<RefactorWriteDecision, { kind: "refuse" }>;

/** After a call: the write it recorded broke the order, with the failure kind stop would mint now. */
export type GreenBaselineNotice = Readonly<{ kind: "order-broken"; implementationWrite: string; stopVerdict: GreenMissingKind }>;

const ADMIT: RefactorWriteDecision = Object.freeze({ kind: "admit" });

const progressAt = (events: readonly Evidence[], context: GreenBaselineFeedbackContext): GreenBaselineProgress =>
  readGreenBaseline(events, context.files, context.repositoryRoot, context.trustedRun.policy);

/** The write that moved the epoch into `order-broken` between two of its progresses, or null: the one event both feedbacks name. */
function orderBreakingWrite(was: GreenBaselineProgress, now: GreenBaselineProgress): string | null {
  return now.kind === "order-broken" && was.kind !== "order-broken" ? now.implementationWrite : null;
}

/**
 * Refuse exactly the call whose FileWrite facts move the epoch from
 * `green-owed` to `order-broken`. `pendingWrites` are the facts the minting
 * rule would append if the call succeeds (`pendingWriteFacts`, their only
 * producer). Only `green-owed` can break: every other stage holds its green
 * or is already decided, so no other epoch is read twice.
 */
export function decideRefactorWrite(
  events: readonly Evidence[],
  pendingWrites: PendingWrites,
  context: GreenBaselineFeedbackContext,
): RefactorWriteDecision {
  const before = progressAt(events, context);
  if (before.kind !== "green-owed") return ADMIT;
  const write = orderBreakingWrite(before, progressAt([...events, ...pendingWrites], context));
  return write === null
    ? ADMIT
    : Object.freeze({ kind: "refuse", implementationWrite: write, stopVerdict: GREEN_MISSING, untrustedRunSeen: before.untrustedRunSeen });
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
  const write = orderBreakingWrite(progressAt(before, context), progressAt([...before, ...minted], context));
  return write === null ? null : Object.freeze({ kind: "order-broken", implementationWrite: write, stopVerdict: GREEN_MISSING });
}
