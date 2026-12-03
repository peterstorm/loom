/**
 * In-flight I6 feedback (loom#298, ADR-0124): what an implementation Agent is
 * told while it works, at the moment its red-then-green order breaks, rather
 * than at stop.
 *
 * - Before a call, `decideImplementationWrite` refuses the write that would
 *   be the epoch's first implementation write while no qualifying red is
 *   recorded: after it, every continuation of the epoch fails I6.
 * - After a call, `redThenGreenNoticeAfter` names a green recorded after the
 *   red with no implementation write, and the write that broke the order
 *   where the refusal could not run.
 *
 * Both read the epoch only through `readRedThenGreen`, the fold the stop
 * verdict (`judgeRedThenGreen`) is derived from, and each names the failure
 * kind that verdict gives at that event: the feedback and the verdict cannot
 * disagree. Pure: the harness shells hand in the epoch's facts, the call's
 * pending or minted facts, and the Task's context.
 */

import { match, P } from "ts-pattern";
import { readRedThenGreen, redThenGreenFailureKind, redThenGreenVerdict } from "./red-then-green";
import type {
  RedThenGreenFailureKind,
  RedThenGreenReading,
  RunRef,
  TestFileClassification,
} from "./red-then-green-types";
import type { TestEvidencePolicy } from "./test-evidence-policy";
import type { Evidence } from "../machine/types";

// --- Inputs ---

/**
 * The trusted run a Task's TaskGraph counts: the engine test run over the
 * Task's test files, spelled exactly (`engine-run`), or the Agent's own bare
 * report-writing command in a graph that admits it (`agent-command`).
 */
export type RedThenGreenRunInstruction =
  | Readonly<{ kind: "engine-run"; command: string }>
  | Readonly<{ kind: "agent-command" }>;

/** One I6-owing Task's frozen facts, as settlement would judge its attempt. */
export type RedThenGreenFeedbackContext = Readonly<{
  classification: TestFileClassification;
  repositoryRoot: string;
  policy: TestEvidencePolicy;
  run: RedThenGreenRunInstruction;
}>;

// --- Decisions ---

/**
 * Before a call: admit it, or refuse the implementation write that would
 * break the order, naming the failure kind stop would then mint and whether
 * the epoch already holds a run that did not count.
 */
export type ImplementationWriteDecision =
  | Readonly<{ kind: "admit" }>
  | Readonly<{
      kind: "refuse";
      implementationWrite: string;
      stopVerdict: RedThenGreenFailureKind;
      untrustedRunSeen: boolean;
    }>;

export type ImplementationWriteRefusal = Extract<ImplementationWriteDecision, { kind: "refuse" }>;

/** After a call: what its facts did to the order, with the failure kind stop would mint now. */
export type RedThenGreenNotice =
  | Readonly<{ kind: "green-without-implementation-write"; red: RunRef; green: RunRef; stopVerdict: RedThenGreenFailureKind }>
  | Readonly<{ kind: "order-broken"; implementationWrite: string; stopVerdict: RedThenGreenFailureKind }>;

const ADMIT: ImplementationWriteDecision = Object.freeze({ kind: "admit" });

const reading = (events: readonly Evidence[], context: RedThenGreenFeedbackContext): RedThenGreenReading =>
  readRedThenGreen(events, context.classification, context.repositoryRoot, context.policy);

/** The failure kind the stop verdict gives a reading, or null when it shows I6. An attempt's live evidence is never Pi-structured. */
function stopVerdictOf(read: RedThenGreenReading): RedThenGreenFailureKind | null {
  const verdict = redThenGreenVerdict(read, false);
  return verdict.kind === "unproven" ? redThenGreenFailureKind(verdict.gap) : null;
}

/**
 * Refuse exactly the call whose FileWrite facts move the epoch from
 * `red-owed` to `order-broken`. `pendingWrites` are the facts the minting
 * rule would append if the call succeeds (`pendingWriteFacts`).
 */
export function decideImplementationWrite(
  events: readonly Evidence[],
  pendingWrites: readonly Evidence[],
  context: RedThenGreenFeedbackContext,
): ImplementationWriteDecision {
  const before = reading(events, context);
  if (before.progress.kind !== "red-owed") return ADMIT;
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
 * owe the Agent, or null. A green before any red is a baseline run and is not
 * noticed: the refusal covers the write that would follow it.
 */
export function redThenGreenNoticeAfter(
  before: readonly Evidence[],
  minted: readonly Evidence[],
  context: RedThenGreenFeedbackContext,
): RedThenGreenNotice | null {
  if (minted.length === 0) return null;
  const was = reading(before, context).progress;
  const now = reading([...before, ...minted], context);
  const stopVerdict = stopVerdictOf(now);
  if (stopVerdict === null) return null;
  return match(now.progress)
    .returnType<RedThenGreenNotice | null>()
    .with({ kind: "implementation-open", green: P.nonNullable }, ({ red, green }) =>
      green.index >= before.length ? Object.freeze({ kind: "green-without-implementation-write", red, green, stopVerdict }) : null)
    .with({ kind: "order-broken" }, ({ implementationWrite }) =>
      was.kind === "order-broken" ? null : Object.freeze({ kind: "order-broken", implementationWrite, stopVerdict }))
    .otherwise(() => null);
}

// --- Text ---

/** What red is for every Task (FR-007): one spelling for the brief and the feedback. */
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

const quoted = (file: string): string => `\`${file}\``;
const listed = (files: readonly string[]): string => (files.length === 0 ? "none" : files.map(quoted).join(", "));

/** How to make one trusted run, in the form the graph counts. */
const runInstruction = (run: RedThenGreenRunInstruction): string =>
  match(run)
    .with({ kind: "engine-run" }, ({ command }) => `run them as this one Bash call, with nothing around it:\n\`${command}\``)
    .with({ kind: "agent-command" }, () =>
      "run them as one bare report-writing command, in the forms the final verification table at the top of your brief lists, " +
      "with nothing chained, piped or redirected around it.")
    .exhaustive();

/** Why the epoch's earlier runs did not count. */
const uncountedRuns = (run: RedThenGreenRunInstruction): string =>
  match(run)
    .with({ kind: "engine-run" }, () => "Your earlier test runs did not count: this TaskGraph counts only the engine test run above.")
    .with({ kind: "agent-command" }, () =>
      "Your earlier test runs did not count: a run counts only with an exit code and a parsed structured report of your test files.")
    .exhaustive();

/** The refusal text the Agent reads in place of its write. */
export function renderImplementationWriteRefusal(refusal: ImplementationWriteRefusal, context: RedThenGreenFeedbackContext): string {
  const { classification, run } = context;
  const created = classification.createdImplementationFiles;
  return [
    `BLOCKED by ${HEADING}: this write to ${quoted(refusal.implementationWrite)} would be your attempt's first write to an ` +
      "implementation file, and the attempt has recorded no trusted red run yet. After it no later run can come first, so " +
      `settlement would refuse the attempt with \`${refusal.stopVerdict}\`.`,
    `Next step: make a test in your test files (${listed(classification.testFiles)}) fail against the current code, then ` +
      runInstruction(run),
    `Red is a trusted run in which ${TESTCASE_RED}${createdFilesRed(created)} Once that run is recorded, this write is admitted.`,
    ...(refusal.untrustedRunSeen ? [uncountedRuns(run)] : []),
    ...(created.length === 0
      ? ["If no test of yours can fail before this write except by failing to compile or load, red cannot be shown for this " +
        "Task: say so in your final report instead of writing around this guard."]
      : []),
  ].join("\n");
}

/** The notice text appended to the call's result. */
export function renderRedThenGreenNotice(notice: RedThenGreenNotice, context: RedThenGreenFeedbackContext): string {
  const { classification, run } = context;
  return match(notice)
    .with({ kind: "green-without-implementation-write" }, ({ red, green, stopVerdict }) => [
      `${HEADING}: this green run (ledger fact #${green.index}) came after your red (#${red.index}), but your attempt has ` +
        `recorded no write to an implementation file. If you stop now, settlement refuses the attempt with \`${stopVerdict}\`.`,
      `Next step: write the implementation to your implementation files (${listed(classification.implementationFiles)}) with a ` +
        "file tool or a shell write the ledger records (a file an interpreter or a generator writes is not recorded), then " +
        runInstruction(run),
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
