/**
 * A scoped reopening widens to a full re-implementation (ADR-0189, loom#395):
 * `rescope-reopening --needs implementation` ends the scope in force, keeps
 * the attempts and the owed retry, and records why. Pinned here: the decision
 * and its refusals, the retry it leaves, what the State File accepts of a
 * widening, and what operators are told.
 */
import { describe, expect, it } from "vitest";
import { environmentFault } from "../../src/core/attempt-fault";
import { redThenGreenDuty, settleAttemptFault, type IncomingImplementationEvidence } from "../../src/core/implementation-application";
import { redThenGreenScope } from "../../src/core/proof-obligations";
import { judgeRedThenGreen } from "../../src/core/red-then-green";
import type { TestFileResult } from "../../src/core/red-then-green-types";
import { REOPEN_NEEDS } from "../../src/core/reopen-scope";
import { withoutReopenScope } from "../../src/core/reopen-scope-end";
import { endedScopeHint, reopenScopeStanding } from "../../src/core/reopen-scope-standing";
import {
  parseReopeningRescopeArgs,
  rescopePendingReopening,
  wideningNote,
  wideningReport,
  type ReopeningRescope,
  type ReopeningRescopeRefusal,
} from "../../src/core/reopening-rescope";
import { retroFacts } from "../../src/core/retro-facts";
import { renderWaveDigest } from "../../src/core/retro-status";
import { parseRunScope } from "../../src/core/run-scope";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { engineRunTestEvidence, POPULATION_ADOPTION, testEvidencePolicyOf } from "../../src/core/test-evidence-authority";
import { classifyDeclaredTaskFiles } from "../../src/core/test-file-classification";
import type { Evidence } from "../../src/machine/types";
import { parseTaskGraph } from "../../src/state-file-wire";
import { parseNewTestEvidence, type TaskGraph } from "../../src/types";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { value } from "../fixtures/parse-result";
import { failing, passing, report } from "../fixtures/red-then-green-status-fixtures";
import {
  attemptAuthority,
  attemptedReopening,
  byId,
  IMPL,
  observingNothing,
  remediatedEscalation,
  registeredAttempt,
  REOPENED,
  reopeningGraph,
  reopeningOperations,
  reopenRequest,
  roundTrip,
  snapshotOf,
  stateDocument,
  TEST,
} from "../fixtures/scoped-reopening";
import { shownRedThenGreen } from "../fixtures/task-lifecycle";

const REASON = "a duplicate provide is never refused";
const { committed, refusal } = reopeningOperations(reopenRequest("tests", ["T1"], "cover the duplicate provide"));
const reopenedFor = (needs: string): TaskGraph => committed(reopeningGraph(), reopenRequest(needs, ["T1"], "cover the duplicate provide"));
const requestOf = (needs: string, reason = REASON, wave = 1, task = "T1") =>
  value(parseReopeningRescopeArgs(["--wave", String(wave), "--task", task, "--needs", needs, "--reason", reason]));
const WIDEN = requestOf("implementation");

const rescoped = (state: TaskGraph, request = WIDEN): ReopeningRescope => {
  const result = rescopePendingReopening(state, observingNothing(request));
  if (!result.ok) throw new Error(`expected a re-scope, got ${result.error.kind}: ${result.error.message}`);
  return result.value;
};
const widened = (state: TaskGraph, request = WIDEN) => {
  const outcome = rescoped(state, request);
  if (outcome.kind !== "widened") throw new Error(`expected a widening, got ${outcome.kind}`);
  return outcome;
};
const narrowed = (state: TaskGraph): TaskGraph => {
  const outcome = rescoped(state, requestOf("refactor"));
  if (outcome.kind !== "rescoped") throw new Error(`expected a narrowing, got ${outcome.kind}`);
  return outcome.graph;
};
const refused = (state: TaskGraph, request = WIDEN): ReopeningRescopeRefusal => {
  const result = rescopePendingReopening(state, observingNothing(request));
  if (result.ok) throw new Error(`expected a refusal, got ${result.value.kind}`);
  return result.error;
};
const expectLoads = (state: TaskGraph): void => {
  const parsed = roundTrip(state);
  expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
};
const kinds = (state: TaskGraph): readonly string[] => (byId(state, "T1").proof?.obligations ?? []).map(({ kind }) => kind);

const WITH_TEST = { ...REOPENED, [TEST]: "3" };
const FIXED = { ...WITH_TEST, [IMPL]: "4" };
const FAILING: Partial<IncomingImplementationEvidence> = { testResult: { verdict: "trusted-fail" } };
/** T1 reopened for tests only; its attempt left a test that fails on the code as it is. */
const failingTestLeft = () => attemptedReopening(reopenedFor("tests"), 1, REOPENED, WITH_TEST, FAILING);

describe("rescopePendingReopening --needs implementation", () => {
  it("ends the scope a tests-only attempt outgrew, keeping its attempt, failure and owed retry", () => {
    const { state, transition } = failingTestLeft();
    expect(transition.kind).toBe("retry-required");
    const before = byId(state, "T1");
    expect(before.reopen_baseline).toBeDefined();
    // The attempt wrote its test and nothing else.
    expect(before.files_modified).toEqual([TEST]);

    const outcome = widened(state);
    expect(outcome).toMatchObject({ ended: "tests-only", owed: [...new Set(kinds(outcome.graph))], start: { kind: "judged", changedFiles: [] } });
    expect(wideningReport(outcome)).toContain("It runs a failing test before its first implementation write: the one an earlier attempt left failing, or a new one. Its attempt history");
    expect(outcome.audit).toEqual({
      schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: "T1", reopening: 0, needs: "implementation", reason: REASON,
    });
    const after = byId(outcome.graph, "T1");
    expect(after).not.toHaveProperty("reopen_scope");
    expect(after).not.toHaveProperty("reopen_baseline");
    expect(after).toMatchObject({
      status: "pending", revalidation_required: true, retry_count: 1, failure_reason: before.failure_reason,
      implementation_attempt_history: before.implementation_attempt_history,
    });
    expect(kinds(outcome.graph)).toEqual(expect.arrayContaining(["new-tests", "red-then-green"]));
    expect(kinds(outcome.graph)).not.toContain("implementation-files-unchanged");
    expect(redThenGreenDuty(after, outcome.graph.verification_manifest).kind).toBe("owed");
    expect(byId(outcome.graph, "T2")).toEqual(byId(state, "T2"));
    expect(reopenScopeStanding(outcome.graph, after)).toEqual({ kind: "full", reopening: 0 });
    expectLoads(outcome.graph);

    const derivation = deriveTaskImplementationDispatch(after, outcome.graph);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    expect(derivation.dispatch.kind).toBe("retry-implementation");
    expect(derivation.dispatch.promptAppendix).not.toContain("Tests-only reopening");
  });

  it("lets the retry settle by the fix, under the red-then-green the policy owes", () => {
    const { graph } = widened(failingTestLeft().state);
    const evidence = {
      redThenGreen: shownRedThenGreen(IMPL),
      newTests: parseNewTestEvidence(true, "1 new test"),
    };
    const done = attemptedReopening(graph, 2, WITH_TEST, FIXED, evidence);
    expect(done.transition.kind).toBe("implemented");
    expect(byId(done.state, "T1").status).toBe("implemented");
    expectLoads(done.state);
  });

  it("widens a reopening not yet attempted, whose first attempt is then a full one", () => {
    const outcome = widened(reopenedFor("refactor"));
    const { graph } = outcome;
    expect(outcome.start).toEqual({ kind: "unattempted" });
    expect(wideningReport(outcome)).toContain("It runs a failing test before its first implementation write. Its attempt history");
    expect(deriveTaskImplementationDispatch(byId(graph, "T1"), graph))
      .toMatchObject({ kind: "dispatch", dispatch: { kind: "initial-implementation", promptAppendix: null } });
    expectLoads(graph);
  });

  it("names the implementation files the scoped attempt left changed", () => {
    expect(widened(attemptedReopening(reopenedFor("tests"), 1, REOPENED, FIXED).state)).toMatchObject({ ended: "tests-only", start: { kind: "judged", changedFiles: [IMPL] } });
    const greenMissing = { greenBaseline: { kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } } } as const;
    expect(widened(attemptedReopening(reopenedFor("refactor"), 1, REOPENED, FIXED, greenMissing).state))
      .toMatchObject({ ended: "refactor", start: { kind: "judged", changedFiles: [IMPL] } });
  });

  it("says so when what the last attempt changed was not judged under the scope", () => {
    const unproven = attemptedReopening(reopenedFor("implementation"), 1, REOPENED, FIXED);
    expect(unproven.transition.kind).toBe("retry-required");
    const outcome = widened(narrowed(unproven.state));
    expect(outcome.start).toEqual({ kind: "unrecorded" });
    expect(wideningReport(outcome)).toContain("Whether earlier attempts changed the implementation is not on record: check before you dispatch");
    // A blocked attempt keeps the Proof of the judged one before it, which says nothing of what the blocked one wrote.
    const { state } = failingTestLeft();
    const authority = attemptAuthority(state, 2, WITH_TEST);
    const blocked = settleAttemptFault(
      registeredAttempt(state, authority, snapshotOf(WITH_TEST)), authority, "2026-12-13T00:05:02.000Z" as never,
      environmentFault("byte-observation-unavailable", "EACCES"), { kind: "read", events: [] },
    );
    if (blocked.kind !== "applied") throw new Error(`expected a settled block, got ${blocked.kind}`);
    expect(blocked.transition.kind).toBe("infrastructure-blocked");
    expect(widened(blocked.state).start).toEqual({ kind: "unrecorded" });
  });

  it("takes the test the scoped attempt left failing as the retry's red, by the judge settlement uses (ADR-0127)", () => {
    const { graph } = widened(failingTestLeft().state);
    const live = byId(registeredAttempt(graph, attemptAuthority(graph, 2, WITH_TEST), snapshotOf(WITH_TEST)), "T1");
    const mode = value(engineRunTestEvidence(i6RunnerManifest(), POPULATION_ADOPTION));
    const duty = redThenGreenDuty(live, graph.verification_manifest);
    if (duty.kind !== "owed") throw new Error(`expected the order owed, got ${duty.kind}`);
    const run = (impl: string, result: TestFileResult): Evidence => ({
      kind: "TestRun", command: "run-tests", exit: result.failed, report: report([result]),
      origin: {
        kind: "engine-run", repositoryRoot: "/repo", manifestDigest: i6RunnerManifest().manifestDigest,
        scope: parseRunScope({ kind: "steady", artifacts: [{ artifact: IMPL, snapshot: { kind: "sha256", digest: impl.repeat(64) } }] }),
      },
    });
    const judged = (...events: readonly Evidence[]) =>
      judgeRedThenGreen(events, classifyDeclaredTaskFiles(live, duty.testFiles), "/repo", false, testEvidencePolicyOf(mode, "/repo", live));
    const write: Evidence = { kind: "FileWrite", path: IMPL, via: "tool" };
    // The retry writes no test: attempt 1's fails over the bytes the retry began with, then passes over the fix.
    const shown = judged(run("1", failing(TEST)), write, run("4", passing(TEST)));
    expect(shown.kind).toBe("shown");
    expect(judged(write, run("4", passing(TEST)))).toMatchObject({ kind: "unproven", gap: { kind: "red-missing" } });
    const settled = attemptedReopening(graph, 2, WITH_TEST, FIXED, { redThenGreen: shown, newTests: parseNewTestEvidence(true, "1 new test") });
    expect(settled.transition.kind).toBe("implemented");
  });

  it("answers a repeat without a write, also after the full attempt failed, and refuses another reason", () => {
    const outcome = widened(failingTestLeft().state);
    expect(rescoped(outcome.graph)).toEqual({ kind: "already-rescoped", audit: outcome.audit });
    expect(refused(outcome.graph, requestOf("implementation", "another reason"))).toMatchObject({ kind: "not-scoped" });
    const escalated = attemptedReopening(outcome.graph, 2, WITH_TEST, WITH_TEST, FAILING);
    expect(escalated.transition.kind).toBe("escalation-required");
    expect(rescoped(escalated.state)).toEqual({ kind: "already-rescoped", audit: outcome.audit });
  });

  it("answers a repeat with the Task's own audit when a sibling was widened for the same reason", () => {
    const both = committed(reopeningGraph(), reopenRequest("tests", ["T1", "T2"], "cover the duplicate provide"));
    const first = widened(both);
    const second = widened(first.graph, requestOf("implementation", REASON, 1, "T2"));
    expect(rescoped(second.graph)).toEqual({ kind: "already-rescoped", audit: first.audit });
  });

  it("restores a scope an escalation ended for the reason first given, which is no repeat", () => {
    const failed = attemptedReopening(narrowed(reopenedFor("implementation")), 1, REOPENED, WITH_TEST, FAILING);
    const escalated = attemptedReopening(failed.state, 2, WITH_TEST, WITH_TEST, FAILING);
    expect(escalated.transition.kind).toBe("escalation-required");
    const again = narrowed(remediatedEscalation(escalated.state, escalated.transition.receipt.receiptId));
    expect(again.reopening_rescope_history?.map(({ needs, reason }) => [needs, reason])).toEqual([["refactor", REASON], ["refactor", REASON]]);
  });

  it("leaves a Task that carries no scope exactly as it is", () => {
    const { verification_manifest, tasks } = reopenedFor("implementation");
    const [unscoped] = tasks;
    if (unscoped === undefined) throw new Error("expected a Task");
    expect(withoutReopenScope(unscoped, redThenGreenScope(verification_manifest, []))).toBe(unscoped);
  });

  it("frees the reopening for another scope with no escalation between, and widens that one too", () => {
    const refactor = narrowed(widened(reopenedFor("tests")).graph);
    expect(byId(refactor, "T1").reopen_scope).toMatchObject({ needs: "refactor", reopening: 0 });
    expectLoads(refactor);
    // The first widening is no longer the last word, so the same request widens again instead of answering a repeat.
    const again = widened(refactor);
    expect(again.graph.reopening_rescope_history?.map(({ needs }) => needs)).toEqual(["implementation", "refactor", "implementation"]);
    expectLoads(again.graph);
  });

  it("gives an escalated full attempt no scope to restore", () => {
    const escalated = attemptedReopening(widened(failingTestLeft().state).graph, 2, WITH_TEST, WITH_TEST, FAILING);
    const t1 = byId(escalated.state, "T1");
    expect(endedScopeHint(reopenScopeStanding(escalated.state, t1), t1)).toBeNull();
    const receiptId = escalated.transition.receipt.receiptId;
    expect(byId(narrowed(remediatedEscalation(escalated.state, receiptId)), "T1").reopen_scope).toMatchObject({ needs: "refactor" });
  });

  const inconsistentRetry = (): TaskGraph => {
    const { state } = failingTestLeft();
    return { ...state, tasks: state.tasks.map((task) => task.id === "T1" ? { ...task, implementation_retry_protocol: undefined } : task) };
  };
  const escalatedTests = () => attemptedReopening(failingTestLeft().state, 2, WITH_TEST, WITH_TEST, FAILING).state;
  const remediatedTests = () => {
    const state = escalatedTests();
    return remediatedEscalation(state, byId(state, "T1").implementation_attempt_history?.at(-1)?.receiptId ?? "");
  };
  const neverReopened = (): TaskGraph => {
    const { reopening_rescope_history: _none, task_reopening_history: _gone, ...state } = widened(reopenedFor("tests")).graph;
    return state;
  };
  it.each<[string, () => TaskGraph, ReopeningRescopeRefusal["kind"], string]>([
    ["an implemented Task", () => reopeningGraph(), "not-pending", "reopen-task --needs implementation"],
    ["a full reopening", () => reopenedFor("implementation"), "not-scoped", "carries no reopen scope to widen"],
    ["a pending Task no reopening named", neverReopened, "not-scoped", "a full implementation already"],
    ["a scope an escalation ended, naming the remediation it awaits", escalatedTests, "lineage-not-dispatchable", "remediate it first"],
    ["a scope an escalation ended, once remediated", remediatedTests, "not-scoped", "a full implementation already"],
    ["a scoped Task whose lineage derives no dispatch", inconsistentRetry, "lineage-not-dispatchable", "invalid-retry"],
  ])("refuses %s, changing nothing", (_name, build, kind, detail) => {
    const state = build();
    const before = JSON.stringify(state);
    expect(refused(state)).toMatchObject({ kind, message: expect.stringContaining(detail) });
    expect(JSON.stringify(state)).toBe(before);
  });

  it("refuses another Wave and an unknown Task", () => {
    expect(refused(reopenedFor("tests"), requestOf("implementation", REASON, 2))).toMatchObject({ kind: "wrong-wave" });
    expect(refused(reopenedFor("tests"), requestOf("implementation", REASON, 1, "T9"))).toMatchObject({ kind: "unknown-task" });
  });
});

describe("the State File proves a widening", () => {
  const audit = widened(reopenedFor("tests")).audit;
  const withRescopes = (state: TaskGraph, rescopes: readonly unknown[]) => parseTaskGraph({ ...stateDocument(state), reopening_rescope_history: rescopes });

  it("refuses one of a reopening that had granted no scope", () => {
    expect(withRescopes(reopenedFor("implementation"), [audit]))
      .toMatchObject({ ok: false, error: expect.stringContaining("widens T1's reopening 0, which had granted it no scope to end") });
  });

  it("refuses a second one with no scope granted between", () => {
    expect(withRescopes(widened(reopenedFor("tests")).graph, [audit, audit]))
      .toMatchObject({ ok: false, error: expect.stringContaining("had granted it no scope to end") });
  });

  it.each(["tests", "refactor"])("refuses a %s scope the Task still carries after it", (needs) => {
    expect(withRescopes(reopenedFor(needs), [audit]))
      .toMatchObject({ ok: false, error: expect.stringContaining("was widened to a full re-implementation for this Task, which ended the scope") });
  });

  it("refuses a scope a later narrowing replaced", () => {
    expect(withRescopes(reopenedFor("tests"), [audit, { ...audit, needs: "refactor" }]))
      .toMatchObject({ ok: false, error: expect.stringContaining('did not record needs "tests"') });
  });
});

describe("what operators are told of a widening", () => {
  it("prints the command that widens a scoped Task, which its parser reads back; nothing without a scope", () => {
    const note = wideningNote(byId(failingTestLeft().state, "T1"));
    expect(note).toBe(
      "T1's retry is under the same tests-only reopening. If the attempt showed that the Finding needs an implementation change the scope " +
        "forbids, widen it before dispatching, which spends no attempt: helper orchestration rescope-reopening --wave '1' --task 'T1' " +
        "--needs 'implementation' --reason '<what the implementation must change>'",
    );
    expect(wideningNote(byId(reopenedFor("implementation"), "T1"))).toBeNull();
  });

  it("is what a repeated reopening for the implementation is pointed to; other needs wait for the attempt", () => {
    const conflicts = REOPEN_NEEDS.filter((needs) => needs === "implementation" || needs === "refactor")
      .map((needs) => refusal(reopenedFor("tests"), reopenRequest(needs, ["T1"], "again")).message);
    expect(conflicts[0]).toContain("widen a pending Task's with helper orchestration rescope-reopening --needs implementation");
    expect(conflicts[1]).toContain("let that attempt settle (or escalate) before reopening for refactor");
  });

  it("is named by a narrowing refused for the scope in force", () => {
    expect(refused(reopenedFor("tests"), requestOf("refactor"))).toMatchObject({ kind: "already-scoped", message: expect.stringContaining("or widen it with --needs implementation") });
  });

  it("is counted apart by the retro facts", () => {
    const [wave] = retroFacts(widened(reopenedFor("tests")).graph).waves;
    expect(wave).toMatchObject({ taskReopenings: 1, testsOnlyReopenings: 1, refactorReopenings: 0, widenedReopenings: 1 });
    expect(wave?.tasks.find(({ taskId }) => taskId === "T1")).toMatchObject({ widenedReopenings: 1 });
    if (wave === undefined) throw new Error("expected a Wave");
    expect(renderWaveDigest(wave)).toContain("1 reopening widened");
  });
});
