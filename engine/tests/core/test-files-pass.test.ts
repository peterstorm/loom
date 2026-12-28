/**
 * test-files-pass (ADR-0106): the passing-tests proof a tests-only reopening
 * (ADR-0093) owes when its Task's Verification Policy waives regression.
 *
 * Pinned here: the one decision (`testsOnlyPassProof`) and the Proof it
 * derives, for every policy; the ledger judge (`judgeTestFilesPass`), each
 * named gap and the reference model it agrees with on every epoch; the
 * evaluation of the obligation; and the wire, round trip and refusals.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  deriveProofObligations,
  evaluateProofObligations,
  NO_CONTRACT_TASK_OBSERVATION,
  owedTestFilesPass,
  parseObservedProofEvidence,
  parseProofObligation,
  parseTaskProof,
  testsOnlyPassProof,
  TRUSTED_LEDGER_ONLY_POLICY,
  type ObservedProofEvidence,
  type TaskProof,
  type TestsOnlyScope,
} from "../../src/core/proof-obligations";
import type { TestFileResult } from "../../src/core/red-then-green-types";
import { parseReportSummary } from "../../src/core/structured-test-report";
import { AGENT_COMMAND_EVIDENCE, type TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import {
  describeTestFilesPassGap,
  judgeTestFilesPass,
  passingTestFilesRun,
  passingTestFilesRuns,
  testFilesPassFailureKind,
  type JudgedTestFilesPassGap,
  type TestFilesPassGap,
  type TestFilesPassObservation,
} from "../../src/core/test-files-pass";
import {
  NEW_TEST_WAIVER_REASONS,
  REGRESSION_WAIVER_REASONS,
  type VerificationPolicy,
} from "../../src/core/verification-policy";
import { AGENT_COMMAND_ORIGIN, type Evidence, type TestRunOrigin } from "../../src/machine/types";
import { engineRunOrigin, engineRunPolicy } from "../fixtures/engine-run-policy";

const ROOT = "/repo";
const IMPL = "src/order.ts";
const TEST_A = "src/order.test.ts";
const TEST_B = "src/order.property.test.ts";
const OTHER = "src/unrelated.test.ts";
const SCOPE_FILES = [TEST_A, TEST_B] as const;

const ENGINE_ORIGIN: TestRunOrigin = engineRunOrigin(ROOT, "d".repeat(64), [IMPL]);
const ENGINE_POLICY: TestEvidencePolicy = engineRunPolicy(ROOT, "d".repeat(64), [IMPL]);

// --- Ledger facts ---

const passing = (file: string, executed = 2): TestFileResult => ({ file, executed, failed: 0, skipped: 0, collectionError: false });
const failing = (file: string, failed = 1): TestFileResult => ({ file, executed: 3, failed, skipped: 0, collectionError: false });
/** JUnit reports a collection error as one synthetic failing testcase. */
const collectionError = (file: string): TestFileResult => ({ file, executed: 1, failed: 1, skipped: 0, collectionError: true });
const allSkipped = (file: string): TestFileResult => ({ file, executed: 2, failed: 0, skipped: 2, collectionError: false });

type RunOptions = Readonly<{ exit?: number | null; origin?: TestRunOrigin; command?: string }>;

function run(results: readonly TestFileResult[] | null, options: RunOptions = {}): Evidence {
  const total = (results ?? []).reduce((sum, { executed }) => sum + executed, 0);
  const failed = (results ?? []).reduce((sum, file) => sum + file.failed, 0);
  const report = results === null ? null : parseReportSummary(total, failed, "junit-xml", { kind: "recorded", results });
  if (results !== null && report === null) throw new Error("fixture report must reconcile");
  return {
    kind: "TestRun",
    origin: options.origin ?? AGENT_COMMAND_ORIGIN,
    command: options.command ?? "npx vitest run",
    exit: options.exit === undefined ? (failed > 0 ? 1 : 0) : options.exit,
    report,
  };
}
const green = (options: RunOptions = {}): Evidence => run([passing(TEST_A), passing(TEST_B)], options);
const write = (path: string): Evidence => ({ kind: "FileWrite", path, via: "tool" });

const judge = (events: readonly Evidence[], options: Readonly<{ untrusted?: boolean; policy?: TestEvidencePolicy }> = {}) =>
  judgeTestFilesPass(events, SCOPE_FILES, ROOT, options.untrusted ?? false, options.policy ?? AGENT_COMMAND_EVIDENCE);

const runRef = (index: number, command = "npx vitest run") => ({ index, command });

// --- The decision and the Proof it derives ---

const SCOPE: TestsOnlyScope = { testFiles: [TEST_A, TEST_B], implementationFiles: [IMPL], reopening: 0 };
const WAIVED: VerificationPolicy = { regression: { kind: "waived", reason: "acceptance-red-window" }, newTests: { kind: "required" } };
const REQUIRED: VerificationPolicy = { regression: { kind: "required" }, newTests: { kind: "required" } };

const testsOnlyObligations = (policy: VerificationPolicy) => deriveProofObligations({
  verificationPolicy: policy,
  declaredArtifacts: [IMPL, TEST_A, TEST_B],
  proofScope: { kind: "tests-only", ...SCOPE },
  redThenGreen: "owed-if-new-tests",
});

const requirement = <Reason extends string>(reasons: readonly Reason[]) => fc.oneof(
  fc.constant({ kind: "required" as const }),
  fc.constantFrom(...reasons).map((reason) => ({ kind: "waived" as const, reason })),
);
const policies: fc.Arbitrary<VerificationPolicy> = fc.record({
  regression: requirement(REGRESSION_WAIVER_REASONS),
  newTests: requirement(NEW_TEST_WAIVER_REASONS),
});

describe("the tests-only passing-tests proof", () => {
  it("is the regression run while regression is required", () => {
    expect(testsOnlyPassProof(REQUIRED)).toEqual({ kind: "regression-test-pass" });
    expect(testsOnlyObligations(REQUIRED).map(({ kind }) => kind))
      .toEqual(["task-completed", "regression-test-pass", "test-files-changed", "implementation-files-unchanged"]);
  });

  it("is a passing run of the scope's test files under a regression waiver, naming them", () => {
    expect(testsOnlyPassProof(WAIVED)).toEqual({ kind: "test-files-pass", waiver: "acceptance-red-window" });
    expect(testsOnlyObligations(WAIVED)).toEqual([
      { kind: "task-completed" },
      { kind: "test-files-pass", testFiles: [TEST_A, TEST_B] },
      { kind: "test-files-changed", testFiles: [TEST_A, TEST_B], reopening: 0 },
      { kind: "implementation-files-unchanged", implementationFiles: [IMPL] },
    ]);
    expect(owedTestFilesPass(testsOnlyObligations(WAIVED))).toEqual({ kind: "test-files-pass", testFiles: [TEST_A, TEST_B] });
    expect(owedTestFilesPass(testsOnlyObligations(REQUIRED))).toBeNull();
  });

  it("owes exactly one passing-tests proof for every policy, never both, never I6 or new tests", () => {
    fc.assert(fc.property(policies, (policy) => {
      const kinds = testsOnlyObligations(policy).map(({ kind }) => kind);
      const owesRegression = kinds.includes("regression-test-pass");
      const owesTestFiles = kinds.includes("test-files-pass");
      expect(owesRegression).toBe(policy.regression.kind === "required");
      expect(owesTestFiles).toBe(policy.regression.kind === "waived");
      expect(owesRegression && owesTestFiles).toBe(false);
      expect(kinds).not.toContain("red-then-green");
      expect(kinds).not.toContain("new-tests");
    }));
  });

  it("never owes test-files-pass outside a tests-only scope", () => {
    fc.assert(fc.property(policies, (policy) => {
      const kinds = deriveProofObligations({
        verificationPolicy: policy, declaredArtifacts: [IMPL, TEST_A], declaredArtifactExpectation: "changed", redThenGreen: "owed-if-new-tests",
      }).map(({ kind }) => kind);
      expect(kinds).not.toContain("test-files-pass");
    }));
  });
});

// --- The judge ---

describe("judgeTestFilesPass", () => {
  it("passes on a trusted run after the last test write that ran every scope test file", () => {
    expect(judge([write(TEST_A), write(IMPL), green()])).toEqual({ kind: "passed", run: runRef(2), lastTestWrite: TEST_A });
  });

  it("passes an epoch that wrote no test file, naming no write", () => {
    expect(judge([green()])).toEqual({ kind: "passed", run: runRef(0), lastTestWrite: null });
  });

  it("reads a write absolute under the repository root as a write to the scope test file", () => {
    expect(judge([green(), write(`${ROOT}/${TEST_B}`)]))
      .toEqual({ kind: "unproven", gap: { kind: "run-before-last-test-write", lastTestWrite: TEST_B } });
  });

  it("ignores writes to files outside the scope's test files", () => {
    expect(judge([write(TEST_A), green(), write(IMPL), write(OTHER)])).toMatchObject({ kind: "passed", run: runRef(1), lastTestWrite: TEST_A });
  });

  it("refuses a run made before the last test write", () => {
    expect(judge([write(TEST_A), green(), write(TEST_B)]))
      .toEqual({ kind: "unproven", gap: { kind: "run-before-last-test-write", lastTestWrite: TEST_B } });
  });

  it("names a missing run when the epoch ran nothing", () => {
    expect(judge([write(TEST_A)])).toEqual({ kind: "unproven", gap: { kind: "run-missing", untrustedOnly: false } });
    expect(judge([])).toEqual({ kind: "unproven", gap: { kind: "run-missing", untrustedOnly: false } });
  });

  it("names a scope test file the run did not collect", () => {
    expect(judge([write(TEST_A), run([passing(TEST_A), passing(OTHER)])]))
      .toEqual({ kind: "unproven", gap: { kind: "test-file-not-collected", run: runRef(1), file: TEST_B } });
  });

  it("names a scope test file that ran no tests, by count or because every test was skipped", () => {
    expect(judge([run([passing(TEST_A, 0), passing(TEST_B)])]))
      .toEqual({ kind: "unproven", gap: { kind: "test-file-ran-no-tests", run: runRef(0), file: TEST_A } });
    expect(judge([run([passing(TEST_A), allSkipped(TEST_B)])]))
      .toEqual({ kind: "unproven", gap: { kind: "test-file-ran-no-tests", run: runRef(0), file: TEST_B } });
  });

  it("names a failing scope test file with its failure count", () => {
    expect(judge([write(TEST_B), run([passing(TEST_A), failing(TEST_B, 2)])]))
      .toEqual({ kind: "unproven", gap: { kind: "test-file-failed", run: runRef(1), file: TEST_B, failed: 2 } });
  });

  it("names a scope test file that failed to collect", () => {
    expect(judge([run([collectionError(TEST_A), passing(TEST_B)], { exit: 1 })]))
      .toEqual({ kind: "unproven", gap: { kind: "test-file-collection-error", run: runRef(0), file: TEST_A } });
  });

  it("names a run that passed every scope test file but exited non-zero", () => {
    expect(judge([run([passing(TEST_A), passing(TEST_B), failing(OTHER)])]))
      .toEqual({ kind: "unproven", gap: { kind: "runner-exit-nonzero", run: runRef(0), exit: 1 } });
  });

  it("judges each file in scope order, its first problem in precedence order", () => {
    const both = run([failing(TEST_A), { ...failing(TEST_B), collectionError: true }]);
    expect(judge([both])).toMatchObject({ gap: { kind: "test-file-failed", file: TEST_A } });
    const missingFirst = run([failing(TEST_B)]);
    expect(judge([missingFirst])).toMatchObject({ gap: { kind: "test-file-not-collected", file: TEST_A } });
  });

  it("is satisfied by the first passing run after the write, and otherwise names the last run's gap", () => {
    expect(judge([write(TEST_A), green(), run([failing(TEST_A), passing(TEST_B)])])).toMatchObject({ kind: "passed", run: runRef(1) });
    expect(judge([write(TEST_A), run([failing(TEST_A), passing(TEST_B)]), run([passing(TEST_A)])]))
      .toMatchObject({ kind: "unproven", gap: { kind: "test-file-not-collected", run: runRef(2), file: TEST_B } });
  });

  it("counts no untrusted run: an agent command in an engine-run graph, a run with no exit or no report", () => {
    const untrustedOnly = { kind: "unproven", gap: { kind: "run-missing", untrustedOnly: true } };
    expect(judge([write(TEST_A), green()], { policy: ENGINE_POLICY })).toEqual(untrustedOnly);
    expect(judge([write(TEST_A), green({ exit: null })])).toEqual(untrustedOnly);
    expect(judge([write(TEST_A), run(null)])).toEqual(untrustedOnly);
    expect(judge([write(TEST_A), green({ origin: engineRunOrigin(ROOT, "e".repeat(64), [IMPL]) })], { policy: ENGINE_POLICY }))
      .toEqual(untrustedOnly);
  });

  it("counts the graph's own engine run", () => {
    expect(judge([write(TEST_A), green({ origin: ENGINE_ORIGIN, command: "helper run-tests" })], { policy: ENGINE_POLICY }))
      .toEqual({ kind: "passed", run: runRef(1, "helper run-tests"), lastTestWrite: TEST_A });
  });

  it("marks a missing run untrusted-only when the Task's test result is Pi-structured", () => {
    expect(judge([write(TEST_A)], { untrusted: true })).toEqual({ kind: "unproven", gap: { kind: "run-missing", untrustedOnly: true } });
  });

  // An independent reference model over abstract steps: no false pass, the expected gap every time.
  const STEPS = ["write-test", "write-impl", "green", "red", "partial", "empty", "exit-1", "untrusted"] as const;
  type Step = (typeof STEPS)[number];
  const render = (step: Step): Evidence => {
    switch (step) {
      case "write-test": return write(TEST_A);
      case "write-impl": return write(IMPL);
      case "green": return green();
      case "red": return run([failing(TEST_A), passing(TEST_B)]);
      case "partial": return run([passing(TEST_A)]);
      case "empty": return run([passing(TEST_A), passing(TEST_B, 0)]);
      case "exit-1": return green({ exit: 1 });
      case "untrusted": return green({ exit: null });
    }
  };
  const QUALIFYING_GAP: Readonly<Record<"green" | "red" | "partial" | "empty" | "exit-1", TestFilesPassGap["kind"] | null>> = {
    green: null, red: "test-file-failed", partial: "test-file-not-collected", empty: "test-file-ran-no-tests", "exit-1": "runner-exit-nonzero",
  };
  const isQualifying = (step: Step): step is keyof typeof QUALIFYING_GAP => step in QUALIFYING_GAP;
  function expected(steps: readonly Step[]): "passed" | TestFilesPassGap["kind"] {
    const lastWrite = steps.lastIndexOf("write-test");
    const after = steps.slice(lastWrite + 1);
    const qualifying = after.filter(isQualifying);
    if (qualifying.some((step) => QUALIFYING_GAP[step] === null)) return "passed";
    const last = qualifying.at(-1);
    if (last !== undefined) return QUALIFYING_GAP[last] ?? "passed";
    const earlier = steps.slice(0, Math.max(lastWrite, 0)).some(isQualifying);
    return lastWrite >= 0 && earlier && !after.includes("untrusted") ? "run-before-last-test-write" : "run-missing";
  }

  it("agrees with the reference model on every epoch", () => {
    fc.assert(fc.property(fc.array(fc.constantFrom(...STEPS), { maxLength: 10 }), (steps) => {
      const observation = judge(steps.map(render));
      expect(observation.kind === "passed" ? "passed" : observation.gap.kind).toBe(expected(steps));
    }), { numRuns: 500 });
  });
});

describe("passingTestFilesRuns: every run the judge would accept (ADR-0118)", () => {
  it("lists each passing run after the last write, in ledger order, the first being passingTestFilesRun's", () => {
    const events = [green(), write(`${ROOT}/${TEST_A}`), run([failing(TEST_A), passing(TEST_B)]), green({ command: "a" }), green({ command: "b" })];
    const runs = passingTestFilesRuns(events, SCOPE_FILES, ROOT, AGENT_COMMAND_EVIDENCE);
    expect(runs.map(({ ref }) => ref)).toEqual([runRef(3, "a"), runRef(4, "b")]);
    expect(passingTestFilesRun(events, SCOPE_FILES, ROOT, AGENT_COMMAND_EVIDENCE)?.ref).toEqual(runs[0]?.ref);
  });

  it("lists none the policy does not admit", () => {
    expect(passingTestFilesRuns([green()], SCOPE_FILES, ROOT, ENGINE_POLICY)).toEqual([]);
    expect(passingTestFilesRuns([green({ origin: ENGINE_ORIGIN })], SCOPE_FILES, ROOT, ENGINE_POLICY)).toHaveLength(1);
  });
});

describe("a test-files-pass gap, as receipts and operators read it", () => {
  const RUN = runRef(4, "npx vitest run");
  it.each<[TestFilesPassGap, string]>([
    [{ kind: "run-missing", untrustedOnly: false }, "run-missing"],
    [{ kind: "run-missing", untrustedOnly: true }, "run-missing (only untrusted runs)"],
    [{ kind: "run-before-last-test-write", lastTestWrite: TEST_A }, `run-before-last-test-write:${TEST_A}`],
    [{ kind: "test-file-not-collected", run: RUN, file: TEST_B }, `test-file-not-collected:${TEST_B}`],
    [{ kind: "test-file-collection-error", run: RUN, file: TEST_A }, `test-file-collection-error:${TEST_A}`],
    [{ kind: "test-file-failed", run: RUN, file: TEST_A, failed: 3 }, `test-file-failed:${TEST_A} (3 failed)`],
    [{ kind: "test-file-ran-no-tests", run: RUN, file: TEST_A }, `test-file-ran-no-tests:${TEST_A}`],
    [{ kind: "runner-exit-nonzero", run: RUN, exit: 2 }, "runner-exit-nonzero:2"],
    [{ kind: "ledger-unavailable" }, "ledger-unavailable"],
  ])("describes %j as %s and mints its own receipt kind", (gap, description) => {
    expect(describeTestFilesPassGap(gap)).toBe(description);
    expect(testFilesPassFailureKind(gap)).toBe(`proof:test-files-pass-unproven:${gap.kind}`);
  });
});

// --- Evaluation and the wire ---

const OBLIGATIONS = testsOnlyObligations(WAIVED);

const observed = (testFilesPass?: TestFilesPassObservation, filesModified: readonly string[] = [TEST_A]): ObservedProofEvidence => ({
  taskCompleted: true,
  // Regression is waived: a failed full suite (the red window) never decides this Proof.
  testResult: { verdict: "trusted-fail" },
  filesModified,
  contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
  ...(testFilesPass === undefined ? {} : { testFilesPass }),
});
const evaluate = (testFilesPass?: TestFilesPassObservation, filesModified?: readonly string[]) =>
  evaluateProofObligations(OBLIGATIONS, observed(testFilesPass, filesModified), TRUSTED_LEDGER_ONLY_POLICY);

const PASSED: TestFilesPassObservation = { kind: "passed", run: runRef(3), lastTestWrite: TEST_A };
const GAPS: readonly JudgedTestFilesPassGap[] = [
  { kind: "run-missing", untrustedOnly: true },
  { kind: "run-before-last-test-write", lastTestWrite: TEST_B },
  { kind: "test-file-not-collected", run: runRef(2), file: TEST_B },
  { kind: "test-file-collection-error", run: runRef(2), file: TEST_A },
  { kind: "test-file-failed", run: runRef(2), file: TEST_A, failed: 1 },
  { kind: "test-file-ran-no-tests", run: runRef(2), file: TEST_B },
  { kind: "runner-exit-nonzero", run: runRef(2), exit: 1 },
];

describe("evaluating test-files-pass", () => {
  it("is satisfied by a passing observation, whatever the waived full suite did", () => {
    const proof = evaluate(PASSED);
    expect(proof).toMatchObject({ state: "satisfied" });
    expect(proof.state === "satisfied" ? proof.evidence[1] : null)
      .toEqual({ kind: "test-files-pass", run: runRef(3), lastTestWrite: TEST_A });
  });

  it.each(GAPS.map((gap) => [gap.kind, gap] as const))("fails a %s observation with that gap", (_kind, gap) => {
    expect(evaluate({ kind: "unproven", gap })).toMatchObject({ state: "failed", failures: [{ kind: "test-files-pass-unproven", gap }] });
  });

  it("fails as ledger-unavailable when no judgment reached it", () => {
    expect(evaluate()).toMatchObject({ state: "failed", failures: [{ kind: "test-files-pass-unproven", gap: { kind: "ledger-unavailable" } }] });
  });

  it("keeps the other tests-only obligations beside it", () => {
    expect(evaluate(PASSED, [TEST_A, IMPL])).toMatchObject({
      state: "failed", failures: [{ kind: "implementation-files-changed", artifacts: [IMPL] }],
    });
  });
});

const wire = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value));
const reparsed = (proof: TaskProof) => parseTaskProof(wire(proof));

describe("test-files-pass on the wire", () => {
  it("round-trips the obligation, every evaluated result and the observed judgment", () => {
    expect(parseProofObligation(wire(OBLIGATIONS[1]))).toEqual({ ok: true, value: OBLIGATIONS[1] });
    for (const proof of [evaluate(PASSED), evaluate({ kind: "passed", run: runRef(0), lastTestWrite: null }), evaluate(), ...GAPS.map((gap) => evaluate({ kind: "unproven", gap }))]) {
      expect(reparsed(proof)).toEqual({ ok: true, value: proof });
    }
    for (const testFilesPass of [PASSED, ...GAPS.map((gap) => ({ kind: "unproven" as const, gap }))]) {
      expect(parseObservedProofEvidence(wire(observed(testFilesPass)))).toEqual({ ok: true, value: observed(testFilesPass) });
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["no test file", { kind: "test-files-pass", testFiles: [] }],
    ["a repeated test file", { kind: "test-files-pass", testFiles: [TEST_A, TEST_A] }],
    ["an unknown field", { kind: "test-files-pass", testFiles: [TEST_A], reopening: 0 }],
  ])("refuses an obligation with %s", (_name, raw) => {
    expect(parseProofObligation(raw)).toMatchObject({ ok: false });
  });

  /** The stored Proof of `observation`, edited at its test-files-pass result. */
  const tampered = (observation: TestFilesPassObservation, edit: (result: Record<string, unknown>) => void) => {
    const document = wire(evaluate(observation)) as { results: Record<string, unknown>[]; evidence?: Record<string, unknown>[]; failures?: Record<string, unknown>[] };
    const result = document.results[1]!;
    edit(result);
    if (document.evidence !== undefined) document.evidence[1] = result.evidence as Record<string, unknown>;
    if (document.failures !== undefined) document.failures[0] = result.failure as Record<string, unknown>;
    return parseTaskProof(document);
  };
  const gapOf = (result: Record<string, unknown>) => (result.failure as { gap: Record<string, unknown> }).gap;

  it.each<[string, TestFilesPassObservation, (result: Record<string, unknown>) => void]>([
    ["a passing write outside the scope's test files", PASSED, (result) => { (result.evidence as Record<string, unknown>).lastTestWrite = IMPL; }],
    ["an empty passing write", PASSED, (result) => { (result.evidence as Record<string, unknown>).lastTestWrite = ""; }],
    ["a passing run with no run", PASSED, (result) => { delete (result.evidence as Record<string, unknown>).run; }],
    ["a gap naming a file outside the scope", { kind: "unproven", gap: GAPS[4]! }, (result) => { gapOf(result).file = IMPL; }],
    ["a stale-run gap naming a write outside the scope", { kind: "unproven", gap: GAPS[1]! }, (result) => { gapOf(result).lastTestWrite = OTHER; }],
    ["a failed file with no failure", { kind: "unproven", gap: GAPS[4]! }, (result) => { gapOf(result).failed = 0; }],
    ["a non-zero exit of zero", { kind: "unproven", gap: GAPS[6]! }, (result) => { gapOf(result).exit = 0; }],
    ["an unknown gap", { kind: "unproven", gap: GAPS[0]! }, (result) => { gapOf(result).kind = "run-flaky"; }],
    ["a gap with an unknown field", { kind: "unproven", gap: GAPS[0]! }, (result) => { gapOf(result).file = TEST_A; }],
  ])("refuses a stored result with %s", (_name, observation, edit) => {
    expect(tampered(observation, edit)).toMatchObject({ ok: false });
  });

  it("refuses an observed judgment that is not one", () => {
    expect(parseObservedProofEvidence({ ...wire(observed(PASSED)), testFilesPass: { kind: "passed" } })).toMatchObject({ ok: false });
    expect(parseObservedProofEvidence({ ...wire(observed(PASSED)), testFilesPass: { kind: "unproven", gap: { kind: "ledger-unavailable", extra: 1 } } }))
      .toMatchObject({ ok: false });
  });

  it("refuses an observed ledger-unavailable judgment: only proof evaluation mints that gap", () => {
    expect(parseObservedProofEvidence({ ...wire(observed(PASSED)), testFilesPass: { kind: "unproven", gap: { kind: "ledger-unavailable" } } }))
      .toEqual({ ok: false, errors: ["testFilesPass.gap.kind ledger-unavailable is minted by proof evaluation, never by the judge"] });
  });

  it("states every obligation kind it parses", () => {
    expect(parseProofObligation({ kind: "unknown" })).toMatchObject({ ok: false, errors: [expect.stringContaining("test-files-pass")] });
  });
});
