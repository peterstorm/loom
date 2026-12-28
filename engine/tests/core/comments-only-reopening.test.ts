/**
 * A reopening for comments only (ADR-0149): `reopen-task --needs comments`
 * reopens a Task whose Finding is the text of a comment, and
 * `rescope-reopening` narrows a pending full reopening to the same scope. Its
 * Proof is measured from the bytes the Wave Gate reviewed (the Task's Review
 * Basis): every implementation file may differ from them only in comments,
 * the tests must pass, and no I6 order is owed. Pinned here: the argument
 * grammar, the decision and its refusals, the Proof derivation and
 * evaluation, settlement (pure, and against a repository over Lua comments),
 * the State File boundary, the re-scope recovery of a pending reopening, and
 * the operations, retro facts and brief beside a comments-only Task.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { DeclaredArtifactBaseline } from "../../src/core/artifact-baseline";
import { commentsOnlyTargetScope, type CommentScopeObservation, type CommentScopeObservations } from "../../src/core/comments-only-reopening";
import {
  buildTaskLocalByteObservation,
  NO_ENGINE_SKELETONS,
  redThenGreenDuty,
  settleObservedImplementation,
  type TaskLocalByteObservation,
} from "../../src/core/implementation-application";
import { createImplementationAttemptAuthority, type ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { armImplementationAttestation, remediateImplementationEscalation } from "../../src/core/implementation-lifecycle";
import {
  commentsOnlyScopeOfProof,
  deriveProofObligations,
  evaluateProofObligations,
  evaluateTaskProof,
  isReopenScopedProof,
  reopenScopeOfProof,
  NO_CONTRACT_TASK_OBSERVATION,
  parseTaskProof,
  redThenGreenScope,
  TRUSTED_LEDGER_ONLY_POLICY,
  type ProofObligation,
  type SatisfiedTaskProof,
} from "../../src/core/proof-obligations";
import {
  changedBeyondComments,
  commentsOnlyDispatchAppendix,
  parseReopenScope,
  reopeningNeedsOf,
  type CommentsOnlyScope,
} from "../../src/core/reopen-scope";
import {
  observedRescopeRequest,
  parseReopeningRescopeArgs,
  rescopePendingReopening,
  type ReopeningRescope,
  type ReopeningRescopeRefusal,
  type ReopeningRescopeRequest,
} from "../../src/core/reopening-rescope";
import { parseProblemReportFlags } from "../../src/core/problem-report";
import { reportFromLiveAttempt } from "../../src/core/problem-report-state";
import { retroFacts } from "../../src/core/retro-facts";
import { renderWaveDigest } from "../../src/core/retro-status";
import { commentFingerprint, type CommentFingerprint } from "../../src/core/reviewed-file";
import { WAVE_REVIEWER_PROTOCOL_V4 } from "../../src/core/reviewer-contract";
import { parseTaskId } from "../../src/core/task-id";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import {
  parseTaskReopeningArgs,
  reopenImplementedTasks,
  type TaskReopening,
  type TaskReopeningRefusal,
  type TaskReopeningRequest,
} from "../../src/core/task-reopening";
import { parseTaskRescopeArgs, rescopeTask } from "../../src/core/task-rescope";
import { returnToRevalidation } from "../../src/core/task-revalidation";
import { registerTaskExecutionBaseline } from "../../src/core/validate-task-execution";
import { parseVerificationPolicy, REQUIRED_VERIFICATION_POLICY, type StoredVerificationPolicy } from "../../src/core/verification-policy";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { attemptOnlySettlement } from "../../src/handlers/helpers/reconcile-implementation-proof";
import { leafCommentFingerprint } from "../../src/handlers/helpers/comment-scope-observation";
import { observeTaskLocalCompletion, REAL_TASK_LOCAL_PORTS } from "../../src/handlers/helpers/task-local-completion";
import { parseTaskGraph } from "../../src/state-file-wire";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, type Task, type TaskGraph, type TaskTestResult } from "../../src/types";
import { captureDeclaredArtifactBaseline } from "../../src/utils/declared-artifact-snapshot";
import { captureRepositoryChangeBaseline } from "../../src/utils/repository-change-baseline";
import type { ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { contract, surface } from "../fixtures/contract-status-fixtures";
import { renderI6Brief } from "../fixtures/i6-brief";
import { settledByAttestation } from "../fixtures/implementation-settlement";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { preI6Graph, preI6Implemented } from "../fixtures/pre-i6-graph";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { mutationManifest } from "../fixtures/task-mutation";
import { value } from "../fixtures/parse-result";
import { observingNothing, parseWithStoredFileList, storedAttesting, storedDistill } from "../fixtures/scoped-reopening";
import {
  activeWaveGateFixture,
  distillTaskFixture,
  fileOf,
  protectedGraphFixture,
  shownRedThenGreen,
  trustedPassEvidence,
} from "../fixtures/task-lifecycle";

const IMPL = "lua/order.lua";
const TEST = "src/order.test.ts";
const FILES = [IMPL, TEST] as const;
const REASON = "comment-analyzer-1: the header names the wrong module";
const RUNS_ROOT = ".claude/reviews/wave-gate-runs";

/** The reviewed Lua: a header, a long comment, and a string holding `--`, which is code. */
const LUA = [
  "--- Order totals.",
  "local M = {}",
  "--[[ Sums the lines. ]]",
  "function M.total(lines) return #lines .. \" -- items\" end",
  "--[==[ Kept for ]] callers. ]==]",
  "return M",
  "",
].join("\n");
const SPEC = "it('totals', () => {});\n";
const REVIEWED = { [IMPL]: LUA, [TEST]: SPEC } as const;
const HEADER_FIX = LUA.replace("--- Order totals.", "--- Order totals, summed per line.\n-- Pure.");
const LONG_FIX = LUA.replace("--[[ Sums the lines. ]]", "--[[ Sums the lines,\n  in order. ]]").replace("Kept for ]] callers.", "Kept for old ]] callers.");
const STRING_EDIT = LUA.replace("\" -- items\"", "\" --- items\"");
const CODE_EDIT = LUA.replace("#lines", "#lines + 0");

const fingerprint = (path: string, text: string): CommentFingerprint => commentFingerprint(path, { kind: "text", text });

const BASIS = { run_id: "wave1-gate-a", authority_digest: "a".repeat(64), packet_id: "b".repeat(64), head_sha: "c".repeat(64) } as const;
const acceptance = (generation: number, scope: readonly string[] = FILES) => ({
  generation, ...BASIS, scope: [...scope], reviewer_protocol: WAVE_REVIEWER_PROTOCOL_V4,
});

/** The satisfied Proof an I6-era Task under `policy` settled with, having changed `files`. */
function satisfiedUnder(policy: StoredVerificationPolicy, files: readonly string[]): SatisfiedTaskProof {
  const proof = evaluateTaskProof(
    {
      verificationPolicy: value(parseVerificationPolicy(policy)),
      declaredArtifacts: files,
      declaredArtifactExpectation: "changed",
      redThenGreen: "owed-if-new-tests",
    },
    trustedPassEvidence(files, { redThenGreen: shownRedThenGreen(files[0]) }),
  );
  if (proof.state !== "satisfied") throw new Error("fixture Proof must be satisfied");
  return proof;
}

const REQUIRED: StoredVerificationPolicy = { regression: { kind: "required" }, new_tests: { kind: "required" } };
const WAIVED: StoredVerificationPolicy = { regression: { kind: "waived", reason: "acceptance-red-window" }, new_tests: { kind: "required" } };

/** An implemented Task the Wave Gate accepted over `files`, under `policy`. */
const reviewed = (id: string, files: readonly string[] = FILES, policy: StoredVerificationPolicy = REQUIRED): Task =>
  i6PlanTask(id, 1, files, {
    status: "implemented", verification_policy: policy, proof: satisfiedUnder(policy, files),
    review_status: "passed", review_generation: 2, accepted_review_authority: acceptance(2, files),
  });

/** Wave 1 current under an I6-era manifest: reviewed T1 and T2, no Wave Gate registered. */
function graph(tasks?: readonly Task[], overrides: Record<string, unknown> = {}): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: null, current_wave: 1, executing_tasks: [],
    verification_manifest: i6RunnerManifest(),
    tasks: tasks ?? [reviewed("T1"), reviewed("T2", ["lua/pay.lua", "src/pay.test.ts"])],
    wave_gates: { "1": { ...newWaveGate(), impl_complete: true } },
    ...overrides,
  });
}

type Bytes = Readonly<Record<string, string>>;

/** What the shell would observe of `task`: its basis froze `basis`, the worktree holds `now`. */
const observation = (now: Bytes, basis: Bytes = REVIEWED, paths: readonly string[] = FILES, runId: string = BASIS.run_id): CommentScopeObservation => ({
  kind: "observed",
  basis: { runId, authorityDigest: BASIS.authority_digest, packetId: BASIS.packet_id, headSha: BASIS.head_sha },
  files: new Map(paths.map((path) => [path, { before: fingerprint(path, basis[path] ?? ""), current: fingerprint(path, now[path] ?? "") }])),
});
const observed = (now: Bytes = REVIEWED, ids: readonly string[] = ["T1"]): CommentScopeObservations => new Map(ids.map((id) => [id, observation(now)]));

const request = (needs?: string, taskIds: readonly string[] = ["T1"], extra: readonly string[] = needs === "comments" ? ["--runs-root", RUNS_ROOT] : []): TaskReopeningRequest =>
  value(parseTaskReopeningArgs([
    "--wave", "1", ...taskIds.flatMap((id) => ["--task", id]), "--reason", REASON, ...(needs === undefined ? [] : ["--needs", needs]), ...extra,
  ]));
const COMMENTS = request("comments");

const reopened = (state: TaskGraph, req = COMMENTS, seen = observed()): TaskReopening => {
  const result = reopenImplementedTasks(state, req, seen);
  if (!result.ok) throw new Error(`expected a reopening, got ${result.error.kind}: ${result.error.message}`);
  return result.value;
};
const committed = (state: TaskGraph, req = COMMENTS, seen = observed()): TaskGraph => {
  const outcome = reopened(state, req, seen);
  if (outcome.kind !== "reopened") throw new Error("expected a committed reopening");
  return outcome.graph;
};
const refusal = (state: TaskGraph, req = COMMENTS, seen = observed()): TaskReopeningRefusal => {
  const result = reopenImplementedTasks(state, req, seen);
  if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
  return result.error;
};
const byId = (state: TaskGraph, id: string): Task => state.tasks.find((candidate) => candidate.id === id)!;
const kinds = (task: Task): readonly string[] => (task.proof?.obligations ?? []).map(({ kind }) => kind);
const roundTrip = (state: TaskGraph) => parseTaskGraph(JSON.parse(JSON.stringify(state)));
const expectLoads = (state: TaskGraph) => {
  const parsed = roundTrip(state);
  expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
};

const SCOPE: CommentsOnlyScope = {
  needs: "comments", implementationFiles: [{ path: IMPL, before: fingerprint(IMPL, LUA) }], testFiles: [TEST], reopening: 0,
};
const COMMENTS_ONLY_OBLIGATIONS: readonly ProofObligation[] = [
  { kind: "task-completed" },
  { kind: "regression-test-pass" },
  { kind: "implementation-changes-comment-only", implementationFiles: [IMPL], reopening: 0 },
];

describe("parseTaskReopeningArgs --needs comments", () => {
  it("names the runs root the Review Basis is read from, in any position", () => {
    expect(COMMENTS).toMatchObject({ needs: "comments", runsRoot: RUNS_ROOT });
    expect(value(parseTaskReopeningArgs(["--runs-root", RUNS_ROOT, "--needs", "comments", "--task", "T1", "--wave", "1", "--reason", "r"])))
      .toMatchObject({ needs: "comments", runsRoot: RUNS_ROOT });
  });

  it.each([
    [["--wave", "1", "--task", "T1", "--reason", "r", "--needs", "comments"], "--needs comments reads the Review Basis"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--runs-root", RUNS_ROOT], "--runs-root is read only with --needs comments"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--needs", "tests", "--runs-root", RUNS_ROOT], "--runs-root is read only with --needs comments"],
    [["--wave", "1", "--task", "T1", "--reason", "r", "--needs", "comments", "--runs-root", "a", "--runs-root", "b"], "--runs-root is given twice"],
  ] as const)("refuses %j", (args, problem) => {
    expect(parseTaskReopeningArgs(args)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });

  it("lists comments and refactor in its usage", () => {
    expect(parseTaskReopeningArgs([])).toMatchObject({ ok: false, error: expect.stringContaining("[--needs implementation|tests|comments|refactor]") });
  });
});

describe("reopenImplementedTasks --needs comments", () => {
  it("scopes the named Task to its frozen classification, its Review Basis fingerprints and this reopening's audit, with no I6 owed", () => {
    const outcome = reopened(graph());
    if (outcome.kind !== "reopened") throw new Error("expected a reopening");
    expect(outcome.audit).toEqual({
      schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, reopenedTaskIds: ["T1"], reason: REASON, abandonedRunId: null, needs: "comments",
    });
    expect(reopeningNeedsOf(outcome.audit)).toBe("comments");
    const t1 = byId(outcome.graph, "T1");
    expect(t1.reopen_scope).toEqual(SCOPE);
    expect(t1.reopen_baseline).toBeUndefined();
    expect(t1.proof).toMatchObject({ state: "pending", obligations: COMMENTS_ONLY_OBLIGATIONS });
    expect(kinds(t1)).not.toContain("red-then-green");
    expect(kinds(t1)).not.toContain("new-tests");
    // The scope is measured from the basis the next Wave Gate narrows against.
    expect(t1.review_basis).toMatchObject(BASIS);
    expect(byId(outcome.graph, "T2").status).toBe("implemented");
  });

  it("round-trips the scoped Task and its audit through the State File", () => {
    const state = committed(graph());
    const parsed = roundTrip(state);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) {
      expect(byId(parsed.value, "T1").reopen_scope).toEqual(SCOPE);
      expect(byId(parsed.value, "T1").proof).toEqual(byId(state, "T1").proof);
      expect(parsed.value.task_reopening_history).toEqual(state.task_reopening_history);
    }
  });

  it("tells the dispatched implementer which edits are allowed and that no red-then-green is owed", () => {
    const state = committed(graph());
    const derivation = deriveTaskImplementationDispatch(byId(state, "T1"), state);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    const appendix = derivation.dispatch.promptAppendix ?? "";
    expect(appendix).toContain("## Comments-only reopening (BINDING, ADR-0149)");
    expect(appendix).toContain("change nothing else in your implementation files");
    expect(appendix).toContain("`implementation-changes-beyond-comments`");
    expect(appendix).toContain("2. your tests pass, by your final verification run (regression).");
    expect(appendix).toContain("No red-then-green order and no new test is owed");

    expect(appendix).toContain(`- \`${IMPL}\` (comments only)`);
    expect(appendix).toContain(`Test files (yours to change):\n- \`${TEST}\``);
  });

  it("asks for a Problem Report the engine accepts for the scope's own file: an attempt that changes nothing settles without one", () => {
    const state = committed(graph());
    const appendix = commentsOnlyDispatchAppendix(SCOPE, { kind: "regression-test-pass" }, []);
    const kind = /send a `([a-z-]+)` Problem Report/.exec(appendix)?.[1] ?? "none named";
    const report = value(parseProblemReportFlags({ kind, file: IMPL, statement: "the total itself is wrong", line: undefined, testcase: undefined }));
    const live = registered(state, authority(state, 1, REVIEWED), REVIEWED);
    expect(reportFromLiveAttempt(live, value(parseTaskId("T1")), report)).toMatchObject({ ok: true, value: { report: { file: IMPL } } });
  });

  it("names how each kind of implementation file may change", () => {
    const scope: CommentsOnlyScope = {
      ...SCOPE,
      implementationFiles: [
        { path: IMPL, before: fingerprint(IMPL, LUA) },
        { path: "docs/orders.md", before: fingerprint("docs/orders.md", "# Orders\n") },
        { path: "src/orders.py", before: fingerprint("src/orders.py", "x = 1\n") },
      ],
    };
    const appendix = commentsOnlyDispatchAppendix(scope, { kind: "regression-test-pass" }, []);
    expect(appendix).toContain("- `docs/orders.md` (documentation: its text may change)");
    expect(appendix).toContain("- `src/orders.py` (no comment reading for this file: leave it byte-identical)");
  });

  it("is idempotent for the same needs and refuses a conflicting repeat by name", () => {
    const state = committed(graph());
    expect(reopened(state)).toMatchObject({ kind: "already-reopened" });
    expect(refusal(state, request("tests"))).toMatchObject({ kind: "needs-conflict", message: expect.stringContaining("--needs comments") });
    expect(refusal(state, request())).toMatchObject({ kind: "needs-conflict" });
  });

  it("scopes a Task whose policy waives regression, owing a passing run of its test files", () => {
    const t1 = byId(committed(graph([reviewed("T1", FILES, WAIVED)])), "T1");
    expect(t1.proof).toMatchObject({ state: "pending", obligations: [
      { kind: "task-completed" },
      { kind: "test-files-pass", testFiles: [TEST] },
      { kind: "implementation-changes-comment-only", implementationFiles: [IMPL], reopening: 0 },
    ] });
    expectLoads(committed(graph([reviewed("T1", FILES, WAIVED)])));
  });

  it("accepts a reviewed comment edit already in the worktree, which its attempt then settles", () => {
    expect(byId(committed(graph(), COMMENTS, observed({ ...REVIEWED, [IMPL]: HEADER_FIX })), "T1").reopen_scope).toEqual(SCOPE);
  });


  it.each<[string, () => TaskGraph, () => ReadonlyMap<string, CommentScopeObservation>, string, TaskReopeningRefusal["kind"], string]>([
    ["a Task with no Review Basis", () => graph([i6PlanTask("T1", 1, FILES, {
      status: "implemented", verification_policy: REQUIRED, proof: satisfiedUnder(REQUIRED, FILES), review_status: "passed", review_generation: 2,
    })]), () => new Map([["T1", { kind: "no-review-basis" }]]), "T1", "comments-only-no-review-basis", "holds no Review Basis"],
    ["a Review Basis the shell could not read", graph, () => new Map([["T1", { kind: "basis-unreadable", detail: "basis run gone: no such run" }]]),
      "T1", "comments-only-basis-unreadable", "basis run gone"],
    ["a basis read that is not the Task's basis", graph, () => new Map([["T1", observation(REVIEWED, REVIEWED, FILES, "wave1-gate-other")]]),
      "T1", "comments-only-basis-moved", "changed after it was read"],
    ["an implementation file already changed beyond comments", graph, () => observed({ ...REVIEWED, [IMPL]: CODE_EDIT }),
      "T1", "comments-only-code-changed", `${IMPL} already differ`],
    ["a string holding `--` changed", graph, () => observed({ ...REVIEWED, [IMPL]: STRING_EDIT }),
      "T1", "comments-only-code-changed", IMPL],
    ["an implementation file the basis never froze", graph, () => new Map([["T1", observation(REVIEWED, REVIEWED, [TEST])]]),
      "T1", "comments-only-file-unreviewed", `froze no bytes of ${IMPL}`],
    ["a Task with no implementation file", () => graph([reviewed("T1", [TEST])]), () => new Map([["T1", observation(REVIEWED, REVIEWED, [TEST])]]),
      "T1", "comments-only-no-implementation-files", "--needs tests"],
    ["a waived regression with no test file to run", () => graph([reviewed("T1", [IMPL], WAIVED)]), () => new Map([["T1", observation(REVIEWED, REVIEWED, [IMPL])]]),
      "T1", "comments-only-no-test-files", "no passing run"],
    ["a waived regression that attest replaced, with no test file to run", () => graph([settledByAttestation(reviewed("T1", [IMPL], WAIVED), "implemented", "recorded")]), () => new Map([["T1", observation(REVIEWED, REVIEWED, [IMPL])]]), "T1", "comments-only-no-test-files", "no passing run"],
    ["a TaskGraph frozen before the Test-File Classification", () => preI6Graph([preI6Implemented("T1")]), () => observed(),
      "T1", "comments-only-unclassified", "Test-File Classification"],
    ["a Distill Task", () => preI6Graph([
      preI6Implemented("T1"),
      distillTaskFixture({ id: "T9", wave: 1, scope: [fileOf("T1")], status: "implemented" }),
    ]), () => observed(REVIEWED, ["T9"]), "T9", "comments-only-distill-task", "Distill Task"],
    ["an Acceptance Contract writer", () => ({
      ...graph(),
      acceptance_contracts: [contract({ id: "CT-1", contractTask: "T1", surface: surface("order"), anchors: ["AS-001"], freeze: { state: "awaiting-red" } })],
    }), () => observed(), "T1", "comments-only-contract-task", "CT-1"],
  ])("refuses %s, changing nothing", (_name, build, seen, target, kind, detail) => {
    const state = build();
    const before = JSON.stringify(state);
    expect(refusal(state, request("comments", [target]), seen())).toMatchObject({ kind, message: expect.stringContaining(detail) });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("refuses before reading the scope when an ordinary precondition fails", () => {
    expect(refusal(graph(), request("comments", ["T9"]))).toMatchObject({ kind: "unknown-task" });
    expect(refusal({ ...graph(), active_wave_gate: activeWaveGateFixture({ runId: "wave1-gate-b", wave: 1, authorityDigest: "d".repeat(64) }) }))
      .toMatchObject({ kind: "live-wave-gate" });
  });

  it("scopes every named Task and audits needs once", () => {
    const state = committed(graph(), request("comments", ["T1", "T2"]), new Map([
      ["T1", observation(REVIEWED)],
      ["T2", observation({ "lua/pay.lua": "return 1\n", "src/pay.test.ts": SPEC }, { "lua/pay.lua": "return 1\n", "src/pay.test.ts": SPEC }, ["lua/pay.lua", "src/pay.test.ts"])],
    ]));
    expect(state.task_reopening_history).toHaveLength(1);
    expect(byId(state, "T2").reopen_scope).toMatchObject({ needs: "comments", implementationFiles: [{ path: "lua/pay.lua" }], testFiles: ["src/pay.test.ts"] });
    expectLoads(state);
  });
});

describe("the comments-only Proof", () => {
  const OBLIGATIONS = deriveProofObligations({
    verificationPolicy: REQUIRED_VERIFICATION_POLICY,
    declaredArtifacts: [IMPL, "lua/helper.lua", TEST],
    proofScope: { kind: "comments-only", implementationFiles: [IMPL, "lua/helper.lua"], testFiles: [TEST], reopening: 0 },
    redThenGreen: "owed-if-new-tests",
  });
  const evaluate = (beyondComments: readonly string[], testResult: "trusted-pass" | "trusted-fail" = "trusted-pass") =>
    evaluateProofObligations(OBLIGATIONS, {
      taskCompleted: true, testResult: { verdict: testResult }, filesModified: beyondComments, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" },
    }, TRUSTED_LEDGER_ONLY_POLICY);

  it("owes completion, regression and comment-only implementation changes, never I6, new-tests or a changed file", () => {
    expect(OBLIGATIONS.map(({ kind }) => kind)).toEqual(["task-completed", "regression-test-pass", "implementation-changes-comment-only"]);
    expect(commentsOnlyScopeOfProof(OBLIGATIONS)).toEqual({ implementationFiles: [IMPL, "lua/helper.lua"], reopening: 0 });
    expect(reopenScopeOfProof(OBLIGATIONS)).toEqual({ kind: "comments-only", implementationFiles: [IMPL, "lua/helper.lua"], reopening: 0 });
    expect(isReopenScopedProof(OBLIGATIONS)).toBe(true);
  });

  it("is satisfied when no implementation file changed beyond comments, with the comment-only evidence", () => {
    expect(evaluate([])).toMatchObject({ state: "satisfied", evidence: expect.arrayContaining([{ kind: "implementation-changes-comment-only" }]) });
  });

  it("fails a change beyond comments by name, typed", () => {
    expect(evaluate([IMPL])).toMatchObject({
      state: "failed", failures: [{ kind: "implementation-changes-beyond-comments", artifacts: [IMPL] }],
    });
  });

  it("fails failing tests", () => {
    expect(evaluate([], "trusted-fail")).toMatchObject({ state: "failed", failures: [{ kind: "regression-tests-failed" }] });
  });

  it("is satisfied exactly when nothing changed beyond comments and the tests passed", () => {
    fc.assert(fc.property(
      fc.subarray([IMPL, "lua/helper.lua"]),
      fc.boolean(),
      (beyond, passed) => {
        const result = evaluate(beyond, passed ? "trusted-pass" : "trusted-fail");
        expect(result.state === "satisfied").toBe(beyond.length === 0 && passed);
      },
    ));
  });

  it("round-trips every evaluated result through the Proof parser, and refuses a failure naming a file outside its obligation", () => {
    for (const proof of [evaluate([]), evaluate([IMPL]), evaluate(["lua/helper.lua"], "trusted-fail")]) {
      expect(parseTaskProof(JSON.parse(JSON.stringify(proof)))).toEqual({ ok: true, value: proof });
    }
    const failed = JSON.parse(JSON.stringify(evaluate([IMPL])));
    failed.results[2].failure.artifacts = [TEST];
    failed.failures[0].artifacts = [TEST];
    expect(parseTaskProof(failed)).toMatchObject({ ok: false });
    const noReopening = JSON.parse(JSON.stringify(evaluate([])));
    delete noReopening.obligations[2].reopening;
    expect(parseTaskProof(noReopening)).toMatchObject({ ok: false });
  });
});

describe("which implementation files changed beyond comments", () => {
  const files = [{ path: IMPL, before: fingerprint(IMPL, LUA) }] as const;
  const now = (text: string) => new Map([[IMPL, fingerprint(IMPL, text)]]);

  it.each([
    ["a `--` header comment", HEADER_FIX, []],
    ["`--[[ ]]` and `--[==[ ]==]` long comments", LONG_FIX, []],
    ["no change", LUA, []],
    ["a string holding `--`", STRING_EDIT, [IMPL]],
    ["code", CODE_EDIT, [IMPL]],
  ] as const)("reads %s", (_name, text, beyond) => {
    expect(changedBeyondComments(files, now(text))).toEqual(beyond);
  });

  it("counts a deleted, an unread and an unobserved file as changed", () => {
    expect(changedBeyondComments(files, new Map([[IMPL, { kind: "absent" }]]))).toEqual([IMPL]);
    expect(changedBeyondComments(files, new Map([[IMPL, { kind: "not-a-file" }]]))).toEqual([IMPL]);
    expect(changedBeyondComments(files, new Map())).toEqual([IMPL]);
  });

  it("leaves a file whose comments the engine cannot read only byte-identical", () => {
    const python = [{ path: "src/a.py", before: fingerprint("src/a.py", "x = 1  # one\n") }];
    expect(changedBeyondComments(python, new Map([["src/a.py", fingerprint("src/a.py", "x = 1  # one\n")]]))).toEqual([]);
    expect(changedBeyondComments(python, new Map([["src/a.py", fingerprint("src/a.py", "x = 1  # uno\n")]]))).toEqual(["src/a.py"]);
  });

  it("reads each file it is given as an implementation file, whatever its name or directory: the caller split them", () => {
    const named = ["src/a.test.ts", "scripts/a.test.ts", "src/test/java/a/AlertTest.java"];
    const given = named.map((path) => ({ path, before: fingerprint(path, "// one\nlet x = 1;\n") }));
    const changedTo = (text: string) => new Map(named.map((path) => [path, fingerprint(path, text)]));
    expect(changedBeyondComments(given, changedTo("// uno\nlet x = 1;\n"))).toEqual([]);
    expect(changedBeyondComments(given, changedTo("// one\nlet x = 2;\n"))).toEqual(named);
  });

  it("fingerprints a repository leaf as the review classifier reads it", () => {
    expect(leafCommentFingerprint(IMPL, { kind: "file", bytes: Buffer.from(LUA) })).toEqual(fingerprint(IMPL, LUA));
    expect(leafCommentFingerprint(IMPL, { kind: "absent" })).toEqual({ kind: "absent" });
    expect(leafCommentFingerprint(IMPL, { kind: "not-a-regular-file", holds: "directory" })).toEqual({ kind: "not-a-file" });
  });
});

// --- The attempt lifecycle: registration, settlement, the end of the scope ---

const SNAP = (bytes: Bytes, paths: readonly string[] = FILES): readonly DeclaredArtifactBaseline[] =>
  paths.map((artifact) => ({ artifact, snapshot: { kind: "sha256" as const, digest: String((bytes[artifact] ?? "").length % 10).repeat(64) } }));

/** T1's declared files: the snapshots an attempt over it captures cover exactly these. */
const t1Files = (state: TaskGraph): readonly string[] => byId(state, "T1").file_list ?? FILES;

function authority(state: TaskGraph, semanticAttempt: 1 | 2, before: Bytes): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId: "T1", wave: 1, semanticAttempt, reservationId: `comments-only-${semanticAttempt}-${state.task_reopening_history?.length ?? 0}`,
    headSha: "a".repeat(40), reservedAt: `2026-12-13T00:00:0${semanticAttempt}.000Z`,
    taskScopeBaseline: SNAP(before, t1Files(state)), dirtySetBaseline: [],
  }));
}

/** `state` with T1's attempt registered, as registration writes it. */
function registered(state: TaskGraph, attempt: ImplementationAttemptAuthority, before: Bytes): TaskGraph {
  return {
    ...state,
    executing_tasks: ["T1"],
    tasks: state.tasks.map((task) => task.id !== "T1" ? task : {
      ...registerTaskExecutionBaseline(task, attempt.headSha, SNAP(before, t1Files(state)), SNAP(before, t1Files(state)), []),
      active_implementation_attempt: attempt,
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
      reserved_at: attempt.reservedAt,
    }),
  };
}

/** What the shell observes of T1's registered attempt, which left the files at `after`. */
function observedBytes(state: TaskGraph, before: Bytes, after: Bytes, current?: unknown): TaskLocalByteObservation {
  const t1 = byId(state, "T1");
  const scope = t1.reopen_scope;
  const written = t1Files(state).filter((file) => before[file] !== after[file]);
  return buildTaskLocalByteObservation({
    attemptBaseline: SNAP(before, t1Files(state)),
    currentAttemptScope: SNAP(after, t1Files(state)),
    proofBaseline: t1.artifact_baseline,
    currentProofScope: SNAP(after, t1Files(state)),
    ...(scope === undefined || scope.needs !== "comments" ? {} : {
      commentScope: {
        files: scope.implementationFiles,
        current: current ?? Object.fromEntries(scope.implementationFiles.map(({ path }) => [path, fingerprint(path, after[path] ?? "")])),
      },
    }),
    parserModifiedPaths: written,
    priorAttributedPaths: [],
    repositoryChangedPaths: [],
    siblingOwnedPaths: [],
    engineSkeletons: NO_ENGINE_SKELETONS,
  });
}

function settle(state: TaskGraph, attempt: ImplementationAttemptAuthority, bytes: TaskLocalByteObservation, testResult: TaskTestResult = { verdict: "trusted-pass" }) {
  const result = settleObservedImplementation(
    state, attempt, `2026-12-13T00:05:0${attempt.semanticAttempt}.000Z` as never,
    { taskCompleted: true, contractTask: NO_CONTRACT_TASK_OBSERVATION, changedFileLint: { kind: "clean" }, newTests: NEW_TEST_EVIDENCE_NOT_WRITTEN, testResult },
    TRUSTED_LEDGER_ONLY_POLICY,
    bytes,
  );
  if (result.kind !== "applied") throw new Error(`expected an applied settlement, got ${result.kind}`);
  return result;
}

/** T1 reopened for comments only, its attempt registered over the reviewed bytes and settled at `after`. */
function settledAt(after: Bytes, testResult?: TaskTestResult, state = committed(graph())) {
  const attempt = authority(state, 1, REVIEWED);
  const live = registered(state, attempt, REVIEWED);
  return settle(live, attempt, observedBytes(live, REVIEWED, after), testResult);
}

describe("a comments-only attempt from reopening to settlement", () => {
  it("captures no reopen baseline: it is measured from the Review Basis", () => {
    const state = committed(graph());
    expect(byId(registered(state, authority(state, 1, REVIEWED), REVIEWED), "T1").reopen_baseline).toBeUndefined();
  });

  it.each([
    ["a header comment fix", { ...REVIEWED, [IMPL]: HEADER_FIX }],
    ["long comment fixes and a test edit", { [IMPL]: LONG_FIX, [TEST]: `${SPEC}it('again', () => {});\n` }],
    ["no change at all", REVIEWED],
  ])("settles %s implemented with no I6, ends the scope, and keeps the comments-only Proof as the record", (_name, after) => {
    const result = settledAt(after);
    expect(result.transition.kind).toBe("implemented");
    const t1 = byId(result.state, "T1");
    expect(t1.reopen_scope).toBeUndefined();
    expect(t1.proof).toMatchObject({ state: "satisfied", obligations: COMMENTS_ONLY_OBLIGATIONS });
    expectLoads(result.state);
  });

  it.each([
    ["a code change", { ...REVIEWED, [IMPL]: CODE_EDIT }],
    ["a change to a string holding `--`", { ...REVIEWED, [IMPL]: STRING_EDIT }],
  ])("fails %s with the typed failure, keeps the scope for the retry, and settles a retry that reverts it", (_name, after) => {
    const retry = settledAt(after);
    expect(retry.transition).toMatchObject({ kind: "retry-required", receipt: { failureKinds: ["proof:implementation-changes-beyond-comments"] } });
    expect(byId(retry.state, "T1").proof).toMatchObject({ state: "failed", failures: [{ kind: "implementation-changes-beyond-comments", artifacts: [IMPL] }] });
    expect(byId(retry.state, "T1").reopen_scope).toEqual(SCOPE);
    expectLoads(retry.state);

    // The retry is measured from the same basis: leaving the change fails again, reverting it to a comment fix settles.
    const second = authority(retry.state, 2, after);
    const reverted = settle(registered(retry.state, second, after), second,
      observedBytes(registered(retry.state, second, after), after, { ...REVIEWED, [IMPL]: HEADER_FIX }));
    expect(reverted.transition.kind).toBe("implemented");
  });

  it("widens after a code change, naming the file the attempt left changed (ADR-0189)", () => {
    const { state } = settledAt({ ...REVIEWED, [IMPL]: CODE_EDIT });
    const widening = value(parseReopeningRescopeArgs(["--wave", "1", "--task", "T1", "--needs", "implementation", "--reason", "the total is wrong"]));
    const outcome = value(rescopePendingReopening(state, observingNothing(widening)));
    expect(outcome).toMatchObject({ kind: "widened", ended: "comments-only", start: { kind: "judged", changedFiles: [IMPL] } });
    if (outcome.kind !== "widened") return;
    expect(byId(outcome.graph, "T1").reopen_scope).toBeUndefined();
    expect(kinds(byId(outcome.graph, "T1"))).toContain("red-then-green");
    expectLoads(outcome.graph);
  });

  it("fails failing tests and keeps the scope", () => {
    const failed = settledAt({ ...REVIEWED, [IMPL]: HEADER_FIX }, { verdict: "trusted-fail" });
    expect(failed.transition).toMatchObject({ kind: "retry-required", receipt: { failureKinds: ["proof:regression-tests-failed"] } });
    expect(byId(failed.state, "T1").reopen_scope).toEqual(SCOPE);
  });

  it("ends the scope at escalation with the default Proof, so remediation dispatches a full re-implementation", () => {
    const retry = settledAt({ ...REVIEWED, [IMPL]: CODE_EDIT });
    const second = authority(retry.state, 2, REVIEWED);
    const live = registered(retry.state, second, REVIEWED);
    const escalated = settle(live, second, observedBytes(live, REVIEWED, { ...REVIEWED, [IMPL]: CODE_EDIT }));
    expect(escalated.transition.kind).toBe("escalation-required");
    const t1 = byId(escalated.state, "T1");
    expect(t1.reopen_scope).toBeUndefined();
    expect(kinds(t1)).toContain("red-then-green");
    expectLoads(escalated.state);
  });

  it("holds a malformed fingerprint read as an unavailable observation, never a pass", () => {
    const state = committed(graph());
    const bytes = observedBytes(state, REVIEWED, REVIEWED, { [IMPL]: { kind: "file", sha256: "nope" } });
    expect(bytes.byteScope).toMatchObject({ kind: "observation-unavailable" });
    expect(observedBytes(state, REVIEWED, REVIEWED, "not a record").byteScope).toMatchObject({ kind: "observation-unavailable" });
  });

  it("re-derives the default Proof when a settled comments-only Task is reopened again by default", () => {
    const done = settledAt({ ...REVIEWED, [IMPL]: HEADER_FIX });
    const again = returnToRevalidation(byId(done.state, "T1"), redThenGreenScope(done.state.verification_manifest, []));
    expect(again.reopen_scope).toBeUndefined();
    expect(kinds(again)).toContain("red-then-green");
    expect(isReopenScopedProof(again.proof!.obligations)).toBe(false);
  });
});

describe("ADR-0152: a comments-only reopening of a Task that declares a Test Support File", () => {
  const FIXTURE = "test/fixtures/orders.json";
  const FIXTURED = [IMPL, TEST, FIXTURE] as const;
  const fixturedGraph = (): TaskGraph => graph(
    [reviewed("T1", FIXTURED), reviewed("T2", ["lua/pay.lua", "src/pay.test.ts"])],
    { verification_manifest: mutationManifest({ testFileSuffixes: undefined, taskMutationCheck: "off", testSupportRoots: ["test/fixtures"] }) },
  );

  it("scopes the Task without its fixture, names the fixture in the dispatch and round-trips the live scope", () => {
    const state = committed(fixturedGraph());
    const t1 = byId(state, "T1");
    expect(t1.reopen_scope).toEqual(SCOPE);
    const derivation = deriveTaskImplementationDispatch(t1, state);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    expect(derivation.dispatch.promptAppendix?.split("Test support files (yours to change")[1]).toContain(`\`${FIXTURE}\``);
    const parsed = roundTrip(state);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) expect(byId(parsed.value, "T1").reopen_scope).toEqual(SCOPE);
  });

  it("derives the settled Proof's test files without the fixture, so the settled Task still loads", () => {
    const result = settledAt({ ...REVIEWED, [IMPL]: HEADER_FIX }, undefined, committed(fixturedGraph()));
    expect(result.transition.kind).toBe("implemented");
    expect(byId(result.state, "T1").reopen_scope).toBeUndefined();
    expectLoads(result.state);
  });
});

describe("a comments-only attempt settled against a repository over Lua comments", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function repository() {
    const root = canonicalTempDir("loom-comments-only-");
    roots.push(root);
    const git = (...args: readonly string[]) => execFileSync("git", [...args], { cwd: root, encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.email", "loom@example.test");
    git("config", "user.name", "Loom Test");
    mkdirSync(join(root, "lua"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, IMPL), LUA);
    writeFileSync(join(root, TEST), SPEC);
    git("add", ".");
    git("commit", "--quiet", "-m", "seed");
    const declared = captureDeclaredArtifactBaseline(root, [...FILES]);
    const dirty = captureRepositoryChangeBaseline(root);
    const attempt = value(createImplementationAttemptAuthority({
      taskId: "T1", wave: 1, semanticAttempt: 1, reservationId: "comments-only-repo", headSha: git("rev-parse", "HEAD").trim(),
      reservedAt: "2026-12-13T00:00:01.000Z", taskScopeBaseline: declared, dirtySetBaseline: dirty,
    }));
    const state = committed(graph());
    const live: TaskGraph = {
      ...state,
      executing_tasks: ["T1"],
      tasks: state.tasks.map((task) => task.id !== "T1" ? task : {
        ...registerTaskExecutionBaseline(task, attempt.headSha, declared, declared, dirty),
        active_implementation_attempt: attempt, implementation_retry_protocol: 2, implementation_retry_history_start: 0,
        reserved_at: attempt.reservedAt,
      }),
    };
    return { root, attempt, state: live };
  }
  const observe = (root: ResolvedBaseDirectory, state: TaskGraph, attempt: ImplementationAttemptAuthority, written: readonly string[]) =>
    observeTaskLocalCompletion({
      repositoryRoot: root, task: byId(state, "T1"), authority: attempt,
      parserModifiedPaths: written.map((path) => join(root, path)), parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [], engineSkeletons: [],
    }, REAL_TASK_LOCAL_PORTS);

  it.each([
    ["`--` line comments", HEADER_FIX, "implemented"],
    ["`--[[ ]]` and `--[==[ ]==]` long comments", LONG_FIX, "implemented"],
    ["a string holding `--`", STRING_EDIT, "retry-required"],
  ] as const)("reads an edit to %s from the worktree", (_name, text, transition) => {
    const { root, attempt, state } = repository();
    writeFileSync(join(root, IMPL), text);
    const bytes = observe(root, state, attempt, [IMPL]);
    expect(bytes.commentScopeBeyondComments).toEqual(transition === "implemented" ? [] : [IMPL]);
    expect(settle(state, attempt, bytes).transition.kind).toBe(transition);
  });

  it("reads a deleted implementation file as changed beyond comments", () => {
    const { root, attempt, state } = repository();
    rmSync(join(root, IMPL));
    expect(observe(root, state, attempt, [IMPL]).commentScopeBeyondComments).toEqual([IMPL]);
  });
});

describe("the State File proves a comments-only Task", () => {
  const raw = (state: TaskGraph = committed(graph())): Record<string, unknown> => JSON.parse(JSON.stringify(state));
  const editT1 = (edit: (task: Record<string, unknown>) => Record<string, unknown>, state?: TaskGraph) => {
    const document = raw(state);
    const tasks = document.tasks as Record<string, unknown>[];
    return parseTaskGraph({ ...document, tasks: tasks.map((task) => task.id === "T1" ? edit(task) : task) });
  };
  const scopeOf = (task: Record<string, unknown>) => task.reopen_scope as Record<string, unknown>;

  it.each<[string, (task: Record<string, unknown>) => Record<string, unknown>, string]>([
    ["a reopen baseline beside it", (task) => ({ ...task, reopen_baseline: SNAP(REVIEWED) }), "carries no reopen_baseline"],
    ["lists that do not partition file_list", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), testFiles: [] } }), "must partition file_list"],
    ["no implementation file", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), implementationFiles: [] } }), "at least one implementation file"],
    ["a malformed fingerprint", (task) => ({
      ...task, reopen_scope: { ...scopeOf(task), implementationFiles: [{ path: IMPL, before: { kind: "file", sha256: "x", stripped: null } }] },
    }), "before"],
    ["an unknown field", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), extra: 1 } }), "unexpected field"],
    ["other needs", (task) => ({ ...task, reopen_scope: { ...scopeOf(task), needs: "tests" } }), 'needs must be "comments"'],
    ["attestation mode", storedAttesting, "a comments-only Task cannot be in attestation mode"],
    ["a Distill Task", storedDistill, "a Distill Task cannot be reopened for comments only"],
    ["the scope's Proof without the scope", (task) => {
      const { reopen_scope: _dropped, ...rest } = task;
      return rest;
    }, "proof obligations do not exactly match"],
  ])("refuses %s", (_name, edit, problem) => {
    expect(editT1(edit)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });

  it("refuses a scope on an implemented Task", () => {
    const document = raw();
    const tasks = document.tasks as Record<string, unknown>[];
    const t1Scope = scopeOf(tasks.find((task) => task.id === "T1")!);
    expect(parseTaskGraph({ ...document, tasks: tasks.map((task) => task.id === "T2" ? { ...task, reopen_scope: { ...t1Scope, implementationFiles: [{ path: "lua/pay.lua", before: { kind: "absent" } }], testFiles: ["src/pay.test.ts"] } } : task) }))
      .toMatchObject({ ok: false, error: expect.stringContaining("requires pending status") });
  });

  it("refuses a scope whose reopening did not record comments and was never re-scoped", () => {
    const document = raw();
    const history = document.task_reopening_history as Record<string, unknown>[];
    const unscoped = history.map(({ needs: _needs, ...audit }) => audit);
    expect(parseTaskGraph({ ...document, task_reopening_history: unscoped }))
      .toMatchObject({ ok: false, error: expect.stringContaining('neither recorded needs "comments" nor was re-scoped') });
    expect(parseTaskGraph({ ...document, task_reopening_history: history.map((audit) => ({ ...audit, needs: "tests" })) }))
      .toMatchObject({ ok: false, error: expect.stringContaining("comments-only reopening 0") });
  });

  it("refuses a settled comments-only Proof once its reopening audit no longer backs it", () => {
    const done = settledAt({ ...REVIEWED, [IMPL]: HEADER_FIX }).state;
    expect(roundTrip({ ...done, task_reopening_history: undefined }))
      .toMatchObject({ ok: false, error: expect.stringContaining("names no task_reopening_history entry") });
  });

  it("refuses a settled comments-only Proof whose implementation file left the stored file_list", () => {
    const done = settledAt({ ...REVIEWED, [IMPL]: HEADER_FIX }).state;
    expect(parseWithStoredFileList(done, [TEST])).toMatchObject({
      ok: false,
      error: expect.stringContaining("a settled comments-only Proof's implementation files must be file_list entries, in its order"),
    });
  });

  it("refuses a settled comments-only Proof whose stored file_list gained an implementation file it does not record", () => {
    const done = settledAt({ ...REVIEWED, [IMPL]: HEADER_FIX }).state;
    expect(parseWithStoredFileList(done, [...FILES, "lua/extra.lua"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("'s implementation and test files are not the frozen Test-File Classification of its file_list"),
    });
  });

  it("refuses an audit that spells out the default or names an unknown scope", () => {
    const document = raw();
    const history = document.task_reopening_history as Record<string, unknown>[];
    expect(parseTaskGraph({ ...document, task_reopening_history: history.map((audit) => ({ ...audit, needs: "docs" })) }))
      .toMatchObject({ ok: false, error: expect.stringContaining('needs must be "tests", "comments" or "refactor"') });
  });
});

// --- The recovery: a pending full reopening re-scoped to comments only (the T61 shape) ---

/** T1 reopened by default, its attempt failed `red-then-green-unproven` with only a comment fix: retry owed. */
function stuckOnRedThenGreen(): TaskGraph {
  const state = committed(graph(), request());
  const attempt = authority(state, 1, REVIEWED);
  const live = registered(state, attempt, REVIEWED);
  const result = settle(live, attempt, observedBytes(live, REVIEWED, { ...REVIEWED, [IMPL]: HEADER_FIX }));
  expect(result.transition).toMatchObject({
    kind: "retry-required", receipt: { failureKinds: expect.arrayContaining([expect.stringContaining("proof:red-then-green-unproven")]) },
  });
  return result.state;
}

const rescopeRequest = (extra: Partial<Pick<ReopeningRescopeRequest, "wave" | "taskId" | "reason">> = {}): ReopeningRescopeRequest => ({
  ...value(parseReopeningRescopeArgs(["--wave", "1", "--task", "T1", "--needs", "comments", "--runs-root", RUNS_ROOT, "--reason", REASON])),
  ...extra,
});
const rescoped = (state: TaskGraph, now: Bytes = { ...REVIEWED, [IMPL]: HEADER_FIX }, req = rescopeRequest()): ReopeningRescope => {
  const result = rescopePendingReopening(state, observedRescopeRequest(req, () => observation(now)));
  if (!result.ok) throw new Error(`expected a re-scope, got ${result.error.kind}: ${result.error.message}`);
  return result.value;
};
const rescopeRefusal = (state: TaskGraph, now: Bytes = REVIEWED, req = rescopeRequest(), seen: CommentScopeObservation = observation(now)): ReopeningRescopeRefusal => {
  const result = rescopePendingReopening(state, observedRescopeRequest(req, () => seen));
  if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
  return result.error;
};

describe("parseReopeningRescopeArgs", () => {
  it("takes the Wave, the Task, comments, the runs root and a reason, in any order", () => {
    expect(rescopeRequest()).toEqual({ wave: 1, taskId: "T1", needs: "comments", runsRoot: RUNS_ROOT, reason: REASON });
  });

  it.each([
    [["--wave", "1", "--task", "T1", "--needs", "tests", "--runs-root", "r", "--reason", "x"], "--needs must be comments"],
    [["--wave", "1", "--task", "T1", "--runs-root", "r", "--reason", "x"], "--needs must be comments"],
    [["--wave", "1", "--task", "T1", "--needs", "comments", "--reason", "x"], "name the Wave Gate runs root with --runs-root"],
    [["--wave", "1", "--needs", "comments", "--runs-root", "r", "--reason", "x"], "--task must name"],
    [["--wave", "0", "--task", "T1", "--needs", "comments", "--runs-root", "r", "--reason", "x"], "--wave must name"],
    [["--wave", "1", "--task", "T1", "--needs", "comments", "--runs-root", "r", "--reason", " "], "--reason must say"],
    [["--wave", "1", "--task", "T1", "--task", "T2", "--needs", "comments", "--runs-root", "r", "--reason", "x"], "--task is given twice"],
    [["--wave", "1", "--task", "T1", "--needs", "comments", "--runs-root", "--reason"], "--runs-root needs a value"],
    [["--bogus", "1"], "unknown argument"],
  ] as const)("refuses %j", (args, problem) => {
    expect(parseReopeningRescopeArgs(args)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });
});

describe("rescopePendingReopening: the recovery for a pending full reopening of a comment fix", () => {
  it("puts the Task under the comments-only scope citing its reopening, keeping its attempt history and owed retry", () => {
    const stuck = stuckOnRedThenGreen();
    const before = byId(stuck, "T1");
    const outcome = rescoped(stuck);
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(outcome.audit).toEqual({
      schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: "T1", reopening: 0, needs: "comments", reason: REASON,
    });
    const t1 = byId(outcome.graph, "T1");
    expect(t1.reopen_scope).toEqual(SCOPE);
    expect(t1.proof).toMatchObject({ state: "pending", obligations: COMMENTS_ONLY_OBLIGATIONS });
    expect(t1.implementation_attempt_history).toEqual(before.implementation_attempt_history);
    expect(t1.failure_reason).toBe(before.failure_reason);
    expect(t1.retry_count).toBe(before.retry_count);
    expect(outcome.graph.task_reopening_history).toEqual(stuck.task_reopening_history);
    expect(outcome.graph.reopening_rescope_history).toEqual([outcome.audit]);
    expectLoads(outcome.graph);

    // The retry is still owed, now under the comments-only appendix.
    const derivation = deriveTaskImplementationDispatch(t1, outcome.graph);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    expect(derivation.dispatch.kind).toBe("retry-implementation");
    expect(derivation.dispatch.promptAppendix).toContain("## Comments-only reopening (BINDING, ADR-0149)");
    expect(derivation.dispatch.promptAppendix).toContain("is not this attempt's to satisfy");
  });

  it("settles the retry of the comment fix already in the worktree implemented", () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const fixed = { ...REVIEWED, [IMPL]: HEADER_FIX };
    const second = authority(outcome.graph, 2, fixed);
    const live = registered(outcome.graph, second, fixed);
    const done = settle(live, second, observedBytes(live, fixed, fixed));
    expect(done.transition.kind).toBe("implemented");
    expect(byId(done.state, "T1").proof).toMatchObject({ state: "satisfied", obligations: COMMENTS_ONLY_OBLIGATIONS });
    expectLoads(done.state);
  });

  it("is idempotent: the same re-scope again writes nothing", () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(rescoped(outcome.graph)).toEqual({ kind: "already-rescoped", audit: outcome.audit });
    // Another reason is a second re-scope of a Task already scoped.
    expect(rescopeRefusal(outcome.graph, REVIEWED, rescopeRequest({ reason: "another" }))).toMatchObject({ kind: "already-scoped" });
  });

  it("re-scopes a reopened Task never dispatched yet", () => {
    const outcome = rescoped(committed(graph(), request()), REVIEWED);
    expect(outcome.kind).toBe("rescoped");
    if (outcome.kind === "rescoped") {
      expect(deriveTaskImplementationDispatch(byId(outcome.graph, "T1"), outcome.graph)).toMatchObject({ kind: "dispatch", dispatch: { kind: "initial-implementation" } });
      expectLoads(outcome.graph);
    }
  });

  it("refuses while the current attempt already changed non-comment bytes, naming them", () => {
    expect(rescopeRefusal(stuckOnRedThenGreen(), { ...REVIEWED, [IMPL]: CODE_EDIT }))
      .toMatchObject({ kind: "comments-only-code-changed", message: expect.stringContaining(IMPL) });
  });

  it.each<[string, () => TaskGraph, ReopeningRescopeRefusal["kind"], string]>([
    ["a live Wave Gate", () => ({ ...stuckOnRedThenGreen(), active_wave_gate: activeWaveGateFixture({ runId: "wave1-gate-b", wave: 1, authorityDigest: "d".repeat(64) }) }),
      "live-wave-gate", "wave1-gate-b"],
    ["an implementation reserved", () => {
      const stuck = stuckOnRedThenGreen();
      return registered(stuck, authority(stuck, 2, REVIEWED), REVIEWED);
    }, "implementation-active", "T1"],
    ["an implemented Task", () => graph(), "not-pending", "reopen-task --needs comments"],
    ["a Task no reopening named", () => graph([i6PlanTask("T1", 1, FILES, { verification_policy: REQUIRED, review_basis: acceptance(2) })]),
      "not-reopened", "never reopened"],
    ["a tests-only reopening", () => committed(graph(), request("tests")), "already-scoped", "tests-only"],
    ["a comments-only reopening", () => committed(graph()), "already-scoped", "comments-only"],
    ["an attesting Task", () => {
      const stuck = stuckOnRedThenGreen();
      const armed = armImplementationAttestation(byId(stuck, "T1"), { executing: false });
      if (!armed.ok) throw new Error(armed.error.kind);
      return { ...stuck, tasks: stuck.tasks.map((task) => task.id === "T1" ? armed.value.task : task) };
    }, "attesting", "attestation"],
  ])("refuses %s, changing nothing", (_name, build, kind, detail) => {
    const state = build();
    const before = JSON.stringify(state);
    expect(rescopeRefusal(state)).toMatchObject({ kind, message: expect.stringContaining(detail) });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("refuses another Wave, an unknown Task and a Task with no Review Basis", () => {
    const stuck = stuckOnRedThenGreen();
    expect(rescopeRefusal(stuck, REVIEWED, rescopeRequest({ wave: 2 }))).toMatchObject({ kind: "wrong-wave" });
    expect(rescopeRefusal(stuck, REVIEWED, rescopeRequest({ taskId: "T9" as never }))).toMatchObject({ kind: "unknown-task" });
    expect(rescopeRefusal(stuck, REVIEWED, rescopeRequest(), { kind: "no-review-basis" })).toMatchObject({ kind: "comments-only-no-review-basis" });
  });

  it("refuses a lineage that escalated", () => {
    const stuck = stuckOnRedThenGreen();
    const second = authority(stuck, 2, REVIEWED);
    const live = registered(stuck, second, REVIEWED);
    const escalated = settle(live, second, observedBytes(live, REVIEWED, { ...REVIEWED, [IMPL]: HEADER_FIX }));
    expect(escalated.transition.kind).toBe("escalation-required");
    expect(rescopeRefusal(escalated.state)).toMatchObject({ kind: "lineage-not-dispatchable", message: expect.stringContaining("remediate") });
  });

  it("is what reopen-task --needs comments would have given the Task, but for the reopening it cites", () => {
    const outcome = rescoped(committed(graph(), request()), REVIEWED);
    const direct = byId(committed(graph()), "T1");
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(byId(outcome.graph, "T1").reopen_scope).toEqual(direct.reopen_scope);
    expect(byId(outcome.graph, "T1").proof).toEqual(direct.proof);
  });
});

describe("rescopePendingReopening after a comments reopening's scope ended by escalation (ADR-0159)", () => {
  /** A comments reopening whose two attempts changed code and escalated, ending its scope; remediated unless told otherwise. */
  const escalatedComments = (remediate = true): TaskGraph => {
    const retry = settledAt({ ...REVIEWED, [IMPL]: CODE_EDIT });
    const second = authority(retry.state, 2, REVIEWED);
    const live = registered(retry.state, second, REVIEWED);
    const escalated = settle(live, second, observedBytes(live, REVIEWED, { ...REVIEWED, [IMPL]: CODE_EDIT }));
    if (escalated.transition.kind !== "escalation-required") throw new Error(`expected an escalation, got ${escalated.transition.kind}`);
    if (!remediate) return escalated.state;
    const command = remediateImplementationEscalation(byId(escalated.state, "T1"), {
      executing: false, terminalReceiptId: escalated.transition.receipt.receiptId, observedAt: "2026-12-13T00:09:00.000Z",
      scope: redThenGreenScope(escalated.state.verification_manifest, []),
    });
    if (!command.ok) throw new Error(`expected a remediation, got ${command.error.kind}`);
    return { ...escalated.state, tasks: escalated.state.tasks.map((task) => task.id === "T1" ? command.value.task : task) };
  };

  it("restores the comments-only scope once the worktree holds only comment changes since the Review Basis", () => {
    const state = escalatedComments();
    expect(byId(state, "T1").reopen_scope).toBeUndefined();
    const outcome = rescoped(state, { ...REVIEWED, [IMPL]: HEADER_FIX });
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(outcome.audit).toMatchObject({ reopening: 0, needs: "comments", taskId: "T1" });
    expect(byId(outcome.graph, "T1").reopen_scope).toEqual(SCOPE);
    expect(byId(outcome.graph, "T1").proof).toMatchObject({ state: "pending", obligations: COMMENTS_ONLY_OBLIGATIONS });
    expectLoads(outcome.graph);
    expect(rescoped(outcome.graph)).toEqual({ kind: "already-rescoped", audit: outcome.audit });
    expect(rescopeRefusal(outcome.graph, REVIEWED, rescopeRequest({ reason: "another" }))).toMatchObject({ kind: "already-scoped" });
  });

  it("keeps every other check: the Review Basis comparison, and the escalation must be remediated first", () => {
    expect(rescopeRefusal(escalatedComments(), { ...REVIEWED, [IMPL]: CODE_EDIT }))
      .toMatchObject({ kind: "comments-only-code-changed", message: expect.stringContaining(IMPL) });
    expect(rescopeRefusal(escalatedComments(false))).toMatchObject({ kind: "lineage-not-dispatchable", message: expect.stringContaining("remediate") });
  });
});

describe("the State File proves a re-scope", () => {
  const document = () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    return JSON.parse(JSON.stringify(outcome.graph)) as Record<string, unknown> & { reopening_rescope_history: Record<string, unknown>[] };
  };

  it("refuses a re-scoped Task once its re-scope audit is gone", () => {
    const { reopening_rescope_history: _dropped, ...rest } = document();
    expect(parseTaskGraph(rest)).toMatchObject({ ok: false, error: expect.stringContaining("nor was re-scoped to comments for this Task") });
  });

  it.each<[string, (audit: Record<string, unknown>) => Record<string, unknown>, string]>([
    ["a reopening position with no audit", (audit) => ({ ...audit, reopening: 5 }), "names no task_reopening_history entry"],
    ["a Task its reopening did not name", (audit) => ({ ...audit, taskId: "T2" }), "did not name T2"],
    ["a Task of another Wave", (audit) => ({ ...audit, wave: 2 }), "not a Task of Wave 2"],
    ["other needs", (audit) => ({ ...audit, needs: "tests" }), 'needs must be "implementation", "comments" or "refactor"'],
    ["an unknown field", (audit) => ({ ...audit, extra: true }), "unknown field"],
    ["a blank reason", (audit) => ({ ...audit, reason: " " }), "reason must be"],
  ])("refuses an audit naming %s", (_name, edit, problem) => {
    const raw = document();
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: raw.reopening_rescope_history.map(edit) }))
      .toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });

  it("refuses a re-scope no escalation made room for: a second of the same reopening, or one of a scoped reopening (ADR-0159)", () => {
    const raw = document();
    const unaccounted = "could not have ended: the Task's attempt history records no escalation for it";
    expect(parseTaskGraph({ ...raw, reopening_rescope_history: [...raw.reopening_rescope_history, ...raw.reopening_rescope_history] }))
      .toMatchObject({ ok: false, error: expect.stringContaining(unaccounted) });
    const history = raw.task_reopening_history as Record<string, unknown>[];
    expect(parseTaskGraph({ ...raw, task_reopening_history: history.map((audit) => ({ ...audit, needs: "comments" })) }))
      .toMatchObject({ ok: false, error: expect.stringContaining(unaccounted) });
  });
});

describe("operations beside a comments-only Task", () => {
  it("owes the red-then-green guard nothing, so its implementation writes are admitted; the default reopening owes it", () => {
    const state = committed(graph());
    expect(redThenGreenDuty(byId(state, "T1"), state.verification_manifest)).toMatchObject({ kind: "not-owed" });
    const full = committed(graph(), request());
    expect(redThenGreenDuty(byId(full, "T1"), full.verification_manifest)).toMatchObject({ kind: "owed" });
    const outcome = rescoped(full, REVIEWED);
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    expect(redThenGreenDuty(byId(outcome.graph, "T1"), outcome.graph.verification_manifest)).toMatchObject({ kind: "not-owed" });
  });

  it("refuses to arm attestation", () => {
    expect(armImplementationAttestation(byId(committed(graph()), "T1"), { executing: false }))
      .toMatchObject({ ok: false, error: { kind: "tests-only-not-attestable", taskId: "T1" } });
  });

  it("is left to its attempt by reconcile", () => {
    expect(attemptOnlySettlement(byId(committed(graph()), "T1"), i6RunnerManifest())).toBe("comments-only-reopening");
  });

  it("refuses a re-scope of its files, changing nothing", () => {
    const state = committed(graph());
    const add = value(parseTaskRescopeArgs(["--task", "T1", "--add-file", "lua/extra.lua", "--reason", "more"]));
    expect(rescopeTask(state, add, null)).toMatchObject({ ok: false, error: { kind: "comments-only-rescoped" } });
  });

  it("reads its scope back as the one the target rule decides", () => {
    const state = graph();
    expect(commentsOnlyTargetScope(state, byId(state, "T1"), 0, observation(REVIEWED), "x")).toEqual({ ok: true, value: SCOPE });
    expect(parseReopenScope(JSON.parse(JSON.stringify(SCOPE)), { fileList: FILES, deleted: [], support: [] })).toEqual({ ok: true, value: SCOPE });
  });
});

describe("retro facts count comments-only reopenings apart", () => {
  it("counts a comments-only reopening and a re-scope of a full one", () => {
    const direct = retroFacts(committed(graph())).waves[0]!;
    expect(direct).toMatchObject({ taskReopenings: 1, testsOnlyReopenings: 0, commentsOnlyReopenings: 1 });
    expect(renderWaveDigest(direct)).toContain("1 comments-only reopening");
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const recovered = retroFacts(outcome.graph).waves[0]!;
    expect(recovered).toMatchObject({ taskReopenings: 1, commentsOnlyReopenings: 1 });
    expect(recovered.tasks.find(({ taskId }) => taskId === "T1")).toMatchObject({ reopenings: 1, commentsOnlyReopenings: 1 });
    expect(renderWaveDigest(retroFacts(committed(graph(), request())).waves[0]!)).not.toContain("comments-only");
  });
});

describe("the brief for a comments-only attempt", () => {
  it("states the comments-only obligations and owes no I6 section", () => {
    const prompt = renderI6Brief(byId(committed(graph()), "T1"));
    expect(prompt).toContain("Reopened for comments only (ADR-0149) — BINDING.");
    expect(prompt).toContain("Comments-only reopening (BINDING, ADR-0149)");
    expect(prompt).not.toContain("I6 red-then-green — BINDING");
    expect(prompt).toContain("and your tests pass (regression).");
  });

  it("owes no I6 repair on the re-scoped retry of a red-then-green failure", () => {
    const outcome = rescoped(stuckOnRedThenGreen());
    if (outcome.kind !== "rescoped") throw new Error("expected a re-scope");
    const prompt = renderI6Brief(byId(outcome.graph, "T1"));
    expect(prompt).toContain("Reopened for comments only (ADR-0149) — BINDING.");
    expect(prompt).not.toContain("I6 red-then-green — BINDING");
    expect(prompt).not.toContain("git restore --source");
  });

  it("states test-files-pass in place of regression under a regression waiver", () => {
    const prompt = renderI6Brief(byId(committed(graph([reviewed("T1", FILES, WAIVED)])), "T1"));
    expect(prompt).toContain("and your test files pass (`test-files-pass`): regression is waived (`acceptance-red-window`)");
  });
});
