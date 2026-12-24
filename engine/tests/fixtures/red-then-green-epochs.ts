/**
 * The abstract I6 epoch steps the red-then-green property tests share: each
 * step (a behavioral red, an implementation write, a green run, a
 * collection-only red, untrusted runs, legacy facts, ...) renders into the
 * ledger fact the recorder writes, and an independent reference model over
 * the abstract steps states the stop verdict I6 must reach.
 */

import fc from "fast-check";
import { match } from "ts-pattern";
import type {
  RedThenGreenObservation,
  TestFileClassification,
  TestFileResult,
} from "../../src/core/red-then-green-types";
import { parseReportSummary } from "../../src/core/structured-test-report";
import { claudePendingToolCall, type PendingToolCall } from "../../src/core/harness-tool-call";
import { pendingWriteFacts } from "../../src/machine/tool-evidence-recorder";
import type { Evidence, PendingWrites } from "../../src/machine/types";
import { AGENT_COMMAND_ORIGIN } from "../../src/machine/types";

export const ROOT = "/repo";
export const TEST_A = "engine/tests/core/ledger.test.ts";
export const TEST_B = "engine/tests/core/replay.test.ts";
export const IMPL = "engine/src/core/ledger.ts";
export const FIXTURE = "engine/tests/fixtures/ledger-fixtures.ts";
export const OUTSIDE = "engine/src/core/unrelated.ts";

/** How a Vitest run with cwd `engine` names the Task's test files. */
export const REPORTED_A = "tests/core/ledger.test.ts";
export const REPORTED_B = "tests/core/replay.test.ts";
export const REPORTED_UNRELATED = "tests/core/audit.test.ts";

/** The Task edits only files that existed at its first artifact baseline (FR-007). */
export const CLASSIFIED: TestFileClassification = Object.freeze({
  testFiles: Object.freeze([TEST_A, TEST_B]),
  deletedTestFiles: Object.freeze([]),
  testSupportFiles: Object.freeze([]),
  implementationFiles: Object.freeze([IMPL, FIXTURE]),
  createdImplementationFiles: Object.freeze([]),
});
/** The same Task, creating its implementation module (FR-007a). */
export const CREATES_IMPL: TestFileClassification = Object.freeze({ ...CLASSIFIED, createdImplementationFiles: Object.freeze([IMPL]) });
export const classifiedFor = (creates: boolean): TestFileClassification => creates ? CREATES_IMPL : CLASSIFIED;
export const NO_TEST_FILES: TestFileClassification = Object.freeze({ ...CLASSIFIED, testFiles: Object.freeze([]) });

// --- Fact rendering ---

export const passing = (file: string, executed = 2): TestFileResult => ({ file, executed, failed: 0, skipped: 0, collectionError: false });
export const failing = (file: string): TestFileResult => ({ file, executed: 2, failed: 1, skipped: 0, collectionError: false });
export const collectionError = (file: string): TestFileResult => ({ file, executed: 1, failed: 1, skipped: 0, collectionError: true });
/** A Vitest JSON collection error: a failed file entry with no testcase, as a
 *  static import of a module that does not exist yet reports it. */
export const jsonCollectionError = (file: string): TestFileResult => ({ file, executed: 0, failed: 0, skipped: 0, collectionError: true });
/** A file that declares testcases but runs none: every one skipped. */
export const allSkipped = (file: string): TestFileResult => ({ file, executed: 2, failed: 0, skipped: 2, collectionError: false });

type ReportSource = "junit-xml" | "vitest-json";

function summary(results: readonly TestFileResult[] | "unrecorded", source: ReportSource) {
  const listed = results === "unrecorded" ? [passing(REPORTED_A)] : results;
  const total = listed.reduce((sum, { executed }) => sum + executed, 0);
  const failed = listed.reduce((sum, file) => sum + file.failed, 0);
  const parsed = parseReportSummary(total, failed, source, results === "unrecorded" ? undefined : { kind: "recorded", results });
  if (parsed === null) throw new Error("fixture report must reconcile");
  return parsed;
}

export const testRun = (
  command: string,
  exit: number | null,
  results: readonly TestFileResult[] | "unrecorded" | null,
  source: ReportSource = "junit-xml",
): Evidence => ({ kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command, exit, report: results === null ? null : summary(results, source) });

/** The abstract steps an epoch is built from. */
export const STEPS = [
  "red",              // qualifying: a Task test file has a failing testcase
  "collection-red",   // qualifying: the Task test file only fails to collect (JUnit: one synthetic failing testcase)
  "json-collection-red", // qualifying: the same under Vitest JSON (a failed entry with no testcase at all)
  "unrelated-red",    // qualifying: only a file outside the Task fails
  "green",            // qualifying: exit 0, every Task test file passes
  "partial-green",    // qualifying: exit 0, one Task test file unreported
  "empty-green",      // qualifying: exit 0, a Task test file executed nothing
  "skipped-green",    // qualifying: exit 0, a Task test file's testcases were all skipped
  "failing-exit-green", // qualifying report, every file passes, exit 1
  "untrusted-red",    // non-qualifying: no exit code
  "untrusted-green",  // non-qualifying: no exit code
  "reportless",       // non-qualifying: no structured report
  "legacy-red",       // non-qualifying: no per-file results
  "legacy-green",     // non-qualifying: no per-file results
  "fileless-red",     // non-qualifying: exit 1, a report that lists no file (Vitest JSON when a filter matches none)
  "fileless-green",   // non-qualifying: exit 0, a report that lists no file
  "write-test",       // FileWrite to a Task test file
  "write-impl",       // FileWrite (tool) to a Task implementation file
  "shell-write-impl", // FileWrite (shell) to a Task implementation file
  "absolute-write-impl", // FileWrite to an implementation file, absolute under the root
  "write-fixture",    // FileWrite to a fixture from the file_list (an implementation file)
  "write-outside",    // FileWrite to a file outside the file_list
  "foreign-absolute-write", // FileWrite to an absolute path outside the repository
  "read-impl",        // FileRead of an implementation file
] as const;
export type Step = (typeof STEPS)[number];

/** The ledger command a run step at `index` records. */
export const commandAt = (index: number): string => `npm test #${index}`;

export function render(step: Step, index: number): Evidence {
  const command = commandAt(index);
  return match(step)
    .returnType<Evidence>()
    .with("red", () => testRun(command, 1, [failing(REPORTED_A), passing(REPORTED_B)]))
    .with("collection-red", () => testRun(command, 1, [collectionError(REPORTED_A), passing(REPORTED_B)]))
    .with("json-collection-red", () => testRun(command, 1, [jsonCollectionError(REPORTED_A), passing(REPORTED_B)], "vitest-json"))
    .with("unrelated-red", () => testRun(command, 1, [passing(REPORTED_A), passing(REPORTED_B), failing(REPORTED_UNRELATED)]))
    .with("green", () => testRun(command, 0, [passing(REPORTED_A), passing(REPORTED_B)]))
    .with("partial-green", () => testRun(command, 0, [passing(REPORTED_A)]))
    .with("empty-green", () => testRun(command, 0, [passing(REPORTED_A, 0), passing(REPORTED_B)]))
    .with("skipped-green", () => testRun(command, 0, [allSkipped(REPORTED_A), passing(REPORTED_B)]))
    .with("failing-exit-green", () => testRun(command, 1, [passing(REPORTED_A), passing(REPORTED_B)]))
    .with("untrusted-red", () => testRun(command, null, [failing(REPORTED_A), passing(REPORTED_B)]))
    .with("untrusted-green", () => testRun(command, null, [passing(REPORTED_A), passing(REPORTED_B)]))
    .with("reportless", () => testRun(command, 0, null))
    .with("legacy-red", () => testRun(command, 1, "unrecorded"))
    .with("legacy-green", () => testRun(command, 0, "unrecorded"))
    .with("fileless-red", () => testRun(command, 1, [], "vitest-json"))
    .with("fileless-green", () => testRun(command, 0, [], "vitest-json"))
    .with("write-test", () => ({ kind: "FileWrite", path: TEST_A, via: "tool" }))
    .with("write-impl", () => ({ kind: "FileWrite", path: IMPL, via: "tool" }))
    .with("shell-write-impl", () => ({ kind: "FileWrite", path: IMPL, via: "shell" }))
    .with("absolute-write-impl", () => ({ kind: "FileWrite", path: `${ROOT}/${IMPL}`, via: "tool" }))
    .with("write-fixture", () => ({ kind: "FileWrite", path: FIXTURE, via: "tool" }))
    .with("write-outside", () => ({ kind: "FileWrite", path: OUTSIDE, via: "tool" }))
    .with("foreign-absolute-write", () => ({ kind: "FileWrite", path: `/elsewhere/${IMPL}`, via: "tool" }))
    .with("read-impl", () => ({ kind: "FileRead", path: IMPL }))
    .exhaustive();
}

export const renderAll = (steps: readonly Step[]): readonly Evidence[] => steps.map(render);

// --- The reference model, over abstract steps only ---

export const IMPLEMENTATION_WRITES: ReadonlySet<Step> = new Set(["write-impl", "shell-write-impl", "absolute-write-impl", "write-fixture"]);
export const NON_QUALIFYING_RUNS: ReadonlySet<Step> = new Set(["untrusted-red", "untrusted-green", "reportless", "legacy-red", "legacy-green", "fileless-red", "fileless-green"]);
export const WRITE_STEPS: readonly Step[] = ["write-test", "write-impl", "shell-write-impl", "absolute-write-impl", "write-fixture", "write-outside", "foreign-absolute-write"];

function writtenPath(step: Step): string {
  if (step === "write-fixture") return FIXTURE;
  return IMPL;
}

/** The steps that are red: a failing testcase always, a collection error only
 *  when the Task creates an implementation file (FR-007 / FR-007a). */
export const redSteps = (creates: boolean): ReadonlySet<Step> =>
  new Set<Step>(creates ? ["red", "collection-red", "json-collection-red"] : ["red"]);

export function expected(
  steps: readonly Step[],
  classification: TestFileClassification,
  untrustedEvidence: boolean,
  creates = false,
): RedThenGreenObservation {
  if (classification.testFiles.length === 0) return { kind: "unproven", gap: { kind: "no-test-files" } };
  const write = steps.findIndex((step) => IMPLEMENTATION_WRITES.has(step));
  const writeStep = steps[write];
  if (writeStep === undefined) return { kind: "unproven", gap: { kind: "implementation-write-missing" } };
  const untrustedOnly = untrustedEvidence || steps.some((step) => NON_QUALIFYING_RUNS.has(step));
  const isRed = redSteps(creates);
  const red = steps.findIndex((step) => isRed.has(step));
  if (red === -1) return { kind: "unproven", gap: { kind: "red-missing", untrustedOnly } };
  if (red > write) return { kind: "unproven", gap: { kind: "red-after-first-implementation-write" } };
  const green = steps.findIndex((step, index) => index > write && step === "green");
  if (green === -1) return { kind: "unproven", gap: { kind: "green-missing", untrustedOnly } };
  return {
    kind: "shown",
    red: { index: red, command: commandAt(red) },
    implementationWrite: writtenPath(writeStep),
    green: { index: green, command: commandAt(green) },
  };
}

export const stepArb = fc.constantFrom(...STEPS);
export const epochArb = fc.array(stepArb, { maxLength: 12 });

// --- Pending writes, through the minting rule ---

/** The call a step stands for, before it runs, at the repository root. */
function pendingCallOf(step: Step): PendingToolCall {
  const write = (path: string) => claudePendingToolCall("Write", { file_path: path, content: "x" }, ROOT);
  return match(step)
    .returnType<PendingToolCall>()
    .with("write-test", () => write(TEST_A))
    .with("write-impl", () => write(IMPL))
    .with("shell-write-impl", () => claudePendingToolCall("Bash", { command: `printf x > ${IMPL}` }, ROOT))
    .with("absolute-write-impl", () => write(`${ROOT}/${IMPL}`))
    .with("write-fixture", () => write(FIXTURE))
    .with("write-outside", () => write(OUTSIDE))
    .with("foreign-absolute-write", () => write(`/elsewhere/${IMPL}`))
    .with("read-impl", () => claudePendingToolCall("Read", { file_path: IMPL }, ROOT))
    .otherwise(() => claudePendingToolCall("Bash", { command: "npm test" }, ROOT));
}

/**
 * The FileWrite facts a step's call would append, read before it runs by the
 * minting rule itself (`pendingWriteFacts`, the only producer of
 * `PendingWrites`). Paths come back resolved against `ROOT`, as appended.
 */
export const pendingWritesOf = (step: Step): PendingWrites => pendingWriteFacts(pendingCallOf(step));
