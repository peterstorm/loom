/**
 * The affected-test stop check's pure core (I7, AD-10).
 * - `judgeAffectedRun` turns one affected run's parsed JUnit report into a
 *   verdict. Each testcase is classified by the Wave Gate's own
 *   `classifyReportTestcase`, so the stop refuses whatever the gate would. It
 *   also refuses a RED the gate excuses that points at its test
 *   (`unexplained-red`).
 * - `unexplainedExit` is the one rule for which failed exit such a verdict does
 *   not explain. The Task mutation check asks it too.
 * - `judgeFinishedRun` reads that verdict beside how the runner exited, and
 *   `outputEnds` is what a note shows of the output when only that exit failed.
 * - `stopCheckBlockDecision` is the whole block-counter transition rule for
 *   every check in `STOP_CHECK_NAMES`, applying `blockAdmission`, the per-check cap gate.
 * - `renderAffectedBlock` and `renderStopChecksBlock` build the one combined
 *   message a blocked agent reads.
 *
 * The block counter is not a lifecycle. It is a bounded integer, from 0 to the
 * cap, kept per agent and per check, and its only rule is the total function
 * below. The shell reads and writes only the counter files the decision names.
 *
 * Nothing here is completion evidence (INV-3): a verdict and a decision only
 * decide whether the same agent keeps working. Pure and total: no I/O, no
 * clock, no throw.
 */

import { match } from "ts-pattern";
import {
  ACCEPTANCE_BLOCK_HEADING,
  AFFECTED_BLOCK_HEADING,
  AFFECTED_EXCUSED_HEADING,
  AFFECTED_STOP_CHECK_SUBJECT,
  capReachedNote,
  counterUnreadableNote,
  MUTATION_BLOCK_HEADING,
  LINT_BLOCK_HEADING,
  OWNER_BLOCK_HEADING,
  STOP_CHECK_NAMES,
  type AFFECTED_STOP_CHECK_MAX_BLOCKS,
  type TASK_MUTATION_STOP_CHECK_MAX_BLOCKS,
  type LINT_STOP_CHECK_MAX_BLOCKS,
  type TASK_OWNER_STOP_CHECK_MAX_BLOCKS,
  type AffectedRunVerdict,
  type BlockingAffectedFinding,
  type ExcusedAcceptanceTestcase,
  type JudgeAffectedRunFn,
  type StopCheckBlockCount,
  type StopCheckName,
} from "./affected-stop-check-types";
import { ANCHOR_FORM, unanchoredReason } from "./acceptance-contract/anchor-rule";
import { classifyReportTestcase, type AcceptanceExpectation, type ReportTestcaseClass } from "./acceptance-contract/gate";
import { freeze, nonEmpty } from "./acceptance-contract/kernel";
import type { NonEmpty } from "./orchestration-contract";
import { oneLine } from "./json-escaped-bytes";
import type { OutsideTest } from "./outside-tests";
import { failedExit, type RunnerExit } from "./owner-verification/outcome";
import { attributeReportedFile } from "./report-file-attribution";
import { classLevelErrorOf, describeClassLevelError, reportedException, type FailedReportTestcase, type JunitTestcasesResult } from "./structured-test-report";
import { blocksRemainingLine } from "./task-record";

// --- Judging an affected run ---

/** The `stubbed` contracts of a caller that asks no RED why it failed. */
export const NO_RED_ASKED: ReadonlySet<string> = new Set();

type ExpectedRed = Extract<ReportTestcaseClass, { kind: "expected-red" }>;

/** Whether a failure the gate excuses must show why it failed: in its contract's RED Wave, over stubs the engine wrote. */
const isAsked = ({ contract, phase }: ExpectedRed, stubbed: ReadonlySet<string>): boolean => phase === "red" && stubbed.has(contract);

/** Whether an asked RED points at its test and not at missing behaviour: it shows neither an assertion nor a stub's marker. */
const isUnexplainedRed = (judged: ExpectedRed, stubbed: ReadonlySet<string>): boolean => judged.failure.sign === "other" && isAsked(judged, stubbed);

/**
 * Judge one affected run: a fold over the Wave Gate's own per-testcase
 * classifier (`classifyReportTestcase`). An expected-RED failure is excused;
 * an unanchored testcase, an acceptance testcase that did not fail in its
 * contract's RED Wave, one that failed there without showing why
 * (`isUnexplainedRed`) and every other failure block, including a collection
 * error in an acceptance file. Both lists name a testcase by the
 * same file identity. A Surefire class-level error blocks naming its class
 * and exception. A zero-test entry (a class Surefire ran and found no test
 * in) is no test: a report of only those ran zero tests.
 */
export const judgeAffectedRun: JudgeAffectedRunFn = (projection, expectation, stubbed): AffectedRunVerdict => {
  if (!projection.ok) return freeze({ kind: "unobservable", reason: `the affected runner's report could not be read: ${projection.error.message}` });
  if (projection.value.every(({ kind }) => kind === "zero-test")) return freeze({ kind: "passed", observed: "zero-tests" });
  const judged = projection.value.map((testcase) => classifyReportTestcase(expectation, testcase));
  const excused = judged.flatMap((testcase) =>
    testcase.kind === "expected-red" && !isUnexplainedRed(testcase, stubbed)
      ? [freeze({ file: testcase.file, name: testcase.name, causeUnstated: testcase.failure.sign === "unstated" && isAsked(testcase, stubbed) })]
      : []);
  const failing = nonEmpty(judged.flatMap((testcase) => blockingFinding(testcase, stubbed)));
  if (failing !== null) return freeze({ kind: "failing", testcases: failing, excused: freeze(excused) });
  const allExcused = nonEmpty(excused);
  return allExcused === null ? freeze({ kind: "passed", observed: "some-tests" }) : freeze({ kind: "excused", excused: allExcused });
};

/**
 * What failed in a run whose stop would block, or null when nothing did: the
 * Wave Gate also refuses an acceptance testcase that passed or was skipped, for
 * its name or because it must be RED, but that is no failure of this run.
 */
export const failuresIn = ({ testcases }: Extract<AffectedRunVerdict, { kind: "failing" }>): NonEmpty<BlockingAffectedFinding> | null =>
  nonEmpty(testcases.filter(({ kind, outcome }) => kind === "failing" || outcome === "failed"));

/**
 * How the runner exited as failed, when `verdict` leaves that unexplained: the
 * runner may have crashed, or lost a test before reporting it. Null when it
 * exited clean, or when the report names a failure: an excused one is still a
 * failure to the runner, so what else such a run lost goes unseen (ADR-0028).
 * An unobservable report gives its own reason, whatever the exit.
 */
export const unexplainedExit = (verdict: AffectedRunVerdict, exit: RunnerExit): string | null =>
  match(verdict)
    .with({ kind: "passed" }, () => failedExit(exit))
    .with({ kind: "excused" }, { kind: "unobservable" }, () => null)
    .with({ kind: "failing" }, (failing) => failing.excused.length > 0 || failuresIn(failing) !== null ? null : failedExit(exit))
    .exhaustive();

/** The verdict on a run that ended by itself: its report's, or a failed exit that names no failing test to explain it. */
export type FinishedRunVerdict = AffectedRunVerdict | Readonly<{ kind: "failed-exit"; exit: RunnerExit }>;

/**
 * Judge a run by its report and how the runner exited, its code and its signal.
 * A pass is no answer when the exit is unexplained. A verdict that blocks
 * stands: its testcases must be put right whatever the exit.
 */
export function judgeFinishedRun(exit: RunnerExit, projection: JunitTestcasesResult, expectation: AcceptanceExpectation, stubbed: ReadonlySet<string>): FinishedRunVerdict {
  const verdict = judgeAffectedRun(projection, expectation, stubbed);
  return verdict.kind === "failing" || unexplainedExit(verdict, exit) === null
    ? verdict
    : freeze({ kind: "failed-exit", exit: freeze({ exitCode: exit.exitCode, signal: exit.signal }) });
}

/** The longest end of one output stream a note carries. */
export const OUTPUT_END_CHARS = 400;

/**
 * How each stream of a runner's output ends, on one line, for a run whose
 * report explains nothing. A blank stream is left out. Both are shown because
 * nothing records which one the runner wrote to last.
 */
export function outputEnds(output: Readonly<{ stdout: string; stderr: string }>): readonly string[] {
  return (["stdout", "stderr"] as const).flatMap((stream) => {
    const line = oneLine(output[stream]);
    if (line === "") return [];
    return [`${stream} ends: ${line.length <= OUTPUT_END_CHARS ? line : `…${line.slice(-OUTPUT_END_CHARS)}`}`];
  });
}

/** The finding one classified testcase blocks the stop for, if any. */
function blockingFinding(judged: ReportTestcaseClass, stubbed: ReadonlySet<string>): readonly BlockingAffectedFinding[] {
  switch (judged.kind) {
    case "unanchored":
      return [freeze({ kind: "unanchored", file: judged.file, name: judged.name, outcome: judged.outcome, anchors: judged.anchors })];
    case "not-red":
      return [freeze({ kind: "not-red", file: judged.file, name: judged.name, outcome: judged.outcome })];
    case "blocking":
      return [failingFinding(judged.file, judged.failed)];
    case "expected-red":
      return isUnexplainedRed(judged, stubbed)
        ? [freeze({ kind: "unexplained-red", file: judged.file, name: judged.name, outcome: "failed", exception: reportedException(judged.failure) })]
        : [];
    case "clear":
      return [];
    default: {
      const unreachable: never = judged;
      return unreachable;
    }
  }
}

/** One blocking failed entry, named by `file` (the gate's file identity for it). */
function failingFinding(file: string, testcase: FailedReportTestcase): BlockingAffectedFinding {
  switch (testcase.kind) {
    case "test":
      return freeze({ kind: "failing", file, name: testcase.name, exception: reportedException(testcase.failure), outcome: "failed" });
    case "collection-error":
      return freeze({ kind: "failing", file, name: testcase.name, exception: reportedException(testcase.failure), outcome: "collection-error" });
    case "class-level-error":
      return freeze({ kind: "failing", file, exception: classLevelErrorOf(testcase).exception, outcome: "class-level-error" });
    default: {
      const unreachable: never = testcase;
      return unreachable;
    }
  }
}

// --- The block-counter transition rule ---

/** Each check's payload type, keyed by check name. */
export type StopCheckPayloads = { readonly [K in StopCheckName]: unknown };

/** The same payload type for every check. */
export type EveryCheck<T> = { readonly [K in StopCheckName]: T };

/**
 * One slot per stop check, each its payload or null. As the failures of one
 * stop, a null slot is a check with nothing it would block for: a passing,
 * skipped, off or fail-open check. The decision is generic over the payloads
 * so a block can carry the very failure it blocks for.
 */
export type StopCheckSlots<C extends StopCheckPayloads> = { readonly [K in StopCheckName]: C[K] | null };

/**
 * Each check's own block cap, typed by what its cap note states.
 * - `affected`, `mutation`, `owner` and `lint` are the literal types of their
 *   constants. Each note states that constant, so any other cap would make the
 *   note misstate it.
 * - `acceptance` is any count. Its note writes in the cap it is given, so it
 *   is truthful for every value. Its constant, `ACCEPTANCE_STOP_CHECK_MAX_BLOCKS`,
 *   belongs to the acceptance shell, and a pure module does not import a shell.
 */
export type StopCheckBlockCaps = Readonly<{
  acceptance: number;
  affected: typeof AFFECTED_STOP_CHECK_MAX_BLOCKS;
  mutation: typeof TASK_MUTATION_STOP_CHECK_MAX_BLOCKS;
  owner: typeof TASK_OWNER_STOP_CHECK_MAX_BLOCKS;
  lint: typeof LINT_STOP_CHECK_MAX_BLOCKS;
}>;

/** A check that blocks this stop: the failure it blocks for, and the block
 *  count its counter now records. */
export type Blocking<Failure> = Readonly<{ failure: Failure; blocks: number }>;

declare const SOME_CHECKS: unique symbol;

/**
 * Slots with at least one filled. A block and its message are both of this
 * shape, so neither can name no check. Only `someChecks` and `mapSomeChecks`
 * build one, and each fills at least one slot.
 */
export type SomeChecks<C extends StopCheckPayloads> = StopCheckSlots<C> & { readonly [SOME_CHECKS]: true };

/** One entry per check, in check order, each from `at`: the one place a record is built by listing the check names. */
function perCheck<C extends StopCheckPayloads>(at: <K extends StopCheckName>(name: K) => C[K]): { readonly [K in StopCheckName]: C[K] } {
  return freeze({ acceptance: at("acceptance"), affected: at("affected"), mutation: at("mutation"), owner: at("owner"), lint: at("lint") });
}

/**
 * The slots, one per check, each from `at`. It returns the named
 * `StopCheckSlots<C>`, not `perCheck`'s mapped record, so `someChecks` can
 * infer its payloads from the result; through `perCheck` alone the caller
 * would spell the slot type twice.
 */
const slotsOf = <C extends StopCheckPayloads>(at: <K extends StopCheckName>(name: K) => C[K] | null): StopCheckSlots<C> =>
  perCheck<StopCheckSlots<C>>(at);

/** The slots as `SomeChecks`, or null when none is filled. The brand's minting point, reached only with a filled slot. */
export function someChecks<C extends StopCheckPayloads>(slots: StopCheckSlots<C>): SomeChecks<C> | null {
  return STOP_CHECK_NAMES.some((name) => slots[name] !== null) ? (freeze({ ...slots }) as SomeChecks<C>) : null;
}

/**
 * Each filled slot through `f`, in check order. The result fills exactly the
 * slots `checks` fills, so it names at least one check too: a block's message
 * parts are this mapping over the checks the block names.
 */
export function mapSomeChecks<C extends StopCheckPayloads, Part>(
  checks: SomeChecks<C>,
  f: (name: StopCheckName, check: C[StopCheckName]) => Part,
): SomeChecks<EveryCheck<Part>> {
  const parts = slotsOf<EveryCheck<Part>>((name) => {
    const check = checks[name];
    return check === null ? null : f(name, check);
  });
  // The brand's minting point: `checks` fills at least one slot, and `parts` fills the same ones.
  return parts as SomeChecks<EveryCheck<Part>>;
}

/** The checks one block names, each with its failure and the count its counter records. A check absent here keeps its counter unchanged. */
export type BlockingChecks<C extends StopCheckPayloads> = SomeChecks<{ readonly [K in StopCheckName]: Blocking<C[K]> }>;

/**
 * The decision for one stop. A block names exactly the checks that contribute
 * failures, with the count each counter records. A proceeding stop clears
 * every counter, so it names none. `notes` explain every failing check that
 * was not allowed to block.
 */
export type StopCheckBlockDecision<C extends StopCheckPayloads> =
  | Readonly<{ outcome: "block"; blocking: BlockingChecks<C>; notes: readonly string[] }>
  | Readonly<{ outcome: "proceed"; notes: readonly string[] }>;

/**
 * What a stop says of one check: the heading of its part of a block message,
 * and the subject its fail-open notes name it by. The note wording itself is
 * `capReachedNote` and `counterUnreadableNote`, which CT-2's
 * `AFFECTED_NOTE_TEXT` also builds from, so the affected check's notes have
 * one source.
 */
type StopCheckDescriptor = Readonly<{ heading: string; subject: string }>;

/** One descriptor per stop check. */
const STOP_CHECKS: { readonly [K in StopCheckName]: StopCheckDescriptor } = freeze({
  acceptance: freeze({ heading: ACCEPTANCE_BLOCK_HEADING, subject: "the acceptance stop check" }),
  affected: freeze({ heading: AFFECTED_BLOCK_HEADING, subject: AFFECTED_STOP_CHECK_SUBJECT }),
  mutation: freeze({ heading: MUTATION_BLOCK_HEADING, subject: "the Task mutation check" }),
  owner: freeze({ heading: OWNER_BLOCK_HEADING, subject: "the Task owner check" }),
  lint: freeze({ heading: LINT_BLOCK_HEADING, subject: "the lint stop check" }),
});

/** A check's cap note, stating the cap it was given: each typed cap is the one its note may state. */
const capNote = <K extends StopCheckName>(name: K, cap: StopCheckBlockCaps[K]): string =>
  capReachedNote(STOP_CHECKS[name].subject, cap);

const unreadableCounterNote = (name: StopCheckName, reason: string): string =>
  `${counterUnreadableNote(STOP_CHECKS[name].subject)}: ${reason}`;

/** Whether one check may still block this agent, and the count its counter
 *  would then record, or why it fails open. */
export type BlockAdmission =
  | Readonly<{ kind: "may-block"; blocks: number }>
  | Readonly<{ kind: "fails-open"; note: string }>;

/**
 * The per-check gate: under its cap with a readable count, a check may block
 * and would record `count + 1`; at the cap, or with an unreadable count, it
 * fails open. The block decision applies it to each failing check, and the
 * stop shell asks it before running a check at all.
 */
export function blockAdmission<K extends StopCheckName>(name: K, issued: StopCheckBlockCount, cap: StopCheckBlockCaps[K]): BlockAdmission {
  // Without a trustworthy count the cap cannot be enforced, so the check must not block.
  if (issued.kind === "unreadable") return freeze({ kind: "fails-open", note: unreadableCounterNote(name, issued.reason) });
  if (issued.blocks >= cap) return freeze({ kind: "fails-open", note: capNote(name, cap) });
  return freeze({ kind: "may-block", blocks: issued.blocks + 1 });
}

type CheckStep<Failure> = Readonly<{ blocking: Blocking<Failure> | null; note: string | null }>;

const NOT_BLOCKING: CheckStep<never> = freeze({ blocking: null, note: null });

/** One check's part of the decision: a failing check blocks when its gate admits it. */
function checkStep<K extends StopCheckName, Failure>(
  name: K,
  issued: StopCheckBlockCount,
  failure: Failure | null,
  cap: StopCheckBlockCaps[K],
): CheckStep<Failure> {
  if (failure === null) return NOT_BLOCKING;
  const admission = blockAdmission(name, issued, cap);
  return admission.kind === "fails-open"
    ? freeze({ blocking: null, note: admission.note })
    : freeze({ blocking: freeze({ failure, blocks: admission.blocks }), note: null });
}

export function stopCheckBlockDecision<C extends StopCheckPayloads>(
  issued: Readonly<Record<StopCheckName, StopCheckBlockCount>>,
  failures: StopCheckSlots<C>,
  caps: StopCheckBlockCaps,
): StopCheckBlockDecision<C> {
  const step = <K extends StopCheckName>(name: K): CheckStep<C[K]> => checkStep(name, issued[name], failures[name], caps[name]);
  const steps = perCheck<{ readonly [K in StopCheckName]: CheckStep<C[K]> }>(step);
  const notes = freeze(STOP_CHECK_NAMES.flatMap((name) => {
    const { note } = steps[name];
    return note === null ? [] : [note];
  }));
  const blocking = someChecks(slotsOf<{ readonly [K in StopCheckName]: Blocking<C[K]> }>((name) => steps[name].blocking));
  return blocking === null ? freeze({ outcome: "proceed", notes }) : freeze({ outcome: "block", blocking, notes });
}

// --- The block message ---

/** How a failing affected test's reported file maps to a declared repository
 *  path: through `attributeReportedFile` (INV-5), over the files the Task
 *  declared or changed. `outside` are the failing files the Task may not change
 *  (`outsideTests`, ADR-0178), which are marked, and shown by their repository
 *  path where they have one. */
export type AffectedFileAttribution = Readonly<{
  declared: readonly string[];
  repositoryRoot: string | null;
  outside: readonly OutsideTest[];
}>;

/** One expected-RED acceptance failure as a block message or note names it. */
export const renderExcusedAcceptanceTestcase = ({ file, name, causeUnstated }: ExcusedAcceptanceTestcase): string =>
  `'${name}' (${file})${causeUnstated ? " — not checked: the report does not say why it failed" : ""}`;

/**
 * One blocking affected finding as every diagnostic names it, its file shown
 * as `shown`: `'<name>' (<file>) — failed: <exception>`, `… — failed to collect: <exception>`,
 * `… — names none of its file's declared anchors (…)` (`unanchoredReason`),
 * `… — passed, but must fail in this Wave` (or `— was skipped, but …`),
 * `… — failed, but not by an assertion or a stub's marker: <exception>`, or,
 * for a class-level error, which has no name, the one sentence every reader names it
 * by (`describeClassLevelError`): `<class> failed outside any one test (a
 * class-level error): <exception>`.
 */
export function renderBlockingAffectedFinding(finding: BlockingAffectedFinding, shown: string = finding.file): string {
  return match(finding)
    .with({ kind: "unanchored" }, ({ name, anchors }) => `'${name}' (${shown}) — ${unanchoredReason(anchors)}`)
    .with({ kind: "not-red" }, ({ name, outcome }) => `'${name}' (${shown}) — ${outcome === "passed" ? "passed" : "was skipped"}, but must fail in this Wave`)
    .with({ kind: "unexplained-red" }, ({ name, exception }) => `'${name}' (${shown}) — failed, but not by an assertion or a stub's marker: ${exception}`)
    .with({ kind: "failing" }, (failing) => renderFailingFinding(failing, shown))
    .exhaustive();
}

function renderFailingFinding(finding: Extract<BlockingAffectedFinding, { kind: "failing" }>, shown: string): string {
  switch (finding.outcome) {
    case "failed":
      return `'${finding.name}' (${shown}) — failed: ${finding.exception}`;
    case "collection-error":
      return `'${finding.name}' (${shown}) — failed to collect: ${finding.exception}`;
    case "class-level-error":
      return describeClassLevelError({ file: shown, exception: finding.exception });
    default: {
      const unreachable: never = finding;
      return unreachable;
    }
  }
}

/** What an agent does about an unanchored acceptance testcase: rename it, whatever its outcome. */
const UNANCHORED_GUIDANCE =
  `Your Wave Gate refuses an acceptance testcase that names none of its file's declared anchors, whether it passes or fails: ` +
  `rename each one above that says so to hold one of the listed anchors as '${ANCHOR_FORM}', the id immediately followed by a colon. ` +
  "If your Task does not write that acceptance file, leave it alone, say so and stop.";

/** What an agent does about an acceptance testcase that is not RED when it must be. */
const NOT_RED_GUIDANCE =
  "Your Wave Gate refuses to freeze an acceptance file while a testcase in it does not fail: until a later Task implements the contract, every one must fail. " +
  "Move a testcase that checks the test's own helpers, or anything else that already works, to a test file that is no acceptance file of the contract. " +
  "Otherwise make it decide the behaviour that is still missing. " +
  "If your Task does not write that acceptance file, leave it alone, say so and stop.";

/** What an agent does about an acceptance testcase that failed of something other than missing behaviour. */
const UNEXPLAINED_RED_GUIDANCE =
  "Each acceptance testcase above that failed another way stopped before it asserted anything or reached a stub, so implementing the contract may never turn it green, and its file is about to be frozen. " +
  "Put the test right: a null helper, a generator that cannot produce a value, a time limit. " +
  "If missing behaviour really does fail this way, or your Task does not write that acceptance file, say so and stop.";

/** What an agent does about a failing test file that no unfinished Task of its Wave may change (ADR-0178). */
const OUTSIDE_GUIDANCE =
  "You may not change a file marked 'outside your file list'. If your change is wrong, fix it. " +
  "If the test lists what is allowed and must admit your change, send a `scope-need` report naming the file, and stop.";

/** What an agent does about a failing test file that an unfinished Task of its Wave lists. */
const SIBLING_GUIDANCE =
  "A file an unfinished Task may change can fail because of that Task. If your change is wrong, fix it. " +
  "If the file must follow your change, a `scope-need` report naming it goes to that Task; otherwise say so. Then stop.";

/** What an agent does before it reports a file whose repository path the report does not settle. */
const UNPLACED_GUIDANCE =
  "A file that 'could not be placed' is shown as the test report names it. Find its path in the repository before you name it in a `scope-need` report.";

/**
 * The findings whose file may be marked as outside the Task's list: the tests
 * that failed. The others are about acceptance files, and their own guidance
 * says what to do when the Task does not write them, so none of their lines is
 * marked, not even beside a failing test of the same file.
 */
export const markableFindings = (testcases: readonly BlockingAffectedFinding[]): readonly BlockingAffectedFinding[] =>
  testcases.filter(({ kind }) => kind === "failing");

/** The file of a finding as its line shows it. A mark is chosen first: a placed file has its repository path, and one no path is known for keeps the report's name. */
const shownFile = ({ file }: BlockingAffectedFinding, mark: OutsideTest | undefined, { declared, repositoryRoot }: AffectedFileAttribution): string => {
  if (mark === undefined) return attributeReportedFile(declared, file, repositoryRoot) ?? file;
  return mark.kind === "placed" ? mark.path : file;
};

const outsideMark = ({ kind, unfinishedOwners }: OutsideTest): string => {
  const owners = unfinishedOwners.length === 0 ? "" : `; unfinished ${unfinishedOwners.join(", ")} may change it`;
  return ` [outside your file list${kind === "unplaced" ? "; could not be placed in the repository" : ""}${owners}]`;
};

/** The affected check's part of a block message: what is failing, what fails
 *  without blocking, and what the agent may do about it. */
export function renderAffectedBlock(
  testcases: NonEmpty<BlockingAffectedFinding>,
  excused: readonly ExcusedAcceptanceTestcase[],
  attribution: AffectedFileAttribution,
  runnerOutput: string,
  blocksRemaining: number,
): string {
  const { outside } = attribution;
  const markable = new Set(markableFindings(testcases));
  const lines = testcases.map((testcase) => {
    const mark = markable.has(testcase) ? outside.find(({ names }) => names.includes(testcase.file)) : undefined;
    return `- ${renderBlockingAffectedFinding(testcase, shownFile(testcase, mark, attribution))}${mark === undefined ? "" : outsideMark(mark)}`;
  });
  return [
    "LOOM AFFECTED-TEST STOP CHECK: tests affected by the files your attempt changed, or declared by your Task, are not as this Wave needs them.",
    "Keep working until each one below is put right:",
    ...lines,
    ...(testcases.some(({ kind }) => kind === "unanchored") ? ["", UNANCHORED_GUIDANCE] : []),
    ...(testcases.some(({ kind }) => kind === "not-red") ? ["", NOT_RED_GUIDANCE] : []),
    ...(testcases.some(({ kind }) => kind === "unexplained-red") ? ["", UNEXPLAINED_RED_GUIDANCE] : []),
    ...(outside.some(({ unfinishedOwners }) => unfinishedOwners.length === 0) ? ["", OUTSIDE_GUIDANCE] : []),
    ...(outside.some(({ unfinishedOwners }) => unfinishedOwners.length > 0) ? ["", SIBLING_GUIDANCE] : []),
    ...(outside.some(({ kind }) => kind === "unplaced") ? ["", UNPLACED_GUIDANCE] : []),
    ...(excused.length === 0 ? [] : ["", AFFECTED_EXCUSED_HEADING, ...excused.map((testcase) => `- ${renderExcusedAcceptanceTestcase(testcase)}`)]),
    "",
    "Failures can also come from a sibling Task editing concurrently; if your own code is correct, say that and stop.",
    blocksRemainingLine(blocksRemaining),
    ...(runnerOutput.trim() === "" ? [] : ["", "Runner output (tail):", runnerOutput.trimEnd()]),
  ].join("\n");
}

/** The parts of one combined block message. At least one check contributes. */
export type StopChecksBlockParts = SomeChecks<EveryCheck<string>>;

/** One combined block message: each contributing check's part under its own
 *  heading, in check order, acceptance first (AS-028). */
export function renderStopChecksBlock(parts: StopChecksBlockParts): string {
  return STOP_CHECK_NAMES.flatMap((name) => {
    const body = parts[name];
    return body === null ? [] : [`${STOP_CHECKS[name].heading}\n\n${body}`];
  }).join("\n\n");
}
