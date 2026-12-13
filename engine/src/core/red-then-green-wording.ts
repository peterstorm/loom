/**
 * The words of I6 (FR-007, FR-007a, ADR-0124): what red is, and the refusal
 * and notice texts an implementation Agent reads in flight. One spelling for
 * the implementation brief and the in-flight feedback, so the step the brief
 * describes and the step a refusal asks for cannot drift apart.
 *
 * Pure presentation over the decisions in `red-then-green-feedback.ts`: it
 * decides nothing.
 */

import { match } from "ts-pattern";
import { redThenGreenFailureKind } from "./red-then-green";
import type {
  ImplementationWriteRefusal,
  RedThenGreenFeedbackContext,
  RedThenGreenNotice,
  RedThenGreenTrustedRun,
} from "./red-then-green-feedback";

/** What red is for every Task (FR-007). */
export const TESTCASE_RED = "at least one testcase in one of your test files fails.";

/**
 * The FR-007a sentence for a Task that creates implementation files, appended
 * to each statement of the red step; empty for a Task that creates none, which
 * keeps strict FR-007.
 */
export function createdFilesRed(created: readonly string[]): string {
  if (created.length === 0) return "";
  const them = created.length === 1 ? "it" : "them";
  return ` Your Task creates ${created.map((file) => `\`${file}\``).join(", ")}: before you write ${them}, ` +
    `your tests failing to load ${them} (a collection or import error in one of your test files) IS red.`;
}

const HEADING = "Loom I6 (red-then-green, ADR-0124)";

export const quoted = (file: string): string => `\`${file}\``;
export const listed = (files: readonly string[]): string => (files.length === 0 ? "none" : files.map(quoted).join(", "));

/** How to make one trusted run, in the form the graph counts: the one spelling I6's and the green baseline's (ADR-0151) feedback share. */
export const runInstruction = (run: RedThenGreenTrustedRun): string =>
  match(run)
    .with({ policy: { kind: "engine-run" } }, ({ command }) => `run them as this one Bash call, with nothing around it:\n\`${command}\``)
    .with({ policy: { kind: "agent-command" } }, () =>
      "run them as one bare report-writing command, in the forms the final verification table at the top of your brief lists, " +
      "with nothing chained, piped or redirected around it.")
    .exhaustive();

/** Why the epoch's earlier runs did not count. */
export const uncountedRuns = (run: RedThenGreenTrustedRun): string =>
  match(run)
    .with({ policy: { kind: "engine-run" } }, () => "Your earlier test runs did not count: this TaskGraph counts only the engine test run above.")
    .with({ policy: { kind: "agent-command" } }, () =>
      "Your earlier test runs did not count: a run counts only with an exit code and a parsed structured report of your test files.")
    .exhaustive();

/** The refusal text the Agent reads in place of its write. */
export function renderImplementationWriteRefusal(refusal: ImplementationWriteRefusal, context: RedThenGreenFeedbackContext): string {
  const { classification, trustedRun } = context;
  const created = classification.createdImplementationFiles;
  return [
    `BLOCKED by ${HEADING}: this write to ${quoted(refusal.implementationWrite)} would be your attempt's first write to an ` +
      "implementation file, and the attempt has recorded no trusted red run yet. After it no later run can come first, so " +
      `settlement would refuse the attempt with \`${refusal.stopVerdict}\`.`,
    `Next step: make a test in your test files (${listed(classification.testFiles)}) fail against the current code, then ` +
      runInstruction(trustedRun),
    `Red is a trusted run in which ${TESTCASE_RED}${createdFilesRed(created)} Once that run is recorded, this write is admitted.`,
    ...(refusal.untrustedRunSeen ? [uncountedRuns(trustedRun)] : []),
    ...(created.length === 0
      ? ["If no test of yours can fail before this write except by failing to compile or load, red cannot be shown for this " +
        "Task: say so in your final report instead of writing around this guard."]
      : []),
  ].join("\n");
}

/** The notice text appended to the call's result. */
export function renderRedThenGreenNotice(notice: RedThenGreenNotice, context: RedThenGreenFeedbackContext): string {
  const { classification, trustedRun } = context;
  return match(notice)
    .with({ kind: "green-without-implementation-write" }, ({ red, green, stopVerdict }) => [
      `${HEADING}: this green run (ledger fact #${green.index}) came after your red (#${red.index}), but your attempt has ` +
        `recorded no write to an implementation file. If you stop now, settlement refuses the attempt with \`${stopVerdict}\`.`,
      `Next step: write the implementation to your implementation files (${listed(classification.implementationFiles)}) with a ` +
        "file tool or a shell write the ledger records (a file an interpreter or a generator writes is not recorded), then " +
        runInstruction(trustedRun),
      "A test that passes with no implementation change does not test the new behaviour: if that is why it is green, make it fail first.",
    ].join("\n"))
    .with({ kind: "order-broken" }, ({ implementationWrite, stopVerdict }) => [
      `${HEADING}: ${quoted(implementationWrite)} was your attempt's first write to an implementation file, and no trusted red ` +
        `run preceded it. This attempt can no longer show red-then-green: settlement will refuse it with \`${stopVerdict}\` ` +
        `(\`${redThenGreenFailureKind({ kind: "red-after-first-implementation-write" })}\` once a red follows), and no later run repairs that.`,
      "Next step: stop and report it instead of implementing further. A next attempt is judged on its own ledger epoch, where its red " +
        "must come before its first implementation write.",
    ].join("\n"))
    .exhaustive();
}
