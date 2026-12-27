/**
 * Settlement collects the attempt's Problem Reports (ADR-0178), whatever the
 * outcome, and a report moves nothing else: each of the four outcomes is
 * settled with and without reports in its ledger, and the two settlements
 * differ in `problem_reports` alone. The other cases settle with reports, or
 * with a ledger that could not be read.
 */
import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTaskLocalByteObservation,
  NO_ENGINE_SKELETONS,
  unavailableTaskLocalByteObservation,
} from "../../../src/core/implementation-application";
import { environmentFault } from "../../../src/core/attempt-fault";
import { createImplementationAttemptAuthority, type ImplementationAttemptAuthority } from "../../../src/core/implementation-completion";
import { reportSettlement } from "../../../src/core/settlement-remedy";
import {
  settleExactImplementation,
  type ExactImplementationSettlementPorts,
} from "../../../src/handlers/helpers/exact-implementation-settlement";
import { runUpdateTaskStatus } from "../../../src/handlers/subagent-stop/update-task-status";
import { eventsForEpoch, fsSessionRegistry, recordToolEvidence } from "../../../src/machine";
import type { HookResult, TaskGraph } from "../../../src/types";
import { parseNewTestEvidence } from "../../../src/types";
import { claudeCall } from "../../fixtures/claude-tool-call";
import {
  ARMED_EPOCH, armedClaudeImplementation, REGRESSION_ONLY, writesTranscript, type ArmedClaudeImplementation,
} from "../../fixtures/claude-implementation-attempt";
import { settlementFacts } from "../../fixtures/distill-settlement";
import { semanticAttemptReceipt } from "../../fixtures/implementation-settlement";
import { value } from "../../fixtures/parse-result";
import { BUG, decisionOf, ledgerReporting, receiptLine, recordOf, SCOPE_NEED } from "../../fixtures/problem-report";
import { graphFixture, protectedGraphFixture, taskFixture } from "../../fixtures/task-lifecycle";

const ROOT = attemptRootAt("/fixture");
const STATE_PATH = "/fixture/.claude/state/active_task_graph.json";

const attemptNumber = (semanticAttempt: 1 | 2): ImplementationAttemptAuthority => value(createImplementationAttemptAuthority({
  taskId: "T1", wave: 1, semanticAttempt, reservationId: `reporting-${semanticAttempt}`, headSha: "a".repeat(40),
  reservedAt: `2026-12-24T00:0${semanticAttempt}:00.000Z`, taskScopeBaseline: [], dirtySetBaseline: [],
}));

/** T1 executing under `attempt`, owing new tests when `newTests`. */
const executing = (attempt: ImplementationAttemptAuthority, newTests: boolean): TaskGraph => ({
  ...graphFixture([taskFixture({
    id: "T1", description: "ledger", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [], new_tests_required: newTests,
    active_implementation_attempt: attempt, artifact_baseline: [], attempt_artifact_baseline: [], attempt_repository_baseline: [],
    reserved_at: attempt.reservedAt,
    ...(attempt.semanticAttempt === 2 ? { implementation_attempt_history: [semanticAttemptReceipt("T1", 1, [])] } : {}),
  })]),
  executing_tasks: ["T1"],
});

const ports = (observable: boolean): ExactImplementationSettlementPorts => ({
  repository: {
    root: ROOT,
    authoritativeStatePath: STATE_PATH,
    observeTaskLocal: () => observable
      ? buildTaskLocalByteObservation({
        attemptBaseline: [], currentAttemptScope: [], proofBaseline: [], currentProofScope: [], parserModifiedPaths: [],
        priorAttributedPaths: [], repositoryChangedPaths: [], siblingOwnedPaths: [], engineSkeletons: NO_ENGINE_SKELETONS,
      })
      : unavailableTaskLocalByteObservation(environmentFault("byte-observation-unavailable", "HEAD drift")),
  },
  lint: () => ({ ok: true, value: { kind: "clean" } }),
  install: () => ({ ok: true, value: null }),
  newTests: { collect: () => ({ ok: true, value: parseNewTestEvidence(false, "none") }) },
});

const OUTCOMES = [
  { outcome: "implemented", attempt: attemptNumber(1), newTests: false, observable: true },
  { outcome: "retry-required", attempt: attemptNumber(1), newTests: true, observable: true },
  { outcome: "escalation-required",attempt: attemptNumber(2), newTests: true, observable: true },
  { outcome: "infrastructure-blocked", attempt: attemptNumber(1), newTests: false, observable: false },
] as const;

describe.each(["Claude", "Pi"] as const)("the shared settlement over %s facts", (transport) => {
  it.each(OUTCOMES)("collects the reports of an attempt settled $outcome, and changes nothing else", ({ outcome, attempt, newTests, observable }) => {
    const graph = executing(attempt, newTests);
    const facts = settlementFacts(attempt, { verdict: "trusted-pass" }, [], { transport });
    const settle = (ledger = facts.ledger) => settleExactImplementation(graph, { ...facts, ledger }, ports(observable)).application;
    const silent = settle();
    const reported = settle(ledgerReporting(attempt, BUG, SCOPE_NEED, BUG));
    expect(reported).toMatchObject({ kind: "applied", transition: { kind: outcome } });
    const { problem_reports: reports, ...rest } = reported.state;
    expect(reports).toEqual([recordOf(BUG, attempt), recordOf(SCOPE_NEED, attempt)]);
    // Byte for byte: the same verdict, Proof, receipt and graph as the attempt that reported nothing.
    expect(JSON.stringify({ ...reported, state: rest })).toBe(JSON.stringify(silent));
    expect(silent.state).not.toHaveProperty("problem_reports");
  });

  it("adds nothing when the attempt was settled before, or when a later attempt repeats a report", () => {
    const attempt = attemptNumber(1);
    const ledger = ledgerReporting(attempt, BUG);
    const facts = settlementFacts(attempt, { verdict: "trusted-pass" }, [], { transport, ledger });
    const once = settleExactImplementation(executing(attempt, true), facts, ports(true)).application;
    const again = settleExactImplementation(once.state, facts, ports(true)).application;
    expect(again.kind).toBe("ignored");
    expect(again.state).toBe(once.state);
    const second = attemptNumber(2);
    const graph: TaskGraph = { ...executing(second, true), problem_reports: once.state.problem_reports };
    const later = settleExactImplementation(graph, { ...facts, authority: second, ledger: ledgerReporting(second, BUG, SCOPE_NEED) }, ports(true)).application;
    expect(later.state.problem_reports).toEqual([recordOf(BUG, attempt), recordOf(SCOPE_NEED, second)]);
  });

  it("records a problem again when a later attempt reports it after a fix, and adds nothing to a settled attempt answered in between", () => {
    const [attempt, second] = [attemptNumber(1), attemptNumber(2)];
    const facts = settlementFacts(attempt, { verdict: "trusted-pass" }, [], { transport, ledger: ledgerReporting(attempt, BUG) });
    const once = settleExactImplementation(executing(attempt, true), facts, ports(true)).application;
    const answers = [{ schemaVersion: 1 as const, reportId: recordOf(BUG, attempt).id, ...decisionOf("fixed", "reopened T2") }];
    const fixed: TaskGraph = { ...once.state, problem_report_answers: answers };
    expect(settleExactImplementation(fixed, facts, ports(true)).application.state).toBe(fixed);

    const retryFacts = { ...facts, authority: second, ledger: ledgerReporting(second, BUG) };
    const retried = (log: Partial<TaskGraph>) =>
      settleExactImplementation({ ...executing(second, true), problem_reports: once.state.problem_reports, ...log }, retryFacts, ports(true)).application;
    const back = retried({ problem_report_answers: answers });
    if (back.kind !== "applied") throw new Error(`settlement is ${back.kind}`);
    expect(back.state.problem_reports).toEqual([recordOf(BUG, attempt), recordOf(BUG, second)]);
    expect(reportSettlement("T1", back)).toContain('it was answered fixed before, with "reopened T2"');
    // A repeat that added nothing stays so: the settled attempt is not collected again once the report it repeated is fixed.
    const absorbed = retried({});
    const later: TaskGraph = { ...absorbed.state, problem_report_answers: answers };
    expect(settleExactImplementation(later, retryFacts, ports(true)).application.state).toBe(later);
  });

  it("names new reports in the settlement message, after the outcome", () => {
    const attempt = attemptNumber(1);
    const facts = settlementFacts(attempt, { verdict: "trusted-pass" }, [], { transport, ledger: ledgerReporting(attempt, BUG) });
    const { application } = settleExactImplementation(executing(attempt, false), facts, ports(true));
    if (application.kind !== "applied") throw new Error(`settlement is ${application.kind}`);
    const message = reportSettlement("T1", application);
    expect(message).toContain("Problem Reports recorded, which hold the Wave Gate until answered: ");
    expect(message).toContain(`helper orchestration answer-report --report ${recordOf(BUG, attempt).id} --as fixed`);
  });
});

describe("a real Claude Code stop", () => {
  const armed: ArmedClaudeImplementation[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const attempt of armed.splice(0)) attempt.dispose();
  });

  const CLI = "/loom/engine/src/cli.ts";
  /** An armed attempt whose agent ran `helper report-problem`, recorded by the PostToolUse recorder. */
  const reportingStop = async (label: string) => {
    const attempt = await armedClaudeImplementation({ label, verificationPolicy: REGRESSION_ONLY });
    armed.push(attempt);
    const call = claudeCall("Bash", { command: `bun ${CLI} helper report-problem --task T1 --kind bug --file src/ledger.ts --statement x` },
      { exit_code: 0, stdout: `${receiptLine(attempt.authority, BUG)}\n` });
    recordToolEvidence({ kind: "record", ledger: attempt.sessionId, epoch: ARMED_EPOCH, stamps: attempt.sessionId }, call,
      { registry: fsSessionRegistry, nowMs: () => 0, isEngineCli: (_cwd, word) => word === CLI });
    expect(eventsForEpoch(fsSessionRegistry.readEvidence(attempt.sessionId), ARMED_EPOCH).map(({ kind }) => kind)).toContain("ProblemReport");
    return attempt;
  };
  const settled = (attempt: ArmedClaudeImplementation): TaskGraph => protectedGraphFixture(JSON.parse(readFileSync(attempt.statePath, "utf8")));

  it("copies a report from the session ledger into the State File", async () => {
    const attempt = await reportingStop("report");
    appendFileSync(join(attempt.root, "src", "artifact.ts"), "export const next = 2;\n");
    writeFileSync(attempt.transcript, writesTranscript("Done.", ["src/artifact.ts"]));
    await runUpdateTaskStatus(attempt.stopInput, [], undefined, attempt.observation);
    expect(settled(attempt).problem_reports).toEqual([recordOf(BUG, attempt.authority)]);
  });

  it("copies it when the stop settles on a fault, here a transcript that cannot be read", async () => {
    const attempt = await reportingStop("report-fault");
    await runUpdateTaskStatus(attempt.stopInput, [], undefined, attempt.observation);
    const graph = settled(attempt);
    expect(graph.problem_reports).toEqual([recordOf(BUG, attempt.authority)]);
    expect(graph.tasks[0]?.implementation_attempt_history).toMatchObject([{ transition: "infrastructure-blocked" }]);
  });

  it.each<[string, (attempt: ArmedClaudeImplementation) => Promise<HookResult>]>([
    ["the dispatcher's snapshot of it failed", (attempt) =>
      runUpdateTaskStatus(attempt.stopInput, [], { kind: "snapshot-failed" }, attempt.observation)],
    ["the stop names no agent a ledger could hold", (attempt) =>
      runUpdateTaskStatus(JSON.stringify({ ...JSON.parse(attempt.stopInput) as Record<string, unknown>, agent_id: "a/../b" }), [], undefined, attempt.observation)],
  ])("says that its reports are lost when %s", async (_label, stop) => {
    const attempt = await reportingStop("report-unread");
    const outcome = await stop(attempt);
    expect(outcome).toMatchObject({ kind: "error", message: expect.stringContaining("This attempt's Problem Reports could not be read, so any it made are not recorded (") });
    expect(settled(attempt)).not.toHaveProperty("problem_reports");
  });
});
