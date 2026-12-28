import { attemptRootAt } from "../fixtures/attempt-code-root";
import {
  parseSettledFloor,
  unprojectedFloor,
  type SettledFloor,
} from "../../src/core/requirement-coverage";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { specCheckFooter } from "../fixtures/spec-check-footer";
import { resolveBaseDirectory, type ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";
import { describe, expect, it } from "vitest";
import type { TaskGraph } from "../../src/types";
import type { TaskGraphProjectBoundary } from "../../src/config";
import { parseTaskGraph, type ParsedTaskGraph } from "../../src/state-manager";
import { derivePendingTaskProof, evaluateTaskProof } from "../../src/core/proof-obligations";
import { graphFixture, taskFixture, observedEvidence } from "../fixtures/task-lifecycle";
import { createImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { taskVerificationPolicy } from "../../src/core/verification-policy";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import {
  authorizeImplementationSpawn,
  createImplementationAttemptContext,
  deriveImplementationRetryDisposition,
} from "../../src/core/implementation-retry";
import { ENVIRONMENT_BLOCK_CAP } from "../../src/core/environment-block-cap";
import type { PiResultOutcome } from "../../../pi/subagent-settlement";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { captureDeclaredArtifactBaseline } from "../../src/utils/declared-artifact-snapshot";
import { captureRepositoryChangeBaseline } from "../../src/utils/repository-change-baseline";
import {
  applyFailedPiResult as applyFailedPiResultWithBoundary,
  applyImplementationPiResult as applyImplementationPiResultWithAuthority,
  applyDecomposePiResult,
  applyPhaseAgentPiResult,
  applyReviewPiResult,
  applySpecCheckPiResult as applySpecCheckPiResultWithBoundary,
  unauthorizedImplementationOutcome,
  type TaskGraphStore,
} from "../../../pi/subagent-result";
import { parsePiSubagentResults, type PiSubagentResult } from "../../../pi/subagent-result-batch";
import { piStopResponse } from "../../../pi/subagent-stop";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { EngineRevisionRefusedError } from "../../src/engine-revision-refusal";
import {
  currentPiReviewAuthority,
  currentPiSpecCheckAuthority,
  implementationAuthorityOf,
  specCheckAuthorityOf,
  type PiReviewAttemptAuthority,
} from "../../../pi/reserved-slot";
import { slot } from "../fixtures/pi-reserved-slot";
import type { LedgerObservation } from "../../src/core/red-then-green-types";
import { decomposeAgentId, MISSING_DEPENDS_ON, singleTaskPayload } from "../fixtures/decompose-capture";
import { decomposeReplyOf, renderDecomposeRetryBlock } from "../../src/core/decompose-capture";
import type { JsonValue } from "../../src/core/review-packet";

/** A read child epoch with no events: these results exercise settlement paths
 *  that owe no red-then-green, so the epoch's content is never judged. */
const EMPTY_LEDGER: LedgerObservation = { kind: "read", events: [] };

/**
 * The concerns the Pi `tool_result` handler used to hold inline, exercised
 * through their ports.
 *
 * The parser and transition cases run through an in-memory `TaskGraphStore`;
 * repository-backed regressions below add temporary Git roots only where byte
 * scope and artifact-baseline behavior are the subject. Before this split,
 * asserting "a malformed transcript does not advance the phase" required a real
 * StateManager, a Git root, and a ~980-line closure whose unrelated branches all
 * had to be survivable first.
 */

const NOW = "2026-08-16T00:00:00.000Z";
const projectBoundaryAt = (root: string): TaskGraphProjectBoundary =>
  Object.freeze({ kind: "state-layout", root });
const DEFAULT_PROJECT_BOUNDARY = projectBoundaryAt(process.cwd());

type FailedPiArgs = Parameters<typeof applyFailedPiResultWithBoundary>[0];
const applyFailedPiResult = (
  args: Omit<FailedPiArgs, "projectBoundary" | "readLedger"> & Partial<Pick<FailedPiArgs, "projectBoundary">>,
) => applyFailedPiResultWithBoundary({
  ...args,
  projectBoundary: args.projectBoundary ?? DEFAULT_PROJECT_BOUNDARY,
  // No failure here is settled as a live implementation attempt, and no other one reads a ledger.
  readLedger: () => { throw new Error("only an implementation attempt's settlement reads a ledger"); },
});

type ImplementationPiArgs = Parameters<typeof applyImplementationPiResultWithAuthority>[0];
/** The applier with the inputs no test here varies defaulted: the State File
 *  path beside the repository root, and an empty child epoch. */
const applyImplementationPiResult = (
  args: Omit<ImplementationPiArgs, "authoritativeStatePath" | "ledger"> &
    Partial<Pick<ImplementationPiArgs, "authoritativeStatePath" | "ledger">>,
) => applyImplementationPiResultWithAuthority({
  ...args,
  authoritativeStatePath: args.authoritativeStatePath ?? join(args.repository.root(), ".loom-test-state.json"),
  ledger: args.ledger ?? EMPTY_LEDGER,
});

type SpecCheckPiArgs = Parameters<typeof applySpecCheckPiResultWithBoundary>[0];
const applySpecCheckPiResult = (
  args: Omit<SpecCheckPiArgs, "projectBoundary"> & Partial<Pick<SpecCheckPiArgs, "projectBoundary">>,
) => applySpecCheckPiResultWithBoundary({
  ...args,
  projectBoundary: args.projectBoundary ?? DEFAULT_PROJECT_BOUNDARY,
});
const parsedWaveRunId = parseOrchestrationRunId("run.pi-spec-check");
const parsedWaveAuthorityDigest = parseArtifactDigest("a".repeat(64));
const parsedWaveBatchEpoch = parseArtifactDigest("b".repeat(64));
if (!parsedWaveRunId.ok || !parsedWaveAuthorityDigest.ok || !parsedWaveBatchEpoch.ok) {
  throw new Error("invalid spec-check authority fixture constants");
}
const WAVE_RUN_ID = parsedWaveRunId.value;
const WAVE_AUTHORITY_DIGEST = parsedWaveAuthorityDigest.value;
const WAVE_BATCH_EPOCH = parsedWaveBatchEpoch.value;

function settledFloor(count: number): SettledFloor {
  const parsed = parseSettledFloor({ kind: "settled", count });
  if (parsed === null) throw new Error("fixture settled floor must parse");
  return parsed;
}

function graph(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return {
    current_phase: "execute",
    phase_artifacts: {},
    skipped_phases: [],
    spec_dir: null,
    spec_file: null,
    plan_file: null,
    current_wave: 1,
    executing_tasks: [],
    wave_gates: {},
    verification_manifest: preI6DefaultVerificationManifest(),
    tasks: [{
      id: "T1",
      description: "a task",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: ["engine/src/x.ts"] }),
      depends_on: [],
      review_status: "pending",
      file_list: ["engine/src/x.ts"],
    }],
    ...overrides,
  } as TaskGraph;
}

/** `graph()`'s T1 beside a T2 copy, each executing under its own exact attempt authority. */
function parallelExecutingGraph(): TaskGraph {
  const template = graph().tasks[0]!;
  const tasks = ["T1", "T2"].map((id) => {
    const baseline = (template.file_list ?? []).map((artifact) => ({ artifact, snapshot: { kind: "missing" as const } }));
    const authority = createImplementationAttemptAuthority({
      taskId: id, wave: 1, semanticAttempt: 1, reservationId: `pi-parallel-${id}`,
      headSha: "1".repeat(40), reservedAt: "2026-08-24T00:00:00.000Z",
      taskScopeBaseline: baseline, dirtySetBaseline: [],
    });
    if (!authority.ok) throw new Error(authority.error.errors.join("; "));
    return {
      ...template,
      id,
      active_implementation_attempt: authority.value,
      attempt_artifact_baseline: baseline,
      attempt_repository_baseline: [],
      reserved_at: authority.value.reservedAt,
    };
  });
  return graph({ executing_tasks: ["T1", "T2"], tasks });
}

function parsedGraph(graph: TaskGraph): ParsedTaskGraph {
  const parsed = parseTaskGraph(graph);
  if (!parsed.ok) throw new Error(`invalid parsed graph fixture: ${parsed.error}`);
  return parsed.value;
}

function graphWithSpecCheckAuthority(
  wave = 1,
  settledSpecCheckFloor: SettledFloor | null = settledFloor(0),
) {
  const state = parsedGraph(graph({
    current_wave: wave,
    active_wave_gate: {
      schemaVersion: 1,
      kind: "active-wave-gate",
      runId: WAVE_RUN_ID,
      wave,
      authorityDigest: WAVE_AUTHORITY_DIGEST,
      revision: 1,
      terminalOutcome: null,
    },
    wave_review_epoch: {
      runId: WAVE_RUN_ID,
      wave,
      batchEpoch: WAVE_BATCH_EPOCH,
      specCheckDocuments: {
        spec: { path: null, contentDigest: null },
        plan: { path: null, contentDigest: null },
      },
      specCheckSlotAuthority: { slot_id: "wave-slot:spec-check", attempted: 1 },
      ...(settledSpecCheckFloor === null ? {} : { settledSpecCheckFloor }),
    },
  }));
  const authority = currentPiSpecCheckAuthority(state);
  if (authority === null) throw new Error("spec-check fixture lacks exact authority");
  return Object.freeze({
    state,
    reservedSlot: slot({
      agentType: "spec-check-invoker",
      taskId: null,
      specCheckAuthority: authority,
    }),
  });
}

/** An in-memory stand-in for StateManager: every persisted update is reparsed. */
function fakeStore(initial: TaskGraph): TaskGraphStore & { current: () => TaskGraph } {
  let state = parsedGraph(initial);
  const updateAndReturn = async <T>(
    mutate: (current: ParsedTaskGraph) => Readonly<{ state: TaskGraph; value: T }>,
  ): Promise<T> => {
    const applied = mutate(state);
    state = parsedGraph(applied.state);
    return applied.value;
  };
  return {
    load: () => state,
    update: async (mutate) => { state = parsedGraph(mutate(state)); },
    updateAndReturn,
    current: () => state,
  };
}

const result = (overrides: Partial<PiSubagentResult> = {}): PiSubagentResult => ({
  agent: "code-reviewer",
  task: "Task: T1",
  exitCode: 0,
  messages: [],
  ...overrides,
});

const assistantText = (text: string) => [{ role: "assistant", content: [{ type: "text", text }] }];

const structuredBashPass = () => [
  {
    role: "assistant",
    content: [{
      type: "toolCall",
      id: "call-green-tests",
      name: "bash",
      arguments: { command: "bun test engine/tests/pi/subagent-result.test.ts" },
    }],
  },
  {
    role: "toolResult",
    toolCallId: "call-green-tests",
    toolName: "bash",
    isError: false,
    content: [{
      type: "text",
      text: "bun test v1.3.0\n 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file.\n",
    }],
  },
];

let toolCallSeq = 0;
const writeCall = (path: string) => ({
  role: "assistant",
  content: [{ type: "toolCall", id: `call-${(toolCallSeq += 1)}`, name: "write", arguments: { path } }],
});

describe("parsed results through the appliers", () => {
  it("rejects null transcript evidence rather than accepting it as empty", async () => {
    const [parsed] = parsePiSubagentResults([
      { agent: "code-reviewer", task: "Task: T1", exitCode: 0, messages: null },
    ]);

    expect(parsed).toMatchObject({ ok: true });
    if (parsed?.ok) {
      const store = fakeStore(graph());
      await applyReviewPiResult({
        store,
        agentType: parsed.result.agent,
        result: parsed.result,
        reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
      });
      expect(store.current().tasks[0]!.review_status).toBe("evidence_capture_failed");
    }
  });
});

describe("contradictory reserved slots are unrepresentable before any applier runs", () => {
  // The appliers take a parsed `ReservedSlot`; the only way to build one is the
  // producer's parse, which refuses these claims outright. No applier can
  // therefore receive — or half-read — a contradictory slot.
  it("refuses a reviewer slot carrying two role authorities at the producer", () => {
    const specCheckAuthority = specCheckAuthorityOf(graphWithSpecCheckAuthority().reservedSlot);
    expect(() => slot({
      agentType: "code-reviewer",
      taskId: "T1",
      reviewAuthority: { kind: "legacy", taskId: "T1", agentType: "code-reviewer", generation: 0 },
      specCheckAuthority,
    })).toThrow("carries 2 role authorities (review, spec-check)");
  });

  it("refuses a reviewer slot holding another role's authority at the producer", () => {
    const specCheckAuthority = specCheckAuthorityOf(graphWithSpecCheckAuthority().reservedSlot);
    expect(() => slot({ agentType: "code-reviewer", taskId: "T1", specCheckAuthority }))
      .toThrow("carries spec-check authority, but the agent is not spec-check-invoker");
  });
});

describe("applyDecomposePiResult captures the decompose agent's result (ADR-0129, loom#328 B11)", () => {
  /** A Pi decompose result whose final message carries a Task with `fields`, over a fresh repository. */
  async function applyDecompose(fields: Readonly<Record<string, JsonValue>> | string, phase: TaskGraph["current_phase"] = "decompose") {
    const root = canonicalTempDir("loom-pi-decompose-");
    const previousProjectDir = process.env.CLAUDE_PROJECT_DIR;
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    process.env.CLAUDE_PROJECT_DIR = root;
    const plan = join(root, "plan.md");
    writeFileSync(plan, "# Plan\n\nNo models.\n");
    const payload = singleTaskPayload(plan, typeof fields === "string" ? {} : fields);
    const statePath = join(root, ".claude", "state", "active_task_graph.json");
    // The fake store holds the graph, but its project is asked of Git from the directory it would be in.
    mkdirSync(dirname(statePath), { recursive: true });
    try {
      const store = fakeStore(graph({ current_phase: phase, current_wave: undefined, plan_file: plan, tasks: [] }));
      const applied = await applyDecomposePiResult({
        store,
        agentType: "decompose-agent",
        completedPhase: "decompose",
        result: result({ agent: "decompose-agent", messages: assistantText(typeof fields === "string" ? fields : JSON.stringify(payload)) }),
        now: NOW,
        phaseArtifactBaseDir: root,
        agentId: decomposeAgentId("pi:call-1:0"),
        statePath,
      });
      return { applied, graph: store.current(), payload };
    } finally {
      if (previousProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = previousProjectDir;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("admits and records an answer meeting every obligation", async () => {
    const { applied, graph: after, payload } = await applyDecompose({ depends_on: [] });
    expect(applied.processingErrors).toEqual([]);
    expect(after.current_phase).toBe("decompose");
    expect(after.decompose_capture).toEqual({
      kind: "admitted", payloadSha256: decomposeReplyOf(payload).digest, agentId: "pi:call-1:0", attempt: 1,
    });
  });

  it("settles a refused answer at once, as a processing error carrying every defect: a Pi result cannot be held open", async () => {
    const { applied, graph: after } = await applyDecompose({});
    const defects = [MISSING_DEPENDS_ON] as const;
    expect(applied.processingErrors).toEqual([expect.stringContaining(renderDecomposeRetryBlock(defects))]);
    expect(after.decompose_capture).toEqual({
      kind: "refused", agentId: "pi:call-1:0", attempt: 1, defects, planSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
  });

  it("refuses prose around the graph as the agent's defect", async () => {
    const { applied, graph: after } = await applyDecompose("Here is the graph: {}");
    expect(applied.processingErrors).toEqual([expect.stringContaining("the final message is not one JSON value")]);
    expect(after.decompose_capture).toMatchObject({ kind: "refused", attempt: 1 });
  });

  it("captures nothing once the run has left decompose, settling the result as a phase agent's", async () => {
    const { applied, graph: after } = await applyDecompose({ depends_on: [] }, "execute");
    expect(applied.processingErrors).toEqual([]);
    expect(after.current_phase).toBe("execute");
    expect(after.decompose_capture).toBeUndefined();
  });
});

describe("applyPhaseAgentPiResult", () => {
  it("advances the initial brainstorm completion without a manual set-phase recovery", async () => {
    const root = canonicalTempDir("loom-pi-initial-brainstorm-");
    const previousCwd = process.cwd();
    const brainstorm = ".claude/specs/run/brainstorm.md";
    mkdirSync(join(root, ".claude/specs/run"), { recursive: true });
    writeFileSync(join(root, brainstorm), "# Brainstorm\n");
    process.chdir(root);

    try {
      const store = fakeStore(graph({
        current_phase: "init",
        spec_dir: ".claude/specs/run",
      } as Partial<TaskGraph>));
      const applied = await applyPhaseAgentPiResult({
        store,
        agentType: "brainstorm-agent",
        completedPhase: "brainstorm",
        result: result({ agent: "brainstorm-agent", messages: [writeCall(brainstorm)] }),
        now: NOW,
        phaseArtifactBaseDir: root,
      });

      expect(applied.processingErrors).toEqual([]);
      expect(store.current().current_phase).toBe("specify");
      expect(store.current().phase_artifacts.brainstorm).toBe(brainstorm);
    } finally {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("neither records nor advances on a written spec that is not there any more, as Claude Code does", async () => {
    const store = fakeStore(graph({ current_phase: "specify", spec_dir: ".claude/specs/run" } as Partial<TaskGraph>));
    const applied = await applyPhaseAgentPiResult({
      store,
      agentType: "specify-agent",
      completedPhase: "specify",
      result: result({ agent: "specify-agent", messages: [writeCall(".claude/specs/run/spec.md")] }),
      now: NOW,
      phaseArtifactBaseDir: process.cwd(),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("phase transition is not ready: no readable spec.md is available"),
    ]);
    expect(store.current().spec_file).toBeNull();
  });

  it("does NOT record a traversal path the substring test used to accept", async () => {
    const store = fakeStore(graph({ current_phase: "specify", spec_dir: ".claude/specs/run" } as Partial<TaskGraph>));
    await applyPhaseAgentPiResult({
      store,
      agentType: "specify-agent",
      completedPhase: "specify",
      result: result({
        agent: "specify-agent",
        messages: [writeCall(".claude/specs/run/../../../../tmp/evil/spec.md")],
      }),
      now: NOW,
      phaseArtifactBaseDir: process.cwd(),
    });

    expect(store.current().spec_file).toBeNull();
  });

  it("reports a malformed envelope and advances nothing", async () => {
    const store = fakeStore(graph({ current_phase: "specify" }));
    const applied = await applyPhaseAgentPiResult({
      store,
      agentType: "specify-agent",
      completedPhase: "specify",
      result: result({ agent: "specify-agent", messages: [{ role: 42 }] }),
      now: NOW,
      phaseArtifactBaseDir: process.cwd(),
    });

    expect(applied.processingErrors).toHaveLength(1);
    expect(applied.processingErrors[0]).toContain("phase artifact extraction failed");
    expect(store.current().current_phase).toBe("specify");
    expect(store.current().spec_file).toBeNull();
  });

  it("cannot regress a concurrently advanced phase or route artifacts from a stale load", async () => {
    const stale = parsedGraph(graph({ current_phase: "specify", spec_dir: ".claude/specs/stale" } as Partial<TaskGraph>));
    let current = parsedGraph(graph({ current_phase: "architecture", spec_dir: ".claude/specs/current" } as Partial<TaskGraph>));
    let loadCount = 0;
    const store: TaskGraphStore & { current(): TaskGraph } = {
      load: () => { loadCount += 1; return stale; },
      update: async (mutate) => { current = parsedGraph(mutate(current)); },
      updateAndReturn: async (mutate) => {
        const applied = mutate(current);
        current = parsedGraph(applied.state);
        return applied.value;
      },
      current: () => current,
    };

    const applied = await applyPhaseAgentPiResult({
      store,
      agentType: "specify-agent",
      completedPhase: "specify",
      result: result({
        agent: "specify-agent",
        messages: [writeCall(".claude/specs/stale/spec.md")],
      }),
      now: NOW,
      phaseArtifactBaseDir: process.cwd(),
    });

    expect(applied.processingErrors).toEqual([]);
    expect(applied.log).toEqual([expect.stringContaining("already past")]);
    expect(loadCount).toBe(1);
    expect(store.current().current_phase).toBe("architecture");
    expect(store.current().spec_file).toBeNull();
  });

  it("reports a future phase result as an exact-authority processing error", async () => {
    const store = fakeStore(graph({ current_phase: "specify" }));

    const applied = await applyPhaseAgentPiResult({
      store,
      agentType: "architecture-agent",
      completedPhase: "architecture",
      result: result({ agent: "architecture-agent", messages: [] }),
      now: NOW,
      phaseArtifactBaseDir: process.cwd(),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("cannot advance current Phase specify"),
    ]);
    expect(applied.log).toEqual([expect.stringContaining("exact Phase authority required")]);
    expect(store.current().current_phase).toBe("specify");
  });

  it("names each write call with no provable target ahead of the settlement's own log", async () => {
    const store = fakeStore(graph({ current_phase: "architecture" }));

    const applied = await applyPhaseAgentPiResult({
      store,
      agentType: "specify-agent",
      completedPhase: "specify",
      result: result({
        agent: "specify-agent",
        messages: [{ role: "assistant", content: [{ type: "toolCall", id: "w-unprovable", name: "write", arguments: {} }] }],
      }),
      now: NOW,
      phaseArtifactBaseDir: process.cwd(),
    });

    expect(applied.processingErrors).toEqual([]);
    expect(applied.log).toEqual([
      "loom(pi): specify-agent transcript write call names no provable target (Write call #1: write input must " +
        "contain a target or a non-empty edits array) — not attributed to the phase artifacts",
      expect.stringContaining("already past"),
    ]);
    expect(store.current().current_phase).toBe("architecture");
  });
});

describe("PiReviewAttemptAuthority", () => {
  it("mints only explicit legacy or exact slot-bound authority", () => {
    expect(currentPiReviewAuthority(parsedGraph(graph()), "code-reviewer", "T1")).toEqual({
      kind: "legacy",
      taskId: "T1",
      agentType: "code-reviewer",
      generation: 0,
    });

    const base = graph();
    const modern = parsedGraph(graph({
      tasks: [{
        ...base.tasks[0]!,
        review_generation: 2,
        review_run: {
          generation: 2,
          packet_id: "b".repeat(64),
          head_sha: "2".repeat(40),
          expected_agents: ["code-reviewer"],
          prior_finding_ids: [],
          evidence: [],
          slot_authority: [{ agent: "code-reviewer", slot_id: "review-slot:current", attempted: 1 }],
        },
      }],
    }));
    expect(currentPiReviewAuthority(modern, "code-reviewer", "T1")).toMatchObject({
      kind: "slot-bound",
      packetId: "b".repeat(64),
      slotId: "review-slot:current",
      attempted: 1,
    });

    if (Date.now() < 0) {
      // @ts-expect-error a legacy authority cannot carry one member of slot-bound identity.
      const mixed: PiReviewAttemptAuthority = { kind: "legacy", taskId: "T1", agentType: "code-reviewer", generation: 0, packetId: null };
      expect(mixed.kind).toBe("legacy");
    }
  });
});

describe("applyFailedPiResult", () => {
  it("reports a failed phase agent as a processing error without advancing", async () => {
    const store = fakeStore(graph({ current_phase: "architecture" }));

    const applied = await applyFailedPiResult({
      store,
      agentType: "architecture-agent",
      result: result({ agent: "architecture-agent", exitCode: 1 }),
      reservedSlot: slot({ agentType: "architecture-agent", taskId: null }),
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([expect.stringContaining("phase was not advanced")]);
    expect(store.current().current_phase).toBe("architecture");
  });

  it("stores an evidence failure against the reviewer's task", async () => {
    const store = fakeStore(graph());
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1 }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
      now: NOW,
    });

    expect(store.current().tasks[0]!.review_status).toBe("evidence_capture_failed");
    expect(applied.processingErrors).toEqual([]);
    expect(applied.log.join("\n")).toContain("T1");
  });

  it("reports a reviewer task that disappears before locked failure settlement", async () => {
    const initial = parsedGraph(graph());
    const withoutTask = parsedGraph({ ...initial, tasks: [] });
    const store: TaskGraphStore = {
      load: () => initial,
      update: async (mutate) => { mutate(withoutTask); },
      updateAndReturn: async (mutate) => mutate(withoutTask).value,
    };

    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1 }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("review task T1 is not in the task graph"),
    ]);
    expect(applied.log.join("\n")).toContain("review evidence NOT stored");
  });

  it("rejects a failed reviewer whose returned Task does not match its reservation", async () => {
    const store = fakeStore(graph());
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1, task: "Task: T2" }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("does not match reserved Task T1"),
    ]);
    expect(store.current().tasks[0]!.review_status).toBe("pending");
  });

  it("rejects a stale failed reviewer reservation after a newer Review Run replaces it", async () => {
    const base = graph();
    const current = graph({
      tasks: [{
        ...base.tasks[0]!,
        review_generation: 2,
        review_run: {
          generation: 2,
          packet_id: "b".repeat(64),
          head_sha: "2".repeat(40),
          expected_agents: ["code-reviewer"],
          prior_finding_ids: [],
          evidence: [],
          slot_authority: [{ agent: "code-reviewer", slot_id: "review-slot:new", attempted: 1 }],
        },
      }],
    });
    const store = fakeStore(current);
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1 }),
      reservedSlot: slot({
        agentType: "code-reviewer",
        taskId: "T1",
        reviewAuthority: {
          kind: "slot-bound",
          taskId: "T1",
          agentType: "code-reviewer",
          generation: 1,
          packetId: "a".repeat(64),
          slotId: "review-slot:old",
          attempted: 1,
        },
      }),
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("does not match exact current Task/Review Run slot authority"),
    ]);
    expect(store.current()).toEqual(parsedGraph(current));
  });

  it("rejects a stale successful reviewer reservation after a newer Review Run replaces it", async () => {
    const base = graph();
    const current = graph({
      tasks: [{
        ...base.tasks[0]!,
        review_generation: 2,
        review_run: {
          generation: 2,
          packet_id: "b".repeat(64),
          head_sha: "2".repeat(40),
          expected_agents: ["code-reviewer"],
          prior_finding_ids: [],
          evidence: [],
          slot_authority: [{ agent: "code-reviewer", slot_id: "review-slot:new", attempted: 1 }],
        },
      }],
    });
    const store = fakeStore(current);
    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: assistantText("review output without required markers") }),
      reservedSlot: slot({
        agentType: "code-reviewer",
        taskId: "T1",
        reviewAuthority: {
          kind: "slot-bound",
          taskId: "T1",
          agentType: "code-reviewer",
          generation: 1,
          packetId: "a".repeat(64),
          slotId: "review-slot:old",
          attempted: 1,
        },
      }),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("does not match exact current Task/Review Run slot authority"),
    ]);
    expect(store.current()).toEqual(parsedGraph(current));
  });

  it("rejects stale malformed reviewer messages after a newer Review Run replaces the reservation", async () => {
    const base = graph();
    const current = graph({
      tasks: [{
        ...base.tasks[0]!,
        review_generation: 2,
        review_run: {
          generation: 2,
          packet_id: "d".repeat(64),
          head_sha: "4".repeat(40),
          expected_agents: ["code-reviewer"],
          prior_finding_ids: [],
          evidence: [],
          slot_authority: [{ agent: "code-reviewer", slot_id: "review-slot:new-malformed", attempted: 1 }],
        },
      }],
    });
    const store = fakeStore(current);
    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: [{ role: 42 }] }),
      reservedSlot: slot({
        agentType: "code-reviewer",
        taskId: "T1",
        reviewAuthority: {
          kind: "slot-bound",
          taskId: "T1", agentType: "code-reviewer", generation: 1,
          packetId: "c".repeat(64), slotId: "review-slot:old-malformed", attempted: 1,
        },
      }),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("does not match exact current Task/Review Run slot authority"),
    ]);
    expect(store.current()).toEqual(parsedGraph(current));
  });

  it("stores nothing when an unreserved failed reviewer names an existing Task", async () => {
    const store = fakeStore(graph());
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1, task: "Task: T1" }),
      reservedSlot: undefined,
      now: NOW,
    });

    expect(store.current().tasks[0]!.review_status).toBe("pending");
    expect(applied.processingErrors).toEqual([
      expect.stringContaining("no reserved Task authority"),
    ]);
  });

  it("says so and stores nothing when the reviewer names no known task", async () => {
    const store = fakeStore(graph());
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1, task: "no task id here" }),
      reservedSlot: undefined,
      now: NOW,
    });

    expect(store.current().tasks[0]!.review_status).toBe("pending");
    expect(applied.log.join("\n")).toContain("review evidence NOT stored");
    expect(applied.processingErrors).toEqual([
      expect.stringContaining("review evidence NOT stored"),
    ]);
  });

  it("never guesses the Task of an unbound failed implementation, even when only one is executing", async () => {
    const parallel = parallelExecutingGraph();
    const sole = graph({ executing_tasks: ["T1"], tasks: [parallel.tasks[0]!] });
    const store = fakeStore(sole);
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "implementation", exitCode: 1 }),
      reservedSlot: undefined,
      now: NOW,
    });

    expect(store.current()).toEqual(parsedGraph(sole));
    expect(applied.processingErrors).toEqual([
      expect.stringContaining("without exact implementation attempt authority — 1 executing attempt(s) preserved"),
    ]);
  });

  it("preserves parallel execution and reports an unbound failed implementation", async () => {
    const store = fakeStore(parallelExecutingGraph());
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "implementation", exitCode: 1 }),
      reservedSlot: undefined,
      now: NOW,
    });

    expect(store.current().executing_tasks).toEqual(["T1", "T2"]);
    expect(applied.processingErrors).toEqual([
      expect.stringContaining("without exact implementation attempt authority — 2 executing attempt(s) preserved"),
    ]);
  });

  // Only a FAILED authority-less result stays log-only with nothing
  // executing: it produced no work, so there is nothing left unrecorded.
  it.each([
    ["no reservation", undefined],
    ["a reservation that carries no attempt authority", slot({ agentType: "code-implementer-agent", taskId: "T1" })],
  ] as const)("logs, without a processing error, a failed implementation with %s when no Task is executing", async (_name, reservedSlot) => {
    const idle = graph({ executing_tasks: [] });
    const store = fakeStore(idle);
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", exitCode: 1 }),
      reservedSlot,
      now: NOW,
    });

    expect(store.current()).toEqual(parsedGraph(idle));
    expect(applied.processingErrors).toEqual([]);
    expect(applied.log).toEqual([
      expect.stringMatching(
        /^loom\(pi\): code-implementer-agent failed before evidence capture completed \(.*\) without implementation attempt authority and no Task is executing — nothing settled$/,
      ),
    ]);
  });

  it("marks an exactly reserved failed spec-check as evidence_capture_failed and clears its obsolete block", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const store = fakeStore({
      ...fixture.state,
      spec_check: capturedSpecCheck({
        wave: 1, runAt: "earlier", criticalFindings: ["earlier blocker"],
      }),
      wave_gates: {
        "1": { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: true },
      },
    });
    await applyFailedPiResult({
      store,
      agentType: "spec-check-invoker",
      result: result({ agent: "spec-check-invoker", exitCode: 1 }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().spec_check).toMatchObject({ verdict: "EVIDENCE_CAPTURE_FAILED", wave: 1 });
    expect(store.current().wave_gates["1"]?.blocked).toBe(false);
  });

  it("names failed spec-check TaskGraph load and settlement persistence separately", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const loadFailure: TaskGraphStore = {
      load: () => { throw new Error("injected graph read failure"); },
      update: async () => {},
      updateAndReturn: async () => { throw new Error("must not persist after load failure"); },
    };
    const failedLoad = await applyFailedPiResult({
      store: loadFailure,
      agentType: "spec-check-invoker",
      result: result({ agent: "spec-check-invoker", exitCode: 1 }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });
    expect(failedLoad.processingErrors).toEqual([
      "spec-check TaskGraph load failed: injected graph read failure",
    ]);

    const persistenceFailure: TaskGraphStore = {
      load: () => fixture.state,
      update: async () => {},
      updateAndReturn: async () => { throw new Error("injected settlement write failure"); },
    };
    const failedPersistence = await applyFailedPiResult({
      store: persistenceFailure,
      agentType: "spec-check-invoker",
      result: result({ agent: "spec-check-invoker", exitCode: 1 }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });
    expect(failedPersistence.processingErrors).toEqual([
      "spec-check settlement persistence failed: injected settlement write failure",
    ]);
  });

  it("hands an engine-revision refusal to the parent's tool result as an error, both revisions and the recovery named (loom#245)", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const pinned = engineRevisionOf(`sha256:${"a".repeat(64)}`);
    const running = engineRevisionOf(`sha256:${"b".repeat(64)}`);
    const refused: TaskGraphStore = {
      load: () => fixture.state,
      update: async () => {},
      updateAndReturn: async () => { throw new EngineRevisionRefusedError({ statePath: "/g", mismatch: { pinned, running } }); },
    };
    const applied = await applyFailedPiResult({
      store: refused,
      agentType: "spec-check-invoker",
      result: result({ agent: "spec-check-invoker", exitCode: 1 }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });
    const response = piStopResponse({ content: [] }, applied.processingErrors, []);
    expect(response).toMatchObject({ isError: true });
    const text = response !== undefined && "isError" in response ? response.content[0]!.text : "";
    for (const fragment of [`pinned to Loom engine revision ${pinned}`, `the running engine is ${running}`, "adopt-engine-revision"]) {
      expect(text).toContain(fragment);
    }
  });

  it("names failed spec-check document observation separately", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const root = canonicalTempDir("loom-failed-spec-observation-");
    const loop = join(root, "spec-loop.md");
    symlinkSync(loop, loop);
    const observed = { ...fixture.state, spec_file: loop } as ParsedTaskGraph;
    const store: TaskGraphStore = {
      load: () => observed,
      update: async () => {},
      updateAndReturn: async () => { throw new Error("must not persist after observation failure"); },
    };
    try {
      const applied = await applyFailedPiResult({
        store,
        agentType: "spec-check-invoker",
        result: result({ agent: "spec-check-invoker", exitCode: 1 }),
        reservedSlot: fixture.reservedSlot,
        now: NOW,
        projectBoundary: projectBoundaryAt(root),
      });
      expect(applied.processingErrors).toEqual([
        expect.stringContaining("spec-check document observation failed"),
      ]);
      expect(applied.processingErrors[0]).toMatch(/ELOOP|symbolic link/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unreserved failed spec-check without changing current Wave evidence", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const store = fakeStore(fixture.state);

    const applied = await applyFailedPiResult({
      store,
      agentType: "spec-check-invoker",
      result: result({ agent: "spec-check-invoker", exitCode: 1 }),
      reservedSlot: undefined,
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("no exact reserved Wave slot/attempt authority"),
    ]);
    expect(store.current()).toEqual(fixture.state);
  });

  it("carries the harness failure signals into the stored diagnostic", async () => {
    const store = fakeStore(graph());
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: { ...result({ exitCode: 0 }), stopReason: "error", errorMessage: "Connection error." },
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
      now: NOW,
    });

    expect(applied.log.join("\n")).toContain('exitCode=0, stopReason=error, errorMessage="Connection error."');
  });

  it("reports duplicate/stale failure evidence as a processing error without storing", async () => {
    // The slot already holds this agent's evidence (a successful capture ran
    // first): a failed result arriving afterwards is stale noise, and the
    // shared locked reducer's folded `changed:false` arm must surface as a
    // processing failure, never as a clean log line.
    const base = graph();
    const withEvidence = graph({
      tasks: [{
        ...base.tasks[0]!,
        review_generation: 2,
        review_run: {
          generation: 2,
          packet_id: "b".repeat(64),
          head_sha: "2".repeat(40),
          expected_agents: ["code-reviewer"],
          prior_finding_ids: [],
          evidence: [{ agent: "code-reviewer", prior_assessments: [], new_findings: [], slot_id: "review-slot:current", attempted: 1 }],
          slot_authority: [{ agent: "code-reviewer", slot_id: "review-slot:current", attempted: 1 }],
        },
      }],
    });
    const store = fakeStore(withEvidence);
    const applied = await applyFailedPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ exitCode: 1 }),
      reservedSlot: slot({
        agentType: "code-reviewer",
        taskId: "T1",
        reviewAuthority: {
          kind: "slot-bound",
          taskId: "T1",
          agentType: "code-reviewer",
          generation: 2,
          packetId: "b".repeat(64),
          slotId: "review-slot:current",
          attempted: 1,
        },
      }),
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("rejected duplicate/stale failure evidence under the state lock"),
    ]);
    expect(applied.log.join("\n")).toContain("review evidence NOT stored");
    expect(store.current()).toEqual(parsedGraph(withEvidence));
  });
});

describe("applyReviewPiResult", () => {
  const machineSummary = [
    "### Machine Summary",
    "CRITICAL_COUNT: 1",
    "ADVISORY_COUNT: 0",
    "CRITICAL: a real blocker",
  ].join("\n");

  it("stores findings against the named task", async () => {
    const store = fakeStore(graph());
    await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: assistantText(machineSummary) }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(store.current().tasks[0]).toMatchObject({
      review_status: "blocked",
      critical_findings: ["a real blocker"],
    });
  });

  it("returns review application data from the locked updateAndReturn transition", async () => {
    let current = parsedGraph(graph());
    let updateAndReturnCalls = 0;
    const store: TaskGraphStore = {
      load: () => current,
      update: async () => { throw new Error("legacy update must not be used"); },
      updateAndReturn: async (mutate) => {
        updateAndReturnCalls += 1;
        const applied = mutate(current);
        current = parsedGraph(applied.state);
        return applied.value;
      },
    };

    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: assistantText(machineSummary) }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(updateAndReturnCalls).toBe(1);
    expect(applied.processingErrors).toEqual([]);
    expect(applied.log).toEqual([expect.stringContaining("Task T1 review: blocked")]);
    expect(current.tasks[0]).toMatchObject({
      review_status: "blocked",
      critical_findings: ["a real blocker"],
    });
  });

  it("rejects reordered same-agent reserved reviews instead of applying findings to the wrong Tasks", async () => {
    const base = graph();
    const store = fakeStore(graph({
      tasks: [base.tasks[0]!, { ...base.tasks[0]!, id: "T2", description: "second task" }],
    }));

    const first = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ task: "Task: T2", messages: assistantText(machineSummary) }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });
    const second = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ task: "Task: T1", messages: assistantText(machineSummary) }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T2" }),
    });

    expect(first.processingErrors[0]).toContain("does not match reserved Task T1");
    expect(second.processingErrors[0]).toContain("does not match reserved Task T2");
    expect(store.current().tasks.map((task) => task.review_status)).toEqual(["pending", "pending"]);
  });

  it.each([
    ["names a Task of the graph", "Task: T1"],
    ["names no Task", "review the implementation"],
  ])("binds no unreserved review to a Task, also when its prompt %s (loom#335)", async (_label, task) => {
    const store = fakeStore(graph());
    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ task, messages: assistantText(machineSummary) }),
      reservedSlot: undefined,
    });

    expect(applied.processingErrors).toEqual([expect.stringContaining("reviewer has no reserved Task authority — findings NOT stored")]);
    expect(store.current()).toEqual(parsedGraph(graph()));
  });

  it("stores nothing for a reserved Task the graph does not hold", async () => {
    const store = fakeStore(graph());
    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ task: "Task: T77", messages: assistantText(machineSummary) }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T77" }),
    });

    expect(applied.processingErrors).toEqual([expect.stringContaining("review task T77 is not in the task graph — findings NOT stored")]);
    expect(store.current()).toEqual(parsedGraph(graph()));
  });

  it("reports a task disappearing during locked evidence application as a processing error", async () => {
    const initial = parsedGraph(graph());
    const withoutTask = parsedGraph({ ...initial, tasks: [] });
    const store: TaskGraphStore = {
      load: () => initial,
      update: async (mutate) => { mutate(withoutTask); },
      updateAndReturn: async (mutate) => mutate(withoutTask).value,
    };

    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: assistantText(machineSummary) }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(applied.log).toEqual([expect.stringContaining("is not in the task graph")]);
    expect(applied.processingErrors).toEqual([
      expect.stringContaining("is not in the task graph"),
    ]);
  });

  it("reports a Task disappearing through the shared locked evidence application", async () => {
    const initial = parsedGraph(graph());
    const withoutTask = parsedGraph({ ...initial, tasks: [] });
    const store: TaskGraphStore = {
      load: () => initial,
      update: async (mutate) => { mutate(withoutTask); },
      updateAndReturn: async (mutate) => mutate(withoutTask).value,
    };

    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: [{ role: 42 }] }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("is not in the task graph"),
    ]);
  });

  it("rejects authority-free malformed evidence for a retired generation-aware review", async () => {
    const base = graph();
    const retired = graph({
      tasks: [{
        ...base.tasks[0]!,
        review_status: "passed",
        review_generation: 2,
      }],
    });
    const store = fakeStore(retired);

    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: [{ role: 42 }] }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("no exact current or retained review-generation authority"),
    ]);
    expect(store.current()).toEqual(parsedGraph(retired));
  });

  it("rejects authority-free malformed evidence when accepted review authority is retained", async () => {
    const base = graph();
    const accepted = graph({
      tasks: [{
        ...base.tasks[0]!,
        review_status: "passed",
        accepted_review_authority: {
          generation: 2,
          packet_id: "e".repeat(64),
          head_sha: "5".repeat(40),
          scope: ["engine/src/x.ts"],
        },
      }],
    });
    const store = fakeStore(accepted);
    expect(currentPiReviewAuthority(store.current(), "code-reviewer", "T1")).toBeNull();

    const applied = await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: [{ role: 42 }] }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("no exact current or retained review-generation authority"),
    ]);
    expect(store.current()).toEqual(parsedGraph(accepted));
  });

  it("records an evidence failure for malformed reviewer messages", async () => {
    const store = fakeStore(graph());
    await applyReviewPiResult({
      store,
      agentType: "code-reviewer",
      result: result({ messages: [{ role: 42 }] }),
      reservedSlot: slot({ agentType: "code-reviewer", taskId: "T1" }),
    });

    expect(store.current().tasks[0]!.review_status).toBe("evidence_capture_failed");
  });
});

describe("applySpecCheckPiResult", () => {
  const BLOCKER = ["requirement R1 is unimplemented"];

  it("derives blocked from the stored spec-check rather than asserting it", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const store = fakeStore(fixture.state);
    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter({ critical: BLOCKER })) }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().wave_gates["1"]).toMatchObject({ blocked: true });
  });

  it("leaves the gate unblocked when the spec-check reports no critical", async () => {
    const fixture = graphWithSpecCheckAuthority();
    const store = fakeStore(fixture.state);
    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter()) }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().wave_gates["1"]?.blocked ?? false).toBe(false);
  });

  it("fails closed when the epoch records an unavailable projection", async () => {
    const fixture = graphWithSpecCheckAuthority(1, unprojectedFloor("specification did not parse"));
    const store = fakeStore(fixture.state);
    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter()) }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().spec_check).toMatchObject({
      verdict: "EVIDENCE_CAPTURE_FAILED",
      cause: "projection-unavailable",
      error: expect.stringContaining("specification did not parse"),
    });
  });

  it.each([
    ["malformed messages", [{ role: 42 }]],
    ["count-mismatched evidence", assistantText([
      "SPEC_CHECK_WAVE: 1",
      "CRITICAL: uncounted blocker",
      "SPEC_CHECK_CRITICAL_COUNT: 0",
      "SPEC_CHECK_HIGH_COUNT: 0",
      "SPEC_CHECK_MEDIUM_COUNT: 0",
      "SPEC_CHECK_VERDICT: PASSED",
    ].join("\n"))],
  ])("replaces a prior block with evidence_capture_failed for %s", async (_label, messages) => {
    const fixture = graphWithSpecCheckAuthority();
    const store = fakeStore({
      ...fixture.state,
      spec_check: capturedSpecCheck({
        wave: 1, runAt: "earlier", criticalFindings: ["earlier blocker"],
      }),
      wave_gates: {
        "1": { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: true },
      },
    });
    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().spec_check).toMatchObject({ verdict: "EVIDENCE_CAPTURE_FAILED" });
    expect(store.current().wave_gates["1"]?.blocked).toBe(false);
  });

  it("files a missing-Wave transcript refusal under locked authority despite a stale load", async () => {
    const stale = graphWithSpecCheckAuthority(1).state;
    const currentFixture = graphWithSpecCheckAuthority(3);
    let current = currentFixture.state;
    let loadCount = 0;
    const store: TaskGraphStore & { current(): TaskGraph } = {
      load: () => { loadCount += 1; return stale; },
      update: async (mutate) => { current = parsedGraph(mutate(current)); },
      updateAndReturn: async (mutate) => {
        const applied = mutate(current);
        current = parsedGraph(applied.state);
        return applied.value;
      },
      current: () => current,
    };

    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter({ wave: null, critical: BLOCKER })) }),
      reservedSlot: currentFixture.reservedSlot,
      now: NOW,
    });

    expect(loadCount).toBe(1);
    expect(store.current().spec_check).toMatchObject({
      wave: 3,
      verdict: "EVIDENCE_CAPTURE_FAILED",
      cause: "transcript",
      error: expect.stringContaining("SPEC_CHECK_WAVE marker not found"),
    });
    expect(store.current().wave_gates["3"]).toMatchObject({ blocked: false });
    expect(store.current().wave_gates["1"]).toBeUndefined();
  });

  it("rejects exact reserved evidence after the bound plan bytes change", async () => {
    const root = canonicalTempDir("loom-pi-spec-byte-drift-");
    const specPath = join(root, "spec.md");
    const planPath = join(root, "plan.md");
    writeFileSync(specPath, "spec");
    writeFileSync(planPath, "plan before");
    const specDigest = parseArtifactDigest(createHash("sha256").update("spec").digest("hex"));
    const planDigest = parseArtifactDigest(createHash("sha256").update("plan before").digest("hex"));
    if (!specDigest.ok || !planDigest.ok) throw new Error("invalid document digest fixture");
    const state = parsedGraph(graph({
      spec_file: specPath,
      plan_file: planPath,
      current_wave: 1,
      active_wave_gate: {
        schemaVersion: 1, kind: "active-wave-gate", runId: WAVE_RUN_ID, wave: 1,
        authorityDigest: WAVE_AUTHORITY_DIGEST, revision: 1, terminalOutcome: null,
      },
      wave_review_epoch: {
        runId: WAVE_RUN_ID, wave: 1, batchEpoch: WAVE_BATCH_EPOCH,
        specCheckDocuments: {
          spec: { path: specPath, contentDigest: specDigest.value },
          plan: { path: planPath, contentDigest: planDigest.value },
        },
        specCheckSlotAuthority: { slot_id: "wave-slot:spec-check", attempted: 1 },
      },
    }));
    const authority = currentPiSpecCheckAuthority(state);
    if (authority === null) throw new Error("spec-check fixture lacks authority");
    const store = fakeStore(state);
    writeFileSync(planPath, "plan after");
    try {
      const applied = await applySpecCheckPiResult({
        store,
        result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter()) }),
        reservedSlot: slot({ agentType: "spec-check-invoker", taskId: null, specCheckAuthority: authority }),
        now: NOW,
        projectBoundary: projectBoundaryAt(root),
      });

      expect(applied.processingErrors).toEqual([
        expect.stringContaining("spec/plan bytes do not match"),
      ]);
      expect(store.current().spec_check).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a stale reserved slot/attempt without changing current Wave state", async () => {
    const stale = graphWithSpecCheckAuthority(1);
    const current = graphWithSpecCheckAuthority(2);
    const store = fakeStore(current.state);

    const applied = await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter({ wave: 2, critical: BLOCKER })) }),
      reservedSlot: stale.reservedSlot,
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("does not match current"),
    ]);
    expect(store.current()).toEqual(current.state);
  });

  it("refuses a Pi report that falls below the floor its epoch recorded", async () => {
    // The gap this closes: every Pi fixture used an epoch with no recorded
    // floor, so the transport's enforcement was never once exercised - the
    // suite would have stayed green with the floor argument removed entirely.
    const fixture = graphWithSpecCheckAuthority(1, settledFloor(2));
    const store = fakeStore(fixture.state);
    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter()) }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().spec_check).toMatchObject({
      verdict: "EVIDENCE_CAPTURE_FAILED",
      cause: "settled-floor",
    });
    expect(String(store.current().spec_check?.error))
      .toContain("the Requirement Coverage Projection settled 2");
  });

  it("accepts a Pi report that meets the floor its epoch recorded", async () => {
    const fixture = graphWithSpecCheckAuthority(1, settledFloor(1));
    const store = fakeStore(fixture.state);
    await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter({ critical: BLOCKER })) }),
      reservedSlot: fixture.reservedSlot,
      now: NOW,
    });

    expect(store.current().spec_check).toMatchObject({ verdict: "BLOCKED", critical_count: 1 });
  });

  it("rejects unreserved spec-check evidence without mutating protected state", async () => {
    const current = graphWithSpecCheckAuthority();
    const store = fakeStore(current.state);

    const applied = await applySpecCheckPiResult({
      store,
      result: result({ agent: "spec-check-invoker", messages: assistantText(specCheckFooter()) }),
      reservedSlot: undefined,
      now: NOW,
    });

    expect(applied.processingErrors).toEqual([
      expect.stringContaining("no exact reserved Wave slot/attempt authority"),
    ]);
    expect(store.current()).toEqual(current.state);
  });
});

describe("unauthorizedImplementationOutcome — pure over the executing Tasks", () => {
  const preserved = (count: number) =>
    `loom(pi): the child ended without exact implementation attempt authority — ${count} executing attempt(s) preserved`;
  const nothingSettled =
    "loom(pi): the child ended without implementation attempt authority and no Task is executing — nothing settled";
  const unrecorded = `${nothingSettled}; its Task status was NOT recorded`;

  it.each([
    ["failed", ["T1"], { processingErrors: [preserved(1)], log: [preserved(1)] }],
    ["completed", ["T1"], { processingErrors: [preserved(1)], log: [preserved(1)] }],
    ["completed", ["T1", "T2"], { processingErrors: [preserved(2)], log: [preserved(2)] }],
    ["failed", [], { processingErrors: [], log: [nothingSettled] }],
    ["completed", [], { processingErrors: [unrecorded], log: [unrecorded] }],
  ] as const)("a %s result with executing %j", (end, executing, expected) => {
    expect(unauthorizedImplementationOutcome(end, "the child ended", executing)).toEqual(expected);
  });
});

describe("applyImplementationPiResult", () => {
  /** A repository probe pointed at a root, with `isRepo` under test control. */
  const repositoryAt = (root: string, isRepo = true) => ({ root: () => attemptRootAt(resolveBaseDirectory(root)), isRepo: () => isRepo });

  /**
   * Run `body` against a fresh Git repository whose one committed file is an
   * empty test at `testPath`, as the project directory; the prior project
   * directory is restored and the repository removed afterwards.
   */
  const withCommittedTestRepository = async (
    prefix: string,
    testPath: string,
    body: (repositoryRoot: ResolvedBaseDirectory) => Promise<void>,
  ): Promise<void> => {
    const repositoryRoot = canonicalTempDir(prefix);
    const previousProjectDir = process.env.CLAUDE_PROJECT_DIR;
    mkdirSync(join(repositoryRoot, dirname(testPath)), { recursive: true });
    execFileSync("git", ["init"], { cwd: repositoryRoot, stdio: "ignore" });
    writeFileSync(join(repositoryRoot, testPath), "export {};\n");
    execFileSync("git", ["add", testPath], { cwd: repositoryRoot, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=Loom Tests", "-c", "user.email=loom@example.test", "commit", "-m", "baseline"],
      { cwd: repositoryRoot, stdio: "ignore" },
    );
    process.env.CLAUDE_PROJECT_DIR = repositoryRoot;
    try {
      await body(repositoryRoot);
    } finally {
      if (previousProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = previousProjectDir;
      rmSync(repositoryRoot, { recursive: true, force: true });
    }
  };

  /** A test body the child wrote: one new test method with one assertion. */
  const ONE_NEW_TEST = 'export {};\n\n  it("covers the change", () => {\n    expect(true).toBe(true);\n  });\n';

  const implementationGraph = (taskOverrides: Record<string, unknown> = {}): TaskGraph => {
    const base = graph({ executing_tasks: ["T1"] });
    const overridden = { ...base.tasks[0]!, ...taskOverrides } as TaskGraph["tasks"][number];
    const attemptBaseline = overridden.attempt_artifact_baseline;
    const task = taskFixture({
      ...overridden,
      ...(!("proof" in taskOverrides)
        ? {
            proof: derivePendingTaskProof({
              declaredArtifactExpectation: "changed",
              verificationPolicy: taskVerificationPolicy(overridden),
              declaredArtifacts: overridden.file_list ?? [],
            }),
          }
        : {}),
      ...(attemptBaseline?.length === 0 && (overridden.file_list?.length ?? 0) > 0
        ? {
            attempt_artifact_baseline: overridden.file_list!.map((artifact) => ({
              artifact,
              snapshot: { kind: "missing" as const },
            })),
          }
        : {}),
    });
    return { ...base, tasks: [task] } as TaskGraph;
  };

  const modernize = (state: TaskGraph, root: ResolvedBaseDirectory, reservationId: string): Readonly<{
    graph: TaskGraph;
    reservedSlot: NonNullable<Parameters<typeof applyImplementationPiResult>[0]["reservedSlot"]>;
  }> => {
    const task = state.tasks[0]!;
    const attemptScope = [...new Set([...(task.file_list ?? []), ...(task.files_modified ?? [])])];
    const artifactBaseline = captureDeclaredArtifactBaseline(root, task.file_list ?? []);
    const attemptBaseline = captureDeclaredArtifactBaseline(root, attemptScope);
    const repositoryBaseline = captureRepositoryChangeBaseline(root);
    const authority = createImplementationAttemptAuthority({
      taskId: task.id,
      wave: task.wave,
      semanticAttempt: 1,
      reservationId,
      headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      reservedAt: "2026-08-24T00:00:00.000Z",
      taskScopeBaseline: attemptBaseline,
      dirtySetBaseline: repositoryBaseline,
    });
    if (!authority.ok) throw new Error(authority.error.errors.join("; "));
    // Protocol-2 lineage fields are part of every modern registration; the
    // settlement parse refuses a receipt-bearing Task without them.
    const admission = authorizeImplementationSpawn({ id: task.id }, "Task ID: T1", undefined);
    if (!admission.ok) throw new Error(admission.error);
    return {
      graph: {
        ...state,
        executing_tasks: [task.id],
        tasks: [taskFixture({
          ...task,
          status: "pending",
          proof: derivePendingTaskProof({
            declaredArtifactExpectation: "changed",
            verificationPolicy: taskVerificationPolicy(task),
            declaredArtifacts: task.file_list ?? [],
          }),
          revalidation_required: undefined,
          artifact_baseline: artifactBaseline,
          attempt_artifact_baseline: attemptBaseline,
          attempt_repository_baseline: repositoryBaseline,
          active_implementation_attempt: authority.value,
          active_implementation_context: createImplementationAttemptContext({
            authority: authority.value,
            prompt: "Task ID: T1",
            admission,
          }),
          implementation_retry_protocol: 2,
          implementation_retry_history_start: 0,
          reserved_at: authority.value.reservedAt,
        })],
      },
      reservedSlot: slot({
        agentType: "code-implementer-agent",
        taskId: task.id,
        implementationAuthority: authority.value,
      }),
    };
  };

  it("preserves parallel execution authority and reports an unbound successful result", async () => {
    const store = fakeStore(parallelExecutingGraph());

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "implementation result" }),
      reservedSlot: undefined,
    });

    expect(store.current().executing_tasks).toEqual(["T1", "T2"]);
    expect(applied.processingErrors).toEqual([
      expect.stringContaining("without exact implementation attempt authority — 2 executing attempt(s) preserved"),
    ]);
  });

  // A completed result with no authority is finished work no Task status
  // records (a duplicate or late result after its slot was retired): it must
  // reach Pi as a processing error, never pass as a clean result.
  it.each([
    ["no reservation", undefined],
    ["a reservation that carries no attempt authority", slot({ agentType: "code-implementer-agent", taskId: "T1" })],
  ] as const)("reports a completed result with %s as unrecorded when no Task is executing", async (_name, reservedSlot) => {
    const idle = { ...implementationGraph(), executing_tasks: [] };
    const store = fakeStore(idle);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: assistantText("Done.") }),
      reservedSlot,
    });

    const unrecorded = "loom(pi): code-implementer-agent completed without implementation attempt authority and " +
      "no Task is executing — nothing settled; its Task status was NOT recorded";
    expect(store.current()).toEqual(parsedGraph(idle));
    expect(applied).toEqual({ processingErrors: [unrecorded], log: [unrecorded] });
  });

  it("preserves an executing attempt a completed result's authority-less reservation does not hold", async () => {
    const executing = parallelExecutingGraph();
    const store = fakeStore(executing);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: assistantText("Done.") }),
      reservedSlot: slot({ agentType: "code-implementer-agent", taskId: "T1" }),
    });

    expect(store.current()).toEqual(parsedGraph(executing));
    expect(applied.processingErrors).toEqual([
      "loom(pi): code-implementer-agent completed without exact implementation attempt authority — " +
        "2 executing attempt(s) preserved",
    ]);
  });

  it("retires an exact modern reservation from an already-completed Task", async () => {
    const verificationPolicy = {
      regression: { kind: "waived" as const, reason: "documentation-only" as const },
      newTests: { kind: "waived" as const, reason: "existing-tests-sufficient" as const },
    };
    const proof = evaluateTaskProof(
      { declaredArtifactExpectation: "changed", verificationPolicy, declaredArtifacts: [] },
      observedEvidence({ taskCompleted: true, filesModified: [], newTestsWritten: false }),
    );
    if (proof.state !== "satisfied") throw new Error("completed cleanup fixture must be satisfied");
    const modern = modernize(implementationGraph({
      file_list: [],
      verification_policy: {
        regression: verificationPolicy.regression,
        new_tests: verificationPolicy.newTests,
      },
    }), resolveBaseDirectory(process.cwd()), "pi-completed-modern-cleanup");
    const authority = implementationAuthorityOf(modern.reservedSlot);
    if (authority === null || authority === undefined) throw new Error("modern cleanup authority missing");
    const prompt = "Task ID: T1";
    const admission = authorizeImplementationSpawn({ id: "T1" }, prompt, undefined);
    if (!admission.ok) throw new Error(admission.error);
    const context = createImplementationAttemptContext({ authority, prompt, admission });
    const completed: TaskGraph = {
      ...modern.graph,
      tasks: modern.graph.tasks.map((task) => taskFixture({
        ...task,
        status: "completed",
        proof,
        revalidation_required: undefined,
        active_implementation_context: context,
        repository_baseline: task.attempt_repository_baseline,
      })),
    };
    const store = fakeStore(completed);
    const failedStore = fakeStore(completed);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: [] }),
      reservedSlot: modern.reservedSlot,
    });

    expect(applied.processingErrors).toEqual([]);
    expect(applied.log.join("\n")).toContain("retired exact completed/missing reservation");
    expect(store.current().executing_tasks).toEqual([]);
    expect(store.current().tasks[0]).toMatchObject({ status: "completed", proof });
    expect(store.current().tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(store.current().tasks[0]?.active_implementation_context).toBeUndefined();
    expect(store.current().tasks[0]?.attempt_artifact_baseline).toBeUndefined();
    expect(store.current().tasks[0]?.attempt_repository_baseline).toBeUndefined();
    expect(store.current().tasks[0]?.repository_baseline).toBeUndefined();
    expect(store.current().tasks[0]).not.toHaveProperty("unresolved_repository_paths");

    const failed = await applyFailedPiResult({
      store: failedStore,
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", exitCode: 1 }),
      reservedSlot: modern.reservedSlot,
      now: NOW,
    });
    expect(failed.processingErrors).toEqual([]);
    expect(failedStore.current().executing_tasks).toEqual([]);
    expect(failedStore.current().tasks[0]?.status).toBe("completed");
    expect(failedStore.current().tasks[0]?.active_implementation_attempt).toBeUndefined();
    expect(failedStore.current().tasks[0]?.active_implementation_context).toBeUndefined();
    expect(failedStore.current().tasks[0]?.repository_baseline).toBeUndefined();
    expect(failedStore.current().tasks[0]).not.toHaveProperty("unresolved_repository_paths");
  });


  /**
   * A Pi run with no structured test evidence records no test result, which
   * the wave gate rejects, so a null structured verdict is a latent blocker
   * the operator should hear about at the point it happens.
   */
  it("explains a well-formed transcript that produced no structured test evidence", async () => {
    const modern = modernize(implementationGraph({ attempt_artifact_baseline: [] }), resolveBaseDirectory(process.cwd()), "pi-no-structured");
    const store = fakeStore(modern.graph);
    const outcome = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd(), false),
      agentType: "code-implementer-agent",
      result: result({
        agent: "code-implementer-agent",
        messages: assistantText("I made the change but ran no tests."),
      }),
      reservedSlot: modern.reservedSlot,
    });

    const logged = outcome.log.join("\n");
    expect(logged).toContain("produced no structured test evidence");
    expect(logged).toContain("no Bash call was classified as a test run");
    expect(logged).toContain("the wave gate will reject it");
    expect(logged).toContain("repository probe for T1 reports a non-Git working directory");
  });

  it("records no test result for a pass-looking non-test command and blocks regression-required completion", async () => {
    const modern = modernize(implementationGraph({
      file_list: [],
      attempt_artifact_baseline: [],
      verification_policy: {
        regression: { kind: "required" },
        new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
      },
    }), resolveBaseDirectory(process.cwd()), "pi-regex-fallback");
    const store = fakeStore(modern.graph);

    await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({
        agent: "code-implementer-agent",
        messages: [{
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "call-unclassified-fallback",
            name: "bash",
            arguments: { command: "printf '1 passing\\n'" },
          }],
        }, {
          role: "toolResult",
          toolCallId: "call-unclassified-fallback",
          toolName: "bash",
          isError: false,
          content: [{ type: "text", text: "  1 passing\n" }],
        }],
      }),
      reservedSlot: modern.reservedSlot,
    });

    const task = store.current().tasks[0]!;
    // Output that reads like a pass, from a command no classifier calls a test
    // run, proves nothing: no result is recorded, not a degraded one.
    expect(task.test_result).toBeUndefined();
    expect(task.test_evidence).toBeUndefined();
    expect(task.status).toBe("pending");
    expect(task.proof).toMatchObject({ state: "failed" });
    // Exact authority observes the completion; the missing result alone fails the regression duty.
    expect(task.proof.state === "failed" ? task.proof.failures : []).toEqual([
      { kind: "test-result-missing" },
    ]);
  });

  it("accepts structured regression evidence while explicit policy waives only new tests", async () => {
    const modern = modernize(implementationGraph({
      file_list: [],
      attempt_artifact_baseline: [],
      verification_policy: {
        regression: { kind: "required" },
        new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
      },
    }), resolveBaseDirectory(process.cwd()), "pi-structured-regression");
    const store = fakeStore(modern.graph);

    await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({
        agent: "code-implementer-agent",
        messages: structuredBashPass(),
      }),
      reservedSlot: modern.reservedSlot,
    });

    const task = store.current().tasks[0]!;
    expect(task.status).toBe("implemented");
    expect(task.new_test_observation).toMatchObject({
      kind: "not-written",
      written: false,
      evidence: expect.stringContaining("verification_policy.new_tests waived: existing-tests-sufficient"),
    });
    expect(task.proof?.obligations).toEqual([
      { kind: "task-completed" },
      { kind: "regression-test-pass" },
    ]);
    expect(task.proof?.state).toBe("satisfied");
    if (task.proof?.state === "satisfied") {
      expect(task.proof.evidence).toContainEqual({
        kind: "regression-test-pass",
        provenance: "pi-structured",
        verdict: "untrusted-pass",
        label: expect.stringMatching(/^pi-structured: /),
      });
      expect(task.proof.evidence).not.toContainEqual(expect.objectContaining({ kind: "new-tests" }));
    }
  });

  it("excludes the exact custom State File through the production Pi settlement adapter", async () => {
    const repositoryRoot = canonicalTempDir("loom-pi-custom-state-authority-");
    const statePath = join(repositoryRoot, ".loom-state", "custom-task-graph.json");
    mkdirSync(join(repositoryRoot, ".loom-state"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
    execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: repositoryRoot });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: repositoryRoot });
    writeFileSync(statePath, "baseline state bytes\n");
    execFileSync("git", ["add", ".loom-state/custom-task-graph.json"], { cwd: repositoryRoot });
    execFileSync("git", ["commit", "--quiet", "-m", "state baseline"], { cwd: repositoryRoot });

    try {
      const modern = modernize(implementationGraph({
        file_list: [],
        verification_policy: {
          regression: { kind: "waived", reason: "documentation-only" },
          new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
        },
      }), repositoryRoot, "pi-custom-state-authority");
      const store = fakeStore(modern.graph);
      writeFileSync(statePath, "engine-updated state bytes\n");

      const applied = await applyImplementationPiResult({
        store,
        repository: repositoryAt(repositoryRoot),
        authoritativeStatePath: statePath,
        agentType: "code-implementer-agent",
        result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: [] }),
        reservedSlot: modern.reservedSlot,
      });

      expect(applied.processingErrors).toEqual([]);
      expect(store.current().tasks[0]).toMatchObject({
        status: "implemented",
        implementation_attempt_history: [{ transition: "implemented" }],
      });
      expect(store.current().tasks[0]).not.toHaveProperty("unresolved_repository_paths");
    } finally {
      rmSync(repositoryRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["wrong", "Task ID: T2", "T2"],
    ["missing", "implementation completed", "missing"],
  ] as const)("infrastructure-settles an exact reserved slot when returned Task identity is %s", async (label, returnedTask, returnedId) => {
    const modern = modernize(implementationGraph({
      file_list: [],
      verification_policy: {
        regression: { kind: "waived", reason: "documentation-only" },
        new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
      },
    }), resolveBaseDirectory(process.cwd()), `pi-result-task-${label}`);
    const store = fakeStore(modern.graph);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({
        agent: "code-implementer-agent",
        task: returnedTask,
        messages: structuredBashPass(),
      }),
      reservedSlot: modern.reservedSlot,
    });

    expect(applied.processingErrors).toEqual([
      `Pi result Task identity mismatch: returned=${returnedId}, reserved=T1`,
    ]);
    expect(store.current().executing_tasks).toEqual([]);
    expect(store.current().tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      implementation_attempt_history: [{
        authorityDigest: implementationAuthorityOf(modern.reservedSlot)?.authorityDigest,
        transition: "infrastructure-blocked",
      }],
    });
    expect(store.current().tasks[0]?.test_result).toBeUndefined();
  });

  // A transcript that is not a Pi message array is the harness's fault: the
  // exact attempt is released as infrastructure-blocked and reaches Pi as a
  // processing error.
  it.each([
    ["malformed transcript", "not a message array", /^Pi transcript evidence capture failed: \S/],
  ] as const)("infrastructure-settles an exact reserved slot on unusable evidence: %s", async (label, messages, pattern) => {
    const modern = modernize(implementationGraph({
      file_list: [],
      verification_policy: {
        regression: { kind: "waived", reason: "documentation-only" },
        new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
      },
    }), resolveBaseDirectory(process.cwd()), `pi-infra-${label.replaceAll(" ", "-")}`);
    const store = fakeStore(modern.graph);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages }),
      reservedSlot: modern.reservedSlot,
    });

    expect(applied.processingErrors).toEqual([expect.stringMatching(pattern)]);
    expect(applied.log).toContain(`loom(pi): ${applied.processingErrors[0]}`);
    // The renderer adds the log prefix once; the reason carries none of its own.
    expect(applied.log.filter((line) => line.includes("loom(pi): loom(pi)"))).toEqual([]);
    expect(store.current().executing_tasks).toEqual([]);
    expect(store.current().tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      implementation_attempt_history: [{
        authorityDigest: implementationAuthorityOf(modern.reservedSlot)?.authorityDigest,
        transition: "infrastructure-blocked",
      }],
    });
    expect(store.current().tasks[0]?.test_result).toBeUndefined();
  });

  const documentationOnly = {
    file_list: [],
    verification_policy: {
      regression: { kind: "waived", reason: "documentation-only" },
      new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
    },
  };

  it("settles a write target outside the repository as the agent's own fault, consuming semantic attempt 1 (ADR-0130)", async () => {
    const modern = modernize(implementationGraph(documentationOnly), resolveBaseDirectory(process.cwd()), "pi-agent-fault-unsafe-path");
    const store = fakeStore(modern.graph);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: [writeCall("../outside.ts")] }),
      reservedSlot: modern.reservedSlot,
    });

    // An agent fault is a judged outcome, not a processing error: it settles a retry.
    expect(applied.processingErrors).toEqual([]);
    const detail = "modified-file evidence for T1: Pi transcript files_modified[0] must identify a file inside the repository: ../outside.ts";
    expect(applied.log).toContain(`loom(pi): T1 settlement: retry-required: agent-fault (unsafe-write-path: ${detail})`);
    expect(applied.log.join("\n")).toContain("produced no structured test evidence");
    expect(applied.log).toContain(
      "loom(pi): the agent's own fault consumed semantic attempt 1 of T1; its retry's appendix names the fault",
    );
    expect(store.current().executing_tasks).toEqual([]);
    expect(store.current().tasks[0]).toMatchObject({
      status: "pending",
      revalidation_required: true,
      retry_count: 1,
      implementation_attempt_history: [{
        authorityDigest: implementationAuthorityOf(modern.reservedSlot)?.authorityDigest,
        transition: "retry-required",
        semanticAttempt: 1,
        consumesSemanticAttempt: true,
        failureKinds: [`agent-fault:unsafe-write-path: ${detail}`],
      }],
    });
  });

  it("ignores a result whose Task the graph no longer holds, and changes nothing", async () => {
    const modern = modernize(implementationGraph(documentationOnly), resolveBaseDirectory(process.cwd()), "pi-task-gone");
    const store = fakeStore(graphFixture([taskFixture({ id: "T2", description: "another", agent: "code-implementer-agent", wave: 1, depends_on: [] })]));
    const before = store.current();

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1" }),
      reservedSlot: modern.reservedSlot,
    });
    expect(applied.log.join("\n")).toContain("T1 result ignored (stale)");
    expect(store.current()).toEqual(before);
  });

  it("escalates at the Environment Block Cap through the Pi settlement path, naming the fix and the remediate command (ADR-0130)", async () => {
    const root = resolveBaseDirectory(process.cwd());
    const first = modernize(implementationGraph(documentationOnly), root, "pi-environment-cap-1");
    const store = fakeStore(first.graph);
    const outcomes: PiResultOutcome[] = [];
    for (let block = 1; block <= ENVIRONMENT_BLOCK_CAP; block += 1) {
      // Each next dispatch reserves a fresh attempt on the Task the last block released.
      const modern = block === 1 ? first : modernize(store.current(), root, `pi-environment-cap-${block}`);
      await store.updateAndReturn(() => ({ state: modern.graph, value: null }));
      outcomes.push(await applyImplementationPiResult({
        store,
        repository: repositoryAt(process.cwd()),
        agentType: "code-implementer-agent",
        result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: "not a message array" }),
        reservedSlot: modern.reservedSlot,
      }));
    }

    const history = store.current().tasks[0]?.implementation_attempt_history ?? [];
    expect(history.map(({ transition, consumesSemanticAttempt }) => [transition, consumesSemanticAttempt]))
      .toEqual(Array.from({ length: ENVIRONMENT_BLOCK_CAP }, () => ["infrastructure-blocked", false]));
    const terminal = history[ENVIRONMENT_BLOCK_CAP - 1]!.receiptId;
    expect(outcomes[0]?.log).toContain(
      "loom(pi): T1 may be dispatched again; 2 more consecutive environment block(s) escalate it. " +
      "If the block persists, fix transcript-malformed: the harness transcript is malformed or truncated; check the harness and the transcript file",
    );
    const last = outcomes[ENVIRONMENT_BLOCK_CAP - 1]!;
    expect(last.processingErrors).toEqual([expect.stringMatching(/^Pi transcript evidence capture failed: /u)]);
    expect(last.log).toContainEqual(expect.stringContaining(
      `environment block 3 of 3 on semantic attempt 1: the Environment Block Cap is reached and the Task is escalated at terminal receipt ${terminal}`,
    ));
    expect(last.log).toContainEqual(expect.stringContaining(
      `T1 is escalated: after fixing each environment fault (transcript-malformed: the harness transcript is malformed or truncated; ` +
      `check the harness and the transcript file), remediate it: helper orchestration remediate --task 'T1' --receipt '${terminal}'`,
    ));
    expect(deriveImplementationRetryDisposition(store.current().tasks[0]!, undefined))
      .toMatchObject({ kind: "escalated", cause: "environment-blocks-exhausted", receiptId: terminal });
  });

  // A failed new-test collection is an observation the shell could not make:
  // the exact settlement must report it to Pi as a processing error and
  // release the attempt as infrastructure-blocked, never pass silently.
  it("reports a new-test collection failure as a processing error and releases the exact attempt", async () => {
    const testPath = "tests/uncollectable.test.ts";
    await withCommittedTestRepository("loom-pi-new-tests-uncollectable-", testPath, async (repositoryRoot) => {
      const modern = modernize(implementationGraph({
        file_list: [testPath],
        attempt_artifact_baseline: [],
        // A revision Git cannot resolve: the new-test diff since it fails.
        start_sha: "not-a-git-revision",
        verification_policy: {
          regression: { kind: "waived", reason: "documentation-only" },
          new_tests: { kind: "required" },
        },
      }), repositoryRoot, "pi-new-tests-uncollectable");
      const store = fakeStore(modern.graph);
      writeFileSync(join(repositoryRoot, testPath), ONE_NEW_TEST);

      const applied = await applyImplementationPiResult({
        store,
        repository: repositoryAt(repositoryRoot),
        agentType: "code-implementer-agent",
        result: result({ agent: "code-implementer-agent", messages: [writeCall(testPath)] }),
        reservedSlot: modern.reservedSlot,
      });

      expect(applied.processingErrors).toEqual([
        expect.stringMatching(/^Pi new-test observation unavailable: diff-since: .*not-a-git-revision/),
      ]);
      expect(applied.log).toContain(`loom(pi): ${applied.processingErrors[0]}`);
      expect(store.current().executing_tasks).toEqual([]);
      expect(store.current().tasks[0]).toMatchObject({
        status: "pending",
        revalidation_required: true,
        implementation_attempt_history: [{
          authorityDigest: implementationAuthorityOf(modern.reservedSlot)?.authorityDigest,
          transition: "infrastructure-blocked",
        }],
      });
      expect(store.current().tasks[0]?.active_implementation_attempt).toBeUndefined();
      expect(store.current().tasks[0]?.new_test_observation).toBeUndefined();
    });
  });

  it("preserves a replacement when a stale successful Pi authority arrives", async () => {
    const first = modernize(implementationGraph({ file_list: [] }), resolveBaseDirectory(process.cwd()), "pi-stale-first");
    const replacement = modernize(first.graph, resolveBaseDirectory(process.cwd()), "pi-stale-replacement");
    const store = fakeStore(replacement.graph);

    const applied = await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: structuredBashPass() }),
      reservedSlot: first.reservedSlot,
    });

    expect(applied.log.join("\n")).toContain("result ignored (stale)");
    expect(store.current().tasks[0]?.active_implementation_attempt).toEqual(
      implementationAuthorityOf(replacement.reservedSlot),
    );
    expect(store.current().executing_tasks).toEqual(["T1"]);
    expect(store.current().tasks[0]?.implementation_attempt_history ?? []).toEqual([]);
  });

  it("preserves spec-check, tests, and reviews when exact successful application changed no bytes", async () => {
    const base = implementationGraph({
      file_list: [],
      review_status: "passed",
      verification_policy: {
        regression: { kind: "waived", reason: "documentation-only" },
        new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
      },
    });
    const modern = modernize({
      ...base,
      spec_check: capturedSpecCheck({ wave: 1, runAt: NOW, criticalFindings: [] }),
      wave_gates: {
        "1": { impl_complete: false, tests_passed: true, reviews_complete: true, blocked: false },
      },
    }, resolveBaseDirectory(process.cwd()), "pi-no-change-preserves-green");
    const store = fakeStore(modern.graph);

    await applyImplementationPiResult({
      store,
      repository: repositoryAt(process.cwd()),
      agentType: "code-implementer-agent",
      result: result({ agent: "code-implementer-agent", task: "Task ID: T1", messages: [] }),
      reservedSlot: modern.reservedSlot,
    });

    expect(store.current().tasks[0]).toMatchObject({ status: "implemented", review_status: "passed" });
    expect(store.current().spec_check).toMatchObject({ verdict: "PASSED" });
    expect(store.current().wave_gates["1"]).toMatchObject({
      impl_complete: true,
      tests_passed: true,
      reviews_complete: true,
    });
  });

  it("collects new-test evidence from the linked worktree rather than the Pi process checkout", async () => {
    const ambient = canonicalTempDir("loom-pi-ambient-");
    const worktree = canonicalTempDir("loom-pi-worktree-");
    const priorProjectDir = process.env.CLAUDE_PROJECT_DIR;
    const testPath = "tests/linked-worktree.test.ts";
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: ambient });
      mkdirSync(join(ambient, "tests"));
      writeFileSync(join(ambient, testPath), "export {};\n");
      execFileSync("git", ["add", testPath], { cwd: ambient });
      execFileSync("git", ["-c", "user.name=Loom Tests", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "baseline"], { cwd: ambient });
      execFileSync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: ambient });
      process.env.CLAUDE_PROJECT_DIR = ambient;
      const modern = modernize(implementationGraph({
        file_list: [testPath],
        attempt_artifact_baseline: [],
        verification_policy: {
          regression: { kind: "waived", reason: "documentation-only" },
          new_tests: { kind: "required" },
        },
      }), worktree, "pi-linked-worktree");
      const store = fakeStore(modern.graph);
      writeFileSync(join(worktree, testPath), 'export {};\n\nit("observes the worktree", () => {\n  expect(true).toBe(true);\n});\n');

      const applied = await applyImplementationPiResult({
        store,
        repository: repositoryAt(worktree),
        agentType: "code-implementer-agent",
        result: result({ agent: "code-implementer-agent", messages: [writeCall(testPath)] }),
        reservedSlot: modern.reservedSlot,
      });
      expect(applied.processingErrors).toEqual([]);
      expect(store.current().tasks[0]?.new_test_observation).toMatchObject({
        kind: "written", written: true,
        evidence: expect.stringContaining("1 new test methods, 1 assertions"),
      });
      expect(store.current().tasks[0]?.status).toBe("implemented");
      expect(readFileSync(join(ambient, testPath), "utf8")).toBe("export {};\n");
    } finally {
      if (priorProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = priorProjectDir;
      rmSync(worktree, { recursive: true, force: true });
      rmSync(ambient, { recursive: true, force: true });
    }
  });

  it("accepts attributed new-test evidence without regression evidence when explicit policy waives only regression", async () => {
    const testPath = "tests/inverse-policy.test.ts";
    await withCommittedTestRepository("loom-pi-inverse-policy-", testPath, async (repositoryRoot) => {
      const modern = modernize(implementationGraph({
        file_list: [testPath],
        attempt_artifact_baseline: [],
        verification_policy: {
          regression: { kind: "waived", reason: "documentation-only" },
          new_tests: { kind: "required" },
        },
      }), repositoryRoot, "pi-inverse-policy");
      const store = fakeStore(modern.graph);
      writeFileSync(join(repositoryRoot, testPath), ONE_NEW_TEST);

      await applyImplementationPiResult({
        store,
        repository: repositoryAt(repositoryRoot),
        agentType: "code-implementer-agent",
        result: result({
          agent: "code-implementer-agent",
          messages: [writeCall(testPath)],
        }),
        reservedSlot: modern.reservedSlot,
      });

      const task = store.current().tasks[0]!;
      // The child ran no test command: no test result is recorded, and the
      // waived regression duty does not need one.
      expect(task.test_result).toBeUndefined();
      expect(task.new_test_observation).toMatchObject({
        kind: "written",
        written: true,
        evidence: expect.stringContaining("1 new test methods, 1 assertions"),
      });
      expect(task.status).toBe("implemented");
      expect(task.proof?.obligations).toEqual([
        { kind: "task-completed" },
        { kind: "new-tests" },
        { kind: "declared-artifact-changed", artifact: testPath },
      ]);
      expect(task.proof?.state).toBe("satisfied");
      if (task.proof?.state === "satisfied") {
        expect(task.proof.evidence).toContainEqual({
          kind: "new-tests",
          detail: expect.stringContaining("1 new test methods, 1 assertions"),
        });
        expect(task.proof.evidence).not.toContainEqual(
          expect.objectContaining({ kind: "regression-test-pass" }),
        );
      }
    });
  });
});
