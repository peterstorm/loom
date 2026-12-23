/**
 * A refactor reopening owes a green baseline, not a red (ADR-0151):
 * `reopen-task --needs refactor` reopens a Task whose Finding asks for a
 * behaviour-preserving change to implementation files, and `rescope-reopening
 * --needs refactor` recovers a pending full reopening of one. Its Proof owes
 * completion, passing tests (under a regression waiver, `test-files-pass`),
 * a changed implementation file since the reopening, and a green run of the
 * scope's test files before the first implementation write; no I6 order and
 * no new tests.
 *
 * Pinned here: the argument grammar, the decision and its refusals, the
 * dispatch, the Proof derivation and evaluation, the State File boundary
 * (the scope proven against the audit or re-scope that backs it and the
 * frozen classification), the settlement lifecycle (pure, and through the
 * settlement shell that judges the ledger), the re-scope recovery, the
 * operations beside a refactor Task, retro facts and the brief.
 */
import { attemptRootAt } from "../fixtures/attempt-code-root";
import fc from "fast-check";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DeclaredArtifactBaseline } from "../../src/core/artifact-baseline";
import type { GreenBaselineObservation } from "../../src/core/green-baseline";
import {
  buildTaskLocalByteObservation,
  environmentBlockDetail,
  NO_ENGINE_SKELETONS,
  redThenGreenDuty,
  settleObservedImplementation,
  type TaskLocalByteObservation,
} from "../../src/core/implementation-application";
import { armImplementationAttestation, remediateImplementationEscalation } from "../../src/core/implementation-lifecycle";
import {
  createImplementationAttemptAuthority,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import {
  deriveProofObligations,
  evaluateProofObligations,
  isReopenScopedProof,
  NO_CONTRACT_TASK_OBSERVATION,
  parseObservedProofEvidence,
  parseTaskProof,
  redThenGreenScope,
  refactorScopeOfProof,
  TRUSTED_LEDGER_ONLY_POLICY,
  type ObservedProofEvidence,
  type ProofObligation,
  type TaskProof,
} from "../../src/core/proof-obligations";
import { refactorTargetScope } from "../../src/core/refactor-reopening";
import { endedScopeHint, reopenScopeStanding } from "../../src/core/reopen-scope-standing";
import type { TestFileResult } from "../../src/core/red-then-green-types";
import { declaredAsGone } from "../../src/core/declared-deletions";
import { classifyRefactorScope, parseReopenScope, reopeningNeedsOf, reopenScopeDispatchAppendix } from "../../src/core/reopen-scope";
import {
  endedScopeNote,
  parseReopeningRescopeArgs,
  reopeningRescopeCommand,
  rescopePendingReopening,
  type ReopeningRescope,
  type ReopeningRescopeRefusal,
  type ReopeningRescopeRequest,
} from "../../src/core/reopening-rescope";
import { retroFacts } from "../../src/core/retro-facts";
import { parseTaskId } from "../../src/core/task-id";
import { renderWaveDigest } from "../../src/core/retro-status";
import { parseReportSummary } from "../../src/core/structured-test-report";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import {
  parseTaskReopeningArgs,
  type TaskReopeningRefusal,
  type TaskReopeningRequest,
} from "../../src/core/task-reopening";
import { parseTaskRescopeArgs, rescopeTask } from "../../src/core/task-rescope";
import { registerTaskExecutionBaseline } from "../../src/core/validate-task-execution";
import { checkImplementationProof } from "../../src/core/wave-gate-checks";
import { REQUIRED_VERIFICATION_POLICY, type StoredVerificationPolicy } from "../../src/core/verification-policy";
import {
  settleExactImplementation,
  type ExactImplementationSettlementPorts,
  type ExactImplementationTransportFacts,
} from "../../src/handlers/helpers/exact-implementation-settlement";
import { attemptOnlySettlement, reconcileTaskFromStoredEvidence } from "../../src/handlers/helpers/reconcile-implementation-proof";
import { remediateOperation } from "../../src/handlers/helpers/remediate-implementation-escalation";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../src/machine/types";
import { parseStoredTask, parseTaskGraph } from "../../src/state-file-wire";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, parseNewTestEvidence, type Task, type TaskGraph, type TaskTestResult } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { contract, surface } from "../fixtures/contract-status-fixtures";
import { renderI6Brief } from "../fixtures/i6-brief";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { value } from "../fixtures/parse-result";
import { preI6Graph, preI6Implemented } from "../fixtures/pre-i6-graph";
import {
  byId,
  expectScopedRoundTrip,
  FILES,
  IMPL,
  implemented,
  NEW_TESTS_WAIVED,
  parseWithStoredTask,
  reopeningGraph,
  reopeningOperations,
  reopenRequest,
  roundTrip,
  satisfiedUnder,
  stateDocument,
  storedScopeOf,
  TEST,
} from "../fixtures/scoped-reopening";
import { distillTaskFixture, fileOf } from "../fixtures/task-lifecycle";

const REASON = "advisory-3: narrow the status union and make the switch exhaustive";

const graph = reopeningGraph;
const request = (needs?: string, taskIds: readonly string[] = ["T1"], reason = REASON): TaskReopeningRequest =>
  reopenRequest(needs, taskIds, reason);
const REFACTOR = request("refactor");
const { reopened, committed, refusal } = reopeningOperations(REFACTOR);
const kinds = (task: Task): readonly string[] => (task.proof?.obligations ?? []).map(({ kind }) => kind);
const expectLoads = (state: TaskGraph): void => {
  const parsed = roundTrip(state);
  expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
};
const reparsed = (proof: TaskProof) => parseTaskProof(JSON.parse(JSON.stringify(proof)));

const SCOPE = { needs: "refactor", implementationFiles: [IMPL], testFiles: [TEST], reopening: 0 } as const;
const REFACTOR_OBLIGATIONS: readonly ProofObligation[] = [
  { kind: "task-completed" },
  { kind: "regression-test-pass" },
  { kind: "implementation-changed", implementationFiles: [IMPL], reopening: 0 },
  { kind: "green-before-implementation-write", testFiles: [TEST] },
];

const WAIVED_REGRESSION: StoredVerificationPolicy = {
  regression: { kind: "waived", reason: "acceptance-red-window" }, new_tests: { kind: "required" },
};
const WAIVED_REFACTOR_OBLIGATIONS: readonly ProofObligation[] = [
  { kind: "task-completed" },
  { kind: "test-files-pass", testFiles: [TEST] },
  { kind: "implementation-changed", implementationFiles: [IMPL], reopening: 0 },
  { kind: "green-before-implementation-write", testFiles: [TEST] },
];
const waivedGraph = (): TaskGraph => graph([
  i6PlanTask("T1", 1, FILES, {
    status: "implemented", verification_policy: WAIVED_REGRESSION, review_status: "passed", review_generation: 2,
    proof: satisfiedUnder(WAIVED_REGRESSION, FILES),
  }),
  implemented("T2", ["src/pay.ts", "src/pay.test.ts"]),
]);

const SHOWN: GreenBaselineObservation = { kind: "shown", green: { index: 0, command: "npx vitest run" }, implementationWrite: IMPL };
const GREEN_MISSING: GreenBaselineObservation = { kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } };

describe("parseTaskReopeningArgs --needs refactor", () => {
  it("accepts refactor in any position, with no runs root", () => {
    expect(REFACTOR.needs).toBe("refactor");
    expect(value(parseTaskReopeningArgs(["--needs", "refactor", "--wave", "1", "--task", "T1", "--reason", "r"])).needs).toBe("refactor");
  });

  it("refuses a runs root: a refactor is measured from its reopen baseline, not a Review Basis", () => {
    expect(parseTaskReopeningArgs(["--wave", "1", "--task", "T1", "--reason", "r", "--needs", "refactor", "--runs-root", "/runs"]))
      .toMatchObject({ ok: false, error: expect.stringContaining("--runs-root is read only with --needs comments") });
  });
});

describe("reopenImplementedTasks --needs refactor", () => {
  it("scopes the named Task to its frozen classification and this reopening's audit, owing a green baseline and no I6", () => {
    const outcome = reopened(graph());
    if (outcome.kind !== "reopened") throw new Error("expected a committed reopening");
    const t1 = byId(outcome.graph, "T1");
    expect(t1).toMatchObject({ status: "pending", revalidation_required: true });
    expect(t1.reopen_scope).toEqual(SCOPE);
    expect(t1.reopen_baseline).toBeUndefined();
    expect(t1.proof).toMatchObject({ state: "pending", obligations: REFACTOR_OBLIGATIONS });
    expect(kinds(t1)).not.toContain("red-then-green");
    expect(kinds(t1)).not.toContain("new-tests");
    expect(byId(outcome.graph, "T2")).toEqual(byId(graph(), "T2"));
    expect(outcome.audit).toMatchObject({ reopenedTaskIds: ["T1"], needs: "refactor" });
    expect(reopeningNeedsOf(outcome.audit)).toBe("refactor");
    expect(redThenGreenDuty(t1, outcome.graph.verification_manifest)).toMatchObject({ kind: "not-owed" });
  });

  it("tells the dispatched implementer the green-first order, both file lists and that no red is owed", () => {
    const derivation = deriveTaskImplementationDispatch(byId(committed(graph()), "T1"), undefined);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    const appendix = derivation.dispatch.promptAppendix ?? "";
    expect(appendix).toContain("## Refactor reopening (BINDING, ADR-0151)");
    expect(appendix).toContain("1. **Green first.**");
    expect(appendix).toContain("`green-baseline-unproven:green-missing`");
    expect(appendix).toContain("`implementation-not-changed`");
    expect(appendix).toContain("3. **Still green.** your tests pass, by your final verification run (regression).");
    expect(appendix).toContain("No red-then-green order and no new test is owed");
    expect(appendix).toContain("is not this attempt's to satisfy");
    expect(appendix.split("Implementation files (yours to change, after the green):")[1]?.split("Test files")[0]).toContain(`\`${IMPL}\``);
    expect(appendix.split("Test files (run them green first):")[1]).toContain(`\`${TEST}\``);
  });

  it("round-trips the scoped Task and its audit through the State File", () => {
    expectScopedRoundTrip(committed(graph()));
  });

  it("is idempotent for the same needs and refuses a conflicting repeat by name", () => {
    const state = committed(graph());
    expect(reopened(state)).toEqual({ kind: "already-reopened", audit: state.task_reopening_history![0] });
    expect(refusal(state, request())).toMatchObject({ kind: "needs-conflict", message: expect.stringContaining("--needs refactor") });
    expect(refusal(state, request("tests"))).toMatchObject({ kind: "needs-conflict" });
  });

  it("owes a passing run of the test files in place of regression when the policy waives it (ADR-0106)", () => {
    const t1 = byId(committed(waivedGraph()), "T1");
    expect(t1.proof).toMatchObject({ state: "pending", obligations: WAIVED_REFACTOR_OBLIGATIONS });
    expectLoads(committed(waivedGraph()));
  });

  it.each<[string, () => TaskGraph, string, TaskReopeningRefusal["kind"], string]>([
    ["a Task with no test file", () => graph([
      i6PlanTask("T1", 1, [IMPL], {
        status: "implemented", verification_policy: NEW_TESTS_WAIVED, review_status: "passed", proof: satisfiedUnder(NEW_TESTS_WAIVED, [IMPL]),
      }),
    ]), "T1", "refactor-no-test-files", "names no test file"],
    ["a TaskGraph frozen before the Test-File Classification", () => preI6Graph([preI6Implemented("T1")]),
      "T1", "refactor-unclassified", "Test-File Classification"],
    ["a Distill Task", () => preI6Graph([
      preI6Implemented("T1"),
      distillTaskFixture({ id: "T9", wave: 1, scope: [fileOf("T1")], status: "implemented" }),
    ]), "T9", "refactor-distill-task", "Distill Task"],
    ["an Acceptance Contract writer", () => ({
      ...graph(),
      acceptance_contracts: [contract({ id: "CT-1", contractTask: "T1", surface: surface("order"), anchors: ["AS-001"], freeze: { state: "awaiting-red" } })],
    }), "T1", "refactor-contract-task", "CT-1"],
  ])("refuses %s, changing nothing", (_name, build, target, kind, detail) => {
    const state = build();
    const before = JSON.stringify(state);
    expect(refusal(state, request("refactor", [target]))).toMatchObject({ kind, message: expect.stringContaining(detail) });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("refuses a Task with no implementation file, pointing at --needs tests", () => {
    const state = graph();
    const testsOnly = { ...byId(state, "T1"), file_list: [TEST] } as Task;
    expect(refactorTargetScope(state, testsOnly, 0, "x"))
      .toMatchObject({ ok: false, error: { kind: "refactor-no-implementation-files", message: expect.stringContaining("--needs tests") } });
  });

  it("scopes every named Task, for any choice of them, and audits needs once", () => {
    const ids = ["T1", "T2", "T4"] as const;
    const files = (id: string) => [`src/${id}.ts`, `src/${id}.test.ts`];
    const state = graph(ids.map((id) => implemented(id, files(id))));
    fc.assert(fc.property(fc.subarray([...ids], { minLength: 1 }), (chosen) => {
      const next = committed(state, request("refactor", chosen));
      for (const id of ids) {
        expect(byId(next, id).reopen_scope === undefined).toBe(!chosen.includes(id));
        if (chosen.includes(id)) expect(refactorScopeOfProof(byId(next, id).proof!.obligations)).not.toBeNull();
      }
      expect(next.task_reopening_history?.at(-1)).toMatchObject({ needs: "refactor" });
      expect(roundTrip(next).ok).toBe(true);
    }), { numRuns: 20 });
  });
});

describe("the refactor Proof", () => {
  const HELPER = "src/helper.ts";
  const OBLIGATIONS = deriveProofObligations({
    verificationPolicy: REQUIRED_VERIFICATION_POLICY,
    declaredArtifacts: [IMPL, HELPER, TEST],
    refactor: { implementationFiles: [IMPL, HELPER], testFiles: [TEST], reopening: 0 },
    redThenGreen: "owed-if-new-tests",
  });
  /** The attempt's observed facts; `"unjudged"` stands for a settlement no green-baseline judgment reached. */
  const observed = (
    filesModified: readonly string[],
    greenBaseline: GreenBaselineObservation | "unjudged" = SHOWN,
    verdict: "trusted-pass" | "trusted-fail" = "trusted-pass",
  ): ObservedProofEvidence => ({
    taskCompleted: true, testResult: { verdict }, filesModified, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
    ...(greenBaseline === "unjudged" ? {} : { greenBaseline }),
  });
  const evaluate = (...args: Parameters<typeof observed>) => evaluateProofObligations(OBLIGATIONS, observed(...args), TRUSTED_LEDGER_ONLY_POLICY);

  it("owes completion, regression, a changed implementation file and a green baseline, never I6 or new-tests", () => {
    expect(OBLIGATIONS.map(({ kind }) => kind))
      .toEqual(["task-completed", "regression-test-pass", "implementation-changed", "green-before-implementation-write"]);
    expect(isReopenScopedProof(OBLIGATIONS)).toBe(true);
    expect(refactorScopeOfProof(OBLIGATIONS)).toEqual({ implementationFiles: [IMPL, HELPER], testFiles: [TEST], reopening: 0 });
  });

  it("is satisfied by a changed implementation file after a green, with both as evidence", () => {
    expect(evaluate([HELPER, TEST])).toMatchObject({
      state: "satisfied",
      evidence: [
        { kind: "task-completed" },
        { kind: "regression-test-pass" },
        { kind: "implementation-changed", changed: [HELPER] },
        { kind: "green-before-implementation-write", green: SHOWN.kind === "shown" ? SHOWN.green : null, implementationWrite: IMPL },
      ],
    });
  });

  it("fails an attempt that changed no implementation file, test edits notwithstanding", () => {
    expect(evaluate([TEST])).toMatchObject({ state: "failed", failures: [{ kind: "implementation-not-changed" }] });
  });

  it("fails a write before any green by its gap", () => {
    expect(evaluate([IMPL], GREEN_MISSING)).toMatchObject({
      state: "failed", failures: [{ kind: "green-baseline-unproven", gap: { kind: "green-missing", untrustedOnly: false } }],
    });
  });

  it("fails as ledger-unavailable when no judgment reached it (the stored-evidence path)", () => {
    expect(evaluate([IMPL], "unjudged")).toMatchObject({
      state: "failed", failures: [{ kind: "green-baseline-unproven", gap: { kind: "ledger-unavailable" } }],
    });
  });

  it("still owes the regression pass", () => {
    expect(evaluate([IMPL], SHOWN, "trusted-fail")).toMatchObject({ state: "failed", failures: [{ kind: "regression-tests-failed" }] });
  });

  it("is satisfied exactly when an implementation file changed, the green was shown and the tests passed", () => {
    const declared = [IMPL, HELPER, TEST] as const;
    fc.assert(fc.property(fc.subarray([...declared]), fc.boolean(), fc.boolean(), (changed, shown, passed) => {
      const proof = evaluate(changed, shown ? SHOWN : GREEN_MISSING, passed ? "trusted-pass" : "trusted-fail");
      const expected = passed && shown && changed.some((file) => file !== TEST);
      expect(proof.state === "satisfied").toBe(expected);
    }));
  });

  it("round-trips every evaluated result through the Proof parser", () => {
    for (const [changed, baseline] of [[[IMPL], SHOWN], [[], SHOWN], [[IMPL], GREEN_MISSING], [[TEST], "unjudged"]] as const) {
      expect(reparsed(evaluate(changed, baseline))).toEqual({ ok: true, value: evaluate(changed, baseline) });
    }
  });

  it("refuses a stored result whose evidence names a file outside its obligation, or a lone half of the pair", () => {
    const satisfied = JSON.parse(JSON.stringify(evaluate([IMPL])));
    satisfied.results[2].evidence.changed = [TEST];
    satisfied.evidence[2].changed = [TEST];
    expect(parseTaskProof(satisfied)).toMatchObject({ ok: false });
    const lone = JSON.parse(JSON.stringify(evaluate([IMPL])));
    lone.obligations.splice(3, 1);
    lone.results.splice(3, 1);
    lone.evidence.splice(3, 1);
    expect(parseTaskProof(lone)).toMatchObject({ ok: false });
  });

  it("refuses a satisfied green baseline whose write names no file of the paired implementation-changed obligation", () => {
    const stored = JSON.parse(JSON.stringify(evaluate([IMPL])));
    stored.results[3].evidence.implementationWrite = TEST;
    stored.evidence[3].implementationWrite = TEST;
    expect(parseTaskProof(stored)).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining("implementationWrite must be one of the refactor scope's implementation files")]) });
  });

  it("refuses a refactor Proof that also owes red-then-green: a Task owes at most one order", () => {
    const stored = JSON.parse(JSON.stringify(evaluate([IMPL])));
    const redThenGreen = { kind: "red-then-green" };
    const shown = { kind: "red-then-green", red: { index: 0, command: "npx vitest run" }, implementationWrite: IMPL, green: { index: 2, command: "npx vitest run" } };
    stored.obligations.push(redThenGreen);
    stored.results.push({ state: "satisfied", obligation: redThenGreen, evidence: shown });
    stored.evidence.push(shown);
    expect(parseTaskProof(stored)).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining("cannot stand together: a refactor owes no red")]) });
  });

  it("parses a judged green baseline and refuses a judged ledger-unavailable: only evaluation mints it", () => {
    const wire = (greenBaseline: unknown) => ({ ...JSON.parse(JSON.stringify(observed([IMPL]))), greenBaseline });
    expect(parseObservedProofEvidence(wire(SHOWN))).toEqual({ ok: true, value: observed([IMPL]) });
    expect(parseObservedProofEvidence(wire(GREEN_MISSING))).toMatchObject({ ok: true });
    expect(parseObservedProofEvidence(wire({ kind: "unproven", gap: { kind: "ledger-unavailable" } }))).toMatchObject({ ok: false });
    expect(parseObservedProofEvidence(wire({ kind: "shown" }))).toMatchObject({ ok: false });
  });
});

describe("the State File proves a refactor Task", () => {
  const raw = (state: TaskGraph = committed(graph())): Record<string, unknown> => stateDocument(state);
  const editT1 = (edit: (task: Record<string, unknown>) => Record<string, unknown>, state: TaskGraph = committed(graph())) =>
    parseWithStoredTask(state, "T1", edit);
  const scopeOf = storedScopeOf;
  const ATTEMPT_BASELINE = [{ artifact: IMPL, snapshot: { kind: "missing" } }, { artifact: TEST, snapshot: { kind: "missing" } }];
  type StoredProof = { obligations: Record<string, unknown>[]; results: { obligation: Record<string, unknown> }[] };
  const mapObligations = (task: Record<string, unknown>, map: (obligation: Record<string, unknown>) => Record<string, unknown>) => {
    const proof = task.proof as StoredProof;
    return { ...proof, obligations: proof.obligations.map(map), results: proof.results.map((result) => ({ ...result, obligation: map(result.obligation) })) };
  };

  it.each<[string, (task: Record<string, unknown>) => Record<string, unknown>, string]>([
    ["no test file", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), testFiles: [], implementationFiles: [IMPL, TEST] } }), "must each name at least one file"],
    ["no implementation file", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), testFiles: [IMPL, TEST], implementationFiles: [] } }), "must each name at least one file"],
    ["lists that do not partition file_list", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), testFiles: [TEST, IMPL] } }), "must partition file_list"],
    ["an unknown field", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), extra: 1 } }), "unexpected field"],
    ["a registered attempt still awaiting its reopen baseline", (task) => ({ ...task, attempt_artifact_baseline: ATTEMPT_BASELINE }), "requires its captured reopen_baseline"],
    ["attestation mode", (task) => ({ ...task, implementation_attestation: true }), "attestation"],
    ["the scope's Proof without the scope", (task) => {
      const { reopen_scope: _dropped, ...rest } = task;
      return rest;
    }, "proof obligations do not exactly match"],
    ["a regression-run Proof under a waived regression (ADR-0106 owes test-files-pass)", (task) => ({
      ...task, verification_policy: { regression: { kind: "waived", reason: "documentation-only" }, new_tests: { kind: "required" } },
    }), "proof obligations do not exactly match"],
  ])("refuses %s", (_name, edit, problem) => {
    expect(editT1(edit)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });

  it("refuses a scope naming no refactor reopening of the Task", () => {
    const relinked = (reopening: number) => (task: Record<string, unknown>) => ({
      ...task,
      reopen_scope: { ...scopeOf(task), reopening },
      proof: mapObligations(task, (obligation) => obligation.kind === "implementation-changed" ? { ...obligation, reopening } : obligation),
    });
    expect(editT1(relinked(1))).toMatchObject({ ok: false, error: expect.stringContaining("names no task_reopening_history entry") });
    // A default reopening of T1 first, then the refactor at position 1: position 0 backs no refactor.
    const reimplemented = (state: TaskGraph): TaskGraph => ({ ...state, tasks: state.tasks.map((task) => task.id === "T1" ? implemented("T1") : task) });
    const both = committed(reimplemented(committed(graph(), request())));
    expect(byId(both, "T1").reopen_scope).toEqual({ ...SCOPE, reopening: 1 });
    expect(editT1(relinked(0), both))
      .toMatchObject({ ok: false, error: expect.stringContaining('neither recorded needs "refactor" nor was re-scoped to a refactor') });
  });

  it("refuses a scope, and the Proof derived from it, whose files are not the frozen classification of file_list", () => {
    const misclassified = editT1((task) => ({
      ...task,
      reopen_scope: { needs: "refactor", implementationFiles: [TEST], testFiles: [IMPL], reopening: 0 },
      proof: mapObligations(task, (obligation) => {
        if (obligation.kind === "implementation-changed") return { ...obligation, implementationFiles: [TEST] };
        if (obligation.kind === "green-before-implementation-write") return { ...obligation, testFiles: [IMPL] };
        return obligation;
      }),
    }));
    expect(misclassified).toMatchObject({ ok: false, error: expect.stringContaining("not the frozen Test-File Classification") });
  });

  it("refuses an Acceptance Contract writer's refactor scope", () => {
    const t1 = (raw().tasks as Record<string, unknown>[]).find((task) => task.id === "T1");
    const writers = redThenGreenScope(i6RunnerManifest(), [{ id: "CT-1", contractTask: "T1" }]);
    expect(parseStoredTask(t1, 0, writers))
      .toMatchObject({ ok: false, error: expect.stringContaining("an Acceptance Contract writer cannot be reopened for a refactor") });
  });

  it("refuses a scope on an implemented Task", () => {
    const document = raw();
    const tasks = document.tasks as Record<string, unknown>[];
    const onImplemented = parseTaskGraph({
      ...document,
      tasks: tasks.map((task) => task.id === "T2"
        ? { ...task, reopen_scope: { needs: "refactor", implementationFiles: ["src/pay.ts"], testFiles: ["src/pay.test.ts"], reopening: 0 } }
        : task),
    });
    expect(onImplemented).toMatchObject({ ok: false, error: expect.stringContaining("requires pending status") });
  });

  it("classifies a deleted implementation file into the scope and drops a deleted test file", () => {
    const manifest = graph().verification_manifest;
    const helperTest = "src/helper.test.ts";
    const files = [IMPL, TEST, helperTest];
    expect(classifyRefactorScope(files, manifest, 0, declaredAsGone({ deleted_files: [IMPL] })))
      .toEqual({ ok: true, value: { needs: "refactor", implementationFiles: [IMPL], testFiles: [TEST, helperTest], reopening: 0 } });
    expect(classifyRefactorScope(files, manifest, 0, declaredAsGone({ deleted_files: [helperTest] })))
      .toEqual({ ok: true, value: { needs: "refactor", implementationFiles: [IMPL], testFiles: [TEST], reopening: 0 } });
    expect(classifyRefactorScope([IMPL, TEST], manifest, 0, declaredAsGone({ deleted_files: [TEST] })))
      .toEqual({ ok: false, error: { kind: "no-test-files" } });
  });

  it("parses the scope back as the one the target rule decides", () => {
    const state = graph();
    expect(refactorTargetScope(state, byId(state, "T1"), 0, "x")).toEqual({ ok: true, value: SCOPE });
    expect(parseReopenScope(JSON.parse(JSON.stringify(SCOPE)), { fileList: FILES, deleted: [], support: [] })).toEqual({ ok: true, value: SCOPE });
  });
});

// --- The attempt lifecycle: registration, settlement, the end of the scope ---

type Bytes = Readonly<Record<string, string>>;
const REOPENED: Bytes = { [IMPL]: "1", [TEST]: "2" };
const REFACTORED: Bytes = { ...REOPENED, [IMPL]: "3" };
const snapshot = (bytes: Bytes): readonly DeclaredArtifactBaseline[] =>
  FILES.map((artifact) => ({ artifact, snapshot: { kind: "sha256" as const, digest: (bytes[artifact] ?? "0").repeat(64) } }));

function authority(state: TaskGraph, semanticAttempt: 1 | 2, before: Bytes): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId: "T1", wave: 1, semanticAttempt, reservationId:
      `refactor-${semanticAttempt}-${state.task_reopening_history?.length ?? 0}-${byId(state, "T1").implementation_attempt_history?.length ?? 0}`,
    headSha: "a".repeat(40), reservedAt: `2026-12-13T00:00:0${semanticAttempt}.000Z`,
    taskScopeBaseline: snapshot(before), dirtySetBaseline: [],
  }));
}

/** `state` with T1's attempt registered over `before`, as registration writes it. */
function registered(state: TaskGraph, attempt: ImplementationAttemptAuthority, before: Bytes): TaskGraph {
  return {
    ...state,
    executing_tasks: ["T1"],
    tasks: state.tasks.map((task) => task.id !== "T1" ? task : {
      ...registerTaskExecutionBaseline(task, attempt.headSha, snapshot(before), snapshot(before), []),
      active_implementation_attempt: attempt,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
      reserved_at: attempt.reservedAt,
    }),
  };
}

/** What the shell observes of T1's registered attempt, which left the files at `after`. */
function observedBytes(state: TaskGraph, before: Bytes, after: Bytes): TaskLocalByteObservation {
  const t1 = byId(state, "T1");
  return buildTaskLocalByteObservation({
    attemptBaseline: snapshot(before),
    currentAttemptScope: snapshot(after),
    proofBaseline: t1.artifact_baseline,
    currentProofScope: snapshot(after),
    ...(t1.reopen_baseline === undefined ? {} : { reopenScope: { baseline: t1.reopen_baseline, current: snapshot(after) } }),
    parserModifiedPaths: FILES.filter((file) => before[file] !== after[file]),
    priorAttributedPaths: [],
    repositoryChangedPaths: [],
    siblingOwnedPaths: [],
    engineSkeletons: NO_ENGINE_SKELETONS,
  });
}

function settle(state: TaskGraph, attempt: ImplementationAttemptAuthority, bytes: TaskLocalByteObservation, greenBaseline?: GreenBaselineObservation) {
  const result = settleObservedImplementation(
    state, attempt, `2026-12-13T00:05:0${attempt.semanticAttempt}.000Z` as never,
    {
      taskCompleted: true, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" }, newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN,
      testResult: { verdict: "trusted-pass" }, ...(greenBaseline === undefined ? {} : { greenBaseline }),
    },
    TRUSTED_LEDGER_ONLY_POLICY,
    bytes,
  );
  if (result.kind !== "applied") throw new Error(`expected an applied settlement, got ${result.kind}`);
  return result;
}

/** T1's attempt `semanticAttempt` registered over `before` in `state` and settled at `after` under `greenBaseline`. */
function attempted(state: TaskGraph, semanticAttempt: 1 | 2, before: Bytes, after: Bytes, greenBaseline?: GreenBaselineObservation) {
  const attempt = authority(state, semanticAttempt, before);
  const live = registered(state, attempt, before);
  return settle(live, attempt, observedBytes(live, before, after), greenBaseline);
}

describe("a refactor attempt from reopening to settlement", () => {
  it("captures the reopen baseline at the first registration and keeps it on later ones", () => {
    const state = committed(graph());
    const first = registered(state, authority(state, 1, REOPENED), REOPENED);
    expect(byId(first, "T1").reopen_baseline).toEqual(snapshot(REOPENED));
    const again = registerTaskExecutionBaseline(byId(first, "T1"), "a".repeat(40), snapshot({ [IMPL]: "9", [TEST]: "9" }));
    expect(again.reopen_baseline).toEqual(snapshot(REOPENED));
  });

  it("settles a refactor after a green implemented with no I6, ends the scope, and keeps the refactor Proof as the record", () => {
    const result = attempted(committed(graph()), 1, REOPENED, REFACTORED, SHOWN);
    expect(result.transition.kind).toBe("implemented");
    const t1 = byId(result.state, "T1");
    expect(t1.reopen_scope).toBeUndefined();
    expect(t1.reopen_baseline).toBeUndefined();
    expect(t1.proof).toMatchObject({ state: "satisfied", obligations: REFACTOR_OBLIGATIONS });
    expectLoads(result.state);
  });

  it("refuses a settled refactor Proof once its reopening audit no longer backs it", () => {
    const done = attempted(committed(graph()), 1, REOPENED, REFACTORED, SHOWN).state;
    expect(roundTrip({ ...done, task_reopening_history: undefined }))
      .toMatchObject({ ok: false, error: expect.stringContaining("names no task_reopening_history entry") });
  });

  it("fails a write before the green, keeps the scope for the retry, and measures the retry from the same reopen baseline", () => {
    const retry = attempted(committed(graph()), 1, REOPENED, REFACTORED, GREEN_MISSING);
    expect(retry.transition).toMatchObject({ kind: "retry-required", receipt: { failureKinds: ["proof:green-baseline-unproven:green-missing"] } });
    const t1 = byId(retry.state, "T1");
    expect(t1.reopen_scope).toEqual(SCOPE);
    expect(t1.reopen_baseline).toEqual(snapshot(REOPENED));
    expectLoads(retry.state);
    // Attempt 2 leaves attempt 1's change in place: it is still a change since the reopening.
    const second = attempted(retry.state, 2, REFACTORED, REFACTORED, SHOWN);
    expect(second.transition.kind).toBe("implemented");
  });

  it("fails an attempt that changed no implementation file since the reopening", () => {
    const retry = attempted(committed(graph()), 1, REOPENED, { ...REOPENED, [TEST]: "4" }, SHOWN);
    expect(retry.transition).toMatchObject({ kind: "retry-required", receipt: { failureKinds: ["proof:implementation-not-changed"] } });
  });

  it("names each refactor failure at the Wave Gate: a green-baseline gap by its kind, a missing change bare", () => {
    const broken = attempted(committed(graph()), 1, REOPENED, REFACTORED, GREEN_MISSING).state;
    expect(checkImplementationProof([byId(broken, "T1")]))
      .toMatchObject({ passed: false, reason: expect.stringContaining("failures=[green-baseline-unproven:green-missing]") });
    const untrusted = attempted(committed(graph()), 1, REOPENED, REFACTORED, { kind: "unproven", gap: { kind: "green-missing", untrustedOnly: true } }).state;
    expect(checkImplementationProof([byId(untrusted, "T1")]))
      .toMatchObject({ passed: false, reason: expect.stringContaining("green-baseline-unproven:green-missing (only untrusted runs)") });
    const unchanged = attempted(committed(graph()), 1, REOPENED, { ...REOPENED, [TEST]: "4" }, SHOWN).state;
    expect(checkImplementationProof([byId(unchanged, "T1")]))
      .toMatchObject({ passed: false, reason: expect.stringContaining("failures=[implementation-not-changed]") });
  });

  it("ends the scope at escalation with the default Proof, so remediation dispatches a full re-implementation", () => {
    const retry = attempted(committed(graph()), 1, REOPENED, REOPENED, SHOWN);
    const escalated = attempted(retry.state, 2, REOPENED, REOPENED, SHOWN);
    expect(escalated.transition.kind).toBe("escalation-required");
    const t1 = byId(escalated.state, "T1");
    expect(t1.reopen_scope).toBeUndefined();
    expect(t1.reopen_baseline).toBeUndefined();
    expect(t1).toMatchObject({ status: "pending", revalidation_required: true, proof: { state: "pending" } });
    expect(kinds(t1)).toContain("red-then-green");
    expectLoads(escalated.state);
  });
});

describe("a refactor attempt settled through the settlement shell", () => {
  const passingFile = (file: string, failed = 0): TestFileResult => ({ file, executed: 2, failed, skipped: 0, collectionError: false });
  const testRun = (results: readonly TestFileResult[], exit: number, command = "npx vitest run src/order.test.ts"): Evidence => {
    const report = parseReportSummary(
      results.reduce((sum, { executed }) => sum + executed, 0), results.reduce((sum, file) => sum + file.failed, 0),
      "junit-xml", { kind: "recorded", results },
    );
    if (report === null) throw new Error("fixture report must reconcile");
    return { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command, exit, report };
  };
  const GREEN = testRun([passingFile(TEST)], 0);
  const RED = testRun([passingFile(TEST, 1)], 1);
  const WRITE_IMPL: Evidence = { kind: "FileWrite", path: IMPL, via: "tool" };

  function settleThroughShell(
    ledger: ExactImplementationTransportFacts["ledger"],
    after: Bytes = REFACTORED,
    testResult: TaskTestResult = { verdict: "trusted-pass" },
  ) {
    const reopenedState = committed(graph());
    const attempt = authority(reopenedState, 1, REOPENED);
    const state = registered(reopenedState, attempt, REOPENED);
    const ports: ExactImplementationSettlementPorts = {
      repository: {
        root: attemptRootAt("/repo"),
        authoritativeStatePath: "/repo/.claude/state/active_task_graph.json",
        observeTaskLocal: () => observedBytes(state, REOPENED, after),
      },
      lint: () => ({ ok: true, value: { kind: "clean" } }),
      newTests: { collect: () => ({ ok: true, value: NEW_TEST_EVIDENCE_NOT_WRITTEN }) },
    };
    const facts: ExactImplementationTransportFacts = {
      transport: "Claude", authority: attempt, observedAt: "2026-12-13T00:05:01.000Z" as never,
      parserModifiedPaths: FILES.filter((file) => REOPENED[file] !== after[file]), parserPathLabel: "fixture paths",
      taskCompleted: true, test: { result: testResult, evidence: "suite green" },
      proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY, ledger,
    };
    const settledShell = settleExactImplementation(state, facts, ports);
    if (settledShell.application.kind !== "applied") throw new Error(`expected an applied settlement, got ${settledShell.application.kind}`);
    return { ...settledShell, application: settledShell.application };
  }

  it("settles green → write → green implemented, recording the green and the write as evidence", () => {
    const { application } = settleThroughShell({ kind: "read", events: [GREEN, WRITE_IMPL, GREEN] });
    expect(application.transition.kind).toBe("implemented");
    expect(byId(application.state, "T1").proof).toMatchObject({
      state: "satisfied",
      evidence: expect.arrayContaining([
        { kind: "green-before-implementation-write", green: { index: 0, command: "npx vitest run src/order.test.ts" }, implementationWrite: IMPL },
      ]),
    });
    expectLoads(application.state);
  });

  it.each<[string, readonly Evidence[], string]>([
    ["a write before any run", [WRITE_IMPL, GREEN], "proof:green-baseline-unproven:green-missing"],
    ["a red before the write: a fix, not a refactor", [RED, WRITE_IMPL, GREEN], "proof:green-baseline-unproven:green-missing"],
    ["no implementation write in the ledger", [GREEN], "proof:green-baseline-unproven:implementation-write-missing"],
  ])("fails an attempt with %s by that gap, keeping the scope for the retry", (_name, events, failureKind) => {
    const { application } = settleThroughShell({ kind: "read", events });
    expect(application.transition).toMatchObject({ kind: "retry-required", receipt: { failureKinds: [failureKind] } });
    expect(byId(application.state, "T1").reopen_scope).toEqual(SCOPE);
    expectLoads(application.state);
  });

  it("hands the judge a Pi-structured test result: a missing green is then untrusted-only", () => {
    const piStructured: TaskTestResult = { verdict: "untrusted", passed: true, label: "pi-structured", provenance: "pi-structured" };
    const { application } = settleThroughShell({ kind: "read", events: [WRITE_IMPL] }, REFACTORED, piStructured);
    expect(byId(application.state, "T1").proof).toMatchObject({
      state: "failed", failures: expect.arrayContaining([{ kind: "green-baseline-unproven", gap: { kind: "green-missing", untrustedOnly: true } }]),
    });
  });

  it("holds an unreadable ledger as infrastructure, consuming no attempt", () => {
    const settledShell = settleThroughShell({ kind: "unreadable", reason: "ledger torn" });
    expect(settledShell.application.transition.kind).toBe("infrastructure-blocked");
    expect(environmentBlockDetail(settledShell.application)).toContain("ledger torn");
  });
});

// --- The recovery: a pending full reopening re-scoped to a refactor (the T25 shape) ---

/** T1 reopened by default, its attempt failed `red-then-green-unproven` on a behaviour-preserving change: retry owed. */
function stuckOnRedThenGreen(): TaskGraph {
  const result = attempted(committed(graph(), request()), 1, REOPENED, REFACTORED);
  expect(result.transition).toMatchObject({
    kind: "retry-required", receipt: { failureKinds: expect.arrayContaining([expect.stringContaining("proof:red-then-green-unproven")]) },
  });
  return result.state;
}

const rescopeRequest = (extra: Partial<Pick<ReopeningRescopeRequest, "wave" | "taskId" | "reason">> = {}): ReopeningRescopeRequest => ({
  ...value(parseReopeningRescopeArgs(["--wave", "1", "--task", "T1", "--needs", "refactor", "--reason", REASON])),
  ...extra,
});
const rescoped = (state: TaskGraph, req = rescopeRequest()): ReopeningRescope => {
  const result = rescopePendingReopening(state, req, undefined);
  if (!result.ok) throw new Error(`expected a re-scope, got ${result.error.kind}: ${result.error.message}`);
  return result.value;
};
const rescopeRefusal = (state: TaskGraph, req = rescopeRequest()): ReopeningRescopeRefusal => {
  const result = rescopePendingReopening(state, req, undefined);
  if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
  return result.error;
};

describe("parseReopeningRescopeArgs --needs refactor", () => {
  it("takes the Wave, the Task, refactor and a reason, with no runs root", () => {
    expect(rescopeRequest()).toEqual({ wave: 1, taskId: "T1", needs: "refactor", reason: REASON });
  });

  it.each([
    [["--wave", "1", "--task", "T1", "--needs", "refactor", "--runs-root", "r", "--reason", "x"], "--runs-root is read only with --needs comments"],
    [["--wave", "1", "--task", "T1", "--needs", "tests", "--reason", "x"], "--needs must be comments or refactor"],
    [["--wave", "1", "--task", "T1", "--needs", "refactor", "--reason", " "], "--reason must say why the Finding needs a refactor"],
  ] as const)("refuses %j", (args, problem) => {
    expect(parseReopeningRescopeArgs(args)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });
});

describe("rescopePendingReopening --needs refactor: the recovery for a pending full reopening of a refactor", () => {
  it("puts the Task under the refactor scope citing its reopening, keeping its attempt history and owed retry", () => {
    const stuck = stuckOnRedThenGreen();
    const before = byId(stuck, "T1");
    const outcome = rescoped(stuck);
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(outcome.audit).toEqual({
      schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: "T1", reopening: 0, needs: "refactor", reason: REASON,
    });
    const t1 = byId(outcome.graph, "T1");
    expect(t1.reopen_scope).toEqual(SCOPE);
    expect(t1.proof).toMatchObject({ state: "pending", obligations: REFACTOR_OBLIGATIONS });
    expect(t1.implementation_attempt_history).toEqual(before.implementation_attempt_history);
    expect(t1.retry_count).toBe(before.retry_count);
    expect(outcome.graph.reopening_rescope_history).toEqual([outcome.audit]);
    expectLoads(outcome.graph);

    const derivation = deriveTaskImplementationDispatch(t1, undefined);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    expect(derivation.dispatch.kind).toBe("retry-implementation");
    expect(derivation.dispatch.promptAppendix).toContain("## Refactor reopening (BINDING, ADR-0151)");
  });

  it("settles the retry, measured from the bytes it registers with, once it shows a green before its write", () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const done = attempted(outcome.graph, 2, REOPENED, REFACTORED, SHOWN);
    expect(done.transition.kind).toBe("implemented");
    expect(byId(done.state, "T1").proof).toMatchObject({ state: "satisfied", obligations: REFACTOR_OBLIGATIONS });
    expectLoads(done.state);
  });

  it("is idempotent, and refuses a second re-scope with another reason", () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(rescoped(outcome.graph)).toEqual({ kind: "already-rescoped", audit: outcome.audit });
    expect(rescopeRefusal(outcome.graph, rescopeRequest({ reason: "another" }))).toMatchObject({ kind: "already-scoped", message: expect.stringContaining("refactor") });
  });

  it("is what reopen-task --needs refactor would have given the Task, but for the reopening it cites", () => {
    const outcome = rescoped(committed(graph(), request()));
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const direct = byId(committed(graph()), "T1");
    expect(byId(outcome.graph, "T1").reopen_scope).toEqual(direct.reopen_scope);
    expect(byId(outcome.graph, "T1").proof).toEqual(direct.proof);
  });

  it.each<[string, () => TaskGraph, ReopeningRescopeRefusal["kind"], string]>([
    ["an implemented Task", () => graph(), "not-pending", "reopen-task --needs refactor"],
    ["a refactor reopening", () => committed(graph()), "already-scoped", "refactor"],
    ["a tests-only reopening", () => committed(graph(), request("tests")), "already-scoped", "tests-only"],
    ["a Task with no test file", () => committed(graph([
      i6PlanTask("T1", 1, [IMPL], {
        status: "implemented", verification_policy: NEW_TESTS_WAIVED, review_status: "passed", proof: satisfiedUnder(NEW_TESTS_WAIVED, [IMPL]),
      }),
    ]), request()), "refactor-no-test-files", "no test file"],
  ])("refuses %s, changing nothing", (_name, build, kind, detail) => {
    const state = build();
    const before = JSON.stringify(state);
    expect(rescopeRefusal(state)).toMatchObject({ kind, message: expect.stringContaining(detail) });
    expect(JSON.stringify(state)).toBe(before);
  });
});

/** T1's two-attempt lineage under `state` escalated, its scope dropped (ADR-0151). */
function escalatedFrom(state: TaskGraph): Readonly<{ state: TaskGraph; receiptId: string }> {
  const retry = attempted(state, 1, REOPENED, REOPENED, SHOWN);
  const escalated = attempted(retry.state, 2, REOPENED, REOPENED, SHOWN);
  if (escalated.transition.kind !== "escalation-required") throw new Error(`expected an escalation, got ${escalated.transition.kind}`);
  return { state: escalated.state, receiptId: escalated.transition.receipt.receiptId };
}

/** `state` with T1's terminal escalation `receiptId` remediated, as `helper orchestration remediate` writes it. */
function remediated(state: TaskGraph, receiptId: string): TaskGraph {
  const command = remediateImplementationEscalation(byId(state, "T1"), {
    executing: false, terminalReceiptId: receiptId, observedAt: "2026-12-13T00:09:00.000Z",
  });
  if (!command.ok) throw new Error(`expected a remediation, got ${command.error.kind}`);
  return { ...state, tasks: state.tasks.map((task) => task.id === "T1" ? command.value.task : task) };
}

/** A refactor reopening whose scope ended by escalation, remediated: the fresh attempt is a full re-implementation. */
function remediatedRefactorReopening(): TaskGraph {
  const { state, receiptId } = escalatedFrom(committed(graph()));
  return remediated(state, receiptId);
}

describe("rescopePendingReopening after a scoped reopening's scope ended by escalation (ADR-0159)", () => {
  it("restores the refactor scope the escalation ended, citing the same reopening, and the State File proves it", () => {
    const state = remediatedRefactorReopening();
    const t1 = byId(state, "T1");
    expect(t1.reopen_scope).toBeUndefined();
    expect(kinds(t1)).toContain("red-then-green");
    expect(reopenScopeStanding(state, t1)).toEqual({ kind: "ended-by-escalation", reopening: 0, needs: "refactor" });

    const outcome = rescoped(state);
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(outcome.audit).toEqual({
      schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: "T1", reopening: 0, needs: "refactor", reason: REASON,
    });
    const restored = byId(outcome.graph, "T1");
    expect(restored.reopen_scope).toEqual(byId(committed(graph()), "T1").reopen_scope);
    expect(restored.proof).toMatchObject({ state: "pending", obligations: REFACTOR_OBLIGATIONS });
    expect(restored.implementation_attempt_history).toEqual(t1.implementation_attempt_history);
    expect(reopenScopeStanding(outcome.graph, restored)).toMatchObject({ kind: "in-force", reopening: 0 });
    expectLoads(outcome.graph);

    const derivation = deriveTaskImplementationDispatch(restored, undefined);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    expect(derivation.dispatch.promptAppendix).toContain("## Refactor reopening (BINDING, ADR-0151)");

    // The fresh attempt is judged under the restored scope, measured from the bytes it registers with.
    const done = attempted(outcome.graph, 1, REOPENED, REFACTORED, SHOWN);
    expect(done.transition.kind).toBe("implemented");
    expect(byId(done.state, "T1").proof).toMatchObject({ state: "satisfied", obligations: REFACTOR_OBLIGATIONS });
    expectLoads(done.state);
  });

  it("is idempotent, and refuses another reason while the restored scope is in force", () => {
    const outcome = rescoped(remediatedRefactorReopening());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const before = JSON.stringify(outcome.graph);
    expect(rescoped(outcome.graph)).toEqual({ kind: "already-rescoped", audit: outcome.audit });
    expect(rescopeRefusal(outcome.graph, rescopeRequest({ reason: "another" })))
      .toMatchObject({ kind: "already-scoped", message: expect.stringContaining("refactor") });
    expect(JSON.stringify(outcome.graph)).toBe(before);
  });

  it("still refuses while the reopening's own scope is in force, and before the escalation is remediated", () => {
    expect(rescopeRefusal(committed(graph()))).toMatchObject({ kind: "already-scoped" });
    const { state } = escalatedFrom(committed(graph()));
    expect(reopenScopeStanding(state, byId(state, "T1"))).toMatchObject({ kind: "ended-by-escalation", needs: "refactor" });
    expect(rescopeRefusal(state)).toMatchObject({ kind: "lineage-not-dispatchable", message: expect.stringContaining("remediate it first") });
  });

  it("re-grants the scope once per escalation that ended it: a second escalation, remediated, re-scopes again", () => {
    const first = rescoped(remediatedRefactorReopening());
    if (first.kind !== "rescoped") throw new Error("expected a re-scope");
    const again = escalatedFrom(first.graph);
    expect(byId(again.state, "T1").reopen_scope).toBeUndefined();
    const state = remediated(again.state, again.receiptId);
    const second = rescoped(state, rescopeRequest({ reason: "the Finding still needs only a refactor" }));
    if (second.kind !== "rescoped") throw new Error("expected a second re-scope");
    expect(second.graph.reopening_rescope_history).toHaveLength(2);
    expect(byId(second.graph, "T1").reopen_scope).toMatchObject({ needs: "refactor", reopening: 0 });
    expectLoads(second.graph);
  });

  it("answers a repeat only of the re-scope that set the scope in force, not of an earlier one whose scope ended", () => {
    const first = rescoped(remediatedRefactorReopening());
    if (first.kind !== "rescoped") throw new Error("expected a re-scope");
    const again = escalatedFrom(first.graph);
    const secondRequest = rescopeRequest({ reason: "the Finding still needs only a refactor" });
    const second = rescoped(remediated(again.state, again.receiptId), secondRequest);
    if (second.kind !== "rescoped") throw new Error("expected a second re-scope");
    expect(rescoped(second.graph, secondRequest)).toEqual({ kind: "already-rescoped", audit: second.audit });
    // The first re-scope's reason and needs match an audit too, but its scope ended: the one in force is another.
    expect(rescopeRefusal(second.graph, rescopeRequest())).toMatchObject({ kind: "already-scoped" });
  });

  it("refuses a scope that ended with no escalation to account for it, changing nothing", () => {
    const committedState = committed(graph());
    const { reopen_scope: _dropped, ...unscoped } = byId(committedState, "T1");
    const state = { ...committedState, tasks: committedState.tasks.map((task) => task.id === "T1" ? unscoped as Task : task) };
    expect(reopenScopeStanding(state, byId(state, "T1"))).toEqual({
      kind: "unaccounted", reopening: 0, needs: "refactor", grants: 1, escalations: 0,
    });
    const before = JSON.stringify(state);
    expect(rescopeRefusal(state)).toMatchObject({
      kind: "reopening-scoped", message: expect.stringContaining("records 0 escalation(s), so how that scope ended cannot be told"),
    });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("tells the operator, at status and at remediate, that the fresh attempt is a full re-implementation and how to restore the scope", () => {
    const { state } = escalatedFrom(committed(graph()));
    const hint = endedScopeHint(reopenScopeStanding(state, byId(state, "T1")), byId(state, "T1"));
    expect(hint).toEqual({ kind: "restorable", taskId: "T1", wave: 1, reopening: 0, needs: "refactor" });
    if (hint === null) throw new Error("expected a hint");
    expect(endedScopeNote(hint)).toBe(
      "T1's reopening 0 scoped it to --needs refactor, and its escalation ended that scope, so the attempt remediate dispatches " +
        "is a full re-implementation that owes the I6 red-then-green order. If the Finding still needs only a refactor, restore " +
        "the scope after remediating and before dispatching: " +
        reopeningRescopeCommand({ wave: 1, taskId: "T1", needs: "refactor", reason: "<why the Finding needs a refactor>" }),
    );
    expect(endedScopeHint(reopenScopeStanding(committed(graph()), byId(committed(graph()), "T1")), byId(state, "T1"))).toBeNull();
  });
});

describe("helper orchestration remediate on an escalated refactor reopening (ADR-0159)", () => {
  /** Run `remediate` on `state`'s terminal escalation `receiptId` of T1 from its State File; what it printed, and the graph after. */
  async function remediatedThroughHelper(state: TaskGraph, receiptId: string): Promise<Readonly<{ output: string; after: TaskGraph }>> {
    const root = canonicalTempDir("loom-remediate-scope-note-");
    const statePath = join(root, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(root, ".claude", "state"), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state));
    const previous = process.env.LOOM_STATE_PATH;
    process.env.LOOM_STATE_PATH = statePath;
    const written: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
    try {
      expect(await remediateOperation(["--task", "T1", "--receipt", receiptId, "--reason", "the gate is fixed"])).toEqual({ kind: "allow" });
      return { output: written.join(""), after: value(parseTaskGraph(JSON.parse(readFileSync(statePath, "utf8")))) };
    } finally {
      stdout.mockRestore();
      if (previous === undefined) delete process.env.LOOM_STATE_PATH;
      else process.env.LOOM_STATE_PATH = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("retires the escalation and prints that the fresh attempt is a full re-implementation, naming the re-scope that restores it", async () => {
    const { state, receiptId } = escalatedFrom(committed(graph()));
    const { output, after } = await remediatedThroughHelper(state, receiptId);
    expect(output).toContain("is a full re-implementation that owes the I6 red-then-green order");
    expect(output).toContain(reopeningRescopeCommand({ wave: 1, taskId: "T1", needs: "refactor", reason: "<why the Finding needs a refactor>" }));
    expect(rescoped(after).kind).toBe("rescoped");
  });

  it("says to reopen instead when the escalation accounts for fewer ended scopes than the reopening granted", async () => {
    // A second grant of reopening 0 that one escalation pays for in the State File, but which no escalation ended since.
    const { state, receiptId } = escalatedFrom(committed(graph()));
    const regranted: TaskGraph = {
      ...state,
      reopening_rescope_history: [{
        schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: value(parseTaskId("T1")), reopening: 0, needs: "refactor", reason: REASON,
      }],
    };
    expectLoads(regranted);
    const { output } = await remediatedThroughHelper(regranted, receiptId);
    expect(output).toContain("T1's reopening 0 scoped it to --needs refactor 2 time(s), and it carries no scope now");
    expect(output).toContain("Let it settle, then reopen it with --needs refactor instead (helper orchestration reopen-task)");
    expect(output).not.toContain("rescope-reopening --wave");
  });
});

describe("the State File bounds re-scopes by the escalations that ended a scope (ADR-0159)", () => {
  it("refuses a re-scope of a scoped reopening whose scope no escalation ended", () => {
    const raw = JSON.parse(JSON.stringify(committed(graph()))) as Record<string, unknown>;
    const rescope = { schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: "T1", reopening: 0, needs: "refactor", reason: REASON };
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: [rescope] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("could not have ended: the Task's attempt history records no escalation for it") });
  });

  it("refuses a second re-scope of a full reopening with no escalation between", () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const raw = JSON.parse(JSON.stringify(outcome.graph)) as Record<string, unknown> & { reopening_rescope_history: unknown[] };
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: [...raw.reopening_rescope_history, outcome.audit] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("could not have ended") });
  });

  it("refuses a re-scope paid for by an escalation of an earlier reopening's lineage, though the escalations outnumber the re-grants", () => {
    // Reopening 0's lineage escalated twice and was re-scoped once, then implemented; reopening 1 followed.
    const once = escalatedFrom(committed(graph()));
    const twice = escalatedFrom(remediated(once.state, once.receiptId));
    const restored = rescoped(remediated(twice.state, twice.receiptId));
    if (restored.kind !== "rescoped") throw new Error("expected a re-scope");
    const done = attempted(restored.graph, 1, REOPENED, REFACTORED, SHOWN);
    expect(done.transition.kind).toBe("implemented");
    const reopenedAgain = committed(done.state);
    expectLoads(reopenedAgain);
    const history = byId(reopenedAgain, "T1").implementation_attempt_history ?? [];
    expect(history.filter(({ transition }) => transition === "escalation-required")).toHaveLength(2);

    // A forged re-scope of reopening 1, whose own lineage has not escalated: two re-grants against two escalations in all.
    const raw = JSON.parse(JSON.stringify(reopenedAgain)) as Record<string, unknown> & { reopening_rescope_history: unknown[] };
    const forged = { ...restored.audit, reopening: 1 };
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: [...raw.reopening_rescope_history, forged] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("re-scopes T1's reopening 1 while the scope reopening 1 already granted could not have ended"),
    });
  });
});

describe("the State File proves a refactor re-scope", () => {
  const document = () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    return JSON.parse(JSON.stringify(outcome.graph)) as Record<string, unknown> & { reopening_rescope_history: Record<string, unknown>[] };
  };

  it("refuses a re-scoped Task once its re-scope audit is gone", () => {
    const { reopening_rescope_history: _dropped, ...rest } = document();
    expect(parseTaskGraph(rest)).toMatchObject({ ok: false, error: expect.stringContaining("nor was re-scoped to a refactor for this Task") });
  });

  it("refuses a re-scope audit that recorded other needs than the scope's", () => {
    const raw = document();
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: raw.reopening_rescope_history.map((audit) => ({ ...audit, needs: "comments" })) }))
      .toMatchObject({ ok: false, error: expect.stringContaining("nor was re-scoped to a refactor for this Task") });
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: raw.reopening_rescope_history.map((audit) => ({ ...audit, needs: "tests" })) }))
      .toMatchObject({ ok: false, error: expect.stringContaining('needs must be "comments" or "refactor"') });
  });
});

describe("operations beside a refactor Task", () => {
  it("refuses to arm attestation", () => {
    expect(armImplementationAttestation(byId(committed(graph()), "T1"), { executing: false }))
      .toMatchObject({ ok: false, error: { kind: "tests-only-not-attestable", taskId: "T1" } });
  });

  it("is left to its attempt by reconcile, however satisfied its stored evidence looks", () => {
    const t1: Task = { ...byId(committed(graph()), "T1"), test_result: { verdict: "trusted-pass" }, files_modified: [IMPL] };
    expect(attemptOnlySettlement(t1)).toBe("refactor-reopening");
    expect(reconcileTaskFromStoredEvidence(t1, [IMPL], parseNewTestEvidence(true, "1 new test"), i6RunnerManifest(), NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" }))
      .toBe(t1);
  });

  it("re-scopes it before its first attempt, re-classifying its files, and refuses once the attempt measured from a baseline", () => {
    const state = committed(graph());
    const add = value(parseTaskRescopeArgs(["--task", "T1", "--add-file", "src/order-edge.test.ts", "--reason", "the edge test runs green too"]));
    const result = rescopeTask(state, add, null);
    if (!result.ok || result.value.kind !== "rescoped") throw new Error(`expected a re-scope, got ${JSON.stringify(result)}`);
    const t1 = byId(result.value.graph, "T1");
    expect(t1.reopen_scope).toEqual({ ...SCOPE, testFiles: [TEST, "src/order-edge.test.ts"] });
    expect(t1.proof?.obligations).toContainEqual({ kind: "green-before-implementation-write", testFiles: [TEST, "src/order-edge.test.ts"] });
    expectLoads(result.value.graph);

    const retried = attempted(state, 1, REOPENED, REOPENED, SHOWN).state;
    expect(rescopeTask(retried, add, null)).toMatchObject({ ok: false, error: { kind: "refactor-attempted" } });
  });

  it("refuses to re-scope away its only implementation file, changing nothing", () => {
    const state = committed(graph());
    const before = JSON.stringify(state);
    const remove = value(parseTaskRescopeArgs(["--task", "T1", "--remove-file", IMPL, "--reason", "drop the implementation"]));
    expect(rescopeTask(state, remove, null))
      .toMatchObject({ ok: false, error: { kind: "refactor-unclassifiable", message: expect.stringContaining("no implementation file to change") } });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("refuses to re-scope away its only test file, changing nothing", () => {
    const waived = i6PlanTask("T1", 1, FILES, {
      status: "implemented", verification_policy: NEW_TESTS_WAIVED, review_status: "passed", proof: satisfiedUnder(NEW_TESTS_WAIVED, FILES),
    });
    const state = committed(graph([waived]));
    const before = JSON.stringify(state);
    const remove = value(parseTaskRescopeArgs(["--task", "T1", "--remove-file", TEST, "--reason", "drop the test"]));
    expect(rescopeTask(state, remove, null))
      .toMatchObject({ ok: false, error: { kind: "refactor-unclassifiable", message: expect.stringContaining("no test file to run green") } });
    expect(JSON.stringify(state)).toBe(before);
  });
});

describe("retro facts count refactor reopenings apart", () => {
  it("counts a refactor reopening and a re-scope of a full one", () => {
    const direct = retroFacts(committed(graph())).waves[0]!;
    expect(direct).toMatchObject({ taskReopenings: 1, testsOnlyReopenings: 0, commentsOnlyReopenings: 0, refactorReopenings: 1 });
    expect(renderWaveDigest(direct)).toContain("1 refactor reopening");
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const recovered = retroFacts(outcome.graph).waves[0]!;
    expect(recovered).toMatchObject({ taskReopenings: 1, commentsOnlyReopenings: 0, refactorReopenings: 1 });
    expect(recovered.tasks.find(({ taskId }) => taskId === "T1")).toMatchObject({ reopenings: 1, commentsOnlyReopenings: 0, refactorReopenings: 1 });
    expect(renderWaveDigest(retroFacts(committed(graph(), request())).waves[0]!)).not.toContain("refactor");
  });
});

describe("the brief for a refactor attempt", () => {
  it("states the refactor obligations and owes no I6 section", () => {
    const prompt = renderI6Brief(byId(committed(graph()), "T1"));
    expect(prompt).toContain("Reopened for a refactor (ADR-0151) — BINDING.");
    expect(prompt).toContain("## Refactor reopening (BINDING, ADR-0151)");
    expect(prompt).not.toContain("I6 red-then-green — BINDING");
    expect(prompt).toContain("and your tests pass (regression).");
  });

  it("states test-files-pass in place of regression under a regression waiver (ADR-0106)", () => {
    const prompt = renderI6Brief(byId(committed(waivedGraph()), "T1"));
    expect(prompt).toContain("your test files pass (`test-files-pass`): regression is waived (`acceptance-red-window`)");
    expect(reopenScopeDispatchAppendix(byId(committed(waivedGraph()), "T1").reopen_scope!, { kind: "test-files-pass", waiver: "acceptance-red-window" }, []))
      .toContain("3. **Still green.**");
  });
});
