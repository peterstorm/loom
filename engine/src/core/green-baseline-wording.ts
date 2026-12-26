/**
 * The words of a refactor reopening's green baseline (ADR-0151): what green
 * is, and the refusal and notice texts an implementation Agent under a
 * refactor scope reads in flight. A trusted run is spelled as I6 spells it
 * (`runInstruction`), so the run a refusal asks for is one the policy counts.
 *
 * Pure presentation over the decisions in `green-baseline-feedback.ts`: it
 * decides nothing.
 */

import type { GreenBaselineFeedbackContext, GreenBaselineNotice, RefactorWriteRefusal } from "./green-baseline-feedback";
import { listed, quoted, runInstruction, uncountedRuns } from "./red-then-green-wording";

const HEADING = "Loom refactor reopening (green baseline, ADR-0151)";

/** What green is for the baseline: I6's green rule (`isGreenRun`), in the Agent's words. */
export const TESTCASE_GREEN = "it exits 0, and every one of your test files is collected, runs at least one testcase, and fails none.";

/** The refusal text the Agent reads in place of its write. */
export function renderRefactorWriteRefusal(refusal: RefactorWriteRefusal, context: GreenBaselineFeedbackContext): string {
  const { files, trustedRun } = context;
  return [
    `BLOCKED by ${HEADING}: this write to ${quoted(refusal.implementationWrite)} would be your attempt's first write to an ` +
      "implementation file, and the attempt has recorded no trusted green run of your test files over the code before your " +
      `change. After it no later run can come first, so settlement would refuse the attempt with \`${refusal.stopVerdict}\`.`,
    `Next step: change nothing yet, and run your test files (${listed(files.testFiles)}) against the current code; ` +
      runInstruction(trustedRun),
    `Green is a trusted run in which ${TESTCASE_GREEN} Once that run is recorded, this write is admitted.`,
    ...(refusal.untrustedRunSeen ? [uncountedRuns(trustedRun)] : []),
    "If your tests are red against the current code, the Finding is not a behaviour-preserving change: do not make them pass " +
      "from here. Say so in your final report, so the reopening is widened to a full re-implementation.",
  ].join("\n");
}

/** The notice text appended to the call's result. */
export function renderGreenBaselineNotice(notice: GreenBaselineNotice): string {
  return [
    `${HEADING}: ${quoted(notice.implementationWrite)} was your attempt's first write to an implementation file, and no trusted ` +
      "green run of your test files preceded it. This attempt can no longer show its green baseline: settlement will refuse it " +
      `with \`${notice.stopVerdict}\`, and no later run repairs that.`,
    "Next step: stop and report it instead of changing more. A next attempt is judged on its own ledger epoch, where its green " +
      "must come before its first implementation write.",
  ].join("\n");
}
