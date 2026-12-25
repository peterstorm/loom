/**
 * Round-10 Fix 7 + gap 17, over exact Claude implementation attempts:
 * - machine-bound agents don't self-report completion: unmet terminal
 *   requirements (missingRequirements over the epoch fold) cap a
 *   trusted-pass at untrusted, labeled "machine-incomplete: <reqs>"
 * - a stop that carries no sidecar while attempts execute cannot name the
 *   attempt it settles: it preserves every reservation and touches no Task
 * - an observation the locked settlement cannot make (new-test collection)
 *   settles a non-consuming infrastructure receipt, releases the reservation
 *   and resets review
 * - three consecutive environment blocks (an unreadable transcript) escalate
 *   at the Environment Block Cap, name the remedy and refuse the next spawn
 *   until remediation (ADR-0130)
 * - an unsafe write path the agent named is its own fault: it consumes the
 *   semantic attempt; a write path the filesystem would not let the engine
 *   locate is the environment's: it consumes none (ADR-0130)
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { join } from "node:path";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { runUpdateTaskStatus } from "../../../src/handlers/subagent-stop/update-task-status";
import { capVerdictForMachineCompletion } from "../../../src/core/implementation-evidence";
import { SUBAGENT_DIR } from "../../../src/config";
import type { EvidenceRecord, Requirement } from "../../../src/machine";
import { reportSummary } from "../../machine/report-summary";
import { executingGraphFixture, graphFixture, taskFixture } from "../../fixtures/task-lifecycle";
import type { Task } from "../../../src/types";
import {
  ARMED_ARTIFACT,
  ARMED_EPOCH,
  REGRESSION_ONLY,
  armedClaudeImplementation,
  rearmClaudeImplementation,
  writesTranscript,
} from "../../fixtures/claude-implementation-attempt";
import { ENVIRONMENT_BLOCK_CAP } from "../../../src/core/environment-block-cap";
import { deriveImplementationRetryDisposition } from "../../../src/core/implementation-retry";
import { remediateOperation } from "../../../src/handlers/helpers/remediate-implementation-escalation";
import { AGENT_COMMAND_ORIGIN } from "../../../src/machine/types";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

const run = `uts-machine-${process.pid}-${Date.now()}`;
const sid = (name: string) => `${run}-${name}`;

let dirs: string[] = [];
let sessionFiles: string[] = [];
const disposals: (() => void)[] = [];

function tempDir(): string {
  const dir = canonicalTempDir("loom-uts-machine-");
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  for (const f of sessionFiles) rmSync(f, { recursive: true, force: true });
  sessionFiles = [];
  for (const dispose of disposals.splice(0)) dispose();
  delete process.env.LOOM_MACHINES_DIR;
  vi.restoreAllMocks();
});

function pointSessionAt(session: string, statePath: string): void {
  mkdirSync(SUBAGENT_DIR, { recursive: true, mode: 0o700 });
  const pointer = `${SUBAGENT_DIR}/${session}.task_graph`;
  writeFileSync(pointer, statePath);
  sessionFiles.push(pointer);
}

/** A machine whose terminal phase demands TWO trusted passes — one trusted
 *  pass then resolves trusted-pass while missingRequirements stays non-empty,
 *  exercising the cap. */
function writeStrictMachine(): void {
  const machines = tempDir();
  writeFileSync(join(machines, "code-implementer-agent.machine.json"), JSON.stringify({
    agent: "code-implementer-agent",
    enforcedTools: ["Edit", "Write", "MultiEdit"],
    phases: [
      { id: "work", allowedTools: ["Edit", "Write", "MultiEdit"], advance: { event: "TestRunPassed", min: 2 } },
      { id: "done", terminal: true, allowedTools: ["Edit", "Write", "MultiEdit"], requires: [{ event: "TestRunPassed", min: 2 }] },
    ],
  }));
  process.env.LOOM_MACHINES_DIR = machines;
}

const stopInput = (s: string) =>
  JSON.stringify({ session_id: s, agent_id: "a-1", agent_type: "code-implementer-agent" });

describe("capVerdictForMachineCompletion (pure)", () => {
  const missing: Requirement[] = [{ event: "TestRunPassed", min: 2 }];
  const trustedPass = { result: { verdict: "trusted-pass" as const }, evidence: "ledger: exit 0" };

  it("caps a trusted-pass at untrusted with a machine-incomplete label naming the requirements", () => {
    const capped = capVerdictForMachineCompletion(trustedPass, missing);
    expect(capped.result).toEqual({
      verdict: "untrusted",
      passed: true,
      label: "machine-incomplete: TestRunPassed ≥ 2", provenance: "unverified" as const,
    });
    expect(capped.evidence).toContain("machine-incomplete: TestRunPassed ≥ 2");
    expect(capped.evidence).toContain("ledger: exit 0");
  });

  it("no missing requirements → resolution untouched", () => {
    expect(capVerdictForMachineCompletion(trustedPass, [])).toBe(trustedPass);
  });

  it("a trusted-fail is ground truth of non-completion — never rewritten", () => {
    const fail = { result: { verdict: "trusted-fail" as const }, evidence: "ledger: exit 1" };
    expect(capVerdictForMachineCompletion(fail, missing)).toBe(fail);
  });

  it("untrusted resolutions are already at the floor — untouched", () => {
    const untrusted = {
      result: { verdict: "untrusted" as const, passed: true, label: "transcript-regex (fallback)", provenance: "unverified" as const },
      evidence: "vitest: Tests 5 passed",
    };
    expect(capVerdictForMachineCompletion(untrusted, missing)).toBe(untrusted);
  });
});

/** Arms T1 (beside any unregistered Wave 1 `siblings`), changes the declared
 *  artifact as its transcript says, and stops the Agent. */
async function stopArmedImplementation(
  label: string,
  events: readonly EvidenceRecord[],
  siblings: readonly Task[] = [],
) {
  const armed = await armedClaudeImplementation({ label, verificationPolicy: REGRESSION_ONLY, siblings });
  disposals.push(armed.dispose);
  writeFileSync(join(armed.root, ARMED_ARTIFACT), "export const value = 2;\n");
  writeFileSync(armed.transcript, writesTranscript("Changed the artifact.", [ARMED_ARTIFACT]));
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const result = await runUpdateTaskStatus(armed.stopInput, [], { kind: "snapshot", events }, armed.observation);
  const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  stderrSpy.mockRestore();
  return { armed, result, stderr, state: JSON.parse(readFileSync(armed.statePath, "utf-8")) };
}

describe("machine terminal requirements gate the persisted verdict (Fix 7)", () => {
  const epoch = ARMED_EPOCH;
  const pass = { kind: "TestRun" as const, origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 0, report: reportSummary(5, 0) };

  it("a trusted-pass with unmet requirements lands as untrusted machine-incomplete", async () => {
    writeStrictMachine();
    // One trusted pass — enough for resolveTestEvidence's trusted-pass, NOT
    // enough for the strict machine's TestRunPassed ≥ 2 terminal requirement.
    const { result, stderr, state } = await stopArmedImplementation("incomplete", [{ epoch, event: pass }]);

    expect(result.kind, JSON.stringify(result)).toBe("passthrough");
    expect(stderr).toContain("unmet terminal requirements");
    expect(state.tasks[0].status).toBe("pending");
    expect(state.tasks[0].proof.state).toBe("failed");
    expect(state.tasks[0].test_result).toEqual({
      verdict: "untrusted",
      passed: true,
      label: "machine-incomplete: TestRunPassed ≥ 2", provenance: "unverified" as const,
    });
    // The settlement released the attempt, and an incomplete Task never
    // completes its Wave's implementation.
    expect(state.tasks[0].active_implementation_attempt).toBeUndefined();
    expect(state.executing_tasks).toEqual([]);
    expect(state.wave_gates["1"].impl_complete).toBe(false);
  }, 30000);

  it("a ledger that could not be read says so, and judges no machine requirement unmet", async () => {
    writeStrictMachine();
    const armed = await armedClaudeImplementation({ label: "ledger-unread", verificationPolicy: REGRESSION_ONLY });
    disposals.push(armed.dispose);
    writeFileSync(join(armed.root, ARMED_ARTIFACT), "export const value = 2;\n");
    writeFileSync(armed.transcript, writesTranscript("Changed the artifact.", [ARMED_ARTIFACT]));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await runUpdateTaskStatus(armed.stopInput, [], { kind: "snapshot-failed" }, armed.observation);

    const stderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("ledger unavailable; verdict will be labeled snapshot-read-failed");
    expect(stderr).not.toContain("unmet terminal requirements");
    const persisted = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    expect(persisted.tasks[0].test_result.label).toContain("snapshot-read-failed");
    expect(persisted.tasks[0].status).toBe("pending");
  }, 30000);

  it.each(["", "../elsewhere"])("a session id that does not parse (%j) settles nothing", async (sessionId) => {
    writeStrictMachine();
    const armed = await armedClaudeImplementation({ label: "session-unparsed", verificationPolicy: REGRESSION_ONLY });
    disposals.push(armed.dispose);
    const before = readFileSync(armed.statePath);
    const stop = JSON.stringify({ ...JSON.parse(armed.stopInput), session_id: sessionId });

    expect(await runUpdateTaskStatus(stop, [], undefined, armed.observation)).toEqual({
      kind: "error",
      message: `update-task-status: session TaskGraph authority unavailable: invalid session id ${JSON.stringify(sessionId)} — task status and test evidence NOT updated`,
    });
    expect(readFileSync(armed.statePath).equals(before)).toBe(true);
  }, 30000);

  it("control: requirements met → the trusted-pass persists untouched", async () => {
    writeStrictMachine();
    const { result, state } = await stopArmedImplementation("complete", [{ epoch, event: pass }, { epoch, event: pass }]);

    expect(result.kind, JSON.stringify(result)).toBe("passthrough");
    expect(state.tasks[0].test_result).toEqual({ verdict: "trusted-pass" });
    expect(state.tasks[0].status).toBe("implemented");
    expect(state.executing_tasks).toEqual([]);
    expect(state.wave_gates["1"].impl_complete).toBe(true);
  }, 30000);

  it("a trusted-pass on T1 leaves impl_complete=false while a sibling is pending", async () => {
    writeStrictMachine();
    const sibling = taskFixture({ id: "T2", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [] });
    const { result, state } = await stopArmedImplementation(
      "sibling-pending",
      [{ epoch, event: pass }, { epoch, event: pass }],
      [sibling],
    );

    expect(result.kind, JSON.stringify(result)).toBe("passthrough");
    const byId = (id: string) => state.tasks.find((task: { id: string }) => task.id === id);
    expect(byId("T1").status).toBe("implemented");
    expect(byId("T2").status).toBe("pending");
    expect(state.executing_tasks).toEqual([]);
    expect(state.wave_gates["1"].impl_complete).toBe(false);
  }, 30000);
});

/**
 * ADR-0116, "Comparing supplied paths": a transcript may name the repository
 * through a symlinked alias. That write is the repository's own, so settlement
 * re-spells it onto the resolved root and credits it to the Task, never
 * refusing it as unsafe modified-file evidence.
 */
describe("settlement of a write evidenced through a symlinked alias of the repository", () => {
  it("credits the write to the Task instead of refusing it", async () => {
    writeStrictMachine();
    const armed = await armedClaudeImplementation({ label: "aliased-write", verificationPolicy: REGRESSION_ONLY });
    disposals.push(armed.dispose);
    const alias = join(tempDir(), "aliased-repository");
    symlinkSync(armed.root, alias, "dir");
    writeFileSync(join(armed.root, ARMED_ARTIFACT), "export const value = 2;\n");
    writeFileSync(armed.transcript, writesTranscript("Changed the artifact.", [join(alias, ARMED_ARTIFACT)]));
    const pass = { kind: "TestRun" as const, origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 0, report: reportSummary(5, 0) };
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const result = await runUpdateTaskStatus(
      armed.stopInput,
      [],
      { kind: "snapshot", events: [{ epoch: ARMED_EPOCH, event: pass }, { epoch: ARMED_EPOCH, event: pass }] },
      armed.observation,
    );

    expect(result.kind, JSON.stringify(result)).toBe("passthrough");
    const persisted = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    expect(persisted.tasks[0].failure_reason ?? "").not.toContain("unsafe modified-file evidence");
    expect(persisted.tasks[0].status).toBe("implemented");
    expect(persisted.tasks[0].files_modified).toEqual([ARMED_ARTIFACT]);
  }, 30000);
});

describe("locked implementation settlement failures", () => {
  it("settles the agent's unsafe write path as an agent fault that consumes semantic attempt 1 (ADR-0130)", async () => {
    const armed = await armedClaudeImplementation({ label: "unsafe-path", verificationPolicy: REGRESSION_ONLY });
    disposals.push(armed.dispose);
    writeFileSync(armed.transcript, writesTranscript("Retry finished.", ["../outside.ts"]));

    const result = await runUpdateTaskStatus(armed.stopInput, [], { kind: "snapshot", events: [] }, armed.observation);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("retry-required: agent-fault (unsafe-write-path: modified-file evidence for T1"),
    });
    if (result.kind === "error") {
      expect(result.message).toContain("the agent's own fault consumed semantic attempt 1 of T1");
    }
    const persisted = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    expect(persisted.tasks[0]).toMatchObject({ status: "pending", revalidation_required: true, retry_count: 1 });
    expect(persisted.tasks[0].failure_reason).toContain("agent-fault (unsafe-write-path: modified-file evidence for T1");
    expect(persisted.tasks[0].active_implementation_attempt).toBeUndefined();
    expect(persisted.tasks[0].implementation_attempt_history).toEqual([expect.objectContaining({
      transition: "retry-required",
      semanticAttempt: 1,
      consumesSemanticAttempt: true,
      failureKinds: [expect.stringMatching(/^agent-fault:unsafe-write-path: modified-file evidence for T1: .*\.\.\/outside\.ts/u)],
    })]);
    expect(persisted.executing_tasks).toEqual([]);
  }, 30000);

  it("settles a write path the filesystem would not let it locate as an environment block that consumes no attempt (ADR-0130)", async () => {
    if (process.getuid?.() === 0) return; // root searches any directory
    const armed = await armedClaudeImplementation({ label: "unprobeable-path", verificationPolicy: REGRESSION_ONLY });
    disposals.push(armed.dispose);
    const sealed = join(tempDir(), "sealed");
    mkdirSync(join(sealed, "inner"), { recursive: true });
    writeFileSync(armed.transcript, writesTranscript("Wrote a scratch file.", [join(sealed, "inner", "scratch.ts")]));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    chmodSync(sealed, 0o000);
    let result: Awaited<ReturnType<typeof runUpdateTaskStatus>>;
    try {
      result = await runUpdateTaskStatus(armed.stopInput, [], { kind: "snapshot", events: [] }, armed.observation);
    } finally {
      chmodSync(sealed, 0o700);
    }

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("environment block 1 of 3 on semantic attempt 1"),
    });
    const persisted = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    expect(persisted.tasks[0]).toMatchObject({ status: "pending", revalidation_required: true });
    expect(persisted.tasks[0].retry_count ?? 0).toBe(0);
    expect(persisted.tasks[0].active_implementation_attempt).toBeUndefined();
    expect(persisted.tasks[0].implementation_attempt_history).toEqual([expect.objectContaining({
      transition: "infrastructure-blocked",
      semanticAttempt: 1,
      consumesSemanticAttempt: false,
      failureKinds: expect.arrayContaining(["environment-fault:write-path-unprobeable"]),
    })]);
    expect(persisted.executing_tasks).toEqual([]);
  }, 30000);

  it("escalates at the Environment Block Cap naming the remedy, refuses the next spawn, and reopens on remediation (ADR-0130)", async () => {
    const armed = await armedClaudeImplementation({ label: "environment-cap", verificationPolicy: REGRESSION_ONLY });
    disposals.push(armed.dispose);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    // The transcript is never written, so every stop finds it unreadable: an environment fault.
    const messages: string[] = [];
    let observation = armed.observation;
    for (let block = 1; block <= ENVIRONMENT_BLOCK_CAP; block += 1) {
      if (block > 1) ({ observation } = await rearmClaudeImplementation(armed));
      const result = await runUpdateTaskStatus(armed.stopInput, [], { kind: "snapshot", events: [] }, observation);
      if (result.kind !== "error") throw new Error(`block ${block} did not refuse: ${JSON.stringify(result)}`);
      messages.push(result.message);
    }

    const persisted = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    const history = persisted.tasks[0].implementation_attempt_history;
    expect(history).toHaveLength(ENVIRONMENT_BLOCK_CAP);
    for (const receipt of history) {
      expect(receipt).toMatchObject({ transition: "infrastructure-blocked", semanticAttempt: 1, consumesSemanticAttempt: false });
      expect(receipt.failureKinds).toContain("environment-fault:transcript-unavailable");
    }
    const terminal = history[ENVIRONMENT_BLOCK_CAP - 1].receiptId;
    const command = `helper orchestration remediate --task 'T1' --receipt '${terminal}' --reason '<why a fresh attempt is now sanctioned>'`;
    expect(messages[0]).toContain(
      "environment block 1 of 3 on semantic attempt 1. T1 may be dispatched again; 2 more consecutive environment block(s) escalate it. " +
      "If the block persists, fix transcript-unavailable: the harness transcript could not be located or read",
    );
    expect(messages[1]).toContain("environment block 2 of 3 on semantic attempt 1. T1 may be dispatched again; 1 more");
    expect(messages[2]).toContain(
      `environment block 3 of 3 on semantic attempt 1: the Environment Block Cap is reached and the Task is escalated at terminal receipt ${terminal}. ` +
      "T1 is escalated: after fixing each environment fault (transcript-unavailable: the harness transcript could not be located or read",
    );
    expect(messages[2]).toContain(`remediate it: ${command}`);
    expect(persisted.executing_tasks).toEqual([]);
    expect(deriveImplementationRetryDisposition(persisted.tasks[0], undefined))
      .toMatchObject({ kind: "escalated", cause: "environment-blocks-exhausted", receiptId: terminal });

    // A fourth dispatch is refused with the cause, never re-dispatched.
    await expect(rearmClaudeImplementation(armed)).rejects.toThrow(/reached the Environment Block Cap/u);

    // Remediation closes the escalation; the next dispatch is a fresh attempt 1 whose count starts at zero.
    // The operator's helper names the State File as the CLI does; the armed fixture's dispose restores the env.
    process.env.LOOM_STATE_PATH = armed.statePath;
    const remediated = await remediateOperation(["--task", "T1", "--receipt", terminal, "--reason", "transcript store repaired"]);
    expect(remediated).toEqual({ kind: "allow" });
    const fresh = await rearmClaudeImplementation(armed);
    expect(fresh.authority.semanticAttempt).toBe(1);
    const reopened = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    expect(deriveImplementationRetryDisposition({ ...reopened.tasks[0], active_implementation_attempt: undefined }, undefined))
      .toMatchObject({ kind: "initial", semanticAttempt: 1 });
  }, 60000);

  it("settles an infrastructure receipt, releases execution and resets review when new-test collection fails", async () => {
    const armed = await armedClaudeImplementation({
      label: "new-test-unavailable",
      verificationPolicy: {
        regression: { kind: "waived", reason: "documentation-only" },
        newTests: { kind: "required" },
      },
      seed: (graph) => ({
        ...graph,
        tasks: graph.tasks.map((task) => ({ ...task, review_status: "passed" as const })),
      }),
    });
    disposals.push(armed.dispose);
    // A start revision Git cannot resolve: the new-test diff cannot be collected.
    const registered = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    chmodSync(armed.statePath, 0o644);
    writeFileSync(armed.statePath, JSON.stringify({
      ...registered,
      tasks: registered.tasks.map((task: Record<string, unknown>) => ({ ...task, start_sha: "not-a-git-revision" })),
    }));
    chmodSync(armed.statePath, 0o444);
    writeFileSync(join(armed.root, ARMED_ARTIFACT), "export const value = 2;\n");
    writeFileSync(armed.transcript, writesTranscript("Changed the artifact.", [ARMED_ARTIFACT]));

    const result = await runUpdateTaskStatus(armed.stopInput, [], { kind: "snapshot", events: [] }, armed.observation);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("T1 completion infrastructure unavailable"),
    });
    const persisted = JSON.parse(readFileSync(armed.statePath, "utf-8"));
    expect(persisted.tasks[0]).toMatchObject({ status: "pending", revalidation_required: true, review_status: "pending" });
    expect(persisted.tasks[0].failure_reason).toContain("new-test observation unavailable");
    expect(persisted.tasks[0].active_implementation_attempt).toBeUndefined();
    expect(persisted.tasks[0].implementation_attempt_history).toContainEqual(expect.objectContaining({
      transition: "infrastructure-blocked",
      consumesSemanticAttempt: false,
    }));
    expect(persisted.executing_tasks).toEqual([]);
  }, 30000);
});

describe("a stop without its sidecar while attempts execute (gap 17)", () => {
  it("errors, preserves every reservation and touches no Task", async () => {
    const s = sid("unbound");
    const dir = tempDir();
    const statePath = join(dir, "active_task_graph.json");
    const graph = executingGraphFixture(graphFixture([
      taskFixture({ id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [] }),
      taskFixture({ id: "T2", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [] }),
    ]), ["T1", "T2"]);
    writeFileSync(statePath, JSON.stringify(graph));
    pointSessionAt(s, statePath);
    const before = readFileSync(statePath);

    // No sidecar observation: the stop cannot name which attempt it settles.
    const result = await runUpdateTaskStatus(stopInput(s), [], { kind: "snapshot", events: [] });

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("execution authority was preserved"),
    });
    expect(readFileSync(statePath).equals(before)).toBe(true);
  }, 30000);
});
