/**
 * ADR-0130 (loom#332 C3): every settlement that spends an attempt names what
 * follows; running out of attempts names the fix and the exact remediation.
 */

import { describe, expect, it } from "vitest";
import { agentFault, environmentFault, environmentFaultFix, type AttemptFault } from "../../src/core/attempt-fault";
import {
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptSettlementReceipt,
} from "../../src/core/implementation-completion";
import {
  derivePendingTaskProof,
  NO_CONTRACT_TASK_OBSERVATION,
  type ContractTaskObservation,
  type TaskProof,
} from "../../src/core/proof-obligations";
import {
  reportSettlement as reportApplied,
  settlementRemedy as remedyApplied,
  type AppliedSettlement,
  type SettledTransition,
} from "../../src/core/settlement-remedy";
import { wideningNote } from "../../src/core/reopening-rescope";
import type { TaskGraph } from "../../src/types";
import { frozenDocument } from "../fixtures/manifest-documents";
import { attemptedReopening, byId, REOPENED, reopeningGraph, reopeningOperations, reopenRequest } from "../fixtures/scoped-reopening";
import type { DistillBaselineObservation } from "../../src/core/distill-baseline";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import type { OutsideTest } from "../../src/core/outside-tests";
import { parseReviewPath } from "../../src/core/review-path";
import { value } from "../fixtures/parse-result";
import { DISTILL_VERIFICATION_POLICY } from "../../src/core/verification-policy";
import { distillTaskFixture, observedEvidence, siblingTaskFixture, trustedPassEvidence } from "../fixtures/task-lifecycle";
import { BUG, NO_REPORTS, recordOf } from "../fixtures/problem-report";
import {
  attemptAuthority,
  faultObservation as faultObservedAt,
  observedImplementation,
  pendingProof,
} from "../fixtures/settlement-attempt";

/** A graph whose attempts share the main tree, as every graph with no manifest does. */
const SHARED: AppliedSettlement["state"] = {
  current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null, current_wave: 1, tasks: [], wave_gates: {},
};
const applied = (transition: SettledTransition, state = SHARED): AppliedSettlement => ({ state, transition, reports: NO_REPORTS });
const settlementRemedy = (taskId: string, transition: SettledTransition) => remedyApplied(taskId, applied(transition));
const reportSettlement = (taskId: string, transition: SettledTransition) => reportApplied(taskId, applied(transition));

const observedAtStep = (step: number) => `2026-09-01T00:01:${String(step).padStart(2, "0")}.000Z`;

const authority = (semanticAttempt: 1 | 2, step: number) =>
  attemptAuthority(semanticAttempt, `remedy-${step}`, `2026-09-01T00:00:${String(step).padStart(2, "0")}.000Z`);

const faultObservation = (fault: AttemptFault, step: number) => faultObservedAt(fault, observedAtStep(step));

const completed = (taskCompleted: boolean, step: number) => observedImplementation(observedAtStep(step), taskCompleted);

function settle(
  history: readonly ImplementationAttemptSettlementReceipt[],
  semanticAttempt: 1 | 2,
  step: number,
  observation: unknown,
  proof: TaskProof = pendingProof(),
): SettledTransition {
  const attempt = authority(semanticAttempt, step);
  const result = settleImplementationAttempt({
    id: "T1",
    status: "pending",
    proof,
    active_implementation_attempt: attempt,
    implementation_attempt_history: history,
  }, attempt, attempt, observation, observedByteScope([]));
  if (!result.ok || result.value.kind === "ignored") throw new Error(`settlement fixture failed: ${JSON.stringify(result)}`);
  return result.value;
}

const TRANSCRIPT = environmentFault("transcript-unavailable", "no resolvable transcript path");
const remediateCommand = (receiptId: string) =>
  `helper orchestration remediate --task 'T1' --receipt '${receiptId}' --reason '<why a fresh attempt is now sanctioned>'`;

describe("settlementRemedy", () => {
  it("names nothing after an implemented settlement or a judged retry: the lineage simply goes on", () => {
    expect(settlementRemedy("T1", settle([], 1, 1, completed(true, 1)))).toBeNull();
    expect(settlementRemedy("T1", settle([], 1, 2, completed(false, 2)))).toBeNull();
  });

  it("tells a judged retry under a reopen scope how to widen it, and a full one nothing (ADR-0189)", () => {
    const scoped = reopeningOperations(reopenRequest("tests", ["T1"], "a Finding")).committed(reopeningGraph());
    const settledAs = (state: TaskGraph, semanticAttempt: 1 | 2 = 1) => attemptedReopening(state, semanticAttempt, REOPENED, REOPENED);
    const retry = settledAs(scoped);
    const note = wideningNote(byId(retry.state, "T1"));
    expect(note).toContain("--needs 'implementation'");
    expect(remedyApplied("T1", { ...applied(retry.transition), state: retry.state })).toBe(note);
    const escalation = settledAs(retry.state, 2);
    expect(remedyApplied("T1", { ...applied(escalation.transition), state: escalation.state })).not.toContain("rescope-reopening");
  });

  it("names the remedy of a judged retry that records attestation drift: the lineage projection escalates it", () => {
    const attested = derivePendingTaskProof({
      verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "waived", reason: "existing-tests-sufficient" } },
      declaredArtifacts: ["src/a.ts"],
      declaredArtifactExpectation: "attested",
    });
    const drifted = settle([], 1, 1, {
      ...completed(true, 1),
      evidence: trustedPassEvidence(["src/extra.ts"], { newTestsWritten: false }),
    }, attested);
    expect(drifted).toMatchObject({ kind: "retry-required", basis: "judged" });
    expect(drifted.receipt.failureKinds).toContain("proof:attempt-scope-drifted");
    expect(settlementRemedy("T1", drifted))
      .toBe(`T1 is escalated: after fixing the cause, remediate it: ${remediateCommand(drifted.receipt.receiptId)}`);
  });

  describe("an attempt that failed only for leaving declared files as they were (loom#366, ADR-0174)", () => {
    const owing = (files: readonly string[], mayChange: readonly string[] = []) => derivePendingTaskProof({
      verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "waived", reason: "existing-tests-sufficient" } },
      declaredArtifacts: files, declaredArtifactExpectation: "changed", mayChange,
    });
    const judged = (
      proof: TaskProof, changed: readonly string[], attempt: 1 | 2 = 1, taskCompleted = true, contractTask: ContractTaskObservation = NO_CONTRACT_TASK_OBSERVATION,
    ) => {
      const history = attempt === 1 ? [] : [settle([], 1, 1, completed(false, 1)).receipt];
      return settle(history, attempt, attempt, {
        ...completed(taskCompleted, attempt), evidence: { ...trustedPassEvidence(changed, { newTestsWritten: false }), taskCompleted, contractTask },
      }, proof);
    };
    const MARK = "It failed only for leaving src/b.ts, it's.lock unchanged. If that was right, mark what may stay unchanged: " +
      "helper orchestration rescope-task --task 'T1' --may-change-file 'src/b.ts' --may-change-file 'it'\\''s.lock' --reason '<why they were right already>'; then ";
    const ATTEST = "settle the work as it stands, with no new red-then-green: helper orchestration attest --task 'T1' --reason '<why the work is complete>'";
    const files = ["src/a.ts", "src/b.ts", "it's.lock"];

    it("marks the files, then attests the work a shared tree holds", () => {
      expect(settlementRemedy("T1", judged(owing(files), ["src/a.ts"]))).toBe(MARK + ATTEST);
    });

    it("marks the files, then dispatches again where the work is in the attempt's own worktree", () => {
      const isolated = frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] } });
      const transition = judged(owing(files), ["src/a.ts"]);
      expect(remedyApplied("T1", applied(transition, { ...SHARED, verification_manifest: isolated }))).toBe(`${MARK}dispatch the Task again`);
    });

    it("comes after the remediation of an attempt that escalated", () => {
      const escalation = judged(owing(files), ["src/a.ts"], 2);
      expect(escalation).toMatchObject({ kind: "escalation-required", basis: "judged" });
      expect(settlementRemedy("T1", escalation))
        .toBe(`T1 is escalated: after fixing the cause, remediate it: ${remediateCommand(escalation.receipt.receiptId)}. ${MARK}${ATTEST}`);
    });

    it.each<[string, TaskProof, readonly string[], boolean]>([
      ["it changed no file it owed", owing(["src/a.ts", "src/b.ts"]), [], true],
      ["it changed only a file that may stay unchanged", owing(["src/a.ts", "src/b.ts"], ["src/b.ts"]), ["src/b.ts"], true],
      ["it failed for something else too", owing(["src/a.ts", "src/b.ts"]), ["src/a.ts"], false],
    ])("says nothing of it when %s", (_label, proof, changed, taskCompleted) => {
      const transition = judged(proof, changed, 1, taskCompleted);
      expect(transition).toMatchObject({ kind: "retry-required", basis: "judged" });
      expect(settlementRemedy("T1", transition)).toBeNull();
    });

    it("counts a file that is excused as unchanged for no work: a held frozen path, or a lockfile whose manifest may change", () => {
      const held = judged(owing(["src/frozen.ts", "src/b.ts"]), [], 1, true, {
        conformance: { kind: "not-owed" }, heldForFreeze: [{ artifact: "src/frozen.ts", contract: "CT-1" }],
      });
      const coupled = judged(owing(["package.json", "bun.lock", "src/b.ts"], ["package.json"]), ["package.json"]);
      for (const transition of [held, coupled]) {
        expect(transition).toMatchObject({
          kind: "retry-required", failures: [{ failure: { kind: "declared-artifact-not-changed", artifact: "src/b.ts" } }],
        });
        expect(settlementRemedy("T1", transition)).toBeNull();
      }
    });
  });

  describe("a distill pass that started from red code (ADR-0177)", () => {
    const DISTILL_PROOF = derivePendingTaskProof({
      verificationPolicy: DISTILL_VERIFICATION_POLICY, declaredArtifacts: ["src/t2.ts"], declaredArtifactExpectation: "preserved",
    });
    /** T1 is the pass of Wave 1 here; T4, listed first, is in another Wave. */
    const WAVE: AppliedSettlement["state"] = {
      ...SHARED,
      tasks: [
        siblingTaskFixture({ id: "T4", wave: 2, file_list: ["src/t4.ts", "tests/tax.test.ts"] }),
        distillTaskFixture({ id: "T1", wave: 1, scope: ["src/t2.ts"], status: "pending" }),
        siblingTaskFixture({ id: "T2", status: "implemented", file_list: ["src/t2.ts", "tests/pay.test.ts"] }),
        siblingTaskFixture({ id: "T3", status: "implemented", file_list: ["src/t3.ts", "./tests/pay.test.ts", "tests/tax.test.ts"] }),
      ],
    };
    const judged = (distillBaseline: DistillBaselineObservation | undefined, attempt: 1 | 2 = 1, taskCompleted = true) => {
      const history = attempt === 1 ? [] : [settle([], 1, 1, completed(false, 1)).receipt];
      return settle(history, attempt, attempt, {
        ...completed(taskCompleted, attempt),
        evidence: observedEvidence({ taskCompleted, filesModified: [], ...(distillBaseline === undefined ? {} : { distillBaseline }) }),
      }, DISTILL_PROOF);
    };
    const red = (...files: NonEmpty<string>): DistillBaselineObservation =>
      ({ kind: "unproven", gap: { kind: "baseline-red", run: { index: 0, command: "npx vitest run" }, files } });
    /** What follows the verb, which some statements capitalize. */
    const REOPEN = "the Task whose code is wrong: helper orchestration reopen-task --wave 1 --task '<the Task whose code is wrong>' " +
      "--reason '<which test fails and why>'; once it is implemented, dispatch T1 again";
    const remedy = (transition: SettledTransition) => remedyApplied("T1", applied(transition, WAVE));

    it("names the failing files, the Tasks of the Wave that declare them, and the reopening", () => {
      expect(remedy(judged(red("tests/pay.test.ts", "tests/tax.test.ts")))).toBe(
        "The Wave's own code is red, not the pass: before its first edit, its runs showed tests/pay.test.ts, tests/tax.test.ts failing " +
        `(T2 declares tests/pay.test.ts; T3 declares tests/pay.test.ts, tests/tax.test.ts). Reopen ${REOPEN}`,
      );
    });

    it("names no declarer for a file no Task of the Wave declares", () => {
      expect(remedy(judged(red("tests/other.test.ts")))).toBe(
        `The Wave's own code is red, not the pass: before its first edit, its runs showed tests/other.test.ts failing. Reopen ${REOPEN}`,
      );
    });

    it.each<[string, readonly string[], string]>([
      ["no run at all", [], "ran no test before its first edit"],
      ["a run that left the red file out", ["tests/pay.test.ts"], "ran no test of tests/pay.test.ts before its first edit"],
    ])("comes after the remediation of a pass that escalated over %s", (_label, files, ran) => {
      const escalation = judged({ kind: "unproven", gap: { kind: "baseline-not-rerun", files } }, 2);
      expect(escalation).toMatchObject({ kind: "escalation-required", basis: "judged" });
      expect(remedy(escalation)).toBe(
        `T1 is escalated: after fixing the cause, remediate it: ${remediateCommand(escalation.receipt.receiptId)}. ` +
        `The attempt before found the Wave's own code red, and this one ${ran} to show otherwise. If it is still red, reopen ${REOPEN}`,
      );
    });

    it("names the run that failed with no results, on one line", () => {
      const failed = judged({ kind: "unproven", gap: { kind: "baseline-run-failed", run: { index: 0, command: "npx vitest\n  run" }, exit: 2 } });
      expect(remedy(failed)).toBe(
        "The pass's last test run before its first edit exited 2 and reported no test results: npx vitest run. " +
        `Run it again yourself. If the Wave's code breaks it (it does not compile, say), reopen ${REOPEN}`,
      );
    });

    it("finds the red baseline beside another failure", () => {
      const transition = judged(red("tests/other.test.ts"), 1, false);
      expect(transition).toMatchObject({ failures: [{ failure: { kind: "task-not-completed" } }, { failure: { kind: "distill-baseline-unproven" } }] });
      expect(remedy(transition)).toContain(`Reopen ${REOPEN}`);
    });

    it("sends no one to reopen a Task when no code was judged, when the pass failed for something else, or when its Wave is unknown", () => {
      expect(remedy(judged(undefined))).toBeNull();
      expect(remedy(judged({ kind: "no-baseline-run" }, 1, false))).toBeNull();
      expect(settlementRemedy("T1", judged(red("tests/other.test.ts")))).toBeNull();
    });
  });

  describe("an attempt whose tests fail in files it may not change (ADR-0178)", () => {
    const REGRESSION_PROOF = derivePendingTaskProof({
      verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "waived", reason: "existing-tests-sufficient" } },
      declaredArtifacts: ["src/t1.ts"], declaredArtifactExpectation: "changed",
    });
    const failed = (verdict: "trusted-fail" | "trusted-pass" = "trusted-fail", attempt: 1 | 2 = 1) => {
      const history = attempt === 1 ? [] : [settle([], 1, 1, completed(false, 1)).receipt];
      const evidence = trustedPassEvidence(["src/t1.ts"], { newTestsWritten: false, testResult: { verdict }, taskCompleted: verdict === "trusted-fail" });
      return settle(history, attempt, attempt, { ...completed(evidence.taskCompleted, attempt), evidence }, REGRESSION_PROOF);
    };
    const WAVE: AppliedSettlement["state"] = {
      ...SHARED,
      tasks: [
        // Listed first and in another Wave: whose Wave is asked matters.
        siblingTaskFixture({ id: "T4", wave: 2, file_list: ["src/t4.ts"] }),
        siblingTaskFixture({ id: "T1", file_list: ["src/t1.ts"] }),
        siblingTaskFixture({ id: "T2", file_list: ["tests/tax.test.ts"] }),
        siblingTaskFixture({ id: "T3", status: "implemented", file_list: ["tests/fee.test.ts"] }),
      ],
    };
    const placed = (file: string): OutsideTest => ({ kind: "placed", path: value(parseReviewPath(file)), names: [file], unfinishedOwners: [] });
    const unplaced = (name: string, ...unfinishedOwners: readonly string[]): OutsideTest => ({ kind: "unplaced", names: [name], unfinishedOwners });
    const outsideRemedy = (outsideTests: NonEmpty<OutsideTest>, transition = failed(), state = WAVE) =>
      remedyApplied("T1", { ...applied(transition, state), outsideTests });
    const remedy = ([first, ...rest]: NonEmpty<string>, transition = failed(), state = WAVE) =>
      outsideRemedy([placed(first), ...rest.map(placed)], transition, state);
    const failedIn = (files: string) =>
      `Its tests failed in files T1 may not change: ${files}. If its change is wrong, the next attempt fixes that. If a test must admit the change: `;

    it("offers the Task a file no Task of the Wave lists", () => {
      expect(remedy(["tests/scan.test.ts", "tests/list.test.ts"])).toBe(
        `${failedIn("tests/scan.test.ts, tests/list.test.ts")}` +
        "helper orchestration rescope-task --task T1 --add-file 'tests/scan.test.ts' --add-file 'tests/list.test.ts' --reason '<why>'");
    });

    it("sends a sibling's file to that sibling: its brief while it is unfinished, a reopening once it is implemented", () => {
      const message = remedy(["tests/tax.test.ts", "tests/fee.test.ts", "tests/scan.test.ts"]) ?? "";
      expect(message).toContain("for tests/tax.test.ts, T2 lists the file and ");
      expect(message).toContain("helper orchestration brief --task T2 --note");
      expect(message).toContain("; for tests/fee.test.ts, helper orchestration reopen-task --wave 1 --task T3 --reason");
      expect(message).toMatch(/; helper orchestration rescope-task --task T1 --add-file 'tests\/scan\.test\.ts' --reason '<why>'$/u);
      expect(remedy(["tests/fee.test.ts"])).not.toContain("rescope-task");
    });

    it("says why a file cannot be added, alone and beside one that can", () => {
      const running: AppliedSettlement["state"] = { ...WAVE, tasks: [siblingTaskFixture({ id: "T1", status: "implemented", file_list: ["src/t1.ts"] })] };
      expect(remedy(["tests/scan.test.ts"], failed(), running)).toBe(
        `${failedIn("tests/scan.test.ts")}T1 is implemented; only a pending Task is re-scoped (reopen it first)`);
      const message = remedy([".loom/verification-manifest.json", "tests/scan.test.ts"]) ?? "";
      expect(message).toMatch(/--add-file 'tests\/scan\.test\.ts' --reason '<why>'; \.loom\/verification-manifest\.json is a protected verification path; no Task lists it$/u);
    });

    it("comes after the remediation of an escalated attempt", () => {
      const escalation = failed("trusted-fail", 2);
      expect(remedy(["tests/scan.test.ts"], escalation)).toMatch(/^T1 is escalated: .*\. Its tests failed in files T1 may not change: /u);
    });

    it("offers nothing for more files than a test's own list explains", () => {
      const others = (count: number) => Array.from({ length: count }, (_, index) => `tests/n${index + 1}.test.ts`);
      expect(remedy(["tests/n0.test.ts", ...others(9)])).toContain("rescope-task");
      expect(remedy(["tests/n0.test.ts", ...others(10)])).toMatch(/^Its tests failed in files T1 may not change: tests\/n0\.test\.ts.*\. That many point at the change itself$/u);
      // A name that could not be placed is a failing file all the same.
      const mixed = outsideRemedy([placed("tests/n0.test.ts"), ...others(10).map((name) => unplaced(name))]) ?? "";
      expect(mixed).toMatch(/\. That many point at the change itself$/u);
      expect(mixed).not.toContain("rescope-task");
    });

    it("counts the names that could not be placed and says whose they may be, and puts none in a command", () => {
      const message = outsideRemedy([placed("tests/scan.test.ts"), unplaced("tests/gone.test.ts"), unplaced("tests/x.test.ts", "T2", "T4")]);
      expect(message).toBe(
        "Its tests failed in files T1 may not change: tests/scan.test.ts. " +
        "2 failing test file name(s) outside the list of T1 could not be placed in the repository, so no command is offered for them: " +
        "tests/gone.test.ts, tests/x.test.ts (perhaps of T2 or T4). If its change is wrong, the next attempt fixes that. If a test must admit the change: " +
        "helper orchestration rescope-task --task T1 --add-file 'tests/scan.test.ts' --reason '<why>'");
      expect(outsideRemedy([unplaced("tests/gone.test.ts")])).toBe(
        "1 failing test file name(s) outside the list of T1 could not be placed in the repository, so no command is offered for them: tests/gone.test.ts");
    });

    it("says nothing when the attempt did not fail for its tests, or no such file is known", () => {
      expect(remedy(["tests/scan.test.ts"], failed("trusted-pass"))).toBeNull();
      expect(remedyApplied("T1", applied(failed(), WAVE))).toBeNull();
    });

    it("adds nothing to an attempt whose tests were not judged: the agent's own fault or its environment ended it", () => {
      for (const fault of [agentFault("malformed-tool-call", "no arguments"), TRANSCRIPT]) {
        const transition = settle([], 1, 1, faultObservation(fault, 1));
        expect(remedy(["tests/scan.test.ts"], transition)).toBe(remedyApplied("T1", applied(transition, WAVE)));
      }
    });
  });

  it("counts down the environment blocks below the cap and names the fix for each recorded fault", () => {
    const first = settle([], 1, 1, faultObservation(TRANSCRIPT, 1));
    expect(settlementRemedy("T1", first)).toBe(
      "T1 may be dispatched again; 2 more consecutive environment block(s) escalate it. " +
      `If the block persists, fix transcript-unavailable: ${environmentFaultFix("transcript-unavailable")}`,
    );
    const second = settle([first.receipt], 1, 2, faultObservation(TRANSCRIPT, 2));
    expect(settlementRemedy("T1", second)).toContain("T1 may be dispatched again; 1 more consecutive environment block(s) escalate it");
  });

  it("at the cap names the Task escalated, each fault's fix, and the exact remediate command", () => {
    const blocks: ImplementationAttemptSettlementReceipt[] = [];
    let last: SettledTransition | undefined;
    for (const step of [1, 2, 3]) {
      last = settle(blocks, 1, step, faultObservation(TRANSCRIPT, step));
      blocks.push(last.receipt);
    }
    expect(last).toMatchObject({ kind: "infrastructure-blocked", environmentBlocks: { kind: "cap-reached" } });
    expect(settlementRemedy("T1", last!)).toBe(
      "T1 is escalated: after fixing each environment fault " +
      `(transcript-unavailable: ${environmentFaultFix("transcript-unavailable")}), remediate it: ${remediateCommand(last!.receipt.receiptId)}`,
    );
  });

  it("names an agent fault's consumed attempt, and its escalation's remediate command on attempt 2", () => {
    const fault = agentFault("malformed-tool-call", "messages[1].content[0].arguments must be an object");
    const retry = settle([], 1, 1, faultObservation(fault, 1));
    expect(settlementRemedy("T1", retry))
      .toBe("the agent's own fault consumed semantic attempt 1 of T1; its retry's appendix names the fault");
    const escalation = settle([retry.receipt], 2, 2, faultObservation(fault, 2));
    expect(escalation).toMatchObject({ kind: "escalation-required", basis: "agent-fault" });
    expect(settlementRemedy("T1", escalation))
      .toBe(`T1 is escalated: after fixing the cause, remediate it: ${remediateCommand(escalation.receipt.receiptId)}`);
  });

  it("reports the settlement and its remedy as one sentence pair", () => {
    const blocked = settle([], 1, 1, faultObservation(TRANSCRIPT, 1));
    expect(reportSettlement("T1", blocked)).toBe(
      "infrastructure-blocked: implementation-observation-unavailable (transcript-unavailable: no resolvable transcript path); " +
      `environment block 1 of 3 on semantic attempt 1. ${settlementRemedy("T1", blocked)}`,
    );
    expect(reportSettlement("T1", settle([], 1, 2, completed(true, 2)))).toBe("implemented");
  });

  it("tells an escalated attempt that reported a bug both: the remedy, then the report and its answer command", () => {
    const retry = settle([], 1, 1, completed(false, 1));
    const escalation = settle([retry.receipt], 2, 2, completed(false, 2));
    expect(escalation).toMatchObject({ kind: "escalation-required" });
    const record = recordOf(BUG, authority(2, 2));
    const state: AppliedSettlement["state"] = { ...SHARED, problem_reports: [record] };
    const message = reportApplied("T1", applied(escalation, state));
    const remedy = settlementRemedy("T1", escalation) ?? "no remedy";
    const [before, after] = message.split(`${remedy}. `);
    expect(before).toContain("escalation-required");
    expect(after).toMatch(/^Problem Reports recorded/u);
    expect(after).toContain(`helper orchestration answer-report --report ${record.id} --as fixed --reason`);
  });
});
