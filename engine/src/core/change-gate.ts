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

import { match } from "ts-pattern";
import { emptyAcceptanceExpectation } from "./acceptance-contract";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { MatrixTestRun } from "./owner-verification/types";
import { frozenRedThenGreenEra } from "./proof-obligations";
import {
  classifyTaskBaseline,
  classifyTaskMutantRun,
  isMutableSource,
  renderTaskSurvivor,
  type TaskMutationResult,
} from "./task-mutation-check";
import { taskRecordDigest, type ObservedTaskFile, type TaskRecordDigest } from "./task-record";
import { ENGINE_DEFAULT_TEST_FILES, testFileClassOf } from "./test-file-classification";
import type { TypeCheckOutcome, TypeDiagnostic } from "./type-diagnostics";
import { taskMutationCheckSetting, type AffectedRunner, type FrozenVerificationManifest } from "./verification-manifest";

export type ChangeGateStep = "lint" | "typecheck" | "affected-tests" | "mutation" | "fix-proof";

/** `change` checks the diff; `fix` also asks for proof that a changed test fails without it. */
export type ChangeGateMode = "change" | "fix";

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

/** One changed path, and whether the working tree still holds it as a file. */
export type ChangedPath = Readonly<{ path: string; present: boolean }>;

/** How the project runs the tests a change affects, or why the gate cannot. */
export type ChangeRunner =
  | Readonly<{ kind: "declared"; runner: AffectedRunner; mutation: "on" | "off" }>
  | Readonly<{ kind: "undeclared"; reason: string }>;

export type ChangeScope = Readonly<{
  /** Every changed file the working tree holds. */
  present: readonly string[];
  /** Changed TypeScript, declarations and deleted files included: removing a module breaks its importers. */
  compiled: readonly string[];
  /** Changed implementation source, deleted files included: what a fix proof takes back to the base. */
  code: readonly string[];
  /** Changed test files the runner can reach. */
  tests: readonly string[];
  /** Changed implementation source the runner can reach: what is mutated. */
  mutable: readonly string[];
  /** Everything handed to the affected runner: source, tests and test support beneath its cwd. */
  affecting: readonly string[];
  runner: ChangeRunner;
}>;

const TYPESCRIPT = /\.[cm]?tsx?$/;

const beneath = (cwd: string, path: string): boolean => cwd === "." || path.startsWith(`${cwd}/`);

export function changeScopeOf(changed: readonly ChangedPath[], manifest: FrozenVerificationManifest | null): ChangeScope {
  const era = frozenRedThenGreenEra(manifest ?? undefined);
  const testFiles = era.kind === "not-owed" ? ENGINE_DEFAULT_TEST_FILES : era.testFiles;
  const classOf = (path: string) => testFileClassOf(path, testFiles);
  const isCode = (path: string): boolean => isMutableSource(path) && classOf(path) === "implementation";
  const runner = manifest?.affectedRunner;
  const paths = changed.map(({ path }) => path);
  const present = changed.filter((file) => file.present).map(({ path }) => path);
  const reachable = runner === undefined ? [] : present.filter((path) => beneath(runner.cwd, path));
  return Object.freeze({
    present,
    compiled: paths.filter((path) => TYPESCRIPT.test(path)),
    code: paths.filter(isCode),
    tests: reachable.filter((path) => classOf(path) === "test"),
    mutable: reachable.filter(isCode),
    affecting: reachable.filter((path) => isCode(path) || classOf(path) !== "implementation"),
    runner: runner === undefined
      ? { kind: "undeclared", reason: "the verification manifest declares no affectedRunner" }
      : { kind: "declared", runner, mutation: taskMutationCheckSetting(manifest ?? undefined) },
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
  const violations = nonEmpty(files.flatMap((file) => file.kind === "violations" ? [file.text] : []));
  if (violations !== null) return failed(violations);
  const errors = files.flatMap((file) => file.kind === "error" ? [file.text] : []);
  return errors.length > 0 ? undecided(errors.join("\n")) : passed(`${files.length} changed file(s)`);
}

/** One TypeScript project a changed file belongs to, and what its compiler said. */
export type CheckedProject = Readonly<{ project: string; outcome: TypeCheckOutcome }>;

/**
 * Every project that holds a changed file must compile whole. An error in a
 * file the change did not touch is still a failure: changing a type breaks its
 * callers, not itself.
 */
export function typecheckVerdict(projects: readonly CheckedProject[]): StepVerdict {
  if (projects.length === 0) return notOwed("no changed file belongs to a TypeScript project");
  const findings = nonEmpty(projects.flatMap(({ project, outcome }) => outcome.kind !== "completed" ? [] : [
    ...outcome.diagnostics.map(renderDiagnostic),
    ...outcome.global.map(({ code, message }) => `${project}: TS${code}: ${message}`),
  ]));
  if (findings !== null) return failed(findings);
  const silent = projects.flatMap(({ project, outcome }) => {
    const reason = noAnswer(outcome);
    return reason === null ? [] : [`${project}: ${reason}`];
  });
  return silent.length > 0 ? undecided(silent.join("; ")) : passed(`${projects.length} project(s)`);
}

const renderDiagnostic = ({ file, line, column, code, message }: TypeDiagnostic): string =>
  `${file}:${line}:${column} TS${code}: ${message}`;

/** Why a compiler run gave no answer, or null when it did. */
const noAnswer = (outcome: TypeCheckOutcome): string | null => match(outcome)
  .with({ kind: "completed" }, () => null)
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
    ? settled(notOwed("no source or test file changed beneath the runner's cwd"))
    : { kind: "run", runner: runner.runner, files };
}

export const affectedTestsVerdict = (run: MatrixTestRun): StepVerdict => match(classifyTaskBaseline(run, NO_EXPECTED_RED))
  .with({ kind: "green" }, () => passed("every affected test passes"))
  .with({ kind: "untested" }, () => notOwed("the runner found no test affected by the change"))
  .with({ kind: "red" }, ({ failures }) => failed(failures))
  .with({ kind: "unobservable" }, ({ reason }) => undecided(reason))
  .exhaustive();

/** Mutants are judged by tests that pass unmutated, so nothing is mutated once the affected tests did not. */
export function mutationPlanFor(
  { runner, mutable, tests }: ChangeScope,
  affected: StepVerdict,
): StepPlan<{ runner: AffectedRunner; mutable: NonEmpty<string>; tests: readonly string[] }> {
  if (runner.kind === "undeclared") return settled(notOwed(runner.reason));
  if (runner.mutation === "off") return settled(notOwed("the verification manifest sets taskMutationCheck to off"));
  const files = nonEmpty(mutable);
  if (files === null) return settled(notOwed("no implementation source changed beneath the runner's cwd"));
  return affected.kind === "failed" || affected.kind === "undecided"
    ? settled(undecided("the affected tests did not pass, so no mutant can be judged"))
    : { kind: "run", runner: runner.runner, mutable: files, tests };
}

export const mutationVerdict = (result: TaskMutationResult): StepVerdict => match(result)
  .with({ kind: "no-mutants" }, () => notOwed("no changed line holds a mutation site"))
  .with({ kind: "clean" }, ({ killed, candidates }) => passed(`${killed} mutant(s) killed, of ${candidates} site(s) on changed lines`))
  .with({ kind: "survivors" }, ({ survivors: [first, ...rest] }) => failed([renderTaskSurvivor(first), ...rest.map(renderTaskSurvivor)]))
  .with({ kind: "inconclusive" }, ({ invalid }) => undecided(`all ${invalid} mutant(s) only broke test collection or ran no test`))
  .with({ kind: "unavailable" }, ({ reason }) => undecided(reason))
  .exhaustive();

export function fixProofPlan(
  mode: ChangeGateMode,
  { runner, code, tests }: ChangeScope,
): StepPlan<{ runner: AffectedRunner; tests: NonEmpty<string>; revert: readonly string[] }> {
  if (mode === "change") return settled(notOwed("the change is not declared a fix (--fix)"));
  if (code.length === 0) return settled(notOwed("no implementation source changed"));
  if (runner.kind === "undeclared") return settled(notOwed(runner.reason));
  const files = nonEmpty(tests);
  return files === null
    ? settled(failed(["no test file changed, so nothing proves the fix"]))
    : { kind: "run", runner: runner.runner, tests: files, revert: code };
}

/**
 * The changed tests, run with the implementation taken back to the base. One
 * failing assertion proves the fix is what makes them pass. A file that no
 * longer loads, or a run that hangs, asserted nothing.
 */
export function fixProofVerdict(run: MatrixTestRun): StepVerdict {
  if (run.kind === "timed-out") return undecided(`without the fix the changed tests had not finished after ${run.elapsedMs} ms`);
  return match(classifyTaskMutantRun(run, NO_EXPECTED_RED))
    .with({ kind: "killed" }, () => passed("a changed test fails without the fix"))
    .with({ kind: "survived" }, () => failed(["every changed test also passes without the fix, so none of them proves it"]))
    .with({ kind: "invalid" }, () => undecided("without the fix the changed tests ran nothing or only failed to load, so nothing was asserted"))
    .with({ kind: "unobservable" }, ({ reason }) => undecided(reason))
    .exhaustive();
}

// ---------------------------------------------------------------------------
// The outcome and the receipt
// ---------------------------------------------------------------------------

export type StepRecord = Readonly<{ step: ChangeGateStep; verdict: StepVerdict; durationMs: number }>;

export type ChangeGateOutcome = "passed" | "failed" | "undecided";

export function changeGateOutcome(steps: readonly StepRecord[]): ChangeGateOutcome {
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
  steps: readonly StepRecord[];
}>;

export const changeGateReceipt = (judged: JudgedChange, steps: readonly StepRecord[]): ChangeGateReceipt =>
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
