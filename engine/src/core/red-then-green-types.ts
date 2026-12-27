/**
 * The surface of I6, the red-then-green proof obligation: the per-file results
 * a TestRun fact carries from its structured report, the split of a Task's
 * `file_list` into test and implementation files, the epoch ledger the
 * settlement shell hands the judge, the judge's verdict, and the judge's pure
 * signature, and the in-flight progress reading the verdict is derived from
 * (ADR-0124). No logic lives here. It is Acceptance Contract CT-1's types
 * file: it re-exports `TestFileResult` and `TestReportFiles` from their owner,
 * `structured-test-report.ts`, and the proof core imports the rest.
 *
 * Facts only. A TestRun fact records what its report listed; whether that run
 * was red or green for a Task is judged at read time from the ordered facts
 * and the frozen Task data, never stored.
 */

import type { Evidence } from "../machine/types";
import type { TestEvidencePolicy } from "./test-evidence-policy";

// --- Per-file TestRun results (FR-001..FR-004) ---

/** One test file as its structured report lists it, and the per-file results
 *  of one report summary. Their owner, the report parser, documents both. */
export type { TestFileResult, TestReportFiles } from "./structured-test-report";

// --- Test-file classification (FR-013, FR-014) ---

/**
 * A Task's `file_list`, partitioned by the frozen Test-File Classification.
 * Every entry is in exactly one of `testFiles`, `deletedTestFiles`,
 * `testSupportFiles` and `implementationFiles`, in `file_list` order: a test
 * file matches a frozen suffix; a Test Support File (ADR-0152) matches none
 * but sits under a frozen test support root (a fixture, a builder, a test
 * resource); every other entry is an implementation file. A Test Support File
 * is neither: no run must execute it, and writing it is test work, never an
 * implementation write. `deletedTestFiles` are the test files that are
 * Declared Deletions the caller reads as gone (loom#340): no run must pass
 * them. `createdImplementationFiles` are the implementation files the Task
 * creates (FR-007a): those its Task-level `artifact_baseline` records as
 * missing, in `file_list` order.
 *
 * `classifyTaskFiles` is its one constructor: the lists it makes partition one
 * `file_list`, and the created files are implementation files. The mark refuses
 * a literal and a plain object spread. It does not refuse every copy: an
 * `Object.assign`, a spread of a generic and a structured clone keep the type.
 */
export type TestFileClassification = ClassifiedFiles & Readonly<{
  testFiles: readonly string[];
  deletedTestFiles: readonly string[];
  testSupportFiles: readonly string[];
  implementationFiles: readonly string[];
  createdImplementationFiles: readonly string[];
}>;

/** A type-only mark. A private member, because a spread drops it, where it would copy a brand property. */
declare class ClassifiedFiles { private readonly classifiedFiles: true }

// --- The epoch ledger the settlement shell observes ---

/**
 * One attempt epoch's ledger as the settlement shell read it, on either
 * harness. `read` carries the epoch's events in ledger order, duplicate
 * deliveries already dropped by the fold boundary. `unreadable` is an
 * infrastructure fact: it settles as `implementation-observation-unavailable`
 * and never consumes semantic retry budget.
 */
export type LedgerObservation =
  | Readonly<{ kind: "read"; events: readonly Evidence[] }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

// --- The I6 judgment (FR-006..FR-012) ---

/**
 * A qualifying TestRun the judgment relied on. `index` is the run's 0-based
 * position in the epoch's ordered events (`LedgerObservation.events`), so the
 * reference names one fact of that epoch; `command` is that fact's command.
 *
 * A qualifying run has `exit !== null`, a non-null report, and recorded
 * per-file results. Nothing else counts for red or green, on either harness
 * and under every proof evaluation policy.
 */
export type RunRef = Readonly<{ index: number; command: string }>;

/**
 * The one step I6 found unmet, reported with this precedence:
 *
 *   no-test-files
 *     > implementation-write-missing
 *     > red-missing | red-after-first-implementation-write
 *     > green-missing
 *
 * `red-missing`: no qualifying run shows a behavioral red in a Task test file
 * (a failing testcase, or under FR-007a a collection error in a Task that
 * creates an implementation file).
 * `red-after-first-implementation-write`: a qualifying red exists, but only
 * after the first write to a Task implementation file. `untrustedOnly` is true
 * when the step is unmet by qualifying runs while the epoch holds a
 * non-qualifying TestRun or the Task's test result has `pi-structured`
 * provenance: only trusted ledger runs qualify.
 *
 * `ledger-unavailable` is minted by proof evaluation, never by the judge: no
 * `LedgerObservation` reached it at all. That is the stored-evidence
 * reconcile path, which reads no ledger and has no earlier satisfied I6
 * result to carry forward. It is distinct from an `unreadable` observation,
 * which settles as `implementation-observation-unavailable` before any
 * judgment and never mints a gap.
 */
export type RedThenGreenGap =
  | Readonly<{ kind: "no-test-files" }>
  | Readonly<{ kind: "implementation-write-missing" }>
  | Readonly<{ kind: "red-missing"; untrustedOnly: boolean }>
  | Readonly<{ kind: "red-after-first-implementation-write" }>
  | Readonly<{ kind: "green-missing"; untrustedOnly: boolean }>
  | Readonly<{ kind: "ledger-unavailable" }>;

/**
 * The I6 verdict over one epoch. `shown` names the three facts in order: the
 * first qualifying behavioral red on a Task test file (a failing testcase
 * that is not a collection error, or, when the Task creates an implementation
 * file, a collection error: FR-007a), the first write to a Task
 * implementation file after it (a FileWrite, tool or shell, or a write an
 * admitted run's observed bytes witness: ADR-0154), and the first qualifying
 * green at or after that write, which exits 0 and attributes every Task
 * test file with at least one testcase that ran (`executed - skipped >= 1`),
 * `failed === 0` and no collection error.
 */
export type RedThenGreenObservation =
  | Readonly<{ kind: "shown"; red: RunRef; implementationWrite: string; green: RunRef }>
  | Readonly<{ kind: "unproven"; gap: RedThenGreenGap }>;

/**
 * Where one attempt epoch stands on the I6 order at its latest fact: the one
 * reading the stop verdict and the in-flight feedback both take
 * (`readRedThenGreen`, ADR-0124), so the two cannot disagree.
 *
 * - `red-owed`: no write to a Task implementation file and no qualifying red
 *   yet. The next implementation write breaks the order.
 * - `implementation-open`: a qualifying red, and no implementation write yet.
 *   `green` is the latest qualifying green after the red: with no write
 *   between them it proves nothing.
 * - `order-broken`: the first implementation write preceded every qualifying
 *   red. No later fact repairs the epoch; `laterRed` is the first red after
 *   the write, if one came, whatever bytes it ran over: only the qualifying
 *   red, which comes before the write, is bound to the pre-implementation
 *   bytes (ADR-0127).
 * - `green-owed`: the red, then the first implementation write, and no
 *   qualifying green after it yet.
 * - `shown`: the three facts in order, as the stop verdict shows them.
 */
export type RedThenGreenProgress =
  | Readonly<{ kind: "no-test-files" }>
  | Readonly<{ kind: "red-owed" }>
  | Readonly<{ kind: "implementation-open"; red: RunRef; green: RunRef | null }>
  | Readonly<{ kind: "order-broken"; implementationWrite: string; laterRed: RunRef | null }>
  | Readonly<{ kind: "green-owed"; red: RunRef; implementationWrite: string }>
  | Readonly<{ kind: "shown"; red: RunRef; implementationWrite: string; green: RunRef }>;

/** One epoch's progress, and whether it holds a TestRun that did not qualify,
 *  or a red before the first implementation write that shows no
 *  pre-implementation bytes (the source of a gap's `untrustedOnly`). A red over
 *  rewritten bytes is no such red: it witnesses the write (ADR-0154). */
export type RedThenGreenReading = Readonly<{ progress: RedThenGreenProgress; holdsUntrustedRun: boolean }>;

/** The settlement receipt failure kind an I6 gap mints. */
export type RedThenGreenFailureKind = `proof:red-then-green-unproven:${RedThenGreenGap["kind"]}`;

/**
 * Judge I6 over one epoch's ordered events. Pure, total and deterministic: the
 * same events, classification, repository root and untrusted-evidence flag
 * give the same observation. When the classification names at least one
 * created implementation file, a collection error in a Task test file is red
 * (FR-007a): before the Task writes the module, a test that imports it cannot
 * load, and that failure is the red. When it names none, only a failing
 * testcase is red (FR-007). `repositoryRoot` makes an absolute reported file
 * identity repository-relative before attribution. `untrustedEvidence` is true
 * when the Task's test result carries `pi-structured` provenance.
 *
 * `policy` is the TaskGraph's test-evidence policy (`admitsTestRun`): a
 * TestRun it does not admit (an agent's own command in an engine-run graph,
 * or an engine run bound to another checkout or manifest) never qualifies and
 * counts as an untrusted run, keeping its position so `RunRef.index` still
 * names the ledger fact.
 */
export type JudgeRedThenGreenFn = (
  events: readonly Evidence[],
  classification: TestFileClassification,
  repositoryRoot: string,
  untrustedEvidence: boolean,
  policy: TestEvidencePolicy,
) => RedThenGreenObservation;
