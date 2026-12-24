/**
 * The distill-baseline judge (ADR-0177): did a Distill Task's attempt start
 * from code whose tests fail?
 *
 * A distill pass proves it changed no behaviour by the tests that pass before
 * and after it. When they fail before it, the code it starts from is red: an
 * unchanged scope is then no preserved behaviour worth settling on, and
 * neither is a restored one. So a red baseline fails the pass, whatever the
 * pass did after it. The red is usually the Wave's own work, but a failure
 * older than the Wave counts too when the last baseline run reports it.
 *
 * It reads the epoch exactly as I6 and the green baseline do
 * (`readImplementationEpoch`: the same admitted, qualifying runs and the same
 * first write to a scope file, witnessed by the ledger or by a run's observed
 * bytes). A baseline run ran before that write, over the scope's
 * pre-implementation bytes (ADR-0127).
 *
 * Two rules say which failing file counts, because one attempt may run more
 * than once before it edits:
 * - a file a Task of the Wave declares is the Wave's own. It stays red until a
 *   later baseline run passes it, so a narrower run cannot leave it out;
 * - any other file counts only when the LAST baseline run reports it failing.
 *   An unrelated failure in a full-suite run is dropped by a covering run
 *   that passes after it.
 *
 * A baseline run that failed and reported no file at all (a compile error, a
 * crashed runner) refuses the baseline too, until a later baseline run reports
 * its files. A retry of a pass refused for its starting code owes a baseline
 * run, and one that decides each file the attempt before showed red, as long
 * as a Task of the Wave still declares it.
 *
 * Acceptance files still pending in their red window are failures the plan
 * expects, so they never make a baseline red.
 *
 * Pure, total and deterministic over the ordered ledger facts.
 */

import { match } from "ts-pattern";
import type { Evidence } from "../machine/types";
import { nonEmpty, type NonEmpty } from "./orchestration-contract";
import { compareStrings } from "./ordering";
import { hasExactKeys, isRecord } from "./plain-record";
import { normalizePlanPath } from "./plan-path-match";
import { precedesFirstImplementationWrite, readImplementationEpoch, type QualifyingRun, type UnreportedFailure } from "./red-then-green";
import type { RunRef, TestFileResult } from "./red-then-green-types";
import { attributeReportedFile, repositoryRelative } from "./report-file-attribution";
import type { TestEvidencePolicy } from "./test-evidence-policy";
import { ranTestcases } from "./test-files-run-verdict";

/** What the attempt before showed of a refused baseline: the red files its receipt names, none when it names none. */
export type RedBefore = Readonly<{ files: readonly string[] }>;

/** What one Distill Task attempt is judged against, read from its TaskGraph (`distillBaselineQuestion`). */
export type DistillBaselineQuestion = Readonly<{
  /** The Distill Task's own files: a write to one ends the baseline. */
  scope: readonly string[];
  /** Every file another Task of its Wave declares and keeps. A reported test file reaches one through the shared attribution rule. */
  waveFiles: readonly string[];
  /** The acceptance files of each contract the Task runs in the red window of (`pendingAcceptanceFiles`). */
  pendingAcceptanceFiles: readonly string[];
  /** The refused baseline of the attempt before this one, which this one must run again; null when there is none. */
  redBefore: RedBefore | null;
}>;

/**
 * Why the judge refuses the baseline, with this precedence:
 *
 *   baseline-red > baseline-run-failed > baseline-not-rerun
 *
 * - `baseline-red`: `files` failed over the starting code; `run` is the
 *   latest baseline run that reports one of them failing;
 * - `baseline-run-failed`: the last baseline run exited non-zero and reported
 *   no file, so it shows no passing code;
 * - `baseline-not-rerun`: the attempt before was refused for its starting
 *   code, and this one has not shown it green. `files` are the red files a
 *   Task of the Wave still declares that no baseline run decided. It is empty
 *   only when there was no baseline run at all, and the attempt before named
 *   no file a Task of the Wave still declares.
 */
export type JudgedDistillBaselineGap =
  | Readonly<{ kind: "baseline-red"; run: RunRef; files: NonEmpty<string> }>
  | Readonly<{ kind: "baseline-run-failed"; run: RunRef; exit: number }>
  | Readonly<{ kind: "baseline-not-rerun"; files: readonly string[] }>;

/**
 * Every gap a `distill-baseline-unproven` failure names: the judge's, and
 * `ledger-unavailable`, which proof evaluation mints when no judgment reached
 * it and the judge never does.
 */
export type DistillBaselineGap = JudgedDistillBaselineGap | Readonly<{ kind: "ledger-unavailable" }>;

/**
 * The verdict over one epoch. `not-red` names the last baseline run.
 * `no-baseline-run` is no failure: a pass that changes nothing owes no run.
 */
export type DistillBaselineObservation =
  | Readonly<{ kind: "not-red"; run: RunRef }>
  | Readonly<{ kind: "no-baseline-run" }>
  | Readonly<{ kind: "unproven"; gap: JudgedDistillBaselineGap }>;

type RedFile = Readonly<{ file: string; run: RunRef }>;

const failing = (results: readonly TestFileResult[]): boolean =>
  results.some(({ failed, collectionError }) => failed > 0 || collectionError);

/** The latest run that says anything about the declared `file`: a run that skipped its every testcase neither fails nor passes it. */
const latestDeciding = (runs: readonly QualifyingRun[], file: string): QualifyingRun | undefined =>
  runs.findLast(({ results }) => {
    const reported = results.get(file) ?? [];
    return failing(reported) || ranTestcases(reported) > 0;
  });

/** The declared `file` when the latest run that decides it fails it. */
function redDeclaredFile(runs: readonly QualifyingRun[], file: string): readonly RedFile[] {
  const latest = latestDeciding(runs, file);
  return latest !== undefined && failing(latest.results.get(file) ?? []) ? [{ file, run: latest.ref }] : [];
}

/**
 * The files `run` reports failing that no Task of the Wave declares, by
 * repository path where the report shows one. Trimmed, as the stored Proof
 * reads its files back, so two names cannot turn equal there. A result that
 * could be a pending acceptance file is left out, even when its relative path
 * matches another declared file as well and so was attributed to neither.
 */
const redUndeclaredFiles = (run: QualifyingRun, pending: ReadonlySet<string>, repositoryRoot: string): readonly RedFile[] =>
  run.undeclaredResults
    .filter((result) => failing([result]))
    .filter(({ file }) => ![...pending].some((acceptance) => attributeReportedFile([acceptance], file, repositoryRoot) !== null))
    .map(({ file }) => ({ file: (repositoryRelative(normalizePlanPath(file), repositoryRoot) ?? file).trim(), run: run.ref }));

/** The runs over the starting code: those that report files, and the failure that followed them all when the last one reported none. */
type BaselineRuns = Readonly<{ reported: readonly QualifyingRun[]; failedLast: UnreportedFailure | null }>;

function baselineRuns(
  events: readonly Evidence[],
  scope: readonly string[],
  declared: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): BaselineRuns {
  const epoch = readImplementationEpoch(events, { reportTargets: declared, firstWriteTargets: scope }, repositoryRoot, policy);
  const overStartingCode = (run: Pick<QualifyingRun, "ref" | "overPreImplementationBytes">): boolean =>
    precedesFirstImplementationWrite(epoch, run) && run.overPreImplementationBytes;
  const reported = epoch.qualifyingRuns.filter(overStartingCode);
  const failed = epoch.unreportedFailures.findLast(overStartingCode);
  const lastReported = reported.at(-1)?.ref.index ?? -1;
  return { reported, failedLast: failed !== undefined && failed.ref.index > lastReported ? failed : null };
}

/** The red files, or null for none, with the latest run that shows one of them failing. */
function redGap(red: readonly RedFile[]): JudgedDistillBaselineGap | null {
  const files = nonEmpty([...new Set(red.map(({ file }) => file))].sort(compareStrings));
  if (files === null) return null;
  const run = red.map((entry) => entry.run).reduce((latest, ref) => (ref.index > latest.index ? ref : latest));
  return { kind: "baseline-red", run, files };
}

const runFailedGap = (failed: UnreportedFailure | null): JudgedDistillBaselineGap | null =>
  failed === null ? null : { kind: "baseline-run-failed", run: failed.ref, exit: failed.exit };

/** What a retry still owes: a baseline run at all, and one that decides each file `redBefore` names that is still in `waveOwn`. */
function rerunGap(runs: readonly QualifyingRun[], redBefore: RedBefore | null, waveOwn: readonly string[]): JudgedDistillBaselineGap | null {
  if (redBefore === null) return null;
  const before = new Set(redBefore.files.map(normalizePlanPath));
  const files = waveOwn.filter((file) => before.has(file) && latestDeciding(runs, file) === undefined).sort(compareStrings);
  return runs.length > 0 && files.length === 0 ? null : { kind: "baseline-not-rerun", files: Object.freeze(files) };
}

/**
 * Judge the baseline over one epoch's ordered events. `policy` is the
 * TaskGraph's test-evidence policy, the one admission rule I6 reads too.
 */
export function judgeDistillBaseline(
  events: readonly Evidence[],
  question: DistillBaselineQuestion,
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): DistillBaselineObservation {
  const pending = new Set(question.pendingAcceptanceFiles.map(normalizePlanPath));
  // Each path once: the attribution rule credits a suffix match only when it is the only one.
  const declared = [...new Set([...question.waveFiles.map(normalizePlanPath), ...pending])];
  const waveOwn = declared.filter((file) => !pending.has(file));
  const { reported, failedLast } = baselineRuns(events, question.scope, declared, repositoryRoot, policy);
  const last = reported.at(-1);
  // A failure that reported no file ran after `last`, so an undeclared file fails in no last run then.
  const undeclared = last === undefined || failedLast !== null ? [] : redUndeclaredFiles(last, pending, repositoryRoot);
  const gap = redGap([...waveOwn.flatMap((file) => redDeclaredFile(reported, file)), ...undeclared])
    ?? runFailedGap(failedLast)
    ?? rerunGap(reported, question.redBefore, waveOwn);
  if (gap !== null) return Object.freeze({ kind: "unproven", gap: Object.freeze(gap) });
  return Object.freeze(last === undefined ? { kind: "no-baseline-run" } : { kind: "not-red", run: last.ref });
}

// --- The settlement receipt's entry ---

const FAILURE_KIND_PREFIX = "proof:distill-baseline-unproven:";

/** The label a red baseline's receipt failure kind starts with; the JSON of a {@link RedBaselineReceiptEntry} follows it. */
const BASELINE_RED_FAILURE_KIND_PREFIX = `${FAILURE_KIND_PREFIX}baseline-red `;

/** The receipt failure kind of a baseline run that failed and reported no file. */
const BASELINE_RUN_FAILED_FAILURE_KIND = `${FAILURE_KIND_PREFIX}baseline-run-failed`;

/** The most files one receipt entry or message names; the rest are counted. The stored Proof keeps them all. */
const MAX_NAMED_FILES = 20;

/** A count of at least one file. Only {@link isFileCount} mints it. */
type FileCount = number & { readonly __brand: "FileCount" };

/** The failing files a receipt names, and how many it leaves out. An entry that names none leaves out at least one. */
export type RedBaselineReceiptEntry =
  | Readonly<{ shown: NonEmpty<string>; omitted: number }>
  | Readonly<{ shown: readonly []; omitted: FileCount }>;

/** What one receipt failure kind records of a refused baseline that a retry must run again. */
export type RefusedBaselineRecord =
  | Readonly<{ kind: "red-files"; entry: RedBaselineReceiptEntry }>
  | Readonly<{ kind: "run-failed" }>
  /** A red baseline whose entry cannot be read: a run is still owed. */
  | Readonly<{ kind: "unreadable" }>;

function redBaselineFailureKind(files: NonEmpty<string>, maxLength: number): string {
  const encoded = (shown: number): string =>
    `${BASELINE_RED_FAILURE_KIND_PREFIX}${JSON.stringify({ omitted: files.length - shown, shown: files.slice(0, shown) })}`;
  const counts = Array.from({ length: Math.min(files.length, MAX_NAMED_FILES) }, (_, index) => index + 1);
  return encoded(counts.findLast((shown) => encoded(shown).length <= maxLength) ?? 0);
}

/** The receipt failure kind one gap mints, at most `maxLength` characters: each gap is its own kind, and a red baseline carries its files. */
export function distillBaselineFailureKind(gap: DistillBaselineGap, maxLength: number): string {
  return match(gap)
    .with({ kind: "baseline-red" }, ({ files }) => redBaselineFailureKind(files, maxLength))
    .with({ kind: "baseline-run-failed" }, () => BASELINE_RUN_FAILED_FAILURE_KIND)
    .with({ kind: "baseline-not-rerun" }, { kind: "ledger-unavailable" }, ({ kind }) => `${FAILURE_KIND_PREFIX}${kind}`)
    .exhaustive();
}

const isFileName = (raw: unknown): raw is string => typeof raw === "string" && raw.trim() !== "";

const isCount = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0;

const isFileCount = (raw: unknown): raw is FileCount => isCount(raw) && raw > 0;

function parseReceiptEntry(json: string): RedBaselineReceiptEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !hasExactKeys(raw, ["omitted", "shown"])) return null;
  const { omitted, shown } = raw;
  if (!Array.isArray(shown) || !shown.every(isFileName)) return null;
  const named = nonEmpty(shown);
  if (named !== null) return isCount(omitted) ? Object.freeze({ shown: named, omitted }) : null;
  return isFileCount(omitted) ? Object.freeze({ shown: [] as const, omitted }) : null;
}

/** What a receipt failure kind records of a baseline refused for its starting code, or null for any other kind. */
export function parseRedBaselineFailureKind(kind: string): RefusedBaselineRecord | null {
  if (kind === BASELINE_RUN_FAILED_FAILURE_KIND) return Object.freeze({ kind: "run-failed" });
  if (!kind.startsWith(BASELINE_RED_FAILURE_KIND_PREFIX)) return null;
  const entry = parseReceiptEntry(kind.slice(BASELINE_RED_FAILURE_KIND_PREFIX.length));
  return Object.freeze(entry === null ? { kind: "unreadable" } : { kind: "red-files", entry });
}

/** The refused baseline `failureKinds` record, or null when they record none. An entry that names no file still owes a run. */
export function redBeforeOf(failureKinds: readonly string[]): RedBefore | null {
  const records = failureKinds.map(parseRedBaselineFailureKind).filter((record) => record !== null);
  if (records.length === 0) return null;
  return Object.freeze({ files: Object.freeze(records.flatMap((record) => (record.kind === "red-files" ? record.entry.shown : []))) });
}

// --- What a reader sees ---

/** The failing files as one clause on one line: the first ones by name, the rest counted. */
export function nameRedFiles(files: readonly string[]): string {
  const more = files.length - MAX_NAMED_FILES;
  const named = files.slice(0, MAX_NAMED_FILES).join(", ").replace(/\s+/gu, " ");
  return `${named}${more > 0 ? ` and ${more} more` : ""}`;
}

/** One gap as an operator reads it: its kind, with the files it names or the exit code of the failed run. */
export function describeDistillBaselineGap(gap: DistillBaselineGap): string {
  return match(gap)
    .with({ kind: "baseline-red" }, ({ kind, files }) => `${kind} (${nameRedFiles(files)})`)
    .with({ kind: "baseline-run-failed" }, ({ kind, exit }) => `${kind} (exit ${exit}, no test results)`)
    .with({ kind: "baseline-not-rerun" }, ({ kind, files }) => (files.length === 0 ? kind : `${kind} (${nameRedFiles(files)})`))
    .with({ kind: "ledger-unavailable" }, ({ kind }) => kind)
    .exhaustive();
}
