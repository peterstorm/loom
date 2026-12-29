/**
 * Matrix-test run classification (AD-7; FR-013, FR-016). Only the structured
 * report decides killed, survived and invalid; the exit code and signal only
 * ever turn an otherwise passing report into an infrastructure failure. A run
 * stopped at a limit kills a mutant (and is infrastructure for the baseline); every
 * ambiguous observation is infrastructure, never a kill.
 *
 * | Observation                                   | Mutant                       | Baseline            |
 * |-----------------------------------------------|------------------------------|---------------------|
 * | stopped: its time limit, or memory            | `timed-out` (a kill)         | `baseline-timed-out`|
 * | spawn failed / report missing, unreadable     | infrastructure               | infrastructure      |
 * | ≥1 failing non-collection testcase            | `killed`                     | `red`               |
 * | failures, every one a collection error        | `invalid`                    | `red`               |
 * | no attributed, executed testcase              | `matrix-test-not-collected`  | same                |
 * | only class-level errors (the class ran none)  | `matrix-test-not-collected`  | same                |
 * | every attributed testcase passes, exit 0      | `survived`                   | `green`             |
 * | every one passes, non-zero exit or a signal   | `exit-unexplained-by-report` | same                |
 *
 * Testcases are read against the root the runner ran in (an absolute file
 * inside it becomes relative, `parseJunitTestcasesUnder`), then attributed to
 * the matrix test through the one reported-file rule
 * (`attributeReportedFile`), and collection errors are recognized by the
 * one shared rule (`isCollectionErrorTestcase`). A zero-test entry (a class
 * Surefire ran with no test) is no executed testcase, and a Surefire
 * class-level error names its class and exception wherever it is listed
 * (`reportTestcaseLabel`). The tallied outcomes become a
 * verdict only through `verifiedMutationOf`, which refuses a run whose every
 * generated mutant is invalid (`no-valid-mutants`): such a run carries no
 * mutation evidence, so it is never a verified pass.
 */

import { match, P } from "ts-pattern";
import { failure, isNonEmpty, success, type NonEmpty } from "../orchestration-contract/identity";
import { attributeReportedFile } from "../report-file-attribution";
import { parseJunitTestcasesUnder, type RunRoot } from "../report-run-root";
import {
  classLevelErrorOf,
  describeClassLevelError,
  isCollectionErrorTestcase,
  isFailedReportTestcase,
  reportTestcaseLabel,
  type ReportTestcase,
} from "../structured-test-report";
import { gigabytes } from "../run-memory";
import type {
  BaselineOutcome,
  ClassifyBaselineFn,
  ClassifyMutantRunFn,
  MatrixTestRun,
  MutantOutcome,
  OwnerInfrastructureFailure,
  OwnerInfrastructureFailureKind,
  StoppedRun,
  VerifiedMutation,
  VerifiedMutationFields,
  VerifiedMutationOfFn,
} from "./types";

/** What one run's report says about the matrix test, before the mutant/baseline reading. */
type RunReading =
  | Readonly<{ kind: "stopped"; why: string }>
  | Readonly<{ kind: "infrastructure"; failure: OwnerInfrastructureFailure }>
  | Readonly<{ kind: "failing"; failures: NonEmpty<string>; nonCollection: readonly string[] }>
  | Readonly<{ kind: "passing" }>;

const infrastructure = (kind: OwnerInfrastructureFailureKind, detail: string): RunReading =>
  ({ kind: "infrastructure", failure: { kind, detail } });

/** Whether the engine stopped a run at a limit. */
export const isStoppedRun = (run: MatrixTestRun): run is StoppedRun => run.kind === "timed-out" || run.kind === "out-of-memory";

/** Why the engine stopped a run, as what the run did. */
export function describeStoppedRun(run: StoppedRun): string {
  if (run.kind === "out-of-memory") return `was stopped, holding ${gigabytes(run.heldBytes)} while the machine ran out of memory`;
  const why = run.cutByDeadline === true ? ": the check's own deadline left it no more, so a longer runner timeout would not help" : "";
  return `exceeded its time limit after ${run.elapsedMs} ms${why}`;
}

/** How a runner that ended by itself exited. */
export type RunnerExit = Readonly<{ exitCode: number | null; signal: string | null }>;

/**
 * How a runner that exited as failed did so, or null when it exited clean. It
 * matters only beside a report that names no failure: one it names explains the exit.
 */
export const failedExit = ({ exitCode, signal }: RunnerExit): string | null =>
  exitCode === 0 && signal === null ? null : `the runner exited with code ${String(exitCode)} and signal ${String(signal)}`;

/** An exit as a detail of a note that already says it failed: its code, and the signal when one ended the runner. */
export const describeExit = ({ exitCode, signal }: RunnerExit): string =>
  `exit code ${String(exitCode)}${signal === null ? "" : `, signal ${signal}`}`;

/** The one reading both classifiers share: the report first, the exit only for a passing report. */
function readRun(run: MatrixTestRun, matrixTest: string): RunReading {
  return match(run)
    .when(isStoppedRun, (stopped): RunReading => ({ kind: "stopped", why: describeStoppedRun(stopped) }))
    .with({ kind: "spawn-failed" }, ({ message }) => infrastructure("spawn-failed", `the runner could not start: ${message}`))
    .with({ kind: "exited" }, (exited) => match(exited.report)
      .with({ kind: "missing" }, () => infrastructure("report-missing", `the runner exited (code ${String(exited.exitCode)}, signal ${String(exited.signal)}) without writing its report`))
      .with({ kind: "unreadable" }, ({ reason }) => infrastructure("report-unreadable", `the report could not be read: ${reason}`))
      .with({ kind: "produced" }, ({ bytes, runRoot }) => readReport(bytes, runRoot, exited, matrixTest))
      .exhaustive())
    .exhaustive();
}

/**
 * Whether an entry shows something ran: a test that was not skipped, or a
 * file-level failure (a collection or class-level error). A zero-test entry
 * (a class Surefire ran and found no test in) ran nothing.
 */
const ranInReport = (testcase: ReportTestcase): boolean =>
  match(testcase)
    .with({ kind: "test" }, ({ outcome }) => outcome !== "skipped")
    .with({ kind: "zero-test" }, () => false)
    .with({ kind: P.union("collection-error", "class-level-error") }, () => true)
    .exhaustive();

function readReport(bytes: Uint8Array, runRoot: RunRoot, exited: RunnerExit, matrixTest: string): RunReading {
  const parsed = parseJunitTestcasesUnder(bytes, runRoot);
  if (!parsed.ok) return infrastructure("report-unreadable", `the report does not parse: ${parsed.error.message}`);
  const executed = parsed.value.filter((testcase) =>
    ranInReport(testcase) && attributeReportedFile([matrixTest], testcase.file, null) === matrixTest);
  if (executed.length === 0) {
    return infrastructure("matrix-test-not-collected", `the report holds no executed testcase of ${matrixTest}`);
  }
  // A class that failed outside its tests, and ran none, says nothing of the mutant (ADR-0111).
  const classLevel = executed.flatMap((testcase) => testcase.kind === "class-level-error" ? [classLevelErrorOf(testcase)] : []);
  if (classLevel.length === executed.length) {
    return infrastructure("matrix-test-not-collected", classLevel.map(describeClassLevelError).join("; "));
  }
  const failed = executed.filter(isFailedReportTestcase);
  const failures = failed.map(reportTestcaseLabel);
  if (isNonEmpty(failures)) {
    return { kind: "failing", failures, nonCollection: failed.filter((testcase) => !isCollectionErrorTestcase(testcase)).map(reportTestcaseLabel) };
  }
  const exit = failedExit(exited);
  return exit === null ? { kind: "passing" } : infrastructure("exit-unexplained-by-report", `every testcase of ${matrixTest} passed, but ${exit}`);
}

export const classifyMutantRun: ClassifyMutantRunFn = (run, matrixTest) =>
  match(readRun(run, matrixTest))
    .with({ kind: "stopped" }, (): MutantOutcome => ({ kind: "timed-out" }))
    .with({ kind: "infrastructure" }, ({ failure: cause }): MutantOutcome => ({ kind: "infrastructure", failure: cause }))
    .with({ kind: "failing" }, ({ failures, nonCollection }): MutantOutcome =>
      nonCollection.length > 0 ? { kind: "killed" } : { kind: "invalid", collectionErrors: failures })
    .with({ kind: "passing" }, (): MutantOutcome => ({ kind: "survived" }))
    .exhaustive();

export const classifyBaseline: ClassifyBaselineFn = (run, matrixTest) =>
  match(readRun(run, matrixTest))
    .with({ kind: "stopped" }, ({ why }): BaselineOutcome =>
      ({ kind: "infrastructure", failure: { kind: "baseline-timed-out", detail: `the unmutated matrix test ${matrixTest} ${why}` } }))
    .with({ kind: "infrastructure" }, ({ failure: cause }): BaselineOutcome => ({ kind: "infrastructure", failure: cause }))
    .with({ kind: "failing" }, ({ failures }): BaselineOutcome => ({ kind: "red", failures }))
    .with({ kind: "passing" }, (): BaselineOutcome => ({ kind: "green" }))
    .exhaustive();

const COUNT_FIELDS = ["killed", "timedOut", "invalid", "unmutated"] as const;

export const verifiedMutationOf: VerifiedMutationOfFn = (fields: VerifiedMutationFields) => {
  for (const field of COUNT_FIELDS) {
    const value = fields[field];
    if (!Number.isInteger(value) || value < 0) return failure({ kind: "count-not-a-count", field, value });
  }
  const generated = fields.killed + fields.timedOut + fields.invalid + fields.survivors.length;
  if (!fields.ownerChangedInWave && (generated > 0 || fields.unmutated > 0)) {
    return failure({ kind: "mutants-without-owner-change", generated, unmutated: fields.unmutated });
  }
  // Generated mutants that all failed only to collect carry no evidence either way.
  if (generated > 0 && fields.invalid === generated) return failure({ kind: "no-valid-mutants", generated });
  // The brand's one minting point: the counts were just checked to agree.
  return success(Object.freeze({
    kind: "verified" as const,
    generated,
    killed: fields.killed,
    timedOut: fields.timedOut,
    invalid: fields.invalid,
    survivors: Object.freeze([...fields.survivors]),
    unmutated: fields.unmutated,
    ownerChangedInWave: fields.ownerChangedInWave,
  }) as VerifiedMutation);
};
