/**
 * Engine-run test evidence (loom#198, Cause 1): the receipt `helper run-tests`
 * prints after running a frozen Verification Manifest's `affectedRunner`, the
 * engine-run binding it carries into the ledger, and the one rule that turns
 * each back into facts.
 *
 * A Task's test evidence is what the engine ran, not what an agent's shell
 * text looks like: the helper chooses the runner (the frozen manifest's),
 * the report path (the manifest's), and the files (the Task's test files the
 * agent names), and it prints the receipt last, after the runner has exited
 * and its process tree is gone. The runner's own output is printed to stderr
 * before it, so a test printing a forged receipt line cannot reach the
 * receipt slot, which is the LAST non-empty output line, even where a
 * harness merges the two streams (Pi).
 *
 * The receipt binds the run to the canonical repository root it ran in and
 * the frozen manifest digest it ran under (`EngineRunBinding`); settlement
 * admits it only when both are its own TaskGraph's (`test-evidence-policy.ts`).
 * The receipt and the ledger's TestRun origin parse that binding through
 * `parseEngineRunBinding`, so the two can never disagree on its grammar.
 *
 * Pure: formatting and parsing only.
 */

import { match } from "ts-pattern";
import { hasExactKeys, isRecord, type UnknownRecord } from "./plain-record";
import { missingReportFact, REPORT_REMEDY, type MissingReport } from "./missing-report";
import { readReceiptLine } from "./receipt-line";
import {
  describeTestRunSummaryRefusal,
  parseReportSource,
  parseReportSummary,
  readTestReportText,
  readTestRunSummary,
  runnerCrashSummary,
  type TestReportRead,
  type TestReportSummary,
  type TestRunSummaryRead,
  type TestRunSummaryRefusal,
} from "./structured-test-report";
import { nonEmpty } from "./orchestration-contract/identity";
import { parseTestcaseComparisons, type TestcaseComparisons } from "./testcase-comparison";
import { decodeRunScope, runScopeWire, unobserved, type RunScope } from "./run-scope";

/** The receipt line's fixed prefix; the JSON receipt follows it on the same line. */
export const ENGINE_TEST_RUN_RECEIPT_PREFIX = "LOOM_TEST_RUN_RECEIPT " as const;

const RECEIPT_KIND = "loom-engine-test-run" as const;
/**
 * Schema 2 adds `testcases` (ADR-0118); schema 3 adds `scope`, the Run Scope
 * (ADR-0127). A schema 1 or 2 receipt, printed by the helper of an earlier
 * engine, still parses: comparing nothing where it carries no comparisons,
 * and with its scope `unobserved`, so it shows no bytes.
 */
const RECEIPT_SCHEMA_VERSION = 3 as const;
const SCHEMA_1_KEYS: readonly string[] = Object.freeze(
  ["schemaVersion", "kind", "repositoryRoot", "manifestDigest", "files", "exit", "report"],
);
const SCHEMA_2_KEYS: readonly string[] = Object.freeze([...SCHEMA_1_KEYS, "testcases"]);
const RECEIPT_KEYS: readonly string[] = Object.freeze([...SCHEMA_2_KEYS, "scope"]);
const KEYS_BY_SCHEMA: ReadonlyMap<unknown, readonly string[]> = new Map<unknown, readonly string[]>([
  [1, SCHEMA_1_KEYS],
  [2, SCHEMA_2_KEYS],
  [RECEIPT_SCHEMA_VERSION, RECEIPT_KEYS],
]);
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** What an engine run is bound to: the canonical repository root it ran in and the frozen manifest it ran under. */
export type EngineRunBinding = Readonly<{
  repositoryRoot: string;
  manifestDigest: string;
}>;

type Parsed<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: string }>;

/**
 * The binding a record's `repositoryRoot` and `manifestDigest` fields name: an
 * absolute root and a sha256 digest, or why not. The caller checks the
 * record's own key set and decides what a refusal means: the receipt parse
 * refuses the receipt, the ledger parse falls back to `agent-command`.
 */
export function parseEngineRunBinding(record: Readonly<UnknownRecord>): Parsed<EngineRunBinding> {
  const { repositoryRoot, manifestDigest } = record;
  if (typeof repositoryRoot !== "string" || !repositoryRoot.startsWith("/")) return { ok: false, error: "repositoryRoot must be absolute" };
  if (typeof manifestDigest !== "string" || !SHA256_HEX.test(manifestDigest)) return { ok: false, error: "manifestDigest must be a sha256 digest" };
  return { ok: true, value: Object.freeze({ repositoryRoot, manifestDigest }) };
}

/**
 * One engine run as the helper observed it. `exit` is the runner's own exit;
 * `report` is the parsed report, a `runner-crash` summary when the runner
 * exited non-zero without one, or null when no trusted summary exists (a
 * zero exit without a report). `testcases` holds the baseline comparison of
 * each named file that got one (ADR-0118), and is absent when none did: the
 * wire writes that as `[]`, and the parse reads `[]` back as absent. `scope`
 * is what the helper observed of every live attempt's scope bytes around the
 * run (ADR-0127): `unobserved` on a receipt of an earlier schema.
 */
export type EngineTestRunReceipt = EngineRunBinding & Readonly<{
  files: readonly string[];
  exit: number;
  report: TestReportSummary | null;
  testcases?: TestcaseComparisons;
  scope: RunScope;
}>;

export type EngineTestRunReceiptParse = Parsed<EngineTestRunReceipt>;

const refused = (error: string): EngineTestRunReceiptParse => Object.freeze({ ok: false, error });

/** The receipt line for one run: the prefix, then the receipt as compact JSON. */
export function formatEngineTestRunReceipt(receipt: EngineTestRunReceipt): string {
  return `${ENGINE_TEST_RUN_RECEIPT_PREFIX}${JSON.stringify({
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: RECEIPT_KIND,
    repositoryRoot: receipt.repositoryRoot,
    manifestDigest: receipt.manifestDigest,
    files: receipt.files,
    exit: receipt.exit,
    report: receipt.report,
    testcases: receipt.testcases ?? [],
    scope: runScopeWire(receipt.scope),
  })}`;
}

/** The Run Scope of a receipt: re-minted strictly on schema 3, `unobserved` on an earlier schema, which carries none. */
function parseReceiptScope(raw: Readonly<Record<string, unknown>>): Parsed<RunScope> {
  return raw.schemaVersion === RECEIPT_SCHEMA_VERSION
    ? decodeRunScope(raw.scope)
    : { ok: true, value: unobserved(`a schema ${String(raw.schemaVersion)} receipt carries no run scope`) };
}

/**
 * The comparisons of a receipt, as its `testcases` field: none on schema 1,
 * nor for schema 2's `[]`; otherwise each re-minted, and each naming a file
 * the run named.
 */
function parseReceiptTestcases(
  raw: Readonly<Record<string, unknown>>,
  files: readonly string[],
): Parsed<Readonly<{ testcases?: TestcaseComparisons }>> {
  if (raw.schemaVersion === 1) return { ok: true, value: {} };
  const parsed = parseTestcaseComparisons(raw.testcases);
  if (parsed === null) return { ok: false, error: "testcases must be well-formed baseline comparisons, one per file" };
  if (!parsed.every(({ file }) => files.includes(file))) return { ok: false, error: "testcases may compare only a file the run named" };
  const comparisons = nonEmpty(parsed);
  return { ok: true, value: comparisons === null ? {} : { testcases: comparisons } };
}

/**
 * A wire report re-minted through the sole summary constructor, or why not.
 * A `runner-crash` report is only ever the summary of a non-zero exit.
 */
function parseReceiptReport(raw: unknown, exit: number): Parsed<TestReportSummary | null> {
  if (raw === null) return { ok: true, value: null };
  if (!isRecord(raw)) return { ok: false, error: "report must be an object or null" };
  const source = parseReportSource(raw.source);
  const summary = source === null ? null : parseReportSummary(raw.total, raw.failed, source, raw.files);
  if (summary === null) return { ok: false, error: "report is not a reconciled report summary" };
  return summary.source === "runner-crash" && exit === 0
    ? { ok: false, error: "a runner-crash report needs a non-zero exit" }
    : { ok: true, value: summary };
}

/**
 * The receipt on the LAST non-empty line of `stdout`, or why there is none.
 * Exact keys, the engine-run binding (`parseEngineRunBinding`), a non-empty
 * list of distinct files, an integer exit and a report re-minted through
 * `parseReportSummary`. Anything else is refused whole.
 */
export function parseEngineTestRunReceipt(stdout: string): EngineTestRunReceiptParse {
  const line = readReceiptLine(stdout, ENGINE_TEST_RUN_RECEIPT_PREFIX, "an engine test-run receipt");
  if (!line.ok) return refused(line.error);
  const raw = line.value;
  const keys = KEYS_BY_SCHEMA.get(raw.schemaVersion);
  if (keys === undefined || raw.kind !== RECEIPT_KIND) return refused("the receipt tag is not recognized");
  if (!hasExactKeys(raw, keys)) return refused(`the receipt must carry exactly ${keys.join(", ")}`);
  const binding = parseEngineRunBinding(raw);
  if (!binding.ok) return refused(binding.error);
  const { files, exit } = raw;
  if (!Array.isArray(files) || files.length === 0 || files.some((file) => typeof file !== "string" || file === "")) {
    return refused("files must be a non-empty list of paths");
  }
  if (new Set(files).size !== files.length) return refused("files must be distinct");
  if (typeof exit !== "number" || !Number.isSafeInteger(exit)) return refused("exit must be an integer");
  const report = parseReceiptReport(raw.report, exit);
  if (!report.ok) return refused(report.error);
  const named = Object.freeze([...(files as string[])]);
  const testcases = parseReceiptTestcases(raw, named);
  if (!testcases.ok) return refused(testcases.error);
  const scope = parseReceiptScope(raw);
  if (!scope.ok) return refused(scope.error);
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      ...binding.value,
      files: named,
      exit,
      report: report.value,
      ...testcases.value,
      scope: scope.value,
    }),
  });
}

/**
 * What a finished runner left at the manifest's report path: the text of its
 * report, or no new report.
 */
export type LeftReport = Readonly<{ kind: "text"; path: string; text: string }> | MissingReport;

/**
 * The report one finished engine run yields, from the runner's exit and what
 * it left at its report path. `summary` is what the receipt carries:
 * - `summarized`: the report itself, when it parses as JUnit XML or Vitest
 *   JSON, whatever the exit: the judge reads failing testcases and the exit
 *   together;
 * - `refused`: the runner left a report no TestRun summary comes from, and why
 *   (`TestRunSummaryRefusal`, worded by `describeTestRunSummaryRefusal`), so
 *   the operator learns what is wrong with it rather than only that it is
 *   unreadable;
 * - `empty`: the runner left a file with nothing in it, at `path`;
 * - `absent`: the runner left no report, and `missing` says what is there.
 * Without a summarized report, `summary` is a `runner-crash` summary when the
 * runner exited non-zero, so a red whose runner could not even load the files
 * still counts under the collection-error rule and can never be a green; and
 * null otherwise: an exit 0 with no readable report proves nothing.
 */
export type EngineRunReport =
  | Readonly<{ kind: "summarized"; summary: TestReportSummary }>
  | Readonly<{ kind: "refused"; refusal: TestRunSummaryRefusal; summary: TestReportSummary | null }>
  | Readonly<{ kind: "empty"; path: string; summary: TestReportSummary | null }>
  | Readonly<{ kind: "absent"; missing: MissingReport; summary: TestReportSummary | null }>;

/** A report read in the format it is (any format, when it is no report): never refused as the other one. */
const ownFormatSummary = (read: TestReportRead): TestRunSummaryRead =>
  readTestRunSummary(read, read.kind === "report" || read.kind === "ambiguous" ? read.report.source : "junit-xml");

export function readEngineRunReport(files: readonly string[], exit: number, left: LeftReport): EngineRunReport {
  const crash = exit === 0 ? null : runnerCrashSummary(files);
  if (left.kind === "missing") return Object.freeze({ kind: "absent", missing: left, summary: crash });
  if (left.text.trim() === "") return Object.freeze({ kind: "empty", path: left.path, summary: crash });
  const summary = ownFormatSummary(readTestReportText(left.text));
  return summary.ok
    ? Object.freeze({ kind: "summarized", summary: summary.value })
    : Object.freeze({ kind: "refused", refusal: summary.error, summary: crash });
}

/** What a run without a summarized report counts as. */
const countsAs = (summary: TestReportSummary | null): string =>
  `the run counts as ${summary === null ? "having no readable report" : "a runner crash"}`;

/** The same for a run that wrote no report; the remedy only after exit 0, because a crash is explained by the runner's own output. */
const withoutReport = (fact: string, summary: TestReportSummary | null): string =>
  `${fact}; ${countsAs(summary)}${summary === null ? `, which proves nothing: ${REPORT_REMEDY}` : ""}`;

/**
 * What the operator is told when no summary comes from the run: why, and what
 * the run counts as instead. Null when the report was summarized.
 */
export const engineRunReportNotice = (report: EngineRunReport): string | null =>
  match(report)
    .with({ kind: "refused" }, ({ refusal, summary }) =>
      `the runner's report ${describeTestRunSummaryRefusal(refusal)}; ${countsAs(summary)}`)
    .with({ kind: "empty" }, ({ path, summary }) => withoutReport(`the runner's report ${path} is empty`, summary))
    .with({ kind: "absent" }, ({ missing, summary }) => withoutReport(`the runner wrote no report: ${missingReportFact(missing)}`, summary))
    .with({ kind: "summarized" }, () => null)
    .exhaustive();
