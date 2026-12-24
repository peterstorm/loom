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
import { fsSessionRegistry, type SessionTaskGraphPointerBinding } from "../../src/machine";
import type { TaskGraph } from "../../src/types";
import { createPiChildWriteGrants } from "../../../pi/child-write-grant";
import { createPiEvidenceRecorder } from "../../../pi/evidence-recorder";
import { piDurableClaimReleasePorts } from "../../../pi/spawn-claim-shell";
import { reservationItemOf } from "../../../pi/spawn-reservation";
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
const CLI = "/loom/engine/src/cli.ts";
const REPORT = `bun ${CLI} helper report-problem --task 'T1' --kind bug --file src/ledger.ts --line 12 --statement 'debit accepts a negative amount'`;

/** The child of the armed attempt ran `command`, which printed the report's receipt; its own recorder saw the result. */
function childRuns(attempt: ArmedClaudeImplementation, command: string): void {
  const child = sessionIdOf(`${attempt.sessionId}-child`);
  const agentId = piGrantedAgentId(TOKEN);
  if (agentId === null) throw new Error("fixture token names a grant");
  const grants = createPiChildWriteGrants();
  grants.active.set(child, {
    kind: "active", agentId, evidenceLedger: { sessionId: attempt.sessionId, agentType: IMPLEMENTER_TYPE },
    pointerBinding: { directory: "/state", pointerName: "p", registryName: "r", target: attempt.statePath } as unknown as SessionTaskGraphPointerBinding,
  });
  createPiEvidenceRecorder(grants, {
    registry: fsSessionRegistry, nowMs: () => Date.now(), isEngineCli: (_cwd, word) => word === CLI, writeStderr: () => undefined,
  }).recordToolResult({
    toolName: "bash", toolCallId: "child-call-1", input: { command }, isError: false, details: undefined,
    content: [{ type: "text", text: `report-problem: T1 reports a bug\n${receiptLine(attempt.authority, BUG)}\n` }],
  } as Parameters<ReturnType<typeof createPiEvidenceRecorder>["recordToolResult"]>[0], { cwd: attempt.root, sessionManager: { getSessionId: () => child } });
}

/** The parent's stop of the armed attempt's slot, over the child's `result`; the State File after it, and what the parent was told. */
async function settle(attempt: ArmedClaudeImplementation, result: Readonly<Record<string, unknown>>): Promise<Readonly<{ graph: TaskGraph; told: string }>> {
  const item = value(reservationItemOf(
    { rosterId: agentIdOf("pi-implement-roster-0"), emissionLaunch: null, kind: "implementation" },
    slot({ agentType: IMPLEMENTER_TYPE, taskId: "T1", implementationAuthority: attempt.authority }),
  ));
  const parentSessions = parentSessionsHolding(attempt.sessionId, CALL, Object.freeze({
    sessionId: attempt.sessionId, needsTaskGraphLifecycle: true, graphActiveAtSpawn: true, orchestrationRunBinding: null, pointerBinding: null,
    items: Object.freeze([item]),
  }));
  parentSessions.runtimeFor(attempt.sessionId).issuedWriteGrants.set(CALL, Object.freeze([Object.freeze({ slot: 0, token: TOKEN })]));
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
  const response = await dispatchPiSubagentStop(
    {
      toolName: "subagent", toolCallId: CALL, input: {}, content: [], isError: false,
      details: { mode: "single", results: [{ agent: IMPLEMENTER_TYPE, task: "Task ID: T1", messages: [], ...result }] },
    } as unknown as ToolResultEvent,
    { sessionManager: { getSessionId: () => attempt.sessionId } },
    { parentSessions, emissionLaunchBridge: inertEmissionLaunchBridge, reviewWitnesses: createTrustedReviewWitnesses(), durableClaimReleases: piDurableClaimReleasePorts },
  );
  return { graph: protectedGraphFixture(JSON.parse(readFileSync(attempt.statePath, "utf8"))), told: `${stderr.join("")}${JSON.stringify(response ?? "")}` };
}

async function arm(label: string): Promise<ArmedClaudeImplementation> {
  const attempt = await armedClaudeImplementation({ label, verificationPolicy: REGRESSION_ONLY });
  armed.push(attempt);
  return attempt;
}

const SAID = { exitCode: 0, stopReason: "stop", messages: [{ role: "assistant", content: [{ type: "text", text: "Done. I reported a bug in src/ledger.ts." }] }] };

describe("a Pi child's Problem Report", () => {
  it("reaches the State File when the attempt is settled on its evidence, and the message names it", async () => {
    const attempt = await arm("pi-report");
    childRuns(attempt, REPORT);
    appendFileSync(join(attempt.root, ARMED_ARTIFACT), "export const next = 2;\n");
    const { graph, told } = await settle(attempt, SAID);
    expect(graph.problem_reports).toEqual([recordOf(BUG, attempt.authority)]);
    expect(graph.executing_tasks ?? []).toEqual([]);
    expect(told).toContain(`answer-report --report ${recordOf(BUG, attempt.authority).id}`);
  });

  it("reaches it when the child process failed, which consumes no attempt", async () => {
    const attempt = await arm("pi-report-failed");
    childRuns(attempt, REPORT);
    const { graph } = await settle(attempt, { exitCode: 1, stopReason: "error" });
    expect(graph.problem_reports).toEqual([recordOf(BUG, attempt.authority)]);
    expect(graph.tasks[0]?.implementation_attempt_history).toMatchObject([{ transition: "infrastructure-blocked", consumesSemanticAttempt: false }]);
  });

  it("is none when the command was chained, or when the child only said it", async () => {
    const attempt = await arm("pi-report-chained");
    childRuns(attempt, `cd ${attempt.root} && ${REPORT}`);
    expect((await settle(attempt, SAID)).graph).not.toHaveProperty("problem_reports");
  });
});
