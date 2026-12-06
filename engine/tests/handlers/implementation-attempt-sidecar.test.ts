import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { recordedTaskGraphPath } from "../fixtures/claude-implementation-attempt";
import { listDirectoryNamesNoFollow } from "../../src/utils/no-follow-fs";
import { afterEach, describe, expect, it } from "vitest";
import markActive from "../../src/handlers/subagent-start/mark-subagent-active";
import dispatch from "../../src/handlers/subagent-stop/dispatch";
import cleanupSubagentFlag from "../../src/handlers/subagent-stop/cleanup-subagent-flag";
import fc from "fast-check";
import {
  describeUnplaceableSidecar,
  implementationAttemptSidecarLeaf,
  observeTaskGraphImplementationSidecars,
  parseClaudeImplementationAttemptSidecar,
  parseImplementationAttemptSidecarLeaf,
  publishImplementationAttemptSidecar,
  publishSidecarBytes,
  resolveCanonicalTaskGraphPath,
  snapshotImplementationAttemptSidecar,
  type SubagentDirectoryListing,
  type TaskGraphImplementationSidecars,
  type UnplaceableSidecarCause,
} from "../../src/implementation-attempt-sidecar";
import {
  CanonicalTaskGraphPath,
  judgeRecordedTaskGraph,
  parseRecordedTaskGraphPath,
  sidecarTaskGraphScope,
  type RecordedTaskGraphFailure,
  type RecordedTaskGraphJudgement,
  type RecordedTaskGraphResolution,
  type SidecarTaskGraphScope,
} from "../../src/core/implementation-sidecar-scope";
import {
  createImplementationAttemptAuthority,
  parseIsoInstant,
  parseReservationId,
  type ImplementationAttemptAuthority,
} from "../../src/core/implementation-completion";
import { countActiveAgents, machineBindingPath } from "../../src/machine";
import { sessionIdOf } from "../fixtures/machine-identities";
import { taskFixture } from "../fixtures/task-lifecycle";
import type { Task, TaskGraph } from "../../src/types";
import { derivePendingTaskProof } from "../../src/core/proof-obligations";
import {
  authorizeImplementationSpawn,
  createImplementationAttemptContext,
} from "../../src/core/implementation-retry";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

const roots: string[] = [];
const previousDir = process.env.LOOM_SUBAGENT_DIR;
const previousState = process.env.LOOM_STATE_PATH;
const previousProject = process.env.CLAUDE_PROJECT_DIR;
const SESSION = "sidecar-session";
const SESSION_ID = sessionIdOf(SESSION);
const AGENT = "agent-sidecar";

function root(): string {
  const value = canonicalTempDir("loom-sidecar-");
  roots.push(value);
  process.env.LOOM_SUBAGENT_DIR = join(value, "subagents");
  process.env.CLAUDE_PROJECT_DIR = value;
  execFileSync("git", ["init", "--quiet"], { cwd: value });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: value });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: value });
  writeFileSync(join(value, ".gitkeep"), "fixture\n");
  writeFileSync(
    join(value, ".gitignore"),
    ["active_task_graph.json", "foreign-task-graph.json", "agent.jsonl", "subagents/", ".task_graph*", ""].join("\n"),
  );
  execFileSync("git", ["add", ".gitkeep", ".gitignore"], { cwd: value });
  execFileSync("git", ["commit", "--quiet", "-m", "fixture root"], { cwd: value });
  return value;
}

function authority(taskId = "T1", reservation = "sidecar-reservation"): ImplementationAttemptAuthority {
  const instant = parseIsoInstant("2026-08-24T00:00:00.000Z");
  const reservationId = parseReservationId(reservation);
  if (!instant.ok || !reservationId.ok) throw new Error("fixture identity failed");
  const created = createImplementationAttemptAuthority({
    taskId,
    wave: 1,
    semanticAttempt: 1,
    reservationId: reservationId.value,
    headSha: execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: process.env.CLAUDE_PROJECT_DIR,
      encoding: "utf8",
    }).trim(),
    reservedAt: instant.value,
    taskScopeBaseline: [],
    dirtySetBaseline: [],
  });
  if (!created.ok) throw new Error(created.error.errors.join("; "));
  return created.value;
}

function modernGraph(
  path: string,
  attempt = authority(),
  taskOverrides: Partial<Task> = {},
): TaskGraph {
  // Protocol-2 lineage fields are part of every modern registration; the
  // settlement path appends receipts and the updated graph must parse.
  const admission = authorizeImplementationSpawn({ id: "T1" }, "Task ID: T1", undefined);
  if (!admission.ok) throw new Error(admission.error);
  const task = taskFixture({
    id: "T1",
    description: "implementation",
    agent: "code-implementer-agent",
    wave: 1,
    status: "pending",
    depends_on: [],
    file_list: [],
    active_implementation_attempt: attempt,
    active_implementation_context: createImplementationAttemptContext({
      authority: attempt,
      prompt: "Task ID: T1",
      admission,
    }),
    implementation_retry_protocol: 2,
    implementation_retry_history_start: 0,
    artifact_baseline: [],
    attempt_artifact_baseline: [],
    attempt_repository_baseline: [],
    reserved_at: attempt.reservedAt,
    ...taskOverrides,
  });
  const graph: TaskGraph = {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 1,
    executing_tasks: ["T1"],
    tasks: [task],
    wave_gates: {},
  };
  writeFileSync(path, JSON.stringify(graph, null, 2));
  return graph;
}

function transcript(path: string, lines: readonly unknown[]): void {
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

const user = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const assistant = (text: string) => ({ type: "assistant", message: { role: "assistant", content: text } });

function startInput(
  transcriptPath: string | null,
  options: Readonly<{ includeAgentType?: boolean }> = {},
): string {
  return JSON.stringify({
    session_id: SESSION,
    agent_id: AGENT,
    ...(options.includeAgentType === false ? {} : { agent_type: "code-implementer-agent" }),
    ...(transcriptPath === null ? {} : { agent_transcript_path: transcriptPath }),
  });
}

function modernClaudeAttemptFixture(
  reservation: string,
  options: Readonly<{
    taskOverrides?: Partial<Task>;
    transcriptLines?: readonly unknown[] | null;
  }> = {},
): Readonly<{
  attempt: ImplementationAttemptAuthority;
  transcriptPath: string;
  read: () => TaskGraph;
}> {
  const dir = root();
  const statePath = join(dir, "active_task_graph.json");
  const attempt = authority("T1", reservation);
  modernGraph(statePath, attempt, options.taskOverrides);
  process.env.LOOM_STATE_PATH = statePath;
  mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
  writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
  const transcriptPath = join(dir, "agent.jsonl");
  if (options.transcriptLines !== null) {
    transcript(transcriptPath, options.transcriptLines ?? [user("Task ID: T1"), assistant("implementation finished")]);
  }
  publishImplementationAttemptSidecar({
    sessionId: SESSION,
    agentId: AGENT,
    taskGraphPath: statePath,
    authority: attempt,
  });
  return Object.freeze({
    attempt,
    transcriptPath,
    read: () => JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph,
  });
}

async function settleInvalidModernRecord(
  invalidRecord: string,
  reservation: string,
): Promise<Readonly<{ result: Awaited<ReturnType<typeof dispatch>>; stored: TaskGraph }>> {
  const dir = root();
  const statePath = join(dir, "active_task_graph.json");
  const attempt = authority("T1", reservation);
  modernGraph(statePath, attempt, {
    new_tests_required: false,
    proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
  });
  process.env.LOOM_STATE_PATH = statePath;
  mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
  writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
  const transcriptPath = join(dir, "agent.jsonl");
  writeFileSync(transcriptPath, `${JSON.stringify(user("Task ID: T1"))}\n${invalidRecord}\n`);
  publishImplementationAttemptSidecar({
    sessionId: SESSION,
    agentId: AGENT,
    taskGraphPath: statePath,
    authority: attempt,
  });
  const result = await dispatch(JSON.stringify({
    session_id: SESSION,
    agent_id: AGENT,
    agent_type: "code-implementer-agent",
    agent_transcript_path: transcriptPath,
  }), []);
  return {
    result,
    stored: JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph,
  };
}

afterEach(() => {
  if (previousDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = previousDir;
  if (previousState === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousState;
  if (previousProject === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = previousProject;
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

describe("Claude implementation authority sidecar", () => {
  it("binds from only the trusted first user prompt and publishes exact authority before start", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const attempt = authority();
    modernGraph(statePath, attempt);
    process.env.LOOM_STATE_PATH = statePath;
    const transcriptPath = join(dir, "agent.jsonl");
    transcript(transcriptPath, [user("Task ID: T1"), assistant("Task ID: T999")]);

    const result = await markActive(startInput(transcriptPath), []);
    expect(result.kind).toBe("passthrough");
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toEqual({
      kind: "authority-observed",
      sidecar: expect.objectContaining({
        sessionId: SESSION,
        agentId: AGENT,
        canonicalTaskGraphPath: statePath,
        authority: attempt,
      }),
    });
    expect(countActiveAgents(SESSION_ID)).toBe(1);
    expect(readFileSync(machineBindingPath(SESSION_ID), "utf8")).toContain(AGENT);
  });

  it("blocks an implementation start when the bound Task has no current attempt", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const unreserved = taskFixture({
      id: "T1", description: "unreserved", agent: "code-implementer-agent",
      wave: 1, status: "pending", depends_on: [], file_list: [],
    });
    writeFileSync(statePath, JSON.stringify({
      current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), phase_artifacts: {}, skipped_phases: [],
      spec_file: null, plan_file: null, current_wave: 1,
      executing_tasks: [], tasks: [unreserved], wave_gates: {},
    }, null, 2));
    process.env.LOOM_STATE_PATH = statePath;
    const transcriptPath = join(dir, "agent.jsonl");
    transcript(transcriptPath, [user("Task ID: T1")]);

    const result = await markActive(startInput(transcriptPath), []);
    expect(result).toMatchObject({
      kind: "block",
      message: expect.stringContaining("no current modern implementation attempt"),
    });
    expect(countActiveAgents(SESSION_ID)).toBe(0);
  });

  it.each([
    {
      name: "missing Task in the trusted first prompt",
      lines: [user("Implement the requested change"), assistant("Task ID: T1")],
      message: "trusted first user prompt contains no Task id",
    },
    {
      name: "malformed bytes before the trusted prompt",
      lines: null,
      message: "malformed transcript JSON before the first user prompt",
    },
  ])("blocks $name and rolls back roster, machine binding, and sidecar", async ({ lines, message }) => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    modernGraph(statePath);
    process.env.LOOM_STATE_PATH = statePath;
    const transcriptPath = join(dir, "agent.jsonl");
    if (lines === null) writeFileSync(transcriptPath, "not-json\n" + JSON.stringify(user("Task ID: T1")));
    else transcript(transcriptPath, lines);

    const result = await markActive(startInput(transcriptPath), []);
    expect(result).toMatchObject({ kind: "block", message: expect.stringContaining(message) });
    expect(countActiveAgents(SESSION_ID)).toBe(0);
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "missing-sidecar" },
    });
  });

  it("snapshots authority before cleanup removes the sidecar and dispatches settlement", async () => {
    const fixture = modernClaudeAttemptFixture("sidecar-reservation");

    const result = await dispatch(startInput(fixture.transcriptPath), []);
    if (result.kind === "error" || result.kind === "block") throw new Error(result.message);
    expect(result.kind).toBe("passthrough");
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "missing-sidecar" },
    });
    const stored = fixture.read();
    expect(stored.executing_tasks).toEqual([]);
    expect(stored.tasks[0]?.active_implementation_attempt).toBeUndefined();
  });

  it("routes an exact modern sidecar even when Claude omits agent_type metadata", async () => {
    const fixture = modernClaudeAttemptFixture("claude-sidecar-route", {
      taskOverrides: {
        new_tests_required: false,
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
      },
    });

    const result = await dispatch(startInput(fixture.transcriptPath, { includeAgentType: false }), []);

    expect(result.kind).toBe("passthrough");
    const stored = fixture.read();
    expect(stored.tasks[0]).toMatchObject({
      status: "implemented",
      implementation_attempt_history: [{ authorityDigest: fixture.attempt.authorityDigest }],
    });
  });

  it("implements an exact modern Claude attempt only through an Oracle receipt", async () => {
    const fixture = modernClaudeAttemptFixture("claude-positive-oracle", {
      taskOverrides: {
        new_tests_required: false,
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
      },
    });

    const result = await dispatch(startInput(fixture.transcriptPath), []);
    expect(result.kind).toBe("passthrough");
    const stored = fixture.read();
    expect(stored.executing_tasks).toEqual([]);
    expect(stored.tasks[0]).toMatchObject({
      status: "implemented",
      proof: { state: "satisfied" },
      implementation_attempt_history: [{
        authorityDigest: fixture.attempt.authorityDigest,
        transition: "implemented",
        consumesSemanticAttempt: false,
      }],
    });
    expect(stored.tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(stored.wave_gates["1"]?.impl_complete).toBe(true);
  });

  it("excludes the session-selected custom State File through the production Claude settlement adapter", async () => {
    const dir = root();
    const statePath = join(dir, "custom-state.json");
    writeFileSync(statePath, JSON.stringify({
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: {},
      skipped_phases: [],
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      executing_tasks: [],
      tasks: [],
      wave_gates: {},
    }, null, 2));
    execFileSync("git", ["add", "custom-state.json"], { cwd: dir });
    execFileSync("git", ["commit", "--quiet", "-m", "custom state baseline"], { cwd: dir });

    const attempt = authority("T1", "claude-custom-state-authority");
    const verificationPolicy = {
      regression: { kind: "waived" as const, reason: "documentation-only" as const },
      newTests: { kind: "waived" as const, reason: "existing-tests-sufficient" as const },
    };
    modernGraph(statePath, attempt, {
      verification_policy: {
        regression: verificationPolicy.regression,
        new_tests: verificationPolicy.newTests,
      },
      new_tests_required: undefined,
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", verificationPolicy, declaredArtifacts: [] }),
    });
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
    const ambientStatePath = join(process.env.LOOM_SUBAGENT_DIR!, "ambient-state.json");
    writeFileSync(ambientStatePath, "ignored ambient state\n");
    process.env.LOOM_STATE_PATH = ambientStatePath;
    const transcriptPath = join(dir, "agent.jsonl");
    transcript(transcriptPath, [user("Task ID: T1"), assistant("implementation finished")]);
    publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: attempt,
    });

    const result = await dispatch(startInput(transcriptPath), []);

    expect(result.kind).toBe("passthrough");
    const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(stored.tasks[0]).toMatchObject({
      status: "implemented",
      implementation_attempt_history: [{ transition: "implemented" }],
    });
    expect(stored.tasks[0]).not.toHaveProperty("unresolved_repository_paths");
  });

  it("accepts and settles the real nested tool_reference and image transcript fixture", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const attempt = authority("T1", "claude-nested-tool-reference");
    modernGraph(statePath, attempt, {
      new_tests_required: false,
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
    });
    process.env.LOOM_STATE_PATH = statePath;
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
    const transcriptPath = join(dir, "agent.jsonl");
    writeFileSync(
      transcriptPath,
      readFileSync(new URL("../fixtures/claude-modern-transcript.jsonl", import.meta.url)),
    );
    publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: attempt,
    });

    const result = await dispatch(JSON.stringify({
      session_id: SESSION,
      agent_id: AGENT,
      agent_type: "code-implementer-agent",
      agent_transcript_path: transcriptPath,
    }), []);

    expect(result.kind).toBe("passthrough");
    const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(stored.tasks[0]).toMatchObject({
      status: "implemented",
      implementation_attempt_history: [{
        authorityDigest: attempt.authorityDigest,
        transition: "implemented",
      }],
    });
  });

  it("settles a modern stop with no resolvable transcript as exact infrastructure and releases only that authority", async () => {
    const fixture = modernClaudeAttemptFixture("claude-missing-transcript", {
      taskOverrides: {
        new_tests_required: false,
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
      },
      transcriptLines: null,
    });

    const result = await dispatch(startInput(null), []);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("no resolvable transcript path"),
    });
    expect(result).toMatchObject({
      message: expect.stringContaining("environment block 1 of 3 on semantic attempt 1. T1 may be dispatched again"),
    });
    const stored = fixture.read();
    expect(stored.executing_tasks).toEqual([]);
    expect(stored.tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      implementation_attempt_history: [{
        authorityDigest: fixture.attempt.authorityDigest,
        transition: "infrastructure-blocked",
        consumesSemanticAttempt: false,
      }],
    });
    expect(stored.tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(stored.tasks[0]).not.toHaveProperty("test_result");
    expect(stored.wave_gates["1"]?.impl_complete).toBe(false);
  });

  it("settles a valid partial transcript with a malformed tail as non-consuming infrastructure, never implemented", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const attempt = authority("T1", "claude-malformed-tail");
    modernGraph(statePath, attempt, {
      new_tests_required: false,
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
    });
    process.env.LOOM_STATE_PATH = statePath;
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
    const transcriptPath = join(dir, "agent.jsonl");
    writeFileSync(transcriptPath, [
      JSON.stringify(user("Task ID: T1")),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Implementation complete; focused tests pass." },
            { type: "tool_use", name: "Bash", input: { command: "npx vitest run focused.test.ts" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", content: "1 passed (1)" }] },
      }),
      '{"type":"assistant","message":',
    ].join("\n"));
    publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: attempt,
    });

    const result = await dispatch(JSON.stringify({
      session_id: SESSION,
      agent_id: AGENT,
      agent_type: "code-implementer-agent",
      agent_transcript_path: transcriptPath,
    }), []);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("environment block 1 of 3 on semantic attempt 1. T1 may be dispatched again"),
    });
    const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(stored.executing_tasks).toEqual([]);
    expect(stored.tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      implementation_attempt_history: [{
        authorityDigest: attempt.authorityDigest,
        transition: "infrastructure-blocked",
        consumesSemanticAttempt: false,
      }],
    });
    expect(stored.tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(stored.tasks[0]).not.toHaveProperty("test_result");
    expect(stored.wave_gates["1"]?.impl_complete).toBe(false);
  });

  it.each([
    ["empty object", "{}"],
    ["null", "null"],
    ["scalar", "42"],
    ["array", "[]"],
    ["unknown content block", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"future_block","text":"done"}]}}'],
    ["misspelled content block", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_uses","id":"tool-1","name":"Bash","input":{}}]}}'],
    ["invalid tail", '{"type":"assistant","message":'],
  ])("settles a syntactically invalid or schema-invalid modern %s as non-consuming infrastructure", async (name, invalidRecord) => {
    const { result, stored } = await settleInvalidModernRecord(
      invalidRecord,
      `claude-invalid-${name.replace(/[^a-z]+/g, "-")}`,
    );
    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("environment block 1 of 3 on semantic attempt 1. T1 may be dispatched again"),
    });
    expect(stored.tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      implementation_attempt_history: [{
        transition: "infrastructure-blocked",
        consumesSemanticAttempt: false,
      }],
    });
    expect(stored.tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(stored.tasks[0]).not.toHaveProperty("test_result");
    expect(stored.wave_gates["1"]?.impl_complete).toBe(false);
  });

  it("rejects a foreign canonical TaskGraph sidecar and preserves the current attempt", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const foreignPath = join(dir, "foreign-task-graph.json");
    const attempt = authority("T1", "claude-foreign-graph");
    modernGraph(statePath, attempt);
    modernGraph(foreignPath, attempt);
    process.env.LOOM_STATE_PATH = statePath;
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
    const transcriptPath = join(dir, "agent.jsonl");
    transcript(transcriptPath, [user("Task ID: T1"), assistant("finished")]);
    publishImplementationAttemptSidecar({
      sessionId: SESSION, agentId: AGENT, taskGraphPath: foreignPath, authority: attempt,
    });

    const result = await dispatch(JSON.stringify({
      session_id: SESSION,
      agent_id: AGENT,
      agent_transcript_path: transcriptPath,
    }), []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("different canonical TaskGraph") });
    const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(stored.executing_tasks).toEqual(["T1"]);
    expect(stored.tasks[0]?.active_implementation_attempt).toEqual(attempt);
    expect(stored.tasks[0]?.implementation_attempt_history ?? []).toEqual([]);
  });

  it("treats duplicate Claude delivery as idempotent and retains one receipt", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const attempt = authority("T1", "claude-duplicate-delivery");
    modernGraph(statePath, attempt, {
      new_tests_required: false,
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [] }),
    });
    process.env.LOOM_STATE_PATH = statePath;
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
    const transcriptPath = join(dir, "agent.jsonl");
    transcript(transcriptPath, [user("Task ID: T1"), assistant("finished")]);
    const stop = JSON.stringify({ session_id: SESSION, agent_id: AGENT, agent_transcript_path: transcriptPath });

    publishImplementationAttemptSidecar({ sessionId: SESSION, agentId: AGENT, taskGraphPath: statePath, authority: attempt });
    expect((await dispatch(stop, [])).kind).toBe("passthrough");
    publishImplementationAttemptSidecar({ sessionId: SESSION, agentId: AGENT, taskGraphPath: statePath, authority: attempt });
    expect((await dispatch(stop, [])).kind).toBe("passthrough");

    const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(stored.tasks[0]?.implementation_attempt_history).toHaveLength(1);
    expect(stored.tasks[0]?.implementation_attempt_history?.[0]?.authorityDigest).toBe(attempt.authorityDigest);
  });

  it.each(["missing", "malformed"] as const)(
    "a %s stop sidecar cannot positively settle or release a modern attempt",
    async (scenario) => {
      const dir = root();
      const statePath = join(dir, "active_task_graph.json");
      const attempt = authority();
      modernGraph(statePath, attempt);
      process.env.LOOM_STATE_PATH = statePath;
      mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
      writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, `${SESSION}.task_graph`), statePath);
      const transcriptPath = join(dir, "agent.jsonl");
      transcript(transcriptPath, [user("Task ID: T1"), assistant("finished")]);
      if (scenario === "malformed") {
        writeFileSync(
          join(process.env.LOOM_SUBAGENT_DIR!, implementationAttemptSidecarLeaf(SESSION, AGENT)!),
          "{broken",
        );
      }

      const result = await dispatch(JSON.stringify({
        session_id: SESSION,
        agent_id: AGENT,
        agent_type: "code-implementer-agent",
        agent_transcript_path: transcriptPath,
      }), []);
      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining(`${scenario}-sidecar`) });
      const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
      expect(stored.executing_tasks).toEqual(["T1"]);
      expect(stored.tasks[0]?.active_implementation_attempt).toEqual(attempt);
    },
  );

  it("retains primary publication and temporary cleanup failures through the plain operation seam", () => {
    const primary = new Error("link publication failed");
    const cleanup = new Error("temporary cleanup failed");
    let thrown: unknown;
    try {
      publishSidecarBytes("attempt.json", Buffer.from("authority"), {
        writeStaged: () => undefined,
        publishNoReplace: () => { throw primary; },
        readLive: () => Buffer.from("unused"),
        removeStaged: () => { throw cleanup; },
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect(thrown).toMatchObject({
      message: expect.stringContaining("publication and temporary-file cleanup both failed"),
      errors: [primary, cleanup],
    });
  });

  it("retains successful live publication when only staged cleanup fails", () => {
    const result = publishSidecarBytes("attempt.json", Buffer.from("authority"), {
      writeStaged: () => undefined,
      publishNoReplace: () => undefined,
      readLive: () => Buffer.from("unused"),
      removeStaged: () => { throw new Error("temporary cleanup failed"); },
    });

    expect(result).toEqual({
      disposition: "published",
      cleanupFailure: { message: "temporary cleanup failed", code: undefined },
    });
  });

  it("publishes idempotently for identical bytes and never overwrites a different live authority", () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    modernGraph(statePath);
    const first = authority("T1", "sidecar-first");
    const second = authority("T1", "sidecar-second");
    publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: first,
    });
    expect(() => publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: first,
    })).not.toThrow();
    expect(() => publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: second,
    })).toThrow(/already binds different bytes/);
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-observed",
      sidecar: { authority: first },
    });
  });

  it("rolls back the identified exact registration when a different live sidecar wins publication", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const current = authority("T1", "sidecar-current-registration");
    const winner = authority("T1", "sidecar-race-winner");
    modernGraph(statePath, current);
    process.env.LOOM_STATE_PATH = statePath;
    const transcriptPath = join(dir, "agent.jsonl");
    transcript(transcriptPath, [user("Task ID: T1")]);
    publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: winner,
    });

    const result = await markActive(startInput(transcriptPath), []);
    expect(result).toMatchObject({ kind: "block", message: expect.stringContaining("different bytes") });
    const stored = JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;
    expect(stored.executing_tasks).toEqual([]);
    expect(stored.tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(stored.tasks[0]?.implementation_attempt_history).toContainEqual(expect.objectContaining({
      authorityDigest: current.authorityDigest,
      transition: "infrastructure-blocked",
    }));
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-observed",
      sidecar: { authority: winner },
    });
  });

  it("keeps missing and malformed sidecars explicit", () => {
    const dir = root();
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "missing-sidecar" },
    });
    const leaf = implementationAttemptSidecarLeaf(SESSION, AGENT)!;
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, leaf), "{broken");
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "malformed-sidecar" },
    });
    expect(dir).toBeTruthy();
  });

  it("returns invalid-sidecar-identity for a garbage stop identity instead of throwing", () => {
    const dir = root();
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    expect(snapshotImplementationAttemptSidecar("../../escape", "bad agent")).toMatchObject({
      kind: "authority-unavailable",
      failure: {
        kind: "invalid-sidecar-identity",
        message: expect.stringContaining("cannot name an implementation sidecar"),
      },
    });
    expect(dir).toBeTruthy();
  });

  it("reports a sidecar whose contents bind a foreign identity as malformed against its filename key", () => {
    const dir = root();
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    const leaf = implementationAttemptSidecarLeaf(SESSION, AGENT)!;
    const foreignSession = "sidecar-foreign";
    const foreign = {
      schemaVersion: 1,
      kind: "claude-implementation-attempt-sidecar",
      sessionId: foreignSession,
      agentId: AGENT,
      canonicalTaskGraphPath: join(dir, "active_task_graph.json"),
      authority: authority("T1", "sidecar-foreign-identity"),
    };
    writeFileSync(join(process.env.LOOM_SUBAGENT_DIR!, leaf), `${JSON.stringify(foreign)}\n`);
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: {
        kind: "malformed-sidecar",
        message: expect.stringContaining("does not match its filename key"),
      },
    });
    expect(dir).toBeTruthy();
  });

  it("reports a sidecar whose stored TaskGraph path fails realpath as unreadable at snapshot", () => {
    const dir = root();
    const statePath = join(dir, "vanishing-graph.json");
    modernGraph(statePath);
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: authority("T1", "sidecar-vanishing-path"),
    });
    rmSync(statePath);
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: {
        kind: "unreadable-sidecar",
        message: expect.stringContaining("TaskGraph path is unavailable"),
      },
    });
  });

  it.each([
    {
      name: "extra key",
      mutate: (record: Record<string, unknown>) => ({ ...record, extra: true }),
      error: "must contain exactly schemaVersion/kind/sessionId/agentId/canonicalTaskGraphPath/authority",
    },
    {
      name: "wrong kind",
      mutate: (record: Record<string, unknown>) => ({ ...record, kind: "other-sidecar" }),
      error: "implementation sidecar tag is invalid",
    },
    {
      name: "wrong schemaVersion",
      mutate: (record: Record<string, unknown>) => ({ ...record, schemaVersion: 2 }),
      error: "implementation sidecar tag is invalid",
    },
    {
      name: "non-canonical TaskGraph path",
      mutate: (record: Record<string, unknown>) => ({ ...record, canonicalTaskGraphPath: "relative/graph.json" }),
      error: "implementation sidecar TaskGraph path is not canonical absolute syntax",
    },
    {
      name: "path-unsafe sessionId",
      mutate: (record: Record<string, unknown>) => ({ ...record, sessionId: "../escape" }),
      error: "implementation sidecar sessionId/agentId is invalid",
    },
    {
      name: "bad authority",
      mutate: (record: Record<string, unknown>) => ({ ...record, authority: { nonsense: true } }),
      error: "implementationAuthority.schemaVersion is required",
    },
  ])("parseClaudeImplementationAttemptSidecar rejects $name", ({ mutate, error }) => {
    const attempt = authority("T1", "parse-adversarial");
    const record = mutate({
      schemaVersion: 1,
      kind: "claude-implementation-attempt-sidecar",
      sessionId: SESSION,
      agentId: AGENT,
      canonicalTaskGraphPath: "/tmp/loom-parse-adversarial/active_task_graph.json",
      authority: attempt,
    });
    expect(parseClaudeImplementationAttemptSidecar(record)).toMatchObject({
      ok: false,
      error: expect.stringContaining(error),
    });
  });

  it.each(["null", "42", "[]"] as const)(
    "parseClaudeImplementationAttemptSidecar rejects %s input as a non-object",
    (scalar) => {
      const raw: unknown = scalar === "null" ? null : scalar === "42" ? 42 : [];
      expect(parseClaudeImplementationAttemptSidecar(raw)).toMatchObject({
        ok: false,
        error: expect.stringContaining("implementation sidecar must be a plain object"),
      });
    },
  );

  it("refuses sidecar leaf symlinks without touching their targets and resolves a symlinked base", () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    modernGraph(statePath);
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    const target = join(dir, "target.json");
    writeFileSync(target, "sentinel");
    const leaf = implementationAttemptSidecarLeaf(SESSION, AGENT)!;
    symlinkSync(target, join(process.env.LOOM_SUBAGENT_DIR!, leaf));
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "unreadable-sidecar" },
    });
    expect(readFileSync(target, "utf8")).toBe("sentinel");

    rmSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true, force: true });
    const real = join(dir, "real-subagents");
    mkdirSync(real);
    // A symlinked BASE is the one legitimate symlink — macOS resolves /tmp and
    // /var through system links, so `ensureResolvedBaseDirectory` resolves the
    // base once and the publish lands inside the REAL directory. Symlinks
    // BELOW the base — the leaf case asserted above — stay refused.
    symlinkSync(real, process.env.LOOM_SUBAGENT_DIR!);
    const { sidecar } = publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: authority(),
    });
    expect(readFileSync(join(real, leaf), "utf8")).toContain(SESSION);
    expect(sidecar.sessionId).toBe(SESSION);
    expect(readFileSync(target, "utf8")).toBe("sentinel");
  });

  it("reports a non-directory sidecar root as an explicit filesystem failure", () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    modernGraph(statePath);
    writeFileSync(process.env.LOOM_SUBAGENT_DIR!, "not a directory");
    expect(() => publishImplementationAttemptSidecar({
      sessionId: SESSION,
      agentId: AGENT,
      taskGraphPath: statePath,
      authority: authority(),
    })).toThrow();
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "unreadable-sidecar" },
    });
  });

  it("cleanup removes exactly the keyed sidecar", async () => {
    const dir = root();
    const statePath = join(dir, "active_task_graph.json");
    const attempt = authority();
    modernGraph(statePath, attempt);
    publishImplementationAttemptSidecar({ sessionId: SESSION, agentId: AGENT, taskGraphPath: statePath, authority: attempt });
    const result = await cleanupSubagentFlag(JSON.stringify({ session_id: SESSION, agent_id: AGENT, agent_type: "code-implementer-agent" }), []);
    expect(result.kind).toBe("passthrough");
    expect(snapshotImplementationAttemptSidecar(SESSION, AGENT)).toMatchObject({
      kind: "authority-unavailable",
      failure: { kind: "missing-sidecar" },
    });
  });
});

const SCOPE_PATH = "/work/project/.claude/state/active_task_graph.json";
const OTHER_PATH = "/work/elsewhere/.claude/state/active_task_graph.json";
const LINK_PATH = "/work/link/active_task_graph.json";
const pathSpelling = fc.constantFrom(SCOPE_PATH, OTHER_PATH, LINK_PATH, "/x/y.json");
const resolutionOf = fc.oneof(
  pathSpelling.map((path): RecordedTaskGraphResolution => ({ kind: "resolved", canonicalPath: CanonicalTaskGraphPath(path) })),
  fc.constant<RecordedTaskGraphResolution>({ kind: "absent" }),
  fc.string().map((reason): RecordedTaskGraphResolution => ({ kind: "unresolvable", reason })),
);

describe("judgeRecordedTaskGraph: a recorded TaskGraph path against where it resolves now", () => {
  const recorded = recordedTaskGraphPath(SCOPE_PATH);

  it.each<[string, RecordedTaskGraphResolution, RecordedTaskGraphJudgement]>([
    ["resolves to itself", { kind: "resolved", canonicalPath: CanonicalTaskGraphPath(SCOPE_PATH) },
      { kind: "canonical", path: CanonicalTaskGraphPath(SCOPE_PATH) }],
    ["resolves to another path", { kind: "resolved", canonicalPath: CanonicalTaskGraphPath(OTHER_PATH) },
      { kind: "non-canonical", recorded, resolvesTo: CanonicalTaskGraphPath(OTHER_PATH) }],
    ["names nothing now", { kind: "absent" }, { kind: "unavailable", recorded, resolution: { kind: "absent" } }],
    ["cannot be resolved", { kind: "unresolvable", reason: "ELOOP" },
      { kind: "unavailable", recorded, resolution: { kind: "unresolvable", reason: "ELOOP" } }],
  ])("a recorded path that %s", (_case, resolution, expected) => {
    expect(judgeRecordedTaskGraph(recorded, resolution)).toEqual(expected);
  });

  it("never loses the recorded path: a canonical judgement is it, and every failure names it", () => {
    fc.assert(fc.property(pathSpelling, resolutionOf, (spelling, resolution) => {
      const judged = judgeRecordedTaskGraph(recordedTaskGraphPath(spelling), resolution);
      return (judged.kind === "canonical" ? judged.path : judged.recorded) === spelling;
    }));
  });

  it("parses a recorded path only in absolute, normalised syntax", () => {
    expect(parseRecordedTaskGraphPath(SCOPE_PATH)).toBe(SCOPE_PATH);
    for (const raw of ["relative/graph.json", "/work/./graph.json", "/work/a/../graph.json", "/work/graph.json/", 7, null]) {
      expect(parseRecordedTaskGraphPath(raw)).toBeNull();
    }
  });
});

describe("sidecarTaskGraphScope: placing a judged sidecar against the TaskGraph in scope", () => {
  const SCOPE = CanonicalTaskGraphPath(SCOPE_PATH);
  const place = (recorded: string, resolution: RecordedTaskGraphResolution, scope = SCOPE) =>
    sidecarTaskGraphScope(judgeRecordedTaskGraph(recordedTaskGraphPath(recorded), resolution), scope);
  const resolvesTo = (path: string): RecordedTaskGraphResolution => ({ kind: "resolved", canonicalPath: CanonicalTaskGraphPath(path) });

  it.each<[string, string, RecordedTaskGraphResolution, SidecarTaskGraphScope["kind"]]>([
    ["names this TaskGraph, which resolves to itself", SCOPE_PATH, resolvesTo(SCOPE_PATH), "this-task-graph"],
    ["names another TaskGraph that resolves to itself", OTHER_PATH, resolvesTo(OTHER_PATH), "other-task-graph"],
    ["names another TaskGraph through a link that resolves elsewhere", LINK_PATH, resolvesTo(OTHER_PATH), "other-task-graph"],
    ["names another TaskGraph that no longer exists", OTHER_PATH, { kind: "absent" }, "other-task-graph"],
  ])("%s", (_case, recorded, resolution, expected) => {
    expect(place(recorded, resolution)).toEqual({ kind: expected });
  });

  it.each<[string, string, RecordedTaskGraphResolution, RecordedTaskGraphFailure["kind"]]>([
    ["a non-canonical spelling of this TaskGraph", LINK_PATH, resolvesTo(SCOPE_PATH), "non-canonical"],
    ["this TaskGraph's path, now resolving elsewhere", SCOPE_PATH, resolvesTo(OTHER_PATH), "non-canonical"],
    ["this TaskGraph's path, now absent", SCOPE_PATH, { kind: "absent" }, "unavailable"],
    ["another path that cannot be resolved", OTHER_PATH, { kind: "unresolvable", reason: "ELOOP" }, "unavailable"],
  ])("cannot place %s, so it is unplaceable rather than another graph's", (_case, recorded, resolution, failure) => {
    const judgement = judgeRecordedTaskGraph(recordedTaskGraphPath(recorded), resolution);
    expect(judgement.kind).toBe(failure);
    expect(sidecarTaskGraphScope(judgement, SCOPE)).toEqual({ kind: "unplaceable", failure: judgement });
  });

  it("never calls a sidecar another TaskGraph's when its record or its resolution names this one", () => {
    fc.assert(fc.property(pathSpelling, pathSpelling, resolutionOf, (recorded, scope, resolved) => {
      const namesScope = recorded === scope || (resolved.kind === "resolved" && resolved.canonicalPath === scope);
      return !namesScope || place(recorded, resolved, CanonicalTaskGraphPath(scope)).kind !== "other-task-graph";
    }));
  });

  it("places a sidecar on this TaskGraph only when its recorded path is the scope and resolves to itself", () => {
    fc.assert(fc.property(pathSpelling, pathSpelling, resolutionOf, (recorded, scope, resolved) => {
      return place(recorded, resolved, CanonicalTaskGraphPath(scope)).kind !== "this-task-graph" ||
        (recorded === scope && resolved.kind === "resolved" && resolved.canonicalPath === scope);
    }));
  });
});

describe("observeTaskGraphImplementationSidecars: the scan of the machine-global subagent directory", () => {
  const leafOf = (agentId: string): string => {
    const leaf = implementationAttemptSidecarLeaf(SESSION, agentId);
    if (leaf === null) throw new Error(`fixture agent ${agentId} must name a sidecar`);
    return leaf;
  };
  const sidecarPath = (agentId: string): string => join(process.env.LOOM_SUBAGENT_DIR!, leafOf(agentId));
  /** A TaskGraph file at `directory`; the scan only resolves it. */
  const graphIn = (directory: string): string => {
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "active_task_graph.json");
    writeFileSync(path, "{}\n");
    return path;
  };
  const publish = (agentId: string, taskGraphPath: string): void => {
    publishImplementationAttemptSidecar({ sessionId: SESSION, agentId, taskGraphPath, authority: authority() });
  };
  const rewrite = (agentId: string, edit: (record: Record<string, unknown>) => Record<string, unknown>): void => {
    const record: unknown = JSON.parse(readFileSync(sidecarPath(agentId), "utf8"));
    if (typeof record !== "object" || record === null) throw new Error("fixture sidecar must be an object");
    writeFileSync(sidecarPath(agentId), `${JSON.stringify(edit(record as Record<string, unknown>))}\n`);
  };
  /** Write `AGENT`'s sidecar file by hand, with no publisher behind it; returns its leaf. */
  const plantSidecar = (write: (path: string) => void): string => {
    mkdirSync(process.env.LOOM_SUBAGENT_DIR!, { recursive: true });
    write(sidecarPath(AGENT));
    return leafOf(AGENT);
  };
  const scan = (statePath: string, listEntries?: SubagentDirectoryListing) =>
    observeTaskGraphImplementationSidecars(resolveCanonicalTaskGraphPath(statePath), listEntries);
  const agentsOf = (observed: TaskGraphImplementationSidecars): readonly string[] =>
    observed.sidecars.map(({ agentId }) => agentId);

  it("holds no sidecars when the subagent directory is absent", () => {
    const statePath = graphIn(root());
    expect(scan(statePath)).toEqual({ sidecars: [], unplaceable: [] });
  });

  it("skips a sidecar removed between the listing and the read as an ended attempt, never unplaceable", () => {
    const statePath = graphIn(root());
    publish(AGENT, statePath);
    const observed = scan(statePath, (anchored) => [...listDirectoryNamesNoFollow(anchored), leafOf("agent-vanished")]);
    expect(observed.unplaceable).toEqual([]);
    expect(agentsOf(observed)).toEqual([AGENT]);
  });

  it("sets aside every sidecar of another live TaskGraph, recorded canonically or through a link that resolves there", () => {
    const dir = root();
    const ours = graphIn(dir);
    const theirs = graphIn(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "elsewhere-link"));
    publish("agent-ours", ours);
    publish("agent-theirs", theirs);
    publish("agent-linked", theirs);
    rewrite("agent-linked", (record) => ({ ...record, canonicalTaskGraphPath: join(dir, "elsewhere-link", "active_task_graph.json") }));
    const observed = scan(ours);
    expect(observed.unplaceable).toEqual([]);
    expect(agentsOf(observed)).toEqual(["agent-ours"]);
  });

  it("reports a record whose session or agent is not its file-name key as a key mismatch", () => {
    const statePath = graphIn(root());
    publish(AGENT, statePath);
    rewrite(AGENT, (record) => ({ ...record, agentId: "agent-impostor" }));
    expect(scan(statePath)).toEqual({ sidecars: [], unplaceable: [{ leaf: leafOf(AGENT), cause: { kind: "key-mismatch" } }] });
  });

  it.each<[string, (dir: string, statePath: string) => string, UnplaceableSidecarCause["kind"]]>([
    ["a file name with no valid session and agent key", (dir) => {
      const leaf = `not a session.${Buffer.from(AGENT).toString("hex")}.implementation-attempt.json`;
      mkdirSync(join(dir, "subagents"), { recursive: true });
      writeFileSync(join(dir, "subagents", leaf), "{}");
      return leaf;
    }, "invalid-key"],
    ["a sidecar that is a link", (_dir, statePath) => plantSidecar((path) => symlinkSync(statePath, path)), "unreadable"],
    ["malformed JSON", () => plantSidecar((path) => writeFileSync(path, "{ not json")), "malformed-json"],
    ["JSON that is not a sidecar record", () => plantSidecar((path) => writeFileSync(path, "{}")), "invalid-record"],
  ])("reports %s by its cause", (_case, plant, cause) => {
    const dir = root();
    const statePath = graphIn(dir);
    const leaf = plant(dir, statePath);
    expect(scan(statePath).unplaceable).toEqual([{ leaf, cause: expect.objectContaining({ kind: cause }) }]);
  });

  it.each<[string, (dir: string, statePath: string) => string, RecordedTaskGraphFailure["kind"]]>([
    ["a link to this TaskGraph", (dir, statePath) => {
      symlinkSync(dir, join(dir, "linked"));
      return join(dir, "linked", basename(statePath));
    }, "non-canonical"],
    ["a TaskGraph path that cannot be resolved", (dir) => {
      symlinkSync(join(dir, "loop"), join(dir, "loop"));
      return join(dir, "loop", "active_task_graph.json");
    }, "unavailable"],
  ])("reports a sidecar recording %s by its TaskGraph-path failure", (_case, recordedPath, failure) => {
    const dir = root();
    const statePath = graphIn(dir);
    publish(AGENT, statePath);
    rewrite(AGENT, (record) => ({ ...record, canonicalTaskGraphPath: recordedPath(dir, statePath) }));
    const [entry, ...rest] = scan(statePath).unplaceable;
    expect(rest).toEqual([]);
    expect(entry?.cause).toMatchObject({ kind: "task-graph-path", failure: { kind: failure } });
  });

  it.each<[string, (dir: string, statePath: string) => void]>([
    ["a non-canonical TaskGraph path", (dir, statePath) => {
      symlinkSync(dir, join(dir, "linked"));
      rewrite(AGENT, (record) => ({ ...record, canonicalTaskGraphPath: join(dir, "linked", basename(statePath)) }));
    }],
    ["an unresolvable TaskGraph path", (dir) => {
      symlinkSync(join(dir, "loop"), join(dir, "loop"));
      rewrite(AGENT, (record) => ({ ...record, canonicalTaskGraphPath: join(dir, "loop", "active_task_graph.json") }));
    }],
    ["a key mismatch", () => rewrite(AGENT, (record) => ({ ...record, sessionId: "another-session" }))],
    ["a record that is not a sidecar", () => writeFileSync(sidecarPath(AGENT), "[]")],
  ])("words %s exactly as the per-Agent snapshot does", (_case, damage) => {
    const dir = root();
    const statePath = graphIn(dir);
    publish(AGENT, statePath);
    damage(dir, statePath);
    const snapshot = snapshotImplementationAttemptSidecar(SESSION, AGENT);
    const [entry] = scan(statePath).unplaceable;
    if (snapshot.kind !== "authority-unavailable" || entry === undefined) throw new Error("both readers must fail");
    expect(describeUnplaceableSidecar(entry)).toBe(snapshot.failure.message);
  });
});

describe("parseImplementationAttemptSidecarLeaf: the inverse of the sidecar file name", () => {
  it("round-trips every leaf the publisher names", () => {
    const sessionId = fc.stringMatching(/^[A-Za-z0-9_-]{1,24}$/);
    const agentId = fc.stringMatching(/^[A-Za-z0-9_-]{1,24}$/);
    fc.assert(fc.property(sessionId, agentId, (session, agent) => {
      const leaf = implementationAttemptSidecarLeaf(session, agent);
      if (leaf === null) return true;
      expect(parseImplementationAttemptSidecarLeaf(leaf)).toEqual({ kind: "sidecar", sessionId: session, agentId: agent });
      return true;
    }));
  });

  it.each([
    ["another session file", `${SESSION}.active`],
    ["a staged temporary", `${SESSION}.${Buffer.from(AGENT).toString("hex")}.implementation-attempt.json.tmp-1`],
  ])("is not a sidecar leaf: %s", (_case, leaf) => {
    expect(parseImplementationAttemptSidecarLeaf(leaf)).toEqual({ kind: "not-a-sidecar" });
  });

  it.each([
    ["an odd-length hex key", `${SESSION}.abc.implementation-attempt.json`],
    ["an upper-case hex key the publisher never writes", `${SESSION}.${Buffer.from(AGENT).toString("hex").toUpperCase()}.implementation-attempt.json`],
    ["an unsafe session id", `a b.${Buffer.from(AGENT).toString("hex")}.implementation-attempt.json`],
    ["no session at all", `.${Buffer.from(AGENT).toString("hex")}.implementation-attempt.json`],
  ])("is a sidecar leaf with no valid key: %s", (_case, leaf) => {
    expect(parseImplementationAttemptSidecarLeaf(leaf)).toEqual({ kind: "invalid-key" });
  });
});
