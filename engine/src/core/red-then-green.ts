/**
 * The I6 judge: did one attempt epoch show a behavioral red on the Task's test
 * files, then the first write to a Task implementation file, then a green run
 * of every Task test file, in that order (FR-006..FR-012)?
 *
 * Pure, total and deterministic over the ordered ledger facts (AD-5). It never
 * classifies `file_list` itself: the settlement shell hands it a ready
 * `TestFileClassification` (INV-2), and every reported file identity maps to
 * a declared test file only through `attributeReportedFile` (INV-5).
 *
 * The verdict is the last step of one fold (ADR-0124): `readRedThenGreen`
 * says where the epoch stands at its latest fact, and `redThenGreenVerdict`
 * reads the stop verdict from that. The in-flight feedback reads the same
 * progress, so it cannot disagree with the verdict.
 *
 * The first implementation write is witnessed by the ledger (a FileWrite
 * fact) or by the bytes themselves (an engine run whose Run Scope shows an
 * implementation file changed from its pre-implementation bytes, loom#397),
 * so a write made by a script or `sed -i` is a write too.
 *
 * The epoch reading (`readImplementationEpoch`) and the green rule
 * (`isGreenRun`) are shared with the refactor scope's green-baseline judge
 * (`green-baseline.ts`, ADR-0151), which asks the same facts in the other
 * order: a green before the first implementation write. The distill-baseline
 * judge (`distill-baseline.ts`, ADR-0177) shares the epoch reading alone.
 */

import { match, P } from "ts-pattern";
import { normalizePlanPath } from "./plan-path-match";
import { attributeReportedFile, repositoryRelative } from "./report-file-attribution";
import type {
  JudgeRedThenGreenFn,
  RedThenGreenFailureKind,
  RedThenGreenGap,
  RedThenGreenObservation,
  RedThenGreenProgress,
  RedThenGreenReading,
  RunRef,
  TestFileClassification,
  TestFileResult,
} from "./red-then-green-types";
import type { Evidence } from "../machine/types";
import { admitsTestRun, redShowsPreImplementationBytes, runShowsImplementationWrite, type TestEvidencePolicy } from "./test-evidence-policy";

/** The one spelling of the receipt failure-kind prefix every I6 gap mints. */
const RED_THEN_GREEN_FAILURE_PREFIX = "proof:red-then-green-unproven:";

/** The settlement receipt failure kind one I6 gap mints: each gap is its own kind (FR-009). */
export const redThenGreenFailureKind = (gap: RedThenGreenGap): RedThenGreenFailureKind =>
  `${RED_THEN_GREEN_FAILURE_PREFIX}${gap.kind}`;

/** Whether a receipt failure kind is one an I6 gap minted. */
export const isRedThenGreenFailureKind = (kind: string): kind is RedThenGreenFailureKind =>
  kind.startsWith(RED_THEN_GREEN_FAILURE_PREFIX);

type TestRunFact = Extract<Evidence, { kind: "TestRun" }>;

/**
 * A trusted ledger run: an exit code and a parsed report that lists the
 * results of at least one file. `results` carries only the results attributed to a Task
 * test file, keyed by that declared file; `undeclaredResults` the rest, as
 * reported (only the distill-baseline judge reads them, ADR-0177).
 * `overPreImplementationBytes` is
 * the fact the I6 red binding reads (ADR-0127): whether the run ran over each
 * implementation file at its attempt-baseline or proof-baseline bytes. It
 * decides nothing here; `progressOf` asks it of the one red it selects.
 */
export type QualifyingRun = Readonly<{
  ref: RunRef;
  exit: number;
  results: ReadonlyMap<string, readonly TestFileResult[]>;
  undeclaredResults: readonly TestFileResult[];
  overPreImplementationBytes: boolean;
}>;

/**
 * An admitted run that failed and says nothing of any file: a non-zero exit
 * with no recorded per-file results (a compile error, a crashed runner), or a
 * report that lists no file (a filter that matched none). It
 * never qualifies; only the distill-baseline judge reads it (ADR-0177). A run
 * whose exit is unknown is none: nothing shows it failed.
 */
export type UnreportedFailure = Readonly<{ ref: RunRef; exit: number; overPreImplementationBytes: boolean }>;

/** What an epoch is read against: two file lists, each named by the one thing the reading does with it. */
export type EpochFiles = Readonly<{
  /** The files a report's per-file results are attributed to. */
  reportTargets: readonly string[];
  /** The files whose first write ends the pre-implementation code. */
  firstWriteTargets: readonly string[];
}>;

/**
 * The epoch's first write to a Task implementation file, and where it falls
 * among the epoch's runs: a run at ledger index `runsFrom` or later ran after
 * it, every earlier run before it. Two facts witness a write, and the earlier
 * one is the first write:
 * - a ledger FileWrite at index `i` (an Edit/Write tool write, or a Bash
 *   redirect target): `runsFrom` is `i + 1`;
 * - an admitted engine run at index `i` whose Run Scope shows an
 *   implementation file at bytes no pre-implementation baseline holds
 *   (loom#397): the write happened before that run, whatever made it (a
 *   script, `sed -i`, a formatter), so `runsFrom` is `i`, the witnessing run
 *   itself included.
 */
export type ImplementationWrite = Readonly<{ witness: "ledger-write" | "observed-bytes"; path: string; runsFrom: number }>;

/** A write the ledger recorded at index `index`: the runs after it start at the next fact. */
const ledgerWrite = (path: string, index: number): ImplementationWrite =>
  Object.freeze({ witness: "ledger-write", path, runsFrom: index + 1 });

/** A write the run at index `runIndex` observed in the bytes: that run, and every later one, ran after it. */
const observedWrite = (path: string, runIndex: number): ImplementationWrite =>
  Object.freeze({ witness: "observed-bytes", path, runsFrom: runIndex });

/** One epoch's facts, read once into the things the steps consult. */
export type EpochReading = Readonly<{
  qualifyingRuns: readonly QualifyingRun[];
  firstImplementationWrite: ImplementationWrite | null;
  /** The admitted runs that failed with no per-file result, in ledger order. Each is an untrusted run too. */
  unreportedFailures: readonly UnreportedFailure[];
  holdsUntrustedRun: boolean;
}>;

/** Whether `run` ran before the epoch's first implementation write: every run does when the epoch has none. */
export const precedesFirstImplementationWrite = (epoch: EpochReading, run: Pick<QualifyingRun, "ref">): boolean =>
  epoch.firstImplementationWrite === null || run.ref.index < epoch.firstImplementationWrite.runsFrom;

/** One report's per-file results, split by whether each reaches a declared test file. */
type SplitResults = Readonly<{
  declared: ReadonlyMap<string, readonly TestFileResult[]>;
  undeclared: readonly TestFileResult[];
}>;

/** A run's recorded per-file results split by the attribution rule (INV-5), or null for a run whose report records none. */
function splitResults(
  run: Readonly<{ report: TestRunFact["report"] }>,
  testFiles: readonly string[],
  repositoryRoot: string,
): SplitResults | null {
  const files = run.report?.files;
  if (files?.kind !== "recorded") return null;
  const byFile = new Map<string, TestFileResult[]>();
  const undeclared: TestFileResult[] = [];
  for (const result of files.results) {
    const declared = attributeReportedFile(testFiles, result.file, repositoryRoot);
    if (declared === null) undeclared.push(result);
    else byFile.set(declared, [...(byFile.get(declared) ?? []), result]);
  }
  return Object.freeze({ declared: byFile, undeclared: Object.freeze(undeclared) });
}

/**
 * A run's recorded per-file results attributed to the declared `testFiles`
 * (INV-5), keyed by the declared file, or null for a run whose report records
 * no per-file results. A declared file the report did not list has no entry.
 * The test-files-pass rule (`test-files-run-verdict.ts`) reads runs through it too.
 */
export const attributedResults = (
  run: Readonly<{ report: TestRunFact["report"] }>,
  testFiles: readonly string[],
  repositoryRoot: string,
): ReadonlyMap<string, readonly TestFileResult[]> | null => splitResults(run, testFiles, repositoryRoot)?.declared ?? null;

/** `splitResults` of a run that reports at least one file: a report that lists none says no more than one that records none. */
function reportedResults(run: Pick<TestRunFact, "report">, testFiles: readonly string[], repositoryRoot: string): SplitResults | null {
  const results = splitResults(run, testFiles, repositoryRoot);
  return results === null || results.declared.size + results.undeclared.length === 0 ? null : results;
}

/**
 * One epoch read once: its qualifying runs (each with whether it ran over the
 * pre-implementation bytes, ADR-0127), its first write to a Task
 * implementation file (`ImplementationWrite`: a ledger write, or one a run's
 * observed bytes witness), whether it holds a TestRun that did not qualify,
 * and which of those failed with no per-file result (`UnreportedFailure`).
 */
export function readImplementationEpoch(
  events: readonly Evidence[],
  { reportTargets, firstWriteTargets }: EpochFiles,
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): EpochReading {
  const writeTargets = new Map(firstWriteTargets.map((file) => [normalizePlanPath(file), file] as const));
  const qualifyingRuns: QualifyingRun[] = [];
  const unreportedFailures: UnreportedFailure[] = [];
  let firstImplementationWrite: EpochReading["firstImplementationWrite"] = null;
  let holdsUntrustedRun = false;
  // Local accumulation over one ordered pass; nothing escapes but the frozen reading.
  for (const [index, event] of events.entries()) {
    if (event.kind === "FileWrite" && firstImplementationWrite === null) {
      const relative = repositoryRelative(normalizePlanPath(event.path), repositoryRoot);
      const declared = relative === null ? undefined : writeTargets.get(relative);
      if (declared !== undefined) firstImplementationWrite = ledgerWrite(declared, index);
    }
    if (event.kind !== "TestRun") continue;
    const admitted = admitsTestRun(policy, event);
    if (admitted && firstImplementationWrite === null) {
      const written = runShowsImplementationWrite(policy, event, firstWriteTargets);
      if (written !== null) firstImplementationWrite = observedWrite(written, index);
    }
    if (!admitted || event.exit === null) {
      holdsUntrustedRun = true;
      continue;
    }
    const run = {
      ref: Object.freeze({ index, command: event.command }),
      exit: event.exit,
      overPreImplementationBytes: redShowsPreImplementationBytes(policy, event, firstWriteTargets),
    };
    const results = reportedResults(event, reportTargets, repositoryRoot);
    if (results === null) {
      holdsUntrustedRun = true;
      if (run.exit !== 0) unreportedFailures.push(Object.freeze(run));
      continue;
    }
    qualifyingRuns.push(Object.freeze({ ...run, results: results.declared, undeclaredResults: results.undeclared }));
  }
  return Object.freeze({
    qualifyingRuns: Object.freeze(qualifyingRuns),
    firstImplementationWrite,
    unreportedFailures: Object.freeze(unreportedFailures),
    holdsUntrustedRun,
  });
}

/**
 * A behavioral red: some Task test file has a failing testcase that is not a
 * collection error (FR-007), or, when the Task creates an implementation file,
 * fails to collect (FR-007a). A Vitest JSON collection error records no
 * failing testcase at all, so a collection error decides red on its own.
 */
const isRed = (run: QualifyingRun, createsImplementationFile: boolean): boolean =>
  [...run.results.values()].some((results) => results.some(({ failed, collectionError }) =>
    collectionError ? createsImplementationFile : failed > 0));

/**
 * A full green: exit 0, and every Task test file executed, passed and
 * collected (FR-006). "Executed" means ran: a file whose testcases were all
 * skipped (or pending, todo, disabled) declares tests but runs none, so it
 * cannot stand in for a green. It is the one rule for both greens it serves:
 * I6's green after the first implementation write, and a refactor's green
 * baseline before it (`green-baseline.ts`, ADR-0151).
 */
export const isGreenRun = (run: QualifyingRun, testFiles: readonly string[]): boolean =>
  run.exit === 0 && testFiles.every((file) => {
    const results = run.results.get(file) ?? [];
    return results.reduce((sum, { executed, skipped }) => sum + executed - skipped, 0) >= 1 &&
      results.every(({ failed, collectionError }) => failed === 0 && !collectionError);
  });

const unproven = (gap: RedThenGreenGap): RedThenGreenObservation =>
  Object.freeze({ kind: "unproven", gap: Object.freeze(gap) });

const NO_TEST_FILES_READING: RedThenGreenReading = Object.freeze({
  progress: Object.freeze({ kind: "no-test-files" }),
  holdsUntrustedRun: false,
});

/**
 * The epoch's reds, split at its first implementation write: the qualifying
 * red is the first one before the write that ran over the pre-implementation
 * bytes (ADR-0127), the one place that binding is applied. A red before the
 * write that shows no pre-implementation bytes (its scope unobserved, or an
 * implementation file moved while it ran) is an untrusted run, never the red;
 * a red over rewritten bytes is not before the write at all, since it
 * witnesses the write (ADR-0154). A red after the write can never be the
 * qualifying red, so it is not bound: it is the order fault's `laterRed`
 * whatever bytes it ran over. Greens are not bound here: only a red claims
 * the code before the implementation.
 */
type EpochReds = Readonly<{
  qualifying: QualifyingRun | undefined;
  unboundBeforeWrite: boolean;
  afterWrite: QualifyingRun | undefined;
}>;

function redsOf(epoch: EpochReading, classification: TestFileClassification): EpochReds {
  const createsImplementationFile = classification.createdImplementationFiles.length > 0;
  const reds = epoch.qualifyingRuns.filter((run) => isRed(run, createsImplementationFile));
  const beforeWrite = reds.filter((run) => precedesFirstImplementationWrite(epoch, run));
  return Object.freeze({
    qualifying: beforeWrite.find((run) => run.overPreImplementationBytes),
    unboundBeforeWrite: beforeWrite.some((run) => !run.overPreImplementationBytes),
    afterWrite: reds.find((run) => !precedesFirstImplementationWrite(epoch, run)),
  });
}

/** The epoch's progress, read from its qualifying red, its first implementation write and the greens after them. */
function progressOf(epoch: EpochReading, reds: EpochReds, classification: TestFileClassification): RedThenGreenProgress {
  const red = reds.qualifying;
  const write = epoch.firstImplementationWrite;
  const greensFrom = (index: number): QualifyingRun[] =>
    epoch.qualifyingRuns.filter((run) => run.ref.index >= index && isGreenRun(run, classification.testFiles));
  if (write === null) {
    if (red === undefined) return Object.freeze({ kind: "red-owed" });
    return Object.freeze({ kind: "implementation-open", red: red.ref, green: greensFrom(red.ref.index + 1).at(-1)?.ref ?? null });
  }
  if (red === undefined) {
    return Object.freeze({ kind: "order-broken", implementationWrite: write.path, laterRed: reds.afterWrite?.ref ?? null });
  }
  const [green] = greensFrom(write.runsFrom);
  return green === undefined
    ? Object.freeze({ kind: "green-owed", red: red.ref, implementationWrite: write.path })
    : Object.freeze({ kind: "shown", red: red.ref, implementationWrite: write.path, green: green.ref });
}

/**
 * Where one epoch stands on the I6 order at its latest fact (ADR-0124): the
 * one fold both the stop verdict (`judgeRedThenGreen`) and the in-flight
 * feedback (`red-then-green-feedback.ts`) read. Pure, total and deterministic,
 * over the same arguments the judge takes but the Pi-structured flag, which
 * only marks a gap untrusted-only.
 */
export function readRedThenGreen(
  events: readonly Evidence[],
  classification: TestFileClassification,
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): RedThenGreenReading {
  if (classification.testFiles.length === 0) return NO_TEST_FILES_READING;
  const files = { reportTargets: classification.testFiles, firstWriteTargets: classification.implementationFiles };
  const epoch = readImplementationEpoch(events, files, repositoryRoot, policy);
  const reds = redsOf(epoch, classification);
  return Object.freeze({
    progress: progressOf(epoch, reds, classification),
    holdsUntrustedRun: epoch.holdsUntrustedRun || reds.unboundBeforeWrite,
  });
}

/**
 * The stop verdict a reading gives. Gaps follow the frozen precedence:
 * no-test-files > implementation-write-missing > red-missing |
 * red-after-first-implementation-write > green-missing. A red or green step
 * unmet by qualifying runs is `untrustedOnly` when the epoch holds a
 * non-qualifying TestRun or the Task's test result is Pi-structured
 * (`untrustedEvidence`).
 */
export function redThenGreenVerdict(reading: RedThenGreenReading, untrustedEvidence: boolean): RedThenGreenObservation {
  const untrustedOnly = untrustedEvidence || reading.holdsUntrustedRun;
  return match(reading.progress)
    .returnType<RedThenGreenObservation>()
    .with({ kind: "no-test-files" }, () => unproven({ kind: "no-test-files" }))
    .with({ kind: P.union("red-owed", "implementation-open") }, () => unproven({ kind: "implementation-write-missing" }))
    .with({ kind: "order-broken", laterRed: null }, () => unproven({ kind: "red-missing", untrustedOnly }))
    .with({ kind: "order-broken" }, () => unproven({ kind: "red-after-first-implementation-write" }))
    .with({ kind: "green-owed" }, () => unproven({ kind: "green-missing", untrustedOnly }))
    .with({ kind: "shown" }, ({ red, implementationWrite, green }) => Object.freeze({ kind: "shown", red, implementationWrite, green }))
    .exhaustive();
}

/** Judge I6 over one epoch's ordered events: the verdict of its reading. */
export const judgeRedThenGreen: JudgeRedThenGreenFn = (events, classification, repositoryRoot, untrustedEvidence, policy) =>
  redThenGreenVerdict(readRedThenGreen(events, classification, repositoryRoot, policy), untrustedEvidence);
