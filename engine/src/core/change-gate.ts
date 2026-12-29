/**
 * The Change Gate's pure core (ADR-0162): the implementation checks a Task's
 * stop runs, over any diff, with no TaskGraph.
 *
 * - `changeScopeOf` sorts the changed files into what each step reads.
 * - A step's plan says what to run, or the verdict that needs no run; its
 *   verdict function reads what the shell observed.
 * - `changeGateReceipt` binds the steps to the base and the exact bytes, and
 *   records what each step caught and how long it took.
 *
 * Pure and total: no I/O, no clock, no throw.
 */

import { match, P } from "ts-pattern";
import { emptyAcceptanceExpectation } from "./acceptance-contract";
import { mutationEvidenceText, NO_MUTATION_EVIDENCE, type MutationEvidence } from "./direct-tests";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { describeStoppedRun, isStoppedRun } from "./owner-verification/outcome";
import type { MatrixTestRun } from "./owner-verification/types";
import { frozenRedThenGreenEra } from "./proof-obligations";
import {
  classifyTaskBaseline,
  classifyTaskMutantRun,
  isMutableSource,
  renderTaskSurvivor,
  unjudgedText,
  type TaskMutationResult,
} from "./task-mutation-check";
import { taskRecordDigest, type ObservedTaskFile, type TaskRecordDigest } from "./task-record";
import { ENGINE_DEFAULT_TEST_FILES, testFileClassOf } from "./test-file-classification";
import { ownerOf, runnableRunners, type RunnableRunners } from "./toolchains";
import type { TypeCheckOutcome, TypeDiagnostic } from "./type-diagnostics";
import {
  taskMutationCheckSetting,
  type AcceptanceRunner,
  type AffectedRunner,
  type FileRunner,
  type FrozenVerificationManifest,
  type TaskMutationCheckSetting,
} from "./verification-manifest";

/** The gate's steps, in the order they run and a receipt lists them. */
export const CHANGE_GATE_STEPS = ["lint", "typecheck", "affected-tests", "mutation", "fix-proof"] as const;
export type ChangeGateStep = (typeof CHANGE_GATE_STEPS)[number];

/** `change` checks the diff; `fix` also asks for proof that a changed test fails without it. */
export type ChangeGateMode = "change" | "fix";

/** Whether a pull request's title declares a fix: its first word is `fix`, `fixes` or `fixed`, in any case. */
export const titleDeclaresFix = (title: string): boolean => /^\s*fix(?:es|ed)?(?![\p{L}\p{N}_])/iu.test(title);

export type StepVerdict =
  | Readonly<{ kind: "passed"; detail: string }>
  | Readonly<{ kind: "failed"; findings: NonEmpty<string> }>
  /** The step has nothing to judge in this change. */
  | Readonly<{ kind: "not-owed"; reason: string }>
  /** The step was owed and could not answer. Never a pass. */
  | Readonly<{ kind: "undecided"; reason: string }>;

const passed = (detail: string): StepVerdict => Object.freeze({ kind: "passed", detail });
const failed = (findings: NonEmpty<string>): StepVerdict => Object.freeze({ kind: "failed", findings });
const notOwed = (reason: string): StepVerdict => Object.freeze({ kind: "not-owed", reason });
export const undecided = (reason: string): StepVerdict => Object.freeze({ kind: "undecided", reason });

/** What a step runs, or the verdict that needs no run. */
export type StepPlan<Run> = Readonly<{ kind: "run" }> & Readonly<Run> | Readonly<{ kind: "settled"; verdict: StepVerdict }>;

const settled = (verdict: StepVerdict): Readonly<{ kind: "settled"; verdict: StepVerdict }> => Object.freeze({ kind: "settled", verdict });

// ---------------------------------------------------------------------------
// The scope
// ---------------------------------------------------------------------------

/**
 * One changed path. `gone` is a path that is no longer a regular file: deleted,
 * or replaced by a symlink, whose target is not this change's to judge. No
 * compiler or runner can be asked what it affects.
 */
export type ChangedPath = Readonly<{ path: string; standing: "file" | "gone" }>;

/** How the project runs the tests a change affects, and one test file by itself, or why the gate cannot. */
export type ChangeRunner =
  | Readonly<{ kind: "declared"; runners: RunnableRunners; fileRunner: FileRunner; mutation: TaskMutationCheckSetting }>
  | Readonly<{ kind: "undeclared"; reason: string }>;

/**
 * What runs one test file by itself. An `acceptanceRunner` runs exactly the
 * files it is given; a related-tests `affectedRunner` first works out what
 * they affect, which can take longer than the test. One that launches in
 * another directory may not reach the same files, so it is not used.
 */
function fileRunnerOf(affected: AffectedRunner, acceptance: AcceptanceRunner | undefined): FileRunner {
  const { cwd: _cwd, ...runner } = acceptance?.cwd === affected.cwd ? acceptance : affected;
  return runner;
}

export type ChangeScope = Readonly<{
  /** Every changed file the working tree holds. */
  present: readonly string[];
  /** Changed TypeScript, declarations included: a project must compile each. */
  compiled: readonly string[];
  /** TypeScript that is gone, and changed tsconfigs: no program holds them, so the projects around them must compile. */
  unplaced: readonly string[];
  /** Changed implementation source, gone files included: what a fix proof takes back to the base. */
  code: readonly string[];
  /** Changed test files the runner can reach. */
  tests: readonly string[];
  /** Changed implementation source the runner can reach: what is mutated. */
  mutable: readonly string[];
  /**
   * Everything handed to the affected runner: changed source, tests and test
   * support beneath its cwd that it owns (ADR-0207); the others are in
   * `otherToolchains`. When source or test support is gone, no runner can say
   * which tests it affects, so every test file it owns beneath the cwd is here.
   */
  affecting: readonly string[];
  runner: ChangeRunner;
  /** Changed files another toolchain's runner owns (ADR-0207), which the gate does not run yet: no step may pass over them in silence. */
  otherToolchains: Readonly<{
    /** Source, tests and test support, gone files included. */
    affecting: readonly string[];
    mutable: readonly string[];
    tests: readonly string[];
  }>;
}>;

const TYPESCRIPT = /\.[cm]?tsx?$/;
const TSCONFIG = /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/;

const beneath = (cwd: string, path: string): boolean => cwd === "." || path.startsWith(`${cwd}/`);

/** `tree` is every file the working tree holds, changed or not. */
export function changeScopeOf(
  changed: readonly ChangedPath[],
  tree: readonly string[],
  manifest: FrozenVerificationManifest | null,
): ChangeScope {
  const era = frozenRedThenGreenEra(manifest ?? undefined);
  const testFiles = era.kind === "not-owed" ? ENGINE_DEFAULT_TEST_FILES : era.testFiles;
  const classOf = (path: string) => testFileClassOf(path, testFiles);
  const isCode = (path: string): boolean => isMutableSource(path) && classOf(path) === "implementation";
  const runners = manifest === null ? null : runnableRunners(manifest);
  const runner = runners?.affectedRunner;
  const paths = changed.map(({ path }) => path);
  const inStanding = (standing: ChangedPath["standing"]) => changed.filter((file) => file.standing === standing).map(({ path }) => path);
  const present = inStanding("file");
  const gone = inStanding("gone");
  const isElsewhere = (path: string): boolean => ownerOf(manifest ?? undefined, path) !== null;
  const beneathRunner = (path: string): boolean => runner !== undefined && beneath(runner.cwd, path) && !isElsewhere(path);
  const presentElsewhere = present.filter(isElsewhere);
  const reachable = present.filter(beneathRunner);
  const affects = (path: string): boolean => isCode(path) || classOf(path) !== "implementation";
  const unanswerable = gone.some((path) => beneathRunner(path) && affects(path) && classOf(path) !== "test");
  const everyTest = unanswerable ? tree.filter((path) => beneathRunner(path) && classOf(path) === "test") : [];
  return Object.freeze({
    present,
    compiled: present.filter((path) => TYPESCRIPT.test(path)),
    unplaced: [...gone.filter((path) => TYPESCRIPT.test(path)), ...paths.filter((path) => TSCONFIG.test(path))],
    code: paths.filter(isCode),
    tests: reachable.filter((path) => classOf(path) === "test"),
    mutable: reachable.filter(isCode),
    affecting: [...new Set([...reachable.filter(affects), ...everyTest])],
    otherToolchains: {
      affecting: paths.filter((path) => isElsewhere(path) && affects(path)),
      mutable: presentElsewhere.filter(isCode),
      tests: presentElsewhere.filter((path) => classOf(path) === "test"),
    },
    runner: runners === null
      ? { kind: "undeclared", reason: "the verification manifest declares no affectedRunner" }
      : { kind: "declared", runners, fileRunner: fileRunnerOf(runners.affectedRunner, manifest?.acceptanceRunner), mutation: taskMutationCheckSetting(manifest ?? undefined) },
  });
}

/** The identity of what one run judged: the base and every changed file's bytes. */
export const changeDigest = (base: string, files: readonly ObservedTaskFile[]): TaskRecordDigest =>
  taskRecordDigest("loom-change-gate-digest-v1", [base], files);

// ---------------------------------------------------------------------------
// Lint and typecheck
// ---------------------------------------------------------------------------

/** One changed file's full-tier lint, its text already rendered. */
export type LintedFile =
  | Readonly<{ kind: "clean" }>
  | Readonly<{ kind: "violations"; text: string }>
  | Readonly<{ kind: "error"; text: string }>;

export function lintVerdict(files: readonly LintedFile[]): StepVerdict {
  if (files.length === 0) return notOwed("no changed file is left in the working tree");
  const violations = files.flatMap((file) => file.kind === "violations" ? [file.text] : []);
  const errors = files.flatMap((file) => file.kind === "error" ? [file.text] : []);
  // A file the linter could not judge is still named beside the violations of the others.
  const findings = violations.length > 0 ? nonEmpty([...violations, ...errors]) : null;
  if (findings !== null) return failed(findings);
  return errors.length > 0 ? undecided(errors.join("\n")) : passed(`${files.length} changed file(s)`);
}

/** One TypeScript project that compiles a changed file, and what its compiler said. */
export type CheckedProject = Readonly<{ project: string; outcome: TypeCheckOutcome }>;

export type CheckedChange = Readonly<{
  projects: readonly CheckedProject[];
  /** Changed files a tsconfig.json sits above and no project compiles. */
  uncompiled: readonly string[];
  /** Changed files no tsconfig.json governs. */
  ungoverned: readonly string[];
}>;

/** "Output file has not been built from source": the project reads a reference's build output, which is not there. */
const REFERENCE_NOT_BUILT = 6305;

/**
 * Every project that holds a changed file must compile whole. An error in a
 * file the change did not touch is still a failure: changing a type breaks its
 * callers, not itself. A file that a tsconfig sits above and no project
 * compiles was never checked, so it leaves the step undecided.
 */
export function typecheckVerdict({ projects, uncompiled, ungoverned }: CheckedChange): StepVerdict {
  const findings = nonEmpty(projects.flatMap(({ project, outcome }) => outcome.kind !== "completed" || noAnswer(outcome) !== null ? [] : [
    ...outcome.diagnostics.map(renderDiagnostic),
    ...outcome.global.map(({ code, message }) => `${project}: TS${code}: ${message}`),
  ]));
  if (findings !== null) return failed(findings);
  const silent = projects.flatMap(({ project, outcome }) => {
    const reason = noAnswer(outcome);
    return reason === null ? [] : [`${project}: ${reason}`];
  });
  if (uncompiled.length > 0) silent.push(`no tsconfig.json compiles ${uncompiled.join(", ")}`);
  if (silent.length > 0) return undecided(silent.join("; "));
  if (projects.length === 0) return notOwed("no changed file belongs to a TypeScript project");
  return passed(`${projects.length} project(s)${ungoverned.length === 0 ? "" : `; no tsconfig.json governs ${ungoverned.join(", ")}`}`);
}

const renderDiagnostic = ({ file, line, column, code, message }: TypeDiagnostic): string =>
  `${file}:${line}:${column} TS${code}: ${message}`;

/** Why a compiler run gave no answer, or null when it did. */
const noAnswer = (outcome: TypeCheckOutcome): string | null => match(outcome)
  .with({ kind: "completed" }, ({ diagnostics, global }) => [...diagnostics, ...global].some(({ code }) => code === REFERENCE_NOT_BUILT)
    ? "a project it references is not built (TS6305), so its types were not read; run `tsc -b` first"
    : null)
  .with({ kind: "unavailable" }, { kind: "failed" }, ({ reason }) => reason)
  .with({ kind: "busy" }, () => "another gate run is checking this project")
  .with({ kind: "timed-out" }, ({ afterMs }) => `tsc had not finished after ${afterMs} ms`)
  .exhaustive();

// ---------------------------------------------------------------------------
// The test steps
// ---------------------------------------------------------------------------

/** No Acceptance Contract covers a change outside a TaskGraph, so no failure is excused as expected RED. */
export const NO_EXPECTED_RED = emptyAcceptanceExpectation(1);

export function affectedTestsPlan({ runner, affecting }: ChangeScope): StepPlan<{ runner: AffectedRunner; files: NonEmpty<string> }> {
  if (runner.kind === "undeclared") return settled(notOwed(runner.reason));
  const files = nonEmpty(affecting);
  return files === null
    ? settled(notOwed("the change leaves no source or test file to run beneath the runner's cwd"))
    : { kind: "run", runner: runner.runners.affectedRunner, files };
}

/**
 * A mutation baseline takes a run that reported no test as untested whatever
 * the exit (ADR-0071). Here it would read as nothing owed, so a runner that
 * exited as failed leaves it undecided.
 */
export const affectedTestsVerdict = (run: MatrixTestRun): StepVerdict => match(classifyTaskBaseline(run, NO_EXPECTED_RED))
  .with({ kind: "green" }, () => passed("every affected test passes"))
  .with({ kind: "untested", exit: null }, () => notOwed("the runner found no test affected by the change"))
  .with({ kind: "untested", exit: P.string }, ({ exit }) => undecided(`the runner reported no test, but ${exit}`))
  .with({ kind: "red" }, ({ failures }) => failed(failures))
  .with({ kind: "unobservable" }, ({ reason }) => undecided(reason))
  .exhaustive();

/**
 * Mutants are judged by tests that pass unmutated, so nothing is mutated once
 * the affected tests did not. `runners` holds every declared one, so the step
 * can tell which of the tests it finds another toolchain owns.
 */
export function mutationPlanFor(
  { runner, mutable, tests }: ChangeScope,
  affected: StepVerdict,
): StepPlan<{ runners: RunnableRunners; fileRunner: FileRunner; mutable: NonEmpty<string>; tests: readonly string[] }> {
  if (runner.kind === "undeclared") return settled(notOwed(runner.reason));
  if (runner.mutation === "off") return settled(notOwed("the verification manifest sets taskMutationCheck to off"));
  const files = nonEmpty(mutable);
  if (files === null) return settled(notOwed("no implementation source changed beneath the runner's cwd"));
  return affected.kind === "failed" || affected.kind === "undecided"
    ? settled(undecided("the affected tests did not pass, so no mutant can be judged"))
    : { kind: "run", runners: runner.runners, fileRunner: runner.fileRunner, mutable: files, tests };
}

/** A pass and an undecided verdict end with what the test files run alone said (ADR-0208). */
export function mutationVerdict(result: TaskMutationResult, evidence: MutationEvidence = NO_MUTATION_EVIDENCE): StepVerdict {
  const withEvidence = (text: string): string => [text, ...mutationEvidenceText(evidence)].join("; ");
  return match(result)
    .with({ kind: "no-mutants" }, () => notOwed("no changed line holds a mutation site"))
    .with({ kind: "clean" }, ({ killed, candidates }) => passed(withEvidence(`${killed} mutant(s) killed, of ${candidates} site(s) on changed lines`)))
    .with({ kind: "survivors" }, ({ survivors: [first, ...rest] }) => failed([renderTaskSurvivor(first), ...rest.map(renderTaskSurvivor)]))
    .with({ kind: "inconclusive" }, (inconclusive) => undecided(withEvidence(`all ${inconclusive.invalid} mutant(s) only ${unjudgedText(inconclusive)}`)))
    .with({ kind: "unavailable" }, ({ reason }) => undecided(withEvidence(reason)))
    .exhaustive();
}

export function fixProofPlan(
  mode: ChangeGateMode,
  { runner, code, tests }: ChangeScope,
): StepPlan<{ runner: AffectedRunner; tests: NonEmpty<string>; revert: readonly string[] }> {
  if (mode === "change") return settled(notOwed("the change is not declared a fix (--fix)"));
  if (code.length === 0) return settled(notOwed("no implementation source changed"));
  if (runner.kind === "undeclared") return settled(notOwed(runner.reason));
  const files = nonEmpty(tests);
  return files === null
    ? settled(failed(["no test file the affectedRunner runs changed, so none of its tests proves the fix"]))
    : { kind: "run", runner: runner.runners.affectedRunner, tests: files, revert: code };
}

/**
 * The changed tests, run with the implementation taken back to the base. One
 * failing assertion proves the fix is what makes them pass. A file that no
 * longer loads, a run stopped at a limit, or a crash with no failing test
 * asserted nothing.
 */
export function fixProofVerdict(run: MatrixTestRun): StepVerdict {
  if (isStoppedRun(run)) return undecided(`without the fix the run of the changed tests ${describeStoppedRun(run)}`);
  return match(classifyTaskMutantRun(run, NO_EXPECTED_RED))
    .with({ kind: "killed" }, () => passed("a changed test fails without the fix"))
    .with({ kind: "survived" }, () => failed(["every changed test also passes without the fix, so none of them proves it"]))
    .with({ kind: "invalid", why: "exit-unexplained" }, ({ exit }) => undecided(`without the fix no changed test is reported as failed, but ${exit}`))
    .with({ kind: "invalid", why: "collection-broke" }, () => undecided("without the fix the changed tests only failed to load, so nothing was asserted"))
    .with({ kind: "invalid", why: "ran-no-test" }, () => undecided("without the fix the changed tests ran nothing, so nothing was asserted"))
    .with({ kind: "unobservable" }, ({ reason }) => undecided(reason))
    .exhaustive();
}

/**
 * `verdict` as `unrun`, the files another toolchain owns, leaves it: nobody ran
 * their tests, so it is undecided unless there are none. What the step did
 * answer stays in the reason: the test that killed each mutant, or why the
 * affected runner's own tests prove no fix. Only a not-owed reason is dropped,
 * since the step is owed over `unrun`.
 */
function leftOpenBy(unrun: readonly string[], verdict: StepVerdict): StepVerdict {
  if (unrun.length === 0) return verdict;
  const said = match(verdict)
    .returnType<readonly string[]>()
    .with({ kind: "passed" }, ({ detail }) => [detail])
    .with({ kind: "undecided" }, ({ reason }) => [reason])
    .with({ kind: "failed" }, ({ findings }) => findings)
    .with({ kind: "not-owed" }, () => [])
    .exhaustive();
  return undecided([...said, `the Change Gate runs only the affectedRunner, and another toolchain owns ${unrun.join(", ")}`].join("; "));
}

/** The affected tests' verdict for the whole change. A failure stands whatever the other toolchains' tests would say. */
const affectedStepVerdict = ({ otherToolchains }: ChangeScope, verdict: StepVerdict): StepVerdict =>
  verdict.kind === "failed" ? verdict : leftOpenBy(otherToolchains.affecting, verdict);

/** The mutation verdict for the whole change. A survivor stands, and nothing is owed while the check is switched off. */
const mutationStepVerdict = ({ otherToolchains, runner }: ChangeScope, verdict: StepVerdict): StepVerdict =>
  verdict.kind === "failed" || (runner.kind === "declared" && runner.mutation === "off") ? verdict : leftOpenBy(otherToolchains.mutable, verdict);

/** The fix proof's verdict for the whole change. One failing test proves a fix, so a pass stands; a missing proof may lie in a test nobody ran. */
const fixProofStepVerdict = ({ otherToolchains }: ChangeScope, verdict: StepVerdict): StepVerdict =>
  verdict.kind === "passed" || verdict.kind === "not-owed" ? verdict : leftOpenBy(otherToolchains.tests, verdict);

/**
 * The steps as they stand for the whole change, from what each said of the
 * affected runner's own files: none passes over another toolchain's in silence.
 * It takes all five at once because the mutation step must be planned on what
 * the affected tests themselves said, not on what this makes of it.
 */
export function wholeChangeSteps(scope: ChangeScope, [lint, typecheck, affected, mutation, fixProof]: ChangeGateSteps): ChangeGateSteps {
  return Object.freeze([
    lint,
    typecheck,
    Object.freeze({ ...affected, verdict: affectedStepVerdict(scope, affected.verdict) }),
    Object.freeze({ ...mutation, verdict: mutationStepVerdict(scope, mutation.verdict) }),
    Object.freeze({ ...fixProof, verdict: fixProofStepVerdict(scope, fixProof.verdict) }),
  ] as const);
}

// ---------------------------------------------------------------------------
// The outcome and the receipt
// ---------------------------------------------------------------------------

export type StepRecord<Step extends ChangeGateStep = ChangeGateStep> = Readonly<{ step: Step; verdict: StepVerdict; durationMs: number }>;

/** One record per step, in the order they run: a run that skipped one cannot be written down. */
export type ChangeGateSteps = readonly [
  StepRecord<"lint">,
  StepRecord<"typecheck">,
  StepRecord<"affected-tests">,
  StepRecord<"mutation">,
  StepRecord<"fix-proof">,
];

export type ChangeGateOutcome = "passed" | "failed" | "undecided";

export function changeGateOutcome(steps: ChangeGateSteps): ChangeGateOutcome {
  if (steps.some(({ verdict }) => verdict.kind === "failed")) return "failed";
  return steps.some(({ verdict }) => verdict.kind === "undecided") ? "undecided" : "passed";
}

export type JudgedChange = Readonly<{
  mode: ChangeGateMode;
  base: string;
  /** The base and the exact bytes judged (`changeDigest`). */
  digest: TaskRecordDigest;
  startedAt: string;
}>;

export type ChangeGateReceipt = JudgedChange & Readonly<{
  kind: "loom-change-gate-receipt";
  schemaVersion: 1;
  outcome: ChangeGateOutcome;
  steps: ChangeGateSteps;
}>;

export const changeGateReceipt = (judged: JudgedChange, steps: ChangeGateSteps): ChangeGateReceipt =>
  Object.freeze({ kind: "loom-change-gate-receipt", schemaVersion: 1, ...judged, outcome: changeGateOutcome(steps), steps });

const verdictLines = (verdict: StepVerdict): NonEmpty<string> => match(verdict)
  .returnType<NonEmpty<string>>()
  .with({ kind: "passed" }, ({ detail }) => [`passed: ${detail}`])
  .with({ kind: "failed" }, ({ findings }) => [`FAILED: ${findings.length} finding(s)`, ...findings])
  .with({ kind: "not-owed" }, ({ reason }) => [`not owed: ${reason}`])
  .with({ kind: "undecided" }, ({ reason }) => [`UNDECIDED: ${reason}`])
  .exhaustive();

export function renderChangeGate({ outcome, base, steps }: ChangeGateReceipt): string {
  return [
    `Change Gate: ${outcome} (against ${base.slice(0, 12)})`,
    ...steps.flatMap(({ step, verdict, durationMs }) => {
      const [head, ...rest] = verdictLines(verdict);
      return [`- ${step} (${(durationMs / 1000).toFixed(1)} s) ${head}`, ...rest.map((text) => text.replace(/^(?=.)/gm, "    "))];
    }),
  ].join("\n");
}
