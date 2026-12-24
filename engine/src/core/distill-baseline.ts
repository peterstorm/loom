/**
 * The distill-baseline judge (ADR-0177): did a Distill Task's attempt start
 * from code whose tests fail?
 *
 * A distill pass proves it changed no behaviour by the tests that pass before
 * and after it. When they fail before it, the Wave's own code is red: an
 * unchanged scope is then no preserved behaviour worth settling on, and
 * neither is a restored one. So a red baseline fails the pass, whatever the
 * pass did after it.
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
import { precedesFirstImplementationWrite, readImplementationEpoch, type QualifyingRun } from "./red-then-green";
import type { RunRef, TestFileResult } from "./red-then-green-types";
import { repositoryRelative } from "./report-file-attribution";
import type { TestEvidencePolicy } from "./test-evidence-policy";
import { ranTestcases } from "./test-files-run-verdict";

/** What one Distill Task attempt is judged against, read from its TaskGraph. */
export type DistillBaselineQuestion = Readonly<{
  /** The Distill Task's own files: a write to one ends the baseline. */
  scope: readonly string[];
  /** Every file another Task of its Wave declares. A reported test file reaches one through the shared attribution rule. */
  waveFiles: readonly string[];
  /** The acceptance files of each contract the Task runs in the red window of (`pendingAcceptanceFiles`). */
  pendingAcceptanceFiles: readonly string[];
  /** Whether the attempt before this one failed on a red baseline (`owesBaselineRerun`), so this one must show a baseline run. */
  rerunOwed: boolean;
}>;

/**
 * Why the judge refuses the baseline:
 * - `baseline-red`: `files` failed over the starting code; `run` is the
 *   latest baseline run that reports one of them failing;
 * - `baseline-not-rerun`: the attempt before found the baseline red, and this
 *   one made no baseline run, so nothing shows it is green now.
 */
export type JudgedDistillBaselineGap =
  | Readonly<{ kind: "baseline-red"; run: RunRef; files: NonEmpty<string> }>
  | Readonly<{ kind: "baseline-not-rerun" }>;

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

/** Whether a run says anything about a file: a run that skipped its every testcase neither fails nor passes it. */
const decides = (results: readonly TestFileResult[]): boolean => failing(results) || ranTestcases(results) > 0;

/** The declared `file` when the latest run that decides it fails it. */
function redDeclaredFile(runs: readonly QualifyingRun[], file: string): readonly RedFile[] {
  const latest = runs.findLast((run) => decides(run.results.get(file) ?? []));
  return latest !== undefined && failing(latest.results.get(file) ?? []) ? [{ file, run: latest.ref }] : [];
}

/**
 * The files `run` reports failing that no Task of the Wave declares, by
 * repository path where the report shows one. Trimmed, as the stored Proof
 * reads its files back, so two names cannot turn equal there.
 */
const redUndeclaredFiles = (run: QualifyingRun, repositoryRoot: string): readonly RedFile[] =>
  run.undeclaredResults
    .filter((result) => failing([result]))
    .map(({ file }) => ({ file: (repositoryRelative(normalizePlanPath(file), repositoryRoot) ?? file).trim(), run: run.ref }));

function baselineRuns(
  events: readonly Evidence[],
  scope: readonly string[],
  declared: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): readonly QualifyingRun[] {
  const epoch = readImplementationEpoch(events, {
    testFiles: declared, implementationFiles: scope, deletedTestFiles: [], testSupportFiles: [], createdImplementationFiles: [],
  }, repositoryRoot, policy);
  return epoch.qualifyingRuns.filter((run) => precedesFirstImplementationWrite(epoch, run) && run.overPreImplementationBytes);
}

const unproven = (gap: JudgedDistillBaselineGap): DistillBaselineObservation =>
  Object.freeze({ kind: "unproven", gap: Object.freeze(gap) });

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
  const runs = baselineRuns(events, question.scope, declared, repositoryRoot, policy);
  const last = runs.at(-1);
  if (last === undefined) return question.rerunOwed ? unproven({ kind: "baseline-not-rerun" }) : Object.freeze({ kind: "no-baseline-run" });
  const red = [
    ...declared.filter((file) => !pending.has(file)).flatMap((file) => redDeclaredFile(runs, file)),
    ...redUndeclaredFiles(last, repositoryRoot),
  ];
  const files = nonEmpty([...new Set(red.map(({ file }) => file))].sort(compareStrings));
  if (files === null) return Object.freeze({ kind: "not-red", run: last.ref });
  const run = red.map((entry) => entry.run).reduce((latest, ref) => (ref.index > latest.index ? ref : latest));
  return unproven({ kind: "baseline-red", run, files });
}

// --- The settlement receipt's entry ---

const FAILURE_KIND_PREFIX = "proof:distill-baseline-unproven:";

/** The label a red baseline's receipt failure kind starts with; the JSON of a {@link RedBaselineReceiptEntry} follows it. */
const BASELINE_RED_FAILURE_KIND_PREFIX = `${FAILURE_KIND_PREFIX}baseline-red `;

/** The most files one receipt entry or message names; the rest are counted. The stored Proof keeps them all. */
const MAX_NAMED_FILES = 20;

/** The failing files a receipt names, and how many it leaves out. */
export type RedBaselineReceiptEntry = Readonly<{ shown: readonly string[]; omitted: number }>;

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
    .with({ kind: "baseline-not-rerun" }, { kind: "ledger-unavailable" }, ({ kind }) => `${FAILURE_KIND_PREFIX}${kind}`)
    .exhaustive();
}

/** Whether a receipt failure kind records a red distill baseline. */
export const isRedBaselineFailureKind = (kind: string): boolean => kind.startsWith(BASELINE_RED_FAILURE_KIND_PREFIX);

const isFileName = (raw: unknown): raw is string => typeof raw === "string" && raw.trim() !== "";

/** The entry of a failure kind {@link distillBaselineFailureKind} minted for a red baseline, or null for any other text. */
export function parseRedBaselineFailureKind(kind: string): RedBaselineReceiptEntry | null {
  if (!isRedBaselineFailureKind(kind)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(kind.slice(BASELINE_RED_FAILURE_KIND_PREFIX.length));
  } catch {
    return null;
  }
  if (!isRecord(raw) || !hasExactKeys(raw, ["omitted", "shown"])) return null;
  const { omitted, shown } = raw;
  if (!Array.isArray(shown) || !shown.every(isFileName)) return null;
  if (typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0 || shown.length + omitted === 0) return null;
  return Object.freeze({ shown: Object.freeze([...shown]), omitted });
}

// --- What a reader sees ---

/** The failing files as one clause on one line: the first ones by name, the rest counted. */
export function nameRedFiles(files: readonly string[]): string {
  const more = files.length - MAX_NAMED_FILES;
  const named = files.slice(0, MAX_NAMED_FILES).join(", ").replace(/\s+/gu, " ");
  return `${named}${more > 0 ? ` and ${more} more` : ""}`;
}

/** One gap as an operator reads it: its kind, with the failing files of a red baseline. */
export function describeDistillBaselineGap(gap: DistillBaselineGap): string {
  return match(gap)
    .with({ kind: "baseline-red" }, ({ kind, files }) => `${kind} (${nameRedFiles(files)})`)
    .with({ kind: "baseline-not-rerun" }, { kind: "ledger-unavailable" }, ({ kind }) => kind)
    .exhaustive();
}
