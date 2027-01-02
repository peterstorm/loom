/**
 * The Task mutation check's pure core (ADR-0071): while an implementer still
 * holds its context, the engine mutates the lines its Task changed and names
 * every mutant the Task's tests did not kill, so the missing test is written
 * before the stop rather than found at the Wave Gate or in review.
 *
 * Every decision of the check lives here, and each has one home:
 * - `taskMutationDuty`: whether a Task owes the check at all, and over which
 *   files. `helper mutation-check`, the stop arm and the implementation brief
 *   (`taskMutationSection` in `core/implementation-brief.ts`) all ask it, so
 *   they cannot disagree about what the check covers.
 * - `taskMutationDigest`: the identity of what one run judged, over the Task's
 *   base and the bytes of every declared file. The record a run writes carries
 *   it; a stop recomputes it, so a record of other bytes is `stale`.
 * - `classifyTaskBaseline` and `classifyTaskMutantRun`: what one runner
 *   execution says, by its report and its exit. A red or unobservable baseline
 *   is never a survivor: a sibling Task's half-written bytes, or a runner that
 *   crashes unmutated, make the whole run `unavailable`.
 * - `taskMutationResult`: the one constructor of a run's result, which the
 *   tally of a run (`taskMutationResultOf`) and the record parser share. A
 *   result names what the run could judge: `clean` only when the tests killed
 *   at least one mutant and none survived, `inconclusive` when every mutant
 *   was no evidence either way, never "clean" over nothing judged.
 * - `parseTaskMutationRecord` and `taskMutationRecordJson`: the record's wire
 *   form, parsed and never cast.
 * - `taskMutationStopVerdict` and the two renderers: what a stop does with
 *   the record it finds, and what the implementer reads.
 *
 * Nothing here is completion evidence. The record is a runtime file beside
 * the stop checks' block counters; no value below reaches Proof, a receipt or
 * the Wave Gate, whose own Owner Verification (ADR-0036) is unchanged.
 *
 * Pure and total: no I/O, no clock, no throw.
 */

import { match } from "ts-pattern";
import type { AcceptanceExpectation } from "./acceptance-contract/gate";
import { failuresIn, judgeAffectedRun, NO_RED_ASKED, renderBlockingAffectedFinding, unexplainedExit } from "./affected-stop-check";
import type { BlockingAffectedFinding } from "./affected-stop-check-types";
import { declaredDeletions, retainedFiles } from "./declared-deletions";
import { taskRolePolicy } from "./distill-task";
import { DECISION_RECORD_AGENT } from "./model-profiles";
import { failure, isNonEmpty, mapNonEmpty, nonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { ownerLanguageOf } from "./owner-verification/language";
import { TASK_MUTATION_OPERATORS, type TaskMutant } from "./owner-verification/mutation-plan";
import { describeStoppedRun, isStoppedRun } from "./owner-verification/outcome";
import type { TaskMutationOperator } from "./owner-verification/types";
import { contractTaskIdsOf } from "./owner-verification/obligations";
import type { MatrixTestReport, MatrixTestRun } from "./owner-verification/types";
import { isRepoRelativePlanPath, normalizePlanPath } from "./plan-path-match";
import { isRecord, type UnknownRecord } from "./plain-record";
import {
  exactKeys,
  findingStopVerdict,
  parseTaskRecord,
  recordedTask,
  taskRecordAnswerLines,
  taskRecordDigest,
  taskRecordJson,
  type RecordedTask,
  type ObservedTaskFile,
  type TaskRecord,
  type TaskRecordDigest,
  type TaskRecordFinding,
  type TaskRecordObservation,
  type TaskRecordStanding,
  type TaskRecordStopVerdict,
  type TaskRecordWire,
} from "./task-record";
import { parseJunitTestcasesUnder } from "./report-run-root";
import { frozenRedThenGreenEra } from "./proof-obligations";
import { testFileClassOf } from "./test-file-classification";
import { owningRunner, runnableRunners, type RunnableRunners } from "./toolchains";
import { taskMutationCheckSetting } from "./verification-manifest";
import type { TaskGraph } from "../types";

// ---------------------------------------------------------------------------
// The duty
// ---------------------------------------------------------------------------

/**
 * Whether the mutation operators can read `path` as implementation source.
 * That is the one owner-verification language question (`language.ts`), plus
 * Java's own test convention: a `.java` file under src/test/java is a test,
 * and the frozen classification's suffixes cannot see a Java test otherwise.
 */
export const isMutableSource = (path: string): boolean => {
  const language = ownerLanguageOf(path);
  if (language.kind === "unsupported") return false;
  return language.language === "typescript" || language.identity.root.sourceRoot === "main";
};

/** Why a Task owes no mutation check. Exactly one applies, in this precedence. */
export type TaskMutationOffReason =
  | "unknown-task"
  /** The operator's manifest sets `taskMutationCheck: "off"`. */
  | "switched-off"
  /** No `affectedRunner` is frozen, so nothing can run a mutant. */
  | "no-affected-runner"
  /** The manifest froze no Test-File Classification, so no implementation file can be told from a test. */
  | "no-frozen-classification"
  /** The Task's role is exempt (`TaskRolePolicy.taskMutationCheck`): a Distill Task. */
  | "exempt-role"
  /** An ADR Task writes a decision record, not code. */
  | "decision-record-task"
  /** A Contract Task writes the oracle and stubs the engine replaces. */
  | "contract-task"
  /** No declared implementation file is TypeScript, JavaScript or Java beneath the cwd of the runner that owns it. */
  | "no-mutable-files";

/** The one line each off reason reads as. */
export const TASK_MUTATION_OFF_TEXT: Readonly<Record<TaskMutationOffReason, string>> = Object.freeze({
  "unknown-task": "the TaskGraph holds no such Task",
  "switched-off": "the verification manifest sets taskMutationCheck to \"off\"",
  "no-affected-runner": "no affectedRunner is frozen in this TaskGraph, so no mutant can be run",
  "no-frozen-classification": "the verification manifest froze no test-file classification, so no implementation file can be told from a test",
  "exempt-role": "a Distill Task writes no test, so it owes no mutation check",
  "decision-record-task": "an ADR Task writes a decision record, not code",
  "contract-task": "a Contract Task writes the oracle, which nothing mutates",
  "no-mutable-files": "the Task declares no TypeScript, JavaScript or Java implementation file beneath its runner's cwd",
});

/** A Task that owes the check: what is mutated, what the digest covers, and what runs the mutants. */
export type OwedTaskMutation = Readonly<{
  kind: "owed";
  taskId: string;
  wave: number;
  /** The Task's base commit, or null when the Task records none. */
  startSha: string | null;
  /** The frozen runners: each mutated file is run by the one that owns it (ADR-0207). */
  runners: RunnableRunners;
  /** The declared implementation files the operators can read, in `file_list` order, Declared Deletions left out. */
  mutable: NonEmpty<string>;
  /** Every declared file, tests included, in `file_list` order: what the digest covers. */
  declared: NonEmpty<string>;
  /**
   * The declared test files beneath their runner's cwd, in `file_list` order,
   * Declared Deletions left out:
   * every run hands the runner those it owns after the mutated file, as the affected
   * stop check hands it a Task's changed files, so a runner that runs exactly
   * the files it is given (mocha, a plain `vitest run`) runs the Task's own
   * tests, and one that resolves related tests (`vitest related`) still
   * resolves them from the mutated file (loom#198).
   */
  tests: readonly string[];
}>;

export type TaskMutationDuty = Readonly<{ kind: "off"; reason: TaskMutationOffReason }> | OwedTaskMutation;

/**
 * The files one mutation run hands the runner: the mutated file, then the
 * Task's own test files (`OwedTaskMutation.tests`) without it, as the affected
 * stop check hands the runner a Task's changed files.
 */
export function mutationRunFiles(mutated: string, tests: readonly string[]): NonEmpty<string> {
  const files: NonEmpty<string> = [mutated, ...tests.filter((test) => test !== mutated)];
  // `Object.freeze` types an array as `readonly T[]`, so freeze in place and keep the tuple type.
  Object.freeze(files);
  return files;
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The tests with those named after the mutated file first, each group in its given order: they are the likeliest to kill its mutants. */
export function namesakesFirst<Test extends Readonly<{ path: string }>>(mutated: string, tests: readonly Test[]): readonly Test[] {
  const [stem = ""] = baseName(mutated).split(".");
  const isNamesake = ({ path }: Test): boolean => baseName(path).includes(stem);
  return [...tests.filter(isNamesake), ...tests.filter((test) => !isNamesake(test))];
}

const off = (reason: TaskMutationOffReason): TaskMutationDuty => Object.freeze({ kind: "off", reason });

const beneath = (cwd: string, path: string): boolean => cwd === "." || path.startsWith(`${cwd}/`);

/**
 * Whether `taskId` owes the Task mutation check under `graph`, and over which
 * files. The files are the Task's own `file_list`, never a sibling's: its
 * implementation files (under the frozen Test-File Classification) that the
 * operators can read and their own runner can reach are mutated, and every
 * declared file, tests included, is digested.
 */
export function taskMutationDuty(
  graph: Pick<TaskGraph, "tasks" | "verification_manifest" | "acceptance_contracts">,
  taskId: string,
): TaskMutationDuty {
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return off("unknown-task");
  const manifest = graph.verification_manifest;
  if (taskMutationCheckSetting(manifest) === "off") return off("switched-off");
  const runners = runnableRunners(manifest ?? {});
  if (runners === null) return off("no-affected-runner");
  const era = frozenRedThenGreenEra(manifest);
  if (era.kind === "not-owed") return off("no-frozen-classification");
  if (taskRolePolicy(task).taskMutationCheck === "exempt") return off("exempt-role");
  if (task.agent === DECISION_RECORD_AGENT) return off("decision-record-task");
  if (contractTaskIdsOf(graph).has(task.id)) return off("contract-task");
  const classOf = (path: string) => testFileClassOf(path, era.testFiles);
  const declared = nonEmpty([...new Set((task.file_list ?? []).map(normalizePlanPath).filter(isRepoRelativePlanPath))]);
  // A Declared Deletion (ADR-0134) is digested, since its absence is part of
  // the bytes judged, but never mutated or handed to the runner: it is gone.
  const kept = retainedFiles(declared ?? [], declaredDeletions(task));
  // A Test Support File (ADR-0152) is neither mutated nor run: no test asserts it.
  const reachable = kept.filter((path) => beneath(owningRunner(runners, path).cwd, path));
  const mutable = nonEmpty(reachable.filter((path) => isMutableSource(path) && classOf(path) === "implementation"));
  if (declared === null || mutable === null) return off("no-mutable-files");
  const tests = Object.freeze(reachable.filter((path) => classOf(path) === "test"));
  const startSha = task.start_sha === undefined || task.start_sha === "" ? null : task.start_sha;
  return Object.freeze({ kind: "owed", taskId: task.id, wave: task.wave, startSha, runners, mutable, declared, tests });
}

// ---------------------------------------------------------------------------
// The digest
// ---------------------------------------------------------------------------

/**
 * The digest of a Task's base and declared files (`taskRecordDigest`, the
 * shared rule). It is independent of the order the files are given in, and it
 * changes when the base, the set of paths, a file's presence or a single byte
 * of a file changes.
 */
export const taskMutationDigest = (startSha: string | null, files: readonly ObservedTaskFile[]): TaskRecordDigest =>
  taskRecordDigest("loom-task-mutation-digest-v1", [startSha], files);

// ---------------------------------------------------------------------------
// One runner execution
// ---------------------------------------------------------------------------

/**
 * The unmutated run over one file. `untested` is a report that ran no
 * testcase: every mutant of the file survives without being run. Its `exit` is
 * how the runner exited as failed, or null when it exited clean; this check
 * does not ask, since many runners exit as failed when they find no test, but
 * the Change Gate does. `red` and `unobservable` end the whole check as
 * `unavailable`.
 */
export type TaskBaseline =
  | Readonly<{ kind: "green" }>
  | Readonly<{ kind: "untested"; exit: string | null }>
  | Readonly<{ kind: "red"; failures: NonEmpty<string> }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

/**
 * What one mutant's run says. `invalid` is a mutant that only broke collection,
 * ran no test, or made the runner exit as failed with no test failing: it is no
 * evidence either way. A wider run that holds the same tests meets the broken
 * collection again, so the mutant cannot survive there, though another test may
 * kill it. The other two say nothing about a wider run.
 */
export type TaskMutantOutcome =
  | Readonly<{ kind: "killed" }>
  | Readonly<{ kind: "survived" }>
  | Readonly<{ kind: "invalid"; why: "collection-broke" | "ran-no-test" }>
  | Readonly<{ kind: "invalid"; why: "exit-unexplained"; exit: string }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

/** What an `invalid` mutant did, by why it is invalid. */
const NO_EVIDENCE_BY: Readonly<Record<Extract<TaskMutantOutcome, { kind: "invalid" }>["why"], string>> = Object.freeze({
  "collection-broke": "broke test collection",
  "ran-no-test": "ran no test",
  "exit-unexplained": "made the runner exit as failed with no test failing",
});

/** Every way a mutant is `invalid`, for each text that says so of several together. */
export const NO_EVIDENCE_TEXT = new Intl.ListFormat("en", { type: "disjunction" }).format(Object.values(NO_EVIDENCE_BY));

const unobservable = (reason: string): Readonly<{ kind: "unobservable"; reason: string }> => Object.freeze({ kind: "unobservable", reason });

/** The report one execution left, or why there is none to judge. */
function reportOf(run: Extract<MatrixTestRun, { kind: "exited" }>): DomainResult<Extract<MatrixTestReport, { kind: "produced" }>, string> {
  const { report } = run;
  if (report.kind === "missing") {
    return failure(`the runner exited (code ${String(run.exitCode)}, signal ${String(run.signal)}) without writing its report; it may have found no test for the file`);
  }
  return report.kind === "unreadable" ? failure(`the runner's report could not be read: ${report.reason}`) : success(report);
}

/**
 * What both classifiers read, each in its own way: a baseline and a mutant take
 * most of these oppositely. The report is judged by the affected stop check's
 * own judge, so a failure the Wave Gate excuses as expected RED is no failure
 * here either.
 */
type JudgedRun =
  /** The engine stopped the run at a limit. */
  | Readonly<{ kind: "stopped"; why: string }>
  /** No start, no readable report, or a report the judge cannot read. */
  | Readonly<{ kind: "unobservable"; reason: string }>
  /** The report holds no testcase, whatever the exit: many runners exit as failed when they find no test. `exit` says how one did. */
  | Readonly<{ kind: "no-tests"; exit: string | null }>
  | Readonly<{ kind: "failed"; failures: NonEmpty<BlockingAffectedFinding> }>
  /** Tests ran and none failed, yet the runner exited as failed (`exit`): it crashed, lost a test, or failed a check of its own. */
  | Readonly<{ kind: "crashed"; exit: string }>
  | Readonly<{ kind: "nothing-failed" }>;

function judgedRun(run: MatrixTestRun, expectation: AcceptanceExpectation): JudgedRun {
  if (run.kind === "spawn-failed") return unobservable(`the runner could not start: ${run.message}`);
  if (isStoppedRun(run)) return Object.freeze({ kind: "stopped", why: describeStoppedRun(run) });
  const report = reportOf(run);
  if (!report.ok) return unobservable(report.error);
  const verdict = judgeAffectedRun(parseJunitTestcasesUnder(report.value.bytes, report.value.runRoot), expectation, NO_RED_ASKED);
  if (verdict.kind === "unobservable") return unobservable(verdict.reason);
  const exit = unexplainedExit(verdict, run);
  if (verdict.kind === "passed" && verdict.observed === "zero-tests") return Object.freeze({ kind: "no-tests", exit });
  const failures = verdict.kind === "failing" ? failuresIn(verdict) : null;
  if (failures !== null) return Object.freeze({ kind: "failed", failures });
  return Object.freeze(exit === null ? { kind: "nothing-failed" } : { kind: "crashed", exit });
}

const GREEN: TaskBaseline = Object.freeze({ kind: "green" });

/** The baseline of one file. A stop or a crash leaves it unobservable: nothing it ran can be trusted. */
export const classifyTaskBaseline = (run: MatrixTestRun, expectation: AcceptanceExpectation): TaskBaseline =>
  match(judgedRun(run, expectation))
    .returnType<TaskBaseline>()
    .with({ kind: "stopped" }, ({ why }) => unobservable(`the unmutated run ${why}`))
    .with({ kind: "unobservable" }, (unread) => unread)
    .with({ kind: "no-tests" }, ({ exit }) => Object.freeze({ kind: "untested", exit }))
    .with({ kind: "failed" }, ({ failures }) => Object.freeze({ kind: "red", failures: mapNonEmpty(failures, (finding) => renderBlockingAffectedFinding(finding)) }))
    .with({ kind: "crashed" }, ({ exit }) => unobservable(`no reported test failed, but ${exit}, so one may be missing from the report`))
    .with({ kind: "nothing-failed" }, () => GREEN)
    .exhaustive();

/** Why one test file may not be asked about a mutant after `run`, its unmutated run alone within `limitMs`, or null when it passed. */
export function refusalAlone(run: MatrixTestRun, limitMs: number, expectation: AcceptanceExpectation): string | null {
  if (run.kind === "timed-out") return `still running alone after ${limitMs} ms`;
  return match(classifyTaskBaseline(run, expectation))
    .with({ kind: "green" }, () => null)
    .with({ kind: "red" }, () => "fails alone")
    .with({ kind: "untested" }, () => "runs no test alone")
    .with({ kind: "unobservable" }, ({ reason }) => reason)
    .exhaustive();
}

const KILLED: TaskMutantOutcome = Object.freeze({ kind: "killed" });
const SURVIVED: TaskMutantOutcome = Object.freeze({ kind: "survived" });
const COLLECTION_BROKE: TaskMutantOutcome = Object.freeze({ kind: "invalid", why: "collection-broke" });
const RAN_NO_TEST: TaskMutantOutcome = Object.freeze({ kind: "invalid", why: "ran-no-test" });

/**
 * One mutant's run, after a green baseline. A stop is a kill: the mutant
 * changed what the tests do. A run whose every failure is a collection error
 * (a class-level error among them), or that ran no testcase, is `invalid`. So
 * is a crash: no assertion failed, but the run did not pass either.
 */
export const classifyTaskMutantRun = (run: MatrixTestRun, expectation: AcceptanceExpectation): TaskMutantOutcome =>
  match(judgedRun(run, expectation))
    .returnType<TaskMutantOutcome>()
    .with({ kind: "stopped" }, () => KILLED)
    .with({ kind: "unobservable" }, (unread) => unread)
    .with({ kind: "no-tests" }, () => RAN_NO_TEST)
    .with({ kind: "failed" }, ({ failures }) => failures.every(({ outcome }) => outcome !== "failed") ? COLLECTION_BROKE : KILLED)
    .with({ kind: "crashed" }, ({ exit }) => Object.freeze({ kind: "invalid", why: "exit-unexplained", exit }))
    .with({ kind: "nothing-failed" }, () => SURVIVED)
    .exhaustive();

// ---------------------------------------------------------------------------
// One run's result
// ---------------------------------------------------------------------------

/** One file's mutants, in plan order. */
export type FileMutants = Readonly<{ path: string; mutants: NonEmpty<TaskMutant> }>;

/** The selected mutants grouped by the file they rewrite, files in first-mutant order. */
export function mutantsByFile(mutants: readonly TaskMutant[]): readonly FileMutants[] {
  const paths = [...new Set(mutants.map(({ path }) => path))];
  return Object.freeze(paths.flatMap((path): readonly FileMutants[] => {
    const own = nonEmpty(mutants.filter((mutant) => mutant.path === path));
    return own === null ? [] : [Object.freeze({ path, mutants: own })];
  }));
}

/**
 * A mutant the Task's tests did not kill. `coverage` says whether any test ran
 * for its file: `untested` is a mutant of a file whose baseline ran none.
 */
export type TaskSurvivor = Readonly<{
  path: string;
  line: number;
  column: number;
  operator: TaskMutationOperator;
  original: string;
  replacement: string;
  coverage: "tested" | "untested";
}>;

/**
 * What one mutant of a run came to, once its file's baseline was green or
 * untested. `by` is the test file that killed it when that was run alone, or
 * null when the affected run did, which names none. `exit` is how the runner
 * exited when that is why the mutant is invalid (`exit-unexplained`), else null.
 */
export type TaskMutantRun =
  | Readonly<{ mutant: TaskMutant; outcome: "killed"; by: string | null }>
  | Readonly<{ mutant: TaskMutant; outcome: "invalid"; exit: string | null }>
  | Readonly<{ mutant: TaskMutant; outcome: "survived" | "untested" }>;

/**
 * A run that ended before it judged every mutant: why, and the mutants it had
 * judged by then. `letLive` holds the others that passed every changed test
 * asked first. A changed test that was left out may still kill one.
 */
export type StoppedMutation = Readonly<{ reason: string; judged: readonly TaskMutantRun[]; letLive: readonly TaskMutant[] }>;

/** How many mutants made the runner exit as failed in one way, `exit`, with no test failing. */
type MutantCrashes = Readonly<{ exit: string; mutants: number }>;

/**
 * How many mutants were no evidence either way, and among them those that
 * crashed the runner: one entry per distinct exit. `crashes` is absent when
 * none did, never empty.
 */
type NoEvidence = Readonly<{ invalid: number; crashes?: NonEmpty<MutantCrashes> }>;

declare const TASK_MUTATION_RESULT: unique symbol;

/**
 * What one `helper mutation-check` run found. `candidates` counts the mutation
 * sites on the Task's changed lines; the mutants selected from them are
 * `killed + invalid + survivors`, derived and never stored. `invalid` counts
 * the mutants that were no evidence either way (`TaskMutantOutcome`), so they
 * are never survivors and never kills; `crashes` keeps how the runner exited
 * for those that crashed it.
 * - `no-mutants`: no mutation site is on a changed line, so nothing was
 *   selected (and `candidates` is 0).
 * - `clean`: no survivor, and the tests killed at least one mutant.
 * - `survivors`: at least one mutant the tests did not kill.
 * - `inconclusive`: mutants were selected and every one was invalid, so the
 *   tests judged none of them. It is no pass: it never reads as clean.
 * - `unavailable`: the run could not decide.
 * `inconclusive` and `unavailable` never block a stop.
 *
 * Branded: only `taskMutationResult` and `taskMutationUnavailable` build one,
 * so a result's kind always agrees with its counts. A "clean" run that judged
 * no mutant cannot be written.
 */
export type TaskMutationResult = TaskMutationResultFields & { readonly [TASK_MUTATION_RESULT]: true };

/** A result's shape before its invariants are checked. */
type TaskMutationResultFields =
  | Readonly<{ kind: "no-mutants" }>
  | NoEvidence & Readonly<{ kind: "clean"; killed: number; candidates: number }>
  | NoEvidence & Readonly<{ kind: "survivors"; killed: number; candidates: number; survivors: NonEmpty<TaskSurvivor> }>
  | NoEvidence & Readonly<{ kind: "inconclusive"; candidates: number }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** A run's tallies before the result's invariants are checked. */
export type TaskMutationTally = NoEvidence & Readonly<{
  candidates: number;
  killed: number;
  survivors: readonly TaskSurvivor[];
}>;

/** The brand's one minting point, reached only once the invariants hold. */
const mintResult = (fields: TaskMutationResultFields): TaskMutationResult => Object.freeze(fields) as TaskMutationResult;

export const taskMutationUnavailable = (reason: string): TaskMutationResult => mintResult({ kind: "unavailable", reason });

/** How a stopped run names each outcome, in the order it lists them. */
const JUDGED_AS: Readonly<Record<TaskMutantRun["outcome"], string>> = Object.freeze({
  survived: "survived",
  untested: "survived with no test run",
  killed: "killed",
  invalid: "no evidence",
});

/** `label` and where each of `mutants` is, or nothing when there are none. */
const placesUnder = (label: string, mutants: readonly TaskMutant[]): readonly string[] =>
  mutants.length === 0 ? [] : [`${label}: ${mutants.map(({ path, line, column, operator }) => `${path}:${line}:${column} ${operator}`).join(", ")}`];

/**
 * A stopped run's result. It decides nothing, but its reason names every mutant
 * already judged, so stopping hides none, and first those the changed tests let
 * live: they are among the mutants the wider run was needed for. It ends with
 * how the runner exited for those of no evidence that crashed it.
 */
export function taskMutationStopped({ reason, judged, letLive }: StoppedMutation, selected: number): TaskMutationResult {
  return taskMutationUnavailable([
    `${reason}; judged ${judged.length} of ${selected} mutant(s)`,
    ...placesUnder("let live by the changed tests asked first, so left to the wider run", letLive),
    ...Object.entries(JUDGED_AS).flatMap(([outcome, label]) =>
      placesUnder(label, judged.filter((run) => run.outcome === outcome).map(({ mutant }) => mutant))),
    ...crashAdvice(noEvidenceOf(judged)),
  ].join("; "));
}

/** The runs that were no evidence, counted, with each distinct exit of those that crashed the runner in the order it was first seen. */
function noEvidenceOf(runs: readonly TaskMutantRun[]): NoEvidence {
  const exits = runs.flatMap((run) => run.outcome === "invalid" ? [run.exit] : []);
  const crashed = exits.filter((exit) => exit !== null);
  const crashes = nonEmpty([...new Set(crashed)].map((exit): MutantCrashes =>
    Object.freeze({ exit, mutants: crashed.filter((other) => other === exit).length })));
  return crashes === null ? { invalid: exits.length } : { invalid: exits.length, crashes };
}

const crashedMutants = ({ crashes }: NoEvidence): number => (crashes ?? []).reduce((sum, { mutants }) => sum + mutants, 0);

/** How the runner exited for the mutants that crashed it, and what to do about that; nothing when none did. */
const crashAdvice = ({ crashes }: NoEvidence): readonly string[] => crashes === undefined ? [] : [
  ...crashes.map(({ exit, mutants }) => `in ${mutants} of them ${exit}`),
  "find why the runner exits as failed though no test fails: it crashed, lost a test, or failed a check of its own",
];

/** What mutants that were every one no evidence did, and what to do about each cause among them. */
export const unjudgedText = (counted: NoEvidence): string => [
  NO_EVIDENCE_TEXT,
  ...crashAdvice(counted),
  ...(counted.invalid > crashedMutants(counted) ? ["check that your tests import the changed file and run"] : []),
].join("; ");

const isCount = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0;
const isPositive = (raw: unknown): raw is number => isCount(raw) && raw > 0;

/**
 * The only constructor of a decided result. It refuses a count that is not a
 * non-negative integer, more mutants than candidate sites, and candidate sites
 * from which no mutant was selected (the selection holds `min(candidates, cap)`
 * mutants, and the cap is positive), and crashes that are not among the invalid
 * mutants (`crashesRefusal`). The kind follows from the tallies alone:
 * survivors when any mutant survived; otherwise no-mutants when none was
 * selected, inconclusive when none was killed, and clean only when one was.
 */
export function taskMutationResult({ candidates, killed, invalid, crashes, survivors }: TaskMutationTally): DomainResult<TaskMutationResult, string> {
  if (![candidates, killed, invalid].every(isCount)) return failure("the candidates, killed and invalid counts must be non-negative integers");
  const counted: NoEvidence = crashes === undefined ? { invalid } : { invalid, crashes: Object.freeze(crashes) };
  const refusal = crashesRefusal(counted);
  if (refusal !== null) return failure(refusal);
  const mutants = killed + invalid + survivors.length;
  if (mutants > candidates) return failure(`${mutants} mutant(s) were judged, more than the ${candidates} candidate site(s) they are selected from`);
  if (mutants === 0 && candidates > 0) return failure(`no mutant was selected from ${candidates} candidate site(s)`);
  const named = nonEmpty(survivors);
  if (named !== null) return success(mintResult({ kind: "survivors", killed, ...counted, candidates, survivors: Object.freeze(named) }));
  if (mutants === 0) return success(mintResult({ kind: "no-mutants" }));
  if (killed === 0) return success(mintResult({ kind: "inconclusive", ...counted, candidates }));
  return success(mintResult({ kind: "clean", killed, ...counted, candidates }));
}

/** Why `crashes` cannot be among the invalid mutants, or null when they can: each names at least one, no exit twice, and no more than are invalid. */
function crashesRefusal(counted: NoEvidence): string | null {
  const { invalid, crashes = [] } = counted;
  if (!crashes.every(({ mutants }) => isPositive(mutants))) return "each crash must count at least one mutant";
  if (new Set(crashes.map(({ exit }) => exit)).size < crashes.length) return "the list of crashes names an exit twice";
  const crashed = crashedMutants(counted);
  return crashed > invalid ? `${crashed} mutant(s) crashed the runner, more than the ${invalid} invalid one(s)` : null;
}

/** The mutants a decided result counts: those selected from its candidate sites. */
export function taskMutationMutants(result: TaskMutationResult): number {
  switch (result.kind) {
    case "no-mutants":
    case "unavailable":
      return 0;
    case "clean":
      return result.killed + result.invalid;
    case "survivors":
      return result.killed + result.invalid + result.survivors.length;
    case "inconclusive":
      return result.invalid;
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

const survivorOf = ({ mutant, outcome }: TaskMutantRun): readonly TaskSurvivor[] =>
  outcome === "killed" || outcome === "invalid" ? [] : [Object.freeze({
    path: mutant.path,
    line: mutant.line,
    column: mutant.column,
    operator: mutant.operator,
    original: mutant.original,
    replacement: mutant.replacement,
    coverage: outcome === "untested" ? "untested" : "tested",
  })];

/**
 * The result of a run that judged every selected mutant, tallied through
 * `taskMutationResult`. Runs whose tally breaks its invariants (a defect in
 * the runner, never an answer) are `unavailable`, naming why.
 */
export function taskMutationResultOf(runs: readonly TaskMutantRun[], candidates: number): TaskMutationResult {
  const tallied = taskMutationResult({
    candidates,
    killed: runs.filter(({ outcome }) => outcome === "killed").length,
    ...noEvidenceOf(runs),
    survivors: runs.flatMap(survivorOf),
  });
  return tallied.ok ? tallied.value : taskMutationUnavailable(`the run's tally is inconsistent: ${tallied.error}`);
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

export const TASK_MUTATION_RECORD_KIND = "loom-task-mutation-record" as const;
export const TASK_MUTATION_RECORD_SCHEMA_VERSION = 1 as const;

/** What a Task's last mutation run left: nothing (`not-run`), or its result bound to the digest of the bytes it judged. */
export type TaskMutationRecord = TaskRecord<TaskMutationResult>;

export type RecordedTaskMutation = RecordedTask<TaskMutationResult>;

export const recordedTaskMutation = (taskId: string, digest: TaskRecordDigest, result: TaskMutationResult): RecordedTaskMutation =>
  recordedTask(taskId, digest, result);

const WIRE: TaskRecordWire = Object.freeze({
  kind: TASK_MUTATION_RECORD_KIND,
  schemaVersion: TASK_MUTATION_RECORD_SCHEMA_VERSION,
  path: "taskMutationRecord",
});

/** The record's wire document. Property order is fixed, so equal records serialize to equal bytes. */
export const taskMutationRecordJson = (record: RecordedTaskMutation): string => taskRecordJson(WIRE, record);

const isList = (raw: unknown): raw is readonly unknown[] => Array.isArray(raw);
const isText = (raw: unknown): raw is string => typeof raw === "string" && raw !== "";

function parseSurvivor(raw: unknown, path: string): DomainResult<TaskSurvivor, string> {
  if (!isRecord(raw)) return failure(`${path} must be an object`);
  const shape = exactKeys(raw, ["path", "line", "column", "operator", "original", "replacement", "coverage"], path);
  if (shape !== null) return failure(shape);
  const operator = TASK_MUTATION_OPERATORS.find((candidate) => candidate === raw.operator);
  const coverage = (["tested", "untested"] as const).find((candidate) => candidate === raw.coverage);
  if (!isText(raw.path) || !isRepoRelativePlanPath(raw.path)) return failure(`${path}.path must be a repository-relative path`);
  if (!isPositive(raw.line) || !isPositive(raw.column)) return failure(`${path}.line and ${path}.column must be positive integers`);
  if (operator === undefined) return failure(`${path}.operator must be one of ${TASK_MUTATION_OPERATORS.join(", ")}`);
  if (typeof raw.original !== "string" || typeof raw.replacement !== "string") return failure(`${path}.original and ${path}.replacement must be strings`);
  if (coverage === undefined) return failure(`${path}.coverage must be "tested" or "untested"`);
  return success(Object.freeze({
    path: raw.path, line: raw.line, column: raw.column, operator, original: raw.original, replacement: raw.replacement, coverage,
  }));
}

/** A counted field of a decided result: a non-negative integer, or the refusal naming it. */
function countAt(raw: Readonly<UnknownRecord>, key: string, path: string): DomainResult<number, string> {
  const value = raw[key];
  return isCount(value) ? success(value) : failure(`${path}.${key} must be a non-negative integer`);
}

function parseSurvivors(raw: unknown, path: string): DomainResult<NonEmpty<TaskSurvivor>, string> {
  if (!isList(raw)) return failure(`${path} must be an array`);
  const survivors: TaskSurvivor[] = [];
  for (const [index, entry] of raw.entries()) {
    const survivor = parseSurvivor(entry, `${path}[${index}]`);
    if (!survivor.ok) return survivor;
    survivors.push(survivor.value);
  }
  return isNonEmpty(survivors) ? success(survivors) : failure(`${path} must name at least one survivor`);
}

function parseCrashes(raw: unknown, path: string): DomainResult<NonEmpty<MutantCrashes>, string> {
  if (!isList(raw)) return failure(`${path} must be an array`);
  const crashes: MutantCrashes[] = [];
  for (const [index, entry] of raw.entries()) {
    const at = `${path}[${index}]`;
    if (!isRecord(entry)) return failure(`${at} must be an object`);
    const shape = exactKeys(entry, ["exit", "mutants"], at);
    if (shape !== null) return failure(shape);
    if (!isText(entry.exit)) return failure(`${at}.exit must be a non-empty string`);
    if (!isPositive(entry.mutants)) return failure(`${at}.mutants must be a positive integer`);
    crashes.push(Object.freeze({ exit: entry.exit, mutants: entry.mutants }));
  }
  return isNonEmpty(crashes) ? success(crashes) : failure(`${path} must name at least one crash`);
}

/** The mutants of no evidence as the wire holds them. `crashes` is left out when none crashed the runner. */
function parseNoEvidence(raw: Readonly<UnknownRecord>, path: string): DomainResult<NoEvidence, string> {
  if (!("invalid" in raw)) return success({ invalid: 0 });
  const invalid = countAt(raw, "invalid", path);
  if (!invalid.ok) return invalid;
  if (!("crashes" in raw)) return success({ invalid: invalid.value });
  const crashes = parseCrashes(raw.crashes, `${path}.crashes`);
  return crashes.ok ? success({ invalid: invalid.value, crashes: crashes.value }) : crashes;
}

/**
 * The wire keys each decided kind holds besides `kind`, in serialized order.
 * One that holds `invalid` may hold `crashes` after it: an engine older than
 * that key refuses the record, so it is written only when a mutant crashed.
 * Its keys are the decided kinds, in the order the parser names them: the
 * one list of them, exhaustive by its type.
 */
const DECIDED_KEYS: Readonly<Record<Exclude<TaskMutationResult["kind"], "unavailable">, readonly string[]>> = Object.freeze({
  "no-mutants": [],
  "clean": ["killed", "invalid", "candidates"],
  "survivors": ["killed", "invalid", "candidates", "survivors"],
  "inconclusive": ["invalid", "candidates"],
});

type DecidedKind = keyof typeof DECIDED_KEYS;

const isDecidedKind = (raw: unknown): raw is DecidedKind => typeof raw === "string" && Object.hasOwn(DECIDED_KEYS, raw);

/** Every kind a result's wire form may name, quoted, as the refusal of any other lists them. */
const RESULT_KINDS_TEXT = [...Object.keys(DECIDED_KEYS), "unavailable"].map((kind) => `"${kind}"`).join(", ");

/**
 * A decided result's wire form, through the one constructor: a document whose
 * counts make another kind than the one it names (a "clean" run with no kill,
 * say) is refused, never re-read as the kind its counts make.
 */
function parseDecided(raw: Readonly<UnknownRecord>, kind: DecidedKind, path: string): DomainResult<TaskMutationResult, string> {
  const keys = DECIDED_KEYS[kind];
  const optional = keys.includes("invalid") && "crashes" in raw ? ["crashes"] : [];
  const shape = exactKeys(raw, ["kind", ...keys, ...optional], path);
  if (shape !== null) return failure(shape);
  const counted = (key: string): DomainResult<number, string> => key in raw ? countAt(raw, key, path) : success(0);
  const candidates = counted("candidates");
  if (!candidates.ok) return candidates;
  const killed = counted("killed");
  if (!killed.ok) return killed;
  const noEvidence = parseNoEvidence(raw, path);
  if (!noEvidence.ok) return noEvidence;
  const survivors = kind === "survivors" ? parseSurvivors(raw.survivors, `${path}.survivors`) : success([]);
  if (!survivors.ok) return survivors;
  const result = taskMutationResult({ candidates: candidates.value, killed: killed.value, ...noEvidence.value, survivors: survivors.value });
  if (!result.ok) return failure(`${path}: ${result.error}`);
  return result.value.kind === kind ? result : failure(`${path} names a ${kind} result, but its counts make it ${result.value.kind}`);
}

function parseResult(raw: unknown, path: string): DomainResult<TaskMutationResult, string> {
  if (!isRecord(raw)) return failure(`${path} must be an object`);
  if (isDecidedKind(raw.kind)) return parseDecided(raw, raw.kind, path);
  if (raw.kind !== "unavailable") return failure(`${path}.kind must be one of ${RESULT_KINDS_TEXT}`);
  const shape = exactKeys(raw, ["kind", "reason"], path);
  if (shape !== null) return failure(shape);
  return isText(raw.reason) ? success(taskMutationUnavailable(raw.reason)) : failure(`${path}.reason must be a non-empty string`);
}

/** A record document as a record, or the first reason it is not one. */
export const parseTaskMutationRecord = (raw: unknown): DomainResult<RecordedTaskMutation, string> => parseTaskRecord(raw, WIRE, parseResult);

// ---------------------------------------------------------------------------
// The stop
// ---------------------------------------------------------------------------

/** How a Task's record stands against its files now (`taskRecordStanding`). */
export type TaskMutationStanding = TaskRecordStanding<TaskMutationResult>;

/**
 * What a stop shell observed for the mutation arm: the Task owes nothing, or
 * its record's standing with the command that refreshes it, or the fault that
 * kept the shell from reading either.
 */
export type TaskMutationObservation = TaskRecordObservation<TaskMutationResult>;

/** Why the mutation arm would hold a stop open. */
export type TaskMutationBlockCause =
  | Readonly<{ kind: "not-run" }>
  | Readonly<{ kind: "stale" }>
  | Readonly<{ kind: "survivors"; survivors: NonEmpty<TaskSurvivor> }>;

/**
 * The arm's verdict at one stop. It blocks for a check that never ran, ran
 * over other bytes, or left survivors; a clean record, or one with no
 * mutation site on a changed line, passes; an inconclusive or unavailable
 * run, and every fault, is a note and the stop proceeds.
 */
export type TaskMutationStopVerdict = TaskRecordStopVerdict<TaskMutationBlockCause>;

/** What one run's result says to its Task. An inconclusive or unavailable run decided nothing. */
export function taskMutationFinding(result: TaskMutationResult): TaskRecordFinding<TaskMutationBlockCause> {
  switch (result.kind) {
    case "no-mutants":
    case "clean":
      return Object.freeze({ kind: "passed" });
    case "inconclusive":
      return Object.freeze({ kind: "undecided", reason: `its last run was inconclusive: ${inconclusiveText(result)}` });
    case "unavailable":
      return Object.freeze({ kind: "undecided", reason: `its last run was unavailable: ${result.reason}` });
    case "survivors":
      return Object.freeze({ kind: "failing", cause: Object.freeze({ kind: "survivors", survivors: result.survivors }) });
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/** Why an inconclusive run judged nothing and what to do about it, as the helper and a stop note both say it. */
const inconclusiveText = (counted: NoEvidence): string =>
  `none of its ${counted.invalid} mutant(s) could be judged, because each only ${unjudgedText(counted)}`;

export function taskMutationStopVerdict(taskId: string, observation: TaskMutationObservation): TaskMutationStopVerdict {
  const noteOf = (why: string): string => `Task mutation check for ${taskId} did not decide (${why}); the stop proceeds`;
  if (observation.kind === "off") return Object.freeze({ kind: "idle" });
  if (observation.kind === "unavailable") return Object.freeze({ kind: "note", reason: observation.reason, note: noteOf(observation.reason) });
  const { standing, command } = observation;
  return standing.kind === "current"
    ? findingStopVerdict(taskMutationFinding(standing.result), command, noteOf)
    : Object.freeze({ kind: "failing", cause: standing, command });
}

// ---------------------------------------------------------------------------
// What the implementer reads
// ---------------------------------------------------------------------------

/** The test that kills a surviving mutant of each operator. */
export const KILLING_TEST: Readonly<Record<TaskMutationOperator, string>> = Object.freeze({
  "guard-removal": "a test that makes the guard's condition true and asserts the exit it causes (the throw, or what the early return yields)",
  "boundary-shift": "a test at the exact boundary value (equal to the threshold, +/- 1, or the last element of a slice)",
  "nullish-fallback": "a test that passes null or undefined so the fallback value is used and asserted",
  "error-path-suppression": "a test that triggers the catch block and asserts its error, fallback, or recovery effect",
  "await-drop": "a test that asserts the resolved value or rejection/ordering behaviour of the awaited promise",
  "condition-negation": "a test for each branch of the condition, asserting what differs between them",
  "comparison-flip": "a test at the boundary value, on both sides of the comparison",
  "logical-swap": "a test in which exactly one operand holds, so `&&` and `||` disagree",
  "boolean-literal-flip": "a test that asserts the behaviour this literal selects",
  "return-value-replacement": "a test that asserts the returned value, not only that the call completes",
  "statement-removal": "a test that asserts the effect of this statement",
});

const SNIPPET_CHARS = 120;

/** Source text on one line, cut to `SNIPPET_CHARS`. */
const snippet = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= SNIPPET_CHARS ? flat : `${flat.slice(0, SNIPPET_CHARS)}…`;
};

/** One survivor as both the helper and a block name it: where, which operator, the change, and the test that kills it. */
export function renderTaskSurvivor({ path, line, column, operator, original, replacement, coverage }: TaskSurvivor): string {
  return [
    `- ${path}:${line}:${column} ${operator}: \`${snippet(original)}\` → \`${snippet(replacement)}\`` +
      (coverage === "untested" ? " (no test ran for this file)" : ""),
    `  killed by: ${KILLING_TEST[operator]}`,
  ].join("\n");
}

const ANSWER_SURVIVORS =
  "For each survivor, add the test that kills it and run the check again, or, when no test can tell the mutant from your code " +
  "(an equivalent mutant), name it and say why in your final report.";

/**
 * The line naming the mutants that were no evidence beside others that were,
 * or nothing when there were none. The tests judged the others, so it gives no
 * advice to import the file.
 */
const invalidLines = (counted: NoEvidence): readonly string[] => counted.invalid === 0 ? [] : [`${[
  `${counted.invalid} more mutant(s) only ${NO_EVIDENCE_TEXT}, so they are no evidence either way`,
  ...crashAdvice(counted),
].join("; ")}.`];

/** What `helper mutation-check` prints for one run. */
export function renderTaskMutationReport(taskId: string, result: TaskMutationResult): string {
  const head = `Task mutation check for ${taskId}:`;
  switch (result.kind) {
    case "no-mutants":
      return `${head} clean — no mutants (no mutation site on a line this Task changed).`;
    case "clean":
      return [
        `${head} clean — your tests killed all ${result.killed} mutant(s) they could judge (of ${result.candidates} site(s) on changed lines).`,
        ...invalidLines(result),
      ].join("\n");
    case "survivors":
      return [
        `${head} ${result.survivors.length} of ${taskMutationMutants(result)} mutant(s) survived (of ${result.candidates} site(s) on changed lines).`,
        ...result.survivors.map(renderTaskSurvivor),
        ...invalidLines(result),
        ANSWER_SURVIVORS,
      ].join("\n");
    case "inconclusive":
      return `${head} inconclusive — ${inconclusiveText(result)} (of ${result.candidates} site(s) on changed lines). ` +
        "It did not decide and will not block your stop.";
    case "unavailable":
      return `Task mutation check for ${taskId}: unavailable — ${result.reason}. It did not decide and will not block your stop.`;
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

const blockCauseLines = (cause: TaskMutationBlockCause): readonly string[] =>
  match(cause)
    .with({ kind: "not-run" }, () => ["The check has not run for this Task."])
    .with({ kind: "stale" }, () => ["Your files changed after the check last ran, so its result is of other bytes."])
    .with({ kind: "survivors" }, ({ survivors }) =>
      ["Mutants of your changed lines survived your tests:", ...survivors.map(renderTaskSurvivor), ANSWER_SURVIVORS])
    .exhaustive();

/** The mutation arm's part of a block message: why it blocks, and the one command that answers it. */
export function renderTaskMutationBlock(cause: TaskMutationBlockCause, command: string, blocksRemaining: number): string {
  return [
    "LOOM TASK MUTATION CHECK: your Task's changed lines are not yet answered by its tests.",
    ...blockCauseLines(cause),
    ...taskRecordAnswerLines(command, blocksRemaining),
  ].join("\n");
}
