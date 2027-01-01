/**
 * A Problem Report made by a Pi child reaches the State File (ADR-0178), end
 * to end but for the model: the child's recorder mints it into the parent
 * session's ledger under the slot's write grant, and the real stop dispatch
 * settles the slot and collects it, however the child ended.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkoutMoveBetween, type BatchDispatchRefusal } from "../../src/core/checkout-move";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { fsSessionRegistry, type SessionTaskGraphPointerBinding } from "../../src/machine";
import { StateManager } from "../../src/state-manager";
import type { TaskGraph } from "../../src/types";
import { createPiChildWriteGrants } from "../../../pi/child-write-grant";
import { createPiEvidenceRecorder } from "../../../pi/evidence-recorder";
import { piDurableClaimReleasePorts } from "../../../pi/spawn-claim-shell";
import { reservationItemOf, type PiSpawnReservationItem } from "../../../pi/spawn-reservation";
import { dispatchPiSubagentStop } from "../../../pi/subagent-stop";
import { createTrustedReviewWitnesses } from "../../../pi/trusted-review-witness";
import { piGrantedAgentId } from "../../../pi/write-grant";
import { ARMED_ARTIFACT, armedClaudeImplementation, REGRESSION_ONLY, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { inertEmissionLaunchBridge, parentSessionsHolding } from "../fixtures/held-spawn-batch";
import { agentIdOf, IMPLEMENTER_TYPE, sessionIdOf } from "../fixtures/machine-identities";
import { value } from "../fixtures/parse-result";
import { slot } from "../fixtures/pi-reserved-slot";
import { BUG, receiptLine, recordOf } from "../fixtures/problem-report";
import { protectedGraphFixture } from "../fixtures/task-lifecycle";

const armed: ArmedClaudeImplementation[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const attempt of armed.splice(0)) attempt.dispose();
});

const CALL = "call-implement-1";
const TOKEN = "a".repeat(64);
/** An agent type no Loom settlement knows. */
const BYSTANDER = "Explore";
const CLI = "/loom/engine/src/cli.ts";
const REPORT = `bun ${CLI} helper report-problem --task 'T1' --kind bug --file src/ledger.ts --line 12 --statement 'debit accepts a negative amount'`;

/** The child of the armed attempt ran `command`, which printed the report's receipt; its own recorder saw the result. */
function childRuns(attempt: ArmedClaudeImplementation, command: string): void {
  const child = sessionIdOf(`${attempt.sessionId}-child`);
  const agentId = piGrantedAgentId(TOKEN);
  if (agentId === null) throw new Error("fixture token names a grant");
  const grants = createPiChildWriteGrants();
  grants.active.set(child, {
    kind: "active", agentId, work: { kind: "none" }, evidenceLedger: { sessionId: attempt.sessionId, agentType: IMPLEMENTER_TYPE },
    pointerBinding: { directory: "/state", pointerName: "p", registryName: "r", target: attempt.statePath } as unknown as SessionTaskGraphPointerBinding,
  });
  createPiEvidenceRecorder(grants, {
    registry: fsSessionRegistry, nowMs: () => Date.now(), isEngineCli: (_cwd, word) => word === CLI, writeStderr: () => undefined,
    readPersistedOutput: () => ({ kind: "unreadable", error: "no spill" }),
  }).recordToolResult({
    toolName: "bash", toolCallId: "child-call-1", input: { command }, isError: false, details: undefined,
    content: [{ type: "text", text: `report-problem: T1 reports a bug\n${receiptLine(attempt.authority, BUG)}\n` }],
  } as Parameters<ReturnType<typeof createPiEvidenceRecorder>["recordToolResult"]>[0], { cwd: attempt.root, sessionManager: { getSessionId: () => child } });
}

/** The armed attempt's reservation: its slot alone, or `second` of a batch whose first agent has no part in the TaskGraph. */
function reservedItems(attempt: ArmedClaudeImplementation, second: boolean): readonly PiSpawnReservationItem[] {
  const implementation = value(reservationItemOf(
    { rosterId: agentIdOf("pi-implement-roster-1"), emissionLaunch: null, kind: "implementation" },
    slot({ agentType: IMPLEMENTER_TYPE, taskId: "T1", implementationAuthority: attempt.authority }),
  ));
  const bystander = value(reservationItemOf(
    { rosterId: agentIdOf("pi-implement-roster-0"), emissionLaunch: null, kind: "standalone" }, slot({ agentType: BYSTANDER, taskId: null }),
  ));
  return second ? [bystander, implementation] : [implementation];
}

/** The batch's dispatch guard refused its second slot before launch: the checkout moved. */
const SECOND_REFUSED: BatchDispatchRefusal = (() => {
  const move = checkoutMoveBetween(engineRevisionOf(`sha256:${"a".repeat(64)}`), engineRevisionOf(`sha256:${"b".repeat(64)}`));
  if (move === null) throw new Error("the fixture revisions differ");
  return { kind: "refused", move, slots: [{ kind: "parallel", index: 1 }] };
})();

/** What a stop is given: the child's result, null when Pi returned none for its slot; and whether its slot is the batch's second, holds a grant, and was refused. */
type Stopped = Readonly<{ result: Readonly<Record<string, unknown>> | null; second?: boolean; granted?: boolean; refusal?: BatchDispatchRefusal }>;

/** The parent's stop of the armed attempt's slot; the State File after it, and what the parent was told. */
async function settle(attempt: ArmedClaudeImplementation, { result, second = false, granted = true, refusal }: Stopped): Promise<Readonly<{ graph: TaskGraph; told: string }>> {
  const parentSessions = parentSessionsHolding(attempt.sessionId, CALL, Object.freeze({
    sessionId: attempt.sessionId, needsTaskGraphLifecycle: true, graphActiveAtSpawn: true, orchestrationRunBinding: null, pointerBinding: null,
    items: Object.freeze(reservedItems(attempt, second)),
  }));
  if (granted) parentSessions.runtimeFor(attempt.sessionId).issuedWriteGrants.set(CALL, Object.freeze([Object.freeze({ slot: second ? 1 : 0, token: TOKEN })]));
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
  const results = [
    ...(second ? [{ agent: BYSTANDER, task: "look around", messages: [], exitCode: 0 }] : []),
    ...(result === null ? [] : [{ agent: IMPLEMENTER_TYPE, task: "Task ID: T1", messages: [], ...result }]),
  ];
  const response = await dispatchPiSubagentStop(
    {
      toolName: "subagent", toolCallId: CALL, input: {}, content: [], isError: false,
      details: { mode: second ? "parallel" : "single", results },
    } as unknown as ToolResultEvent,
    { cwd: process.cwd(), sessionManager: { getSessionId: () => attempt.sessionId } },
    { parentSessions, emissionLaunchBridge: refusal === undefined ? inertEmissionLaunchBridge : { ...inertEmissionLaunchBridge, settleToolCall: () => refusal }, reviewWitnesses: createTrustedReviewWitnesses(), durableClaimReleases: piDurableClaimReleasePorts },
  );
  return { graph: protectedGraphFixture(JSON.parse(readFileSync(attempt.statePath, "utf8"))), told: `${stderr.join("")}${JSON.stringify(response ?? "")}` };
}

async function arm(label: string): Promise<ArmedClaudeImplementation> {
  const attempt = await armedClaudeImplementation({ label, verificationPolicy: REGRESSION_ONLY });
  armed.push(attempt);
  return attempt;
}

const SAID = { exitCode: 0, stopReason: "stop", messages: [{ role: "assistant", content: [{ type: "text", text: "Done. I reported a bug in src/ledger.ts." }] }] };

/** The attempt's one report is recorded, and it ended blocked by its environment, which consumes no attempt. */
function expectBlockedWithReport(graph: TaskGraph, { authority }: ArmedClaudeImplementation): void {
  expect(graph.problem_reports).toEqual([recordOf(BUG, authority)]);
  expect(graph.tasks[0]?.implementation_attempt_history).toMatchObject([{ transition: "infrastructure-blocked", consumesSemanticAttempt: false }]);
}

describe("a Pi child's Problem Report", () => {
  it("reaches the State File when the attempt is settled on its evidence, and the message names it", async () => {
    const attempt = await arm("pi-report");
    childRuns(attempt, REPORT);
    appendFileSync(join(attempt.root, ARMED_ARTIFACT), "export const next = 2;\n");
    const { graph, told } = await settle(attempt, { result: SAID });
    expect(graph.problem_reports).toEqual([recordOf(BUG, attempt.authority)]);
    expect(graph.executing_tasks ?? []).toEqual([]);
    expect(told).toContain(`answer-report --report ${recordOf(BUG, attempt.authority).id}`);
  });

  it("reaches it when the child process failed, which consumes no attempt", async () => {
    const attempt = await arm("pi-report-failed");
    childRuns(attempt, REPORT);
    const { graph } = await settle(attempt, { result: { exitCode: 1, stopReason: "error" } });
    expectBlockedWithReport(graph, attempt);
  });

  it("reaches it when Pi returned no result for the slot, here the second of its batch", async () => {
    const attempt = await arm("pi-report-missing");
    childRuns(attempt, REPORT);
    const { graph, told } = await settle(attempt, { result: null, second: true });
    expectBlockedWithReport(graph, attempt);
    expect(told).toContain(`answer-report --report ${recordOf(BUG, attempt.authority).id}`);
  });

  it("reaches it when processing the result crashes, here for the second slot of a batch", async () => {
    const attempt = await arm("pi-report-crash");
    childRuns(attempt, REPORT);
    const update = StateManager.prototype.updateAndReturn;
    let calls = 0;
    // The first locked update finalizes the batch, the second applies the result, the third settles the crash.
    vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementation(async function (this: StateManager, mutate) {
      calls += 1;
      if (calls === 2) throw new Error("injected result application failure");
      return update.call(this, mutate);
    });
    const { graph } = await settle(attempt, { result: SAID, second: true });
    expectBlockedWithReport(graph, attempt);
    expect(graph.tasks[0]?.implementation_attempt_history?.[0]?.failureKinds).toContain("environment-fault:result-processing-crashed");
  });

  it.each([
    ["settled on its evidence", SAID],
    ["whose process failed", { exitCode: 1, stopReason: "error" }],
    ["that returned no result", null],
  ])("that no one can read is said to be lost, for a child %s: its slot holds no grant, as after a restart", async (_label, result) => {
    const attempt = await arm("pi-report-ungranted");
    childRuns(attempt, REPORT);
    const { graph, told } = await settle(attempt, { result, second: result === null, granted: false });
    expect(graph).not.toHaveProperty("problem_reports");
    expect(told.split("This attempt's Problem Reports could not be read, so any it made are not recorded (")).toHaveLength(2);
  });

  it("is not said to be lost for a slot refused before launch: no child ran, so there is no ledger to read", async () => {
    const attempt = await arm("pi-report-refused");
    const refused = { exitCode: 1, stopReason: "error", errorMessage: "Loom subagent launch was refused: checkout moved" };
    const { graph, told } = await settle(attempt, { result: refused, second: true, granted: false, refusal: SECOND_REFUSED });
    expect(graph.tasks[0]?.implementation_attempt_history).toMatchObject([{ transition: "infrastructure-blocked", failureKinds: expect.arrayContaining(["environment-fault:spawn-refused"]) }]);
    expect(told).not.toContain("could not be read");
  });

  it("is read before the State File is locked, for a slot without a result", async () => {
    const attempt = await arm("pi-report-order");
    childRuns(attempt, REPORT);
    const order: string[] = [];
    const [update, read] = [StateManager.prototype.updateAndReturn, fsSessionRegistry.readEvidence];
    vi.spyOn(fsSessionRegistry, "readEvidence").mockImplementation((session) => { order.push("ledger read"); return read(session); });
    vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementation(async function (this: StateManager, mutate) {
      return update.call(this, (state) => {
        order.push("locked");
        const applied = mutate(state);
        order.push("decided");
        return applied;
      });
    });
    await settle(attempt, { result: null });
    expect(order.slice(0, 3)).toEqual(["ledger read", "locked", "decided"]);
    expect(order.join(", ")).not.toContain("locked, ledger read");
  });

  it("is none when the command was chained, or when the child only said it", async () => {
    const attempt = await arm("pi-report-chained");
    childRuns(attempt, `cd ${attempt.root} && ${REPORT}`);
    expect((await settle(attempt, { result: SAID })).graph).not.toHaveProperty("problem_reports");
  });
});
