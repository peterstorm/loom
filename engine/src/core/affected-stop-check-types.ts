/**
 * Acceptance Contract CT-2's types file: the surface of I7, the
 * affected-test stop check, and of its `helper stop-check-plan` view.
 *
 * At every implementation Task's stop (claimant or not), the operator-declared
 * `affectedRunner` runs over the Task's changed files (the attempt epoch's
 * ledger FileWrite paths that still exist) and its declared test files. A
 * failing test of that run blocks the stop, at most `AFFECTED_STOP_CHECK_MAX_BLOCKS` times per agent, and
 * every fault fails open with a note naming its cause. A failing testcase of a
 * frozen acceptance file that the Task's Wave expects RED never blocks: the
 * Wave Gate's own rule (`isExpectedRedAcceptanceFailure`) excuses it, and the
 * stop reports it instead (CT-2 amendment A1). A collected testcase that
 * anchors none of its acceptance file's declared anchors (the Acceptance
 * Anchor Rule) blocks whatever its outcome, but only while the Task's Wave
 * Gate records that contract's roster, since the gate itself refuses it then.
 * The acceptance check and the affected check run in sequence under one runner lock and inside one hook
 * budget, and they produce one combined block message. The Task mutation
 * check (ADR-0071) and the Task owner check (ADR-0092) are a third and fourth
 * arm of the same stop that run no runner; their names, caps and headings are
 * declared here beside the others, and their rules live in
 * `task-mutation-check.ts` and `task-owner-check.ts`. Nothing here is completion evidence: no
 * type below reaches proof, receipts or Wave Gate evidence (FR-026).
 *
 * Types and fixed constants only: the types, sealed ADTs, function
 * signatures, budget constants and fixed text tables that the planner, the
 * stop shell and the plan view share. No function is implemented here. This
 * file is the CT-2 contract surface, changed only through a CT-2 amendment.
 * Every import is type-only except one: `MAX_AFFECTED_RUNNER_TIMEOUT_MS` is
 * re-exported as a value from its owner, `verification-manifest.ts`.
 * `orchestration-contract-acyclic.test.ts` refuses any import back from that
 * module, type-only included, so the re-export can never close a cycle.
 *
 * Layering note: `StopChecksPorts` is the stop shell's port, and the core
 * owns its shape. The core may not import the shell's canonical repository
 * root or the completion runner's result type, so the port is parametric over
 * both. The shell instantiates it as
 * `StopChecksPorts<AttemptRepositoryRoot, CompletionCheckRunnerResult>`.
 */

import type { OwedStopCheck } from "./acceptance-contract";
import type { AcceptanceExpectation, NotRedAcceptanceTestcase } from "./acceptance-contract/gate";
import type { AuthorizedWaveCompletionCheck } from "./completion-suite";
import type { DomainResult, NonEmpty } from "./orchestration-contract";
import type { ReviewPath } from "./review-packet";
import type { StopCheckOffReason, StopCheckPlanRendering, StopCheckPlanView, StopCheckRunnerCommand } from "./stop-check-plan-types";
import type { ClassLevelError, JunitTestcasesResult, ReportTestcaseOutcome } from "./structured-test-report";
import type { FrozenTestFiles } from "./test-file-classification";
import type { AttemptTree } from "./attempt-tree";
import type { SupportFileReach, TestSupportReach } from "./test-support-reach";
import type { AffectedRunner, FrozenVerificationManifest } from "./verification-manifest";
import type { Evidence } from "../machine/types";
import type { Task, TaskGraph } from "../types";

// --- Budget and caps ---

/** The SubagentStop hook's own timeout (hooks.json). Both runs together finish inside it (FR-025). */
export const STOP_HOOK_BUDGET_MS = 300_000;

/** Kept free for settlement and cleanup after both checks. The stop shell's
 *  deadline is `hookStartedAtMs + STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS`. */
export const SETTLEMENT_RESERVE_MS = 30_000;

/** The longest `affectedRunner.timeoutMs` a manifest may declare; its owner is
 *  the manifest parser that enforces it. The affected runner launches only
 *  when the time left before the deadline is at least its `timeoutMs`.
 *  Otherwise the check fails open as `budget-exhausted`, and the timeout is
 *  never clipped. */
export { MAX_AFFECTED_RUNNER_TIMEOUT_MS } from "./verification-manifest";

/** At most this many affected-check blocks per spawned agent. The counter is
 *  independent of the acceptance check's own `ACCEPTANCE_STOP_CHECK_MAX_BLOCKS`. */
export const AFFECTED_STOP_CHECK_MAX_BLOCKS = 3;

// --- Frozen manifest additions ---

/** Same shape and form checks as `acceptanceRunner`, with `timeoutMs <=
 *  MAX_AFFECTED_RUNNER_TIMEOUT_MS`, and a report path distinct from
 *  `acceptanceRunner`'s and from every Wave check's. Its owner is the manifest
 *  parser that enforces those checks. */
export type { AffectedRunner };

/** The frozen test-file classification. The freezer always records it, and it
 *  enters the manifest digest; a manifest frozen before the field existed lacks
 *  it. Its owner is the one test-file classifier (INV-2); CT-2 names it here. */
export type { FrozenTestFiles };

/** What a frozen verification manifest adds for I6 and I7. `affectedRunner`
 *  is present, and enters the digest, only when the operator declared it. */
export type FrozenStopCheckManifestFields = Readonly<{
  testFiles?: FrozenTestFiles;
  affectedRunner?: AffectedRunner;
}>;

// --- Changed files ---

/** A canonical repository-relative POSIX path, produced only by `parseReviewPath`. */
export type ChangedFilePath = ReviewPath;

/**
 * A Task's changed files at stop: the attempt epoch's FileWrite paths,
 * deduplicated in first-write order, kept only inside the repository and only
 * when they exist at stop time. A renamed file arrives under its new path as
 * its own FileWrite. Only `changedFilesAtStop` (in `changed-files.ts`, the
 * owner of INV-7) constructs one.
 */
export type ChangedFiles =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "some"; files: NonEmpty<ChangedFilePath> }>;

/** Derive the changed files from one epoch's ledger events. Pure and total.
 *  `exists` is the shell's stop-time existence predicate. */
export type ChangedFilesAtStopFn = (
  events: readonly Evidence[],
  repositoryRoot: string,
  exists: (path: ChangedFilePath) => boolean,
) => ChangedFiles;

// --- Plan ---

/** The completion check a runner forms, as the completion runner executes it. */
export type StopCheckCommand = Extract<AuthorizedWaveCompletionCheck, { readonly kind: "project-command" }>;

/** Why the affected check does nothing at this Task's stop. Exactly one
 *  applies, in this precedence: no runner, then another toolchain's files
 *  when the rest give nothing to run, then no changed files, then nothing to
 *  run for the Test Support Files, then the command refused. */
export type AffectedOffReason =
  | Readonly<{ kind: "no-runner" }>
  /** `outsideCwd` holds the changed files that existed but lie outside
   *  `affectedRunner.cwd`; it is null when the epoch had no changed file at all. */
  | Readonly<{ kind: "no-changed-files"; outsideCwd: NonEmpty<ChangedFilePath> | null }>
  /** The changed files give the affected runner nothing to run, and another
   *  toolchain's runner owns these (ADR-0207): changed files, and tests that
   *  reach a changed Test Support File. This check does not ask that runner. */
  | Readonly<{ kind: "other-toolchain"; files: NonEmpty<ChangedFilePath> }>
  /** Every changed file beneath the cwd is a Test Support File no test
   *  reaches (ADR-0111): there is nothing to run. */
  | Readonly<{ kind: "only-unreached-test-support"; files: NonEmpty<ChangedFilePath> }>
  /** Every changed file beneath the cwd is a Test Support File, and those
   *  some test reaches are reached only by tests outside the cwd, which the
   *  runner cannot be given (`files`); `unreached` names the rest, which no
   *  test reaches. There is nothing to run. */
  | Readonly<{ kind: "test-support-tests-outside-cwd"; files: NonEmpty<ChangedFilePath>; unreached: readonly ChangedFilePath[] }>
  /** The runner-command builder refused these files; `errors` holds its refusal text. */
  | Readonly<{ kind: "command-refused"; errors: NonEmpty<string> }>;

/** A Test Support File's reach among the tests the affected runner owns: what
 *  the stop resolved for it, or `other-toolchain` when it is known and every
 *  test that reaches it is another toolchain's (ADR-0207). */
export type OwnedReach =
  | SupportFileReach
  | Readonly<{ kind: "other-toolchain"; tests: NonEmpty<ChangedFilePath> }>;

/** One changed Test Support File beneath the runner cwd and its reach. */
export type TestSupportSelection = Readonly<{ path: ChangedFilePath; reach: OwnedReach }>;

/** One changed file beneath the runner cwd: an ordinary changed file, or a
 *  Test Support File with its reach (ADR-0111). */
export type ChangedSelection =
  | Readonly<{ kind: "changed"; path: ChangedFilePath }>
  | (Readonly<{ kind: "test-support" }> & TestSupportSelection);

/** One reason the runner gets files: a changed file, or a test file the Task
 *  declares that exists and that the changed files do not already give the
 *  runner (loom#435). What the runner gets for it is derived
 *  (`selectionRunnerFiles`), never stored. */
export type AffectedSelection =
  | ChangedSelection
  | Readonly<{ kind: "declared-test"; path: ChangedFilePath }>;

/** The selections of an `on` plan. A changed file leads them, so declared
 *  tests alone can never turn the check on. */
export type AffectedSelections = readonly [ChangedSelection, ...AffectedSelection[]];

/** What the TaskGraph, the changed files and the attempt's tree decide about
 *  the affected check. An `on` plan holds one selection per changed file
 *  beneath the runner cwd, in first-write order, then one per other test file
 *  the Task declares, and the command formed over the runner's files. The
 *  declared tests are there because a runner that selects by test file alone
 *  (`bun test`, `node --test`) runs nothing for a changed source file, and
 *  because a write the ledger did not see may have been to one. The
 *  selections are the single source of what the runner gets
 *  (`affectedRunnerFiles`: each changed file as itself, or a reached Test
 *  Support File's tests beneath the cwd, in selection order, each file once),
 *  of the changed files that go to it as themselves (`selectedChangedFiles`),
 *  of the declared tests (`selectedDeclaredTests`) and of the Test Support
 *  Files with their reach (`selectedTestSupport`). `otherToolchain` names what
 *  the run says nothing about: the changed files another toolchain owns, and
 *  its tests that reach a changed Test Support File. While it holds any, a
 *  passing run leaves the check open. */
export type AffectedPlan =
  | Readonly<{ kind: "off"; reason: AffectedOffReason }>
  | Readonly<{ kind: "on"; selections: AffectedSelections; otherToolchain: readonly ChangedFilePath[]; command: StopCheckCommand; reportPath: string }>;

/** Whether a repository-relative path lies beneath a runner's cwd. */
export const beneathCwd = (cwd: string, path: string): boolean => cwd === "." || path.startsWith(`${cwd}/`);

/** The tests reaching a Test Support File that the runner can be given: those beneath its cwd. */
const testsBeneath = (cwd: string, tests: readonly ChangedFilePath[]): readonly ChangedFilePath[] =>
  tests.filter((test) => beneathCwd(cwd, test));

/** What the runner gets for one Test Support File (ADR-0111): its reaching
 *  tests beneath the cwd when it is reached, nothing when no test reaches it or
 *  only another toolchain's do, and itself when its reach is unresolved. */
function testSupportRunnerFiles(cwd: string, { path, reach }: TestSupportSelection): readonly ChangedFilePath[] {
  switch (reach.kind) {
    case "reached":
      return testsBeneath(cwd, reach.tests);
    case "unreached":
    case "other-toolchain":
      return [];
    case "unresolved":
      return [path];
    default: {
      const unreachable: never = reach;
      return unreachable;
    }
  }
}

/** What the runner gets for one selection: a changed file or a declared test
 *  as itself, a Test Support File through `testSupportRunnerFiles`. */
export function selectionRunnerFiles(cwd: string, selection: AffectedSelection): readonly ChangedFilePath[] {
  switch (selection.kind) {
    case "changed":
    case "declared-test":
      return [selection.path];
    case "test-support":
      return testSupportRunnerFiles(cwd, selection);
    default: {
      const unreachable: never = selection;
      return unreachable;
    }
  }
}

/** The runner's files: every selection's (`selectionRunnerFiles`), in selection order, each file once. */
export const affectedRunnerFiles = (cwd: string, selections: readonly AffectedSelection[]): readonly ChangedFilePath[] =>
  [...new Set(selections.flatMap((selection) => selectionRunnerFiles(cwd, selection)))];

/** The changed files that go to the runner as themselves: every one but a resolved Test Support File. */
export const selectedChangedFiles = (selections: readonly AffectedSelection[]): readonly ChangedFilePath[] =>
  selections.flatMap((selection) =>
    selection.kind === "changed" || (selection.kind === "test-support" && selection.reach.kind === "unresolved") ? [selection.path] : []);

/** The Task's declared test files the runner gets beside the changed files. */
export const selectedDeclaredTests = (selections: readonly AffectedSelection[]): readonly ChangedFilePath[] =>
  selections.flatMap((selection) => selection.kind === "declared-test" ? [selection.path] : []);

/** The changed Test Support Files among the selections, each with its reach. */
export const selectedTestSupport = (selections: readonly AffectedSelection[]): readonly TestSupportSelection[] =>
  selections.flatMap((selection) => selection.kind === "test-support" ? [selection] : []);

/** The acceptance check's plan: slice 1's `off | on` decision, unchanged,
 *  produced by `planStopChecks` whatever the changed files. */
export type AcceptancePlan =
  | Readonly<{ kind: "off"; reason: StopCheckOffReason }>
  | Readonly<{ kind: "on"; check: OwedStopCheck; command: StopCheckCommand; reportPath: string }>;

/** Both stop checks for one Task's stop, decided by one pure planner (INV-1), and the Task they are for. */
export type StopChecksPlan =
  | Readonly<{ kind: "unknown-task" }>
  | Readonly<{ kind: "known"; task: Task;acceptance: AcceptancePlan; affected: AffectedPlan }>;

/** `planStopChecks`: the single total decision point for both checks (FR-027).
 *  The live stop shell and the plan view both consume it. It does no I/O of
 *  its own; what it asks of the attempt's tree it asks through `tree`, whose
 *  `exists` reads the filesystem in the shell. */
export type PlanStopChecksFn = (graph: TaskGraph, taskId: string, changed: ChangedFiles, tree: AttemptTree) => StopChecksPlan;

// --- Judging an affected run ---

/** One affected testcase the stop blocks for. `kind` is the rule it breaks,
 *  `outcome` what the report observed. `file` is the declared acceptance path
 *  when the Wave Gate's attribution places the testcase in an owed acceptance
 *  file, otherwise the file as reported (CT-2 amendment A1).
 *  - `failing`: a test that failed or failed to collect, with the
 *    `exception` its report wrote (`reportedException`). A Surefire
 *    class-level error has no test name: it is the `ClassLevelError` the
 *    report wrote, its class shown by that same file identity.
 *  - `unanchored`: refused by the anchor rule (`anchor-rule.ts`) whatever its
 *    outcome; `anchors` are its file's declared anchors.
 *  - `not-red`: an acceptance testcase that did not fail in the Wave that must
 *    see its contract RED.
 *  - `unexplained-red`: one that failed there, but neither by an assertion nor
 *    by a stub's marker, though the engine wrote every stub of its contract.
 *    The Wave Gate would freeze it: only the stop asks (loom#250). */
export type BlockingAffectedFinding =
  | Readonly<{ kind: "failing"; file: string; name: string; exception: string; outcome: "failed" | "collection-error" }>
  | (ClassLevelError & Readonly<{ kind: "failing"; outcome: "class-level-error" }>)
  | Readonly<{ kind: "unanchored"; file: string; name: string; outcome: ReportTestcaseOutcome; anchors: NonEmpty<string> }>
  | Readonly<{ kind: "not-red"; file: string; name: string; outcome: NotRedAcceptanceTestcase["outcome"] }>
  | Readonly<{ kind: "unexplained-red"; file: string; name: string; outcome: "failed"; exception: string }>;

/** One failing testcase of a frozen acceptance file that the Task's Wave
 *  expects RED, by the Wave Gate's rule (`isExpectedRedAcceptanceFailure`):
 *  reported, never blocking. `file` is the declared acceptance path.
 *  `causeUnstated` marks one that was asked why it failed, over stubs the
 *  engine wrote, and whose report does not say: nobody checked it. */
export type ExcusedAcceptanceTestcase = Readonly<{ file: string; name: string; causeUnstated: boolean }>;

/** The verdict on one affected run's JUnit report. A report with zero
 *  testcases is `passed` with `zero-tests` (AS-023). The stop reads a pass
 *  beside how the runner exited (`judgeFinishedRun`).
 *  A run whose every failure is expected RED is `excused`, and the stop notes
 *  them; a `failing` run blocks for its other failures and still names the
 *  excused ones (CT-2 amendment A1). An unanchored testcase is never excused
 *  (`anchor-rule.ts`), and one that is not RED when it must be fails the run
 *  though it passed. */
export type AffectedRunVerdict =
  | Readonly<{ kind: "passed"; observed: "some-tests" | "zero-tests" }>
  | Readonly<{ kind: "excused"; excused: NonEmpty<ExcusedAcceptanceTestcase> }>
  | Readonly<{ kind: "failing"; testcases: NonEmpty<BlockingAffectedFinding>; excused: readonly ExcusedAcceptanceTestcase[] }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

/** `judgeAffectedRun`: pure and total over the parsed report and what the
 *  Task's Wave owes each contract (`graphAcceptanceExpectation(graph, wave)`).
 *  `stubbed` names the contracts whose REDs must show why they failed
 *  (`engineStubbedContracts`), or is `NO_RED_ASKED`. */
export type JudgeAffectedRunFn = (projection: JunitTestcasesResult, expectation: AcceptanceExpectation, stubbed: ReadonlySet<string>) => AffectedRunVerdict;

// --- Stop shell ---

/** The outcome of both checks at one stop. It carries only text and no
 *  completion data, so nothing in it can reach settlement (INV-3). */
export type StopChecksOutcome =
  | Readonly<{ kind: "skip" }>
  | Readonly<{ kind: "passed" }>
  /** The same agent keeps working; one combined message, with a heading per contributing check. */
  | Readonly<{ kind: "block"; message: string }>
  /** The stop proceeds, and the operator is told what each check noted. `unanswered` says why each check that did not
   *  pass could not hold the agent; it is empty when the notes only inform. */
  | Readonly<{ kind: "note"; message: string; unanswered: readonly string[] }>;

/** Every stop check, in the order a stop decides them. The one list of check
 *  names: `StopCheckName` is derived from it, so the two cannot drift.
 *  `acceptance` and `affected` each run a runner; `mutation` (ADR-0071) and
 *  `owner` (ADR-0092) run none: each reads the record its helper left.
 *  `lint` (ADR-0164) lints the changed files in the stop itself. */
export const STOP_CHECK_NAMES = Object.freeze(["acceptance", "affected", "mutation", "owner", "lint"] as const);

/** The stop checks. Each keeps its own per-agent block counter and cap. */
export type StopCheckName = (typeof STOP_CHECK_NAMES)[number];

/** At most this many Task-mutation-check blocks per spawned agent; then the
 *  arm fails open with a note. Lower than the runner checks' cap: a survivor
 *  may be an equivalent mutant no test can kill, and the agent's answer to
 *  that is prose in its report, which no stop can read. */
export const TASK_MUTATION_STOP_CHECK_MAX_BLOCKS = 2;

/** At most this many Task-owner-check blocks per spawned agent (ADR-0092);
 *  then the arm fails open with a note. The same cap as the mutation check,
 *  for the same reason: an equivalent mutant of the owner is answered in
 *  prose, which no stop can read. */
export const TASK_OWNER_STOP_CHECK_MAX_BLOCKS = 2;

/** At most this many lint blocks per spawned agent; then the arm fails open
 *  with a note. Unlike the other checks' findings, these still refuse the
 *  settlement (ADR-0164), so the cap only ends the holding. */
export const LINT_STOP_CHECK_MAX_BLOCKS = 3;

/** Blocks already issued to one agent by one check, or why that count cannot be read. */
export type StopCheckBlockCount =
  | Readonly<{ kind: "count"; blocks: number }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * Each check's per-agent block counter, keyed by check, so the counters stay
 * independent (AS-029) and a further check needs no new port member.
 */
export type StopCheckBlockCounters = Readonly<{
  issued: (check: StopCheckName, agentKey: string) => StopCheckBlockCount;
  /** Record that `check` has now blocked this agent `blocks` times. */
  record: (check: StopCheckName, agentKey: string, blocks: number) => void;
  /** Forget this agent's blocks for `check`: its stop is proceeding. */
  clear: (check: StopCheckName, agentKey: string) => void;
}>;

/** The one runner lock of a tree both checks run under. `release`
 *  returns why the lock could not be released, or null. */
export type StopCheckRunnerLock =
  | Readonly<{ kind: "acquired"; release: () => string | null }>
  | Readonly<{ kind: "held"; reason: string }>;

/**
 * Why a FileWrite path could not be spelled on the repository root (ADR-0116,
 * "Comparing supplied paths"): a leading prefix of it could not be asked
 * whether it names the root. `reaches` is what the cause proves about that
 * prefix: `nothing` when no path through it resolves at all (a symlink loop),
 * so the write names no repository file now; `unknown` when the prefix could
 * not be inspected (permission denied, an I/O error), so it may still name
 * the root. `reason` names the prefix and the cause.
 */
export type WriteSpellingFailure = Readonly<{ reaches: "nothing" | "unknown"; reason: string }>;

/**
 * The I/O both stop checks need, injectable for tests. `Root` is the shell's
 * canonical repository root, and `RunResult` is the completion runner's
 * result. `blocks` holds both checks' counters behind one keyed port.
 */
export type StopChecksPorts<Root extends string, RunResult> = Readonly<{
  /** The code root of the Task's attempt (ADR-0167), or why it has none. */
  attemptRoot: (stateFilePath: string, taskId: string) => Readonly<{ ok: true; root: Root }> | Readonly<{ ok: false; reason: string }>;
  /** Acquired once per stop. Both runs and both report reads happen while it is held (AS-031). */
  acquireRunner: (root: Root) => StopCheckRunnerLock;
  /** Runs either check's formed command. The two checks' report paths always differ. */
  runCheck: (check: StopCheckCommand, root: Root) => Promise<RunResult>;
  readReport: (path: string) => Uint8Array;
  blocks: StopCheckBlockCounters;
  /** Whether a changed file exists at stop time. This is the existence
   *  predicate the shell hands `changedFilesAtStop`. */
  pathExists: (root: Root, path: ChangedFilePath) => boolean;
  /** A FileWrite path in the root's spelling (ADR-0116, "Comparing supplied
   *  paths"): a path an Agent named through a symlink to the root is re-spelled
   *  onto it, and a relative path or one already in the root's spelling is
   *  returned as given. In production, `spellSuppliedOnBase` over the physical
   *  prefixes. Never throws. */
  spellWrite: (root: Root, path: string) => DomainResult<string, WriteSpellingFailure>;
  /** Resolves the reach of each changed Test Support File (ADR-0111): in
   *  production, `observeTestSupportReach` over the Java test source roots,
   *  read bounded and never following a link. Optional: without it no
   *  support file is resolved, and every changed file goes to the runner as
   *  itself (`NO_TEST_SUPPORT_REACH`). Never throws. */
  testSupportReach?: (root: Root, manifest: FrozenVerificationManifest | undefined, changed: ChangedFiles) => TestSupportReach;
  /** The clock that measures the hook budget, in epoch ms. The dispatcher's
   *  first reading at hook entry is `hookStartedAtMs`, and every later
   *  reading is measured against that deadline. */
  now: () => number;
}>;

/** Why the affected check did not decide or block, or what a passing check
 *  reports (`zero-tests`, `acceptance-red-excused`). Each kind's note carries
 *  `AFFECTED_NOTE_TEXT[kind]` verbatim, and the stop proceeds. */
export type AffectedStopCheckNoteKind =
  | "no-changed-files"
  | "other-toolchain"
  | "zero-tests"
  | "acceptance-red-excused"
  | "timed-out"
  | "killed"
  | "no-readable-report"
  | "failed-exit"
  | "start-failed"
  | "did-not-complete"
  | "budget-exhausted"
  | "cap-reached"
  | "counter-unreadable"
  | "command-refused"
  | "only-unreached-test-support"
  | "test-support-tests-outside-cwd"
  | "lock-held"
  | "repository-unavailable"
  | "crashed";

/** The one sentence for a refused runner command: the `command-refused` note
 *  and the `command-refused` plan-view off reason both read it. */
const COMMAND_REFUSED_TEXT = "the affected runner command could not be formed for the changed files";

/** The one sentence for a stop whose every changed file beneath the cwd is a
 *  Test Support File no test reaches: the note and the off reason both read it. */
const ONLY_UNREACHED_TEST_SUPPORT_TEXT = "every changed file beneath the affected runner cwd is test support that no test reaches, so there is nothing to run";

/** The one sentence for a stop whose every changed file beneath the cwd is a
 *  Test Support File, those reached being reached only by tests outside the
 *  cwd, which the runner cannot be given: the note and the off reason both read it. */
const TEST_SUPPORT_TESTS_OUTSIDE_CWD_TEXT =
  "every changed file beneath the affected runner cwd is test support reached only by tests outside that cwd, or by none, so there is nothing to run";

/** The one sentence for a stop that changed files another toolchain owns,
 *  whether or not the affected runner ran over the rest: the note, the open
 *  check it leaves and the off reason all read it. */
const OTHER_TOOLCHAIN_TEXT =
  "the affected stop check asks only the affectedRunner, so it is no evidence for files another toolchain owns; `helper run-tests` runs their tests";

/** The subject the affected check's notes name it by. */
export const AFFECTED_STOP_CHECK_SUBJECT = "the affected stop check";

/** The fail-open note of a stop check whose counter reached its cap: the one
 *  wording every check's cap note uses, the affected check's included. */
export const capReachedNote = (subject: string, cap: number): string => `${subject} reached its ${cap}-block cap`;

/** The fail-open note of a stop check whose counter cannot be read: the one
 *  wording every check uses; the reason, when known, follows after a colon. */
export const counterUnreadableNote = (subject: string): string => `${subject}'s block counter is unreadable`;

/** The fixed text each affected-check note carries. */
export const AFFECTED_NOTE_TEXT: Readonly<Record<AffectedStopCheckNoteKind, string>> = {
  "no-changed-files": "the affected stop check is skipped: this attempt has no changed files",
  "other-toolchain": OTHER_TOOLCHAIN_TEXT,
  "zero-tests": "the affected stop check passes: zero affected tests were found",
  "acceptance-red-excused": "the affected stop check passes: its only failing tests are acceptance tests this Wave expects to fail (the Wave Gate's rule)",
  "timed-out": "the affected runner timed out",
  "killed": "the affected runner was killed",
  "no-readable-report": "the affected runner left no readable report",
  "failed-exit": "the affected runner exited as failed, though its report names no failing test",
  "start-failed": "the affected runner could not start",
  "did-not-complete": "the affected runner did not complete",
  "budget-exhausted": "the stop hook budget was exhausted before the affected runner could run in full",
  "cap-reached": capReachedNote(AFFECTED_STOP_CHECK_SUBJECT, AFFECTED_STOP_CHECK_MAX_BLOCKS),
  "counter-unreadable": counterUnreadableNote(AFFECTED_STOP_CHECK_SUBJECT),
  "command-refused": COMMAND_REFUSED_TEXT,
  "only-unreached-test-support": `the affected stop check is skipped: ${ONLY_UNREACHED_TEST_SUPPORT_TEXT}`,
  "test-support-tests-outside-cwd": `the affected stop check is skipped: ${TEST_SUPPORT_TESTS_OUTSIDE_CWD_TEXT}`,
  "lock-held": "another stop holds the stop-check runner lock",
  "repository-unavailable": "the repository root is unavailable to the affected stop check",
  "crashed": "the affected stop check crashed and did not decide",
};

/** The heading of the acceptance check's part of a block message. It is
 *  present exactly when that check contributes failures. */
export const ACCEPTANCE_BLOCK_HEADING = "## Acceptance stop check";

/** The heading of the affected check's part of a block message. It is present
 *  exactly when that check contributes failures. Each failing affected test
 *  under it reads `- '<name>' (<file>) — failed: <exception>`,
 *  `— failed to collect: <exception>` or, for an unanchored acceptance testcase, `— names none of its file's
 *  declared anchors (…)` with the form its name must take, or, for one that
 *  is not RED when it must be, `— passed, but must fail in this Wave` or
 *  `— was skipped, but …`, or, for one that failed of something else,
 *  `— failed, but not by an assertion or a stub's marker: <exception>`;
 *  the run's expected-RED acceptance failures follow under
 *  `AFFECTED_EXCUSED_HEADING`, each reading `- '<name>' (<file>)`, and, for one
 *  with `causeUnstated`, `— not checked: the report does not say why it failed`. */
export const AFFECTED_BLOCK_HEADING = "## Affected-test stop check";

/** The heading of the Task mutation check's part of a block message. It is
 *  present exactly when that arm blocks: for a check that never ran, ran over
 *  other bytes, or left survivors. */
export const MUTATION_BLOCK_HEADING = "## Task mutation check";

/** The heading of the Task owner check's part of a block message (ADR-0092).
 *  It is present exactly when that arm blocks: for a check that never ran,
 *  ran over other bytes, or left a finding the Task answers. */
export const OWNER_BLOCK_HEADING = "## Task owner check";

/** The lint check's heading (ADR-0164). */
export const LINT_BLOCK_HEADING = "## Lint of the changed files";

/** The line introducing a blocking run's expected-RED acceptance failures,
 *  which do not block. */
export const AFFECTED_EXCUSED_HEADING = "Not blocking — acceptance tests this Wave expects to fail (the Wave Gate's rule):";

// --- Plan view ---

/** The affected check's part of the plan view. An `on` view holds the plan's
 *  selections, from which the changed files and Test Support Files it shows
 *  derive, and the command formed over the runner's files. */
export type AffectedStopCheckView =
  | Readonly<{ kind: "off"; reason: AffectedOffReason }>
  | Readonly<{ kind: "on"; selections: AffectedSelections; otherToolchain: readonly ChangedFilePath[]; command: StopCheckRunnerCommand }>;

/** Both checks' view of one known Task. `acceptance` is the CT-1 view, unchanged. */
export type StopChecksPlanView =
  | Readonly<{ kind: "unknown-task"; taskId: string }>
  | Readonly<{
      kind: "known";
      acceptance: Exclude<StopCheckPlanView, { kind: "unknown-task" }>;
      affected: AffectedStopCheckView;
    }>;

/** The plan as the shell consumes it: lines to print, or a refusal naming the id. */
export type StopChecksPlanRendering = StopCheckPlanRendering;

/** Project what `planStopChecks` reads into the view. Pure and total. */
export type StopChecksPlanViewFn = (...plan: Parameters<PlanStopChecksFn>) => StopChecksPlanView;

/**
 * Render both plans for one Task. Pure and total, and it never runs a runner.
 *
 * A known Task renders the CT-1 acceptance lines (`renderStopCheckPlan`'s
 * lines, unchanged), then the affected section. An `on` section is:
 *
 *   affected tests:
 *     changed files:            present when the runner gets any changed file as itself
 *       <file>                  one line per such file, in first-write order
 *     test support files:       present when a changed Test Support File lies beneath the cwd
 *       <renderTestSupportSelection>   one line per support file, in first-write order
 *     declared tests:           present when a declared test file exists beneath the cwd that the changed files do not already give the runner
 *       <file>                  one line per such file, in declared order
 *     cwd: <cwd>
 *     argv: <JSON array>        the executable and its args after {files} expansion
 *     report: <report path>
 *     owned by another toolchain: <file>   one line per file the run says nothing about
 *
 * An `off` section is:
 *
 *   affected tests:
 *     affected stop check off — <AFFECTED_OFF_REASON_TEXT[reason.kind]>
 *       <error>                 command-refused: one line per refusal error
 *       outside the affected runner cwd: <file>   no-changed-files with outsideCwd: one line per file
 *       owned by another toolchain: <file>        other-toolchain: one line per file
 *       test support no test reaches: <file>      only-unreached-test-support: one line per file
 *       test support reached only by tests outside the affected runner cwd: <file>
 *                               test-support-tests-outside-cwd: one line per reached file, then
 *                               one `test support no test reaches` line per unreached file
 *
 * An unknown id is refused exactly as in CT-1.
 */
export type RenderStopChecksPlanFn = (...plan: Parameters<PlanStopChecksFn>) => StopChecksPlanRendering;

/** The heading of an `on` section's declared tests. */
export const AFFECTED_DECLARED_TESTS_HEADING = "declared tests:";

/** The heading of an `on` section's Test Support Files. */
export const AFFECTED_TEST_SUPPORT_HEADING = "test support files:";

/** The prefix of each unreached Test Support File's detail line, under
 *  `only-unreached-test-support` and `test-support-tests-outside-cwd`:
 *  `${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${file}`. */
export const AFFECTED_UNREACHED_SUPPORT_PREFIX = "test support no test reaches";

/** The prefix of each reached file's detail line under
 *  `test-support-tests-outside-cwd`: `${AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX}: ${file}`. */
export const AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX = "test support reached only by tests outside the affected runner cwd";

/** One Test Support File and what the runner gets for it. */
export const renderTestSupportSelection = ({ path, reach }: TestSupportSelection): string => {
  switch (reach.kind) {
    case "reached":
      return `${path} — run through the tests that reach it: ${reach.tests.join(", ")}`;
    case "unreached":
      return `${path} — no test reaches it: not run`;
    case "other-toolchain":
      return `${path} — only another toolchain's tests reach it: not run`;
    case "unresolved":
      return `${path} — its reach could not be resolved (${reach.reason}): run as itself`;
    default: {
      const unreachable: never = reach;
      return unreachable;
    }
  }
};

/** The first line of the affected section. */
export const AFFECTED_SECTION_HEADING = "affected tests:";

/** An `off` section's second line, followed by ` — ${reason text}`. */
export const AFFECTED_STOP_CHECK_OFF = "affected stop check off";

/** The one line each off-reason renders after `AFFECTED_STOP_CHECK_OFF — `. */
export const AFFECTED_OFF_REASON_TEXT: Readonly<Record<AffectedOffReason["kind"], string>> = {
  "no-runner": "no affected runner is frozen in this TaskGraph",
  "no-changed-files": "this Task's attempt has no changed files beneath the affected runner cwd",
  "other-toolchain": OTHER_TOOLCHAIN_TEXT,
  "only-unreached-test-support": ONLY_UNREACHED_TEST_SUPPORT_TEXT,
  "test-support-tests-outside-cwd": TEST_SUPPORT_TESTS_OUTSIDE_CWD_TEXT,
  "command-refused": COMMAND_REFUSED_TEXT,
};

/** The prefix of each `outsideCwd` detail line: `${AFFECTED_OUTSIDE_CWD_PREFIX}: ${file}`. */
export const AFFECTED_OUTSIDE_CWD_PREFIX = "outside the affected runner cwd";

/** The prefix of `renderOtherToolchainFile`'s line. */
export const AFFECTED_OTHER_TOOLCHAIN_PREFIX = "owned by another toolchain";

/** One file the affected runner was not asked about, as the plan view, the note and the open check name it. */
export const renderOtherToolchainFile = (file: ChangedFilePath): string => `${AFFECTED_OTHER_TOOLCHAIN_PREFIX}: ${file}`;
