/**
 * `tool_result` settlement against a reservation held in memory, outside
 * orchestration (no task graph, no run directory), over a temporary roster
 * directory: the reservation is parsed against the session that owns the
 * batch before any stage reads it, so roster entries are removed under one
 * session — and a reservation naming another session is refused as a
 * processing error rather than released under the wrong one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { checkoutMoveBetween, type BatchDispatchRefusal, type RefusedSlots } from "../../src/core/checkout-move";
import { dirname, join } from "node:path";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";
import { FILE_PHASE_END_BLOCK_COUNTER } from "../../src/handlers/subagent-stop/stop-block-counters";
import { childStopKey, childStopPath, keepChildStop, readChildStop, type KeptChildStop } from "../../../pi/child-stop-record";
import { NO_HOLDS, oneMoreHold } from "../../src/core/open-stop-checks";
import { piGrantedAgentId } from "../../../pi/write-grant";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { singleTaskPayload } from "../fixtures/decompose-capture";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import type { TaskGraph } from "../../src/types";
import {
  inertEmissionLaunchBridge,
  parentSessionsHoldingActive,
  reviewerReservationNaming,
  settleEmptyBatch,
} from "../fixtures/held-spawn-batch";
import { fsSessionRegistry } from "../../src/machine";
import { dispatchPiSubagentStop, issuedGrantTokens, type PiSubagentStopPorts } from "../../../pi/subagent-stop";
import { createPiParentSessions, legacyReservationItem, type PiSpawnReservation } from "../../../pi/spawn-reservation";
import { createTrustedReviewWitnesses } from "../../../pi/trusted-review-witness";
import { piDurableClaimReleasePorts } from "../../../pi/spawn-claim-shell";
import { agentIdOf, sessionIdOf } from "../fixtures/machine-identities";
import { graphFixture } from "../fixtures/task-lifecycle";

const ENV_KEYS = ["LOOM_SUBAGENT_DIR", "LOOM_ORCHESTRATION_RUNS_ROOT", "LOOM_ORCHESTRATION_RUN_DIR", "LOOM_STATE_PATH", "CLAUDE_PROJECT_DIR"] as const;
let root: string;
let previous: ReadonlyArray<readonly [string, string | undefined]>;

beforeEach(() => {
  root = canonicalTempDir("loom-pi-subagent-stop-");
  previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  delete process.env.LOOM_ORCHESTRATION_RUNS_ROOT;
  delete process.env.LOOM_ORCHESTRATION_RUN_DIR;
});

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const owner = sessionIdOf("subagent-stop-owner");
const otherSession = sessionIdOf("subagent-stop-other");
const toolCallId = "call-stop-1";
const rosterId = agentIdOf("pi-subagent-stop-roster-0");

/** An ad-hoc reservation of one reviewer slot with no Task identity, naming
 *  `sessionId`: nothing in it is gate-owned, so settlement only releases. */
const reservationNaming = (sessionId: typeof owner): PiSpawnReservation =>
  reviewerReservationNaming(sessionId, [rosterId], null);

/** The owner session holding `reservation` (and one grant) for the tool
 *  call, with its roster entry marked active under the owner. */
const ownerHolding = async (reservation: PiSpawnReservation) => {
  const parentSessions = await parentSessionsHoldingActive(owner, toolCallId, reservation);
  const ports: PiSubagentStopPorts = {
    parentSessions,
    emissionLaunchBridge: inertEmissionLaunchBridge,
    reviewWitnesses: createTrustedReviewWitnesses(),
    durableClaimReleases: piDurableClaimReleasePorts,
  };
  return { parentSessions, ports };
};

const settle = (ports: PiSubagentStopPorts) => settleEmptyBatch(owner, toolCallId, ports);

describe("dispatchPiSubagentStop — the reservation is owned before it is settled", () => {
  it("settles a reservation naming its owner, removing its roster entry under the owner and owing nothing", async () => {
    const { parentSessions, ports } = await ownerHolding(reservationNaming(owner));
    expect(await settle(ports)).toBeUndefined();
    expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([]);
    expect(parentSessions.get(owner)).toBeUndefined();
  });

  it("refuses a reservation naming another session, releasing only its grants and keeping it as session debt", async () => {
    const divergent = reservationNaming(otherSession);
    const { parentSessions, ports } = await ownerHolding(divergent);
    expect(await settle(ports)).toEqual({
      content: [{
        type: "text",
        text: "Loom Pi subagent evidence processing failed:\n" +
          `- Pi spawn reservation names session ${otherSession}, not its owner session ${owner}`,
      }],
      isError: true,
    });
    // Nothing of the divergent reservation was released under the owner: its
    // roster entry stays active, and the reservation stays for shutdown.
    expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([rosterId]);
    expect(parentSessions.get(owner)?.spawnReservations.get(toolCallId)).toBe(divergent);
    // Revoking a grant is owed whatever the reservation says.
    expect(parentSessions.get(owner)?.issuedWriteGrants.has(toolCallId)).toBe(false);
  });
});

describe("dispatchPiSubagentStop — a reserved reviewer that never answered, with no session pointer", () => {
  it("is reconciled in the graph of the session's directory, not of the process's, which has none (loom#573)", async () => {
    delete process.env.LOOM_STATE_PATH;
    mkdirSync(join(root, ".claude", "state"), { recursive: true });
    writeFileSync(join(root, ".claude", "state", "active_task_graph.json"), JSON.stringify(graphFixture([])));
    const item = legacyReservationItem({ rosterId, emissionLaunch: null, kind: "non-implementation" }, "code-reviewer", "T1");
    const { ports } = await ownerHolding({ ...reservationNaming(owner), graphActiveAtSpawn: true, items: [item] });
    // An empty graph holds no authority to apply it under; that answer proves the graph was read.
    expect(JSON.stringify(await settleEmptyBatch(owner, toolCallId, ports, root)))
      .toContain("reserved reviewer result 1 for code-reviewer/T1 was not applied under locked current review authority");
  });
});

describe("dispatchPiSubagentStop — a CLI backend's result in the subagent envelope", () => {
  it("settles the agy result shape through the same stop path and releases the reservation", async () => {
    const { parentSessions, ports } = await ownerHolding(reservationNaming(owner));
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const response = await dispatchPiSubagentStop(
        {
          toolName: "subagent",
          toolCallId,
          input: { agent: "code-reviewer", task: "Review the change" },
          content: [],
          isError: false,
          details: {
            mode: "single",
            agentScope: "user",
            projectAgentsDir: null,
            results: [{
              agent: "code-reviewer",
              agentSource: "user",
              backend: "agy",
              task: "Review the change",
              exitCode: 0,
              messages: [{ role: "assistant", content: [{ type: "text", text: "AGY_OK" }] }],
              stderr: "",
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 1, turns: 1 },
              stopReason: "stop",
            }],
          },
        } as unknown as ToolResultEvent,
        { cwd: root, sessionManager: { getSessionId: () => owner } },
        ports,
      );
      expect(response).not.toMatchObject({ isError: true });
      expect(JSON.stringify(response ?? "")).not.toContain("unrecognized shape");
      expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([]);
      expect(parentSessions.get(owner)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("issuedGrantTokens — each result slot's ledger address, read before the grants are released", () => {
  it("maps every slot the owner's call issued a grant for to that grant's token, by slot, not by array position", () => {
    const parentSessions = createPiParentSessions();
    parentSessions.runtimeFor(owner).issuedWriteGrants.set(toolCallId, Object.freeze([
      Object.freeze({ slot: 0, token: "a".repeat(64) }),
      Object.freeze({ slot: 2, token: "c".repeat(64) }),
    ]));
    parentSessions.runtimeFor(owner).issuedWriteGrants.set("another-call", Object.freeze([Object.freeze({ slot: 1, token: "b".repeat(64) })]));

    const tokens = issuedGrantTokens({ sessionId: owner, toolCallId }, parentSessions);

    expect([...tokens]).toEqual([[0, "a".repeat(64)], [2, "c".repeat(64)]]);
    // A slot that holds no grant reads no token, so its ledger read is named unreadable, never empty.
    expect(tokens.get(1)).toBeUndefined();
  });

  it("is empty for a batch with no owner, an owner holding no session, or a call that issued no grant", () => {
    const parentSessions = createPiParentSessions();
    expect(issuedGrantTokens(null, parentSessions).size).toBe(0);
    expect(issuedGrantTokens({ sessionId: owner, toolCallId }, parentSessions).size).toBe(0);
    parentSessions.runtimeFor(otherSession).issuedWriteGrants.set(toolCallId, Object.freeze([Object.freeze({ slot: 0, token: "a".repeat(64) })]));
    expect(issuedGrantTokens({ sessionId: owner, toolCallId }, parentSessions).size).toBe(0);
  });
});

describe("dispatchPiSubagentStop — a batch its dispatch guard refused (loom#226)", () => {
  const ADMITTED = engineRevisionOf(`sha256:${"a".repeat(64)}`);
  const MOVED = engineRevisionOf(`sha256:${"b".repeat(64)}`);
  const refusalLine = "Loom subagent launch was refused: checkout moved: admitted at …";
  const refusedResult = Object.freeze({
    agent: "code-reviewer",
    task: "review",
    exitCode: 1,
    stopReason: "error",
    errorMessage: refusalLine,
    messages: [],
  });

  const move = checkoutMoveBetween(ADMITTED, MOVED);
  if (move === null) throw new Error("the fixture revisions differ");
  const parallelSlot = (index: number) => Object.freeze({ kind: "parallel" as const, index });
  const refusalOf = (slots: RefusedSlots): BatchDispatchRefusal => Object.freeze({ kind: "refused" as const, move, slots });
  const okResult = Object.freeze({
    agent: "code-reviewer",
    task: "review",
    exitCode: 0,
    messages: [{ role: "assistant", content: [{ type: "text", text: "no findings" }] }],
  });

  /** Settle a two-reviewer ad-hoc batch whose guard refused `refusal`'s slots,
   *  over `results`; returns the response, the stderr and every bridge call. */
  const settleRefusedBatch = async (refusal: BatchDispatchRefusal, results: readonly unknown[]) => {
    const rosterIds = [agentIdOf("pi-refused-roster-0"), agentIdOf("pi-refused-roster-1")];
    const parentSessions = await parentSessionsHoldingActive(owner, toolCallId, reviewerReservationNaming(owner, rosterIds, null));
    const calls: string[] = [];
    const ports: PiSubagentStopPorts = {
      parentSessions,
      emissionLaunchBridge: {
        ...inertEmissionLaunchBridge,
        settleToolCall: (_session, call) => {
          calls.push(`settleToolCall:${call}`);
          return refusal;
        },
        removeToolCall: (_session, call) => { calls.push(`removeToolCall:${call}`); },
      },
      reviewWitnesses: createTrustedReviewWitnesses(),
      durableClaimReleases: piDurableClaimReleasePorts,
    };
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      const response = await dispatchPiSubagentStop(
        {
          toolName: "subagent",
          toolCallId,
          input: {},
          content: [],
          details: { mode: "parallel", results },
          isError: true,
        } as unknown as ToolResultEvent,
        { cwd: root, sessionManager: { getSessionId: () => owner } },
        ports,
      );
      return { text: JSON.stringify(response), stderr: stderr.join(""), calls };
    } finally {
      spy.mockRestore();
    }
  };

  it("names the one cause once, in place of a guess per child, settling the batch in one bridge step", async () => {
    const { text, stderr, calls } = await settleRefusedBatch(
      refusalOf([parallelSlot(0), parallelSlot(1)]),
      [refusedResult, refusedResult],
    );
    const headline = `Loom refused 2 of 2 children of this batch before launch: checkout moved: admitted at ${ADMITTED}, now ${MOVED} — /reload and resume`;
    expect(text.split(headline)).toHaveLength(2);
    expect(text).toContain("adopt-engine-revision");
    // No per-child "absent or unusable", and no generic shared-fault guess.
    expect(text).not.toContain("absent or unusable");
    expect(stderr).not.toContain("slots in this batch failed");
    expect(stderr).toContain("code-reviewer[1] was refused before launch by the batch's dispatch guard");
    // Settlement drops the staged batch and takes its refusal in one call; the
    // admission-rollback removal is never used.
    expect(calls).toEqual([`settleToolCall:${toolCallId}`]);
    expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([]);
  });

  it("settles the #226 shape, an admitted child then a refused one: the first is processed, the second only named", async () => {
    const { text, stderr } = await settleRefusedBatch(refusalOf([parallelSlot(1)]), [okResult, refusedResult]);
    expect(text).toContain(`Loom refused 1 of 2 children of this batch before launch: checkout moved: admitted at ${ADMITTED}`);
    // Slot 0 reached result processing (an ad-hoc batch's settle route) exactly
    // once; slot 1 did not, and is only named as refused.
    expect(stderr.split("ad-hoc code-reviewer completion")).toHaveLength(2);
    expect(stderr).toContain("code-reviewer[1] was refused before launch by the batch's dispatch guard");
    expect(stderr).not.toContain("code-reviewer[0] was refused");
    // The refused slot is neither reconciled as missing nor rejected.
    expect(text).not.toContain("absent or unusable");
    expect(text).not.toContain("missing or mismatched");
  });
});

describe("dispatchPiSubagentStop — what a phase child said of its own end (ADR-0216)", () => {
  const SPEC = ".claude/specs/2026-12-28-run/spec.md";
  const TOKEN = "d".repeat(64);
  const agentId = piGrantedAgentId(TOKEN);
  if (agentId === null) throw new Error("the fixture token is a grant's");
  const KEY = childStopKey(owner, agentId);
  /** What the last settlement printed. */
  let stderr = "";

  const heldOnce = oneMoreHold(NO_HOLDS);

  /** Settle a specify child that wrote `spec`, after it left `stop` (or no word) and one block count. */
  const settleSpecify = async (spec: string, stop: KeptChildStop | null) => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    // The process runs in `engine/`: only the session's directory names this graph (loom#573).
    delete process.env.LOOM_STATE_PATH;
    for (const [path, text] of [[SPEC, spec], [".claude/state/active_task_graph.json", JSON.stringify({
      current_phase: "specify", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
      spec_dir: dirname(SPEC), tasks: [], wave_gates: {},
    })]] as const) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    if (stop !== null) expect(keepChildStop(KEY, stop)).toBeNull();
    FILE_PHASE_END_BLOCK_COUNTER.record(KEY, 1);
    const parentSessions = createPiParentSessions();
    parentSessions.runtimeFor(owner).issuedWriteGrants.set(toolCallId, Object.freeze([Object.freeze({ slot: 0, token: TOKEN })]));
    stderr = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
    try {
      return JSON.stringify(await dispatchPiSubagentStop({
        toolName: "subagent", toolCallId, input: {}, content: [], isError: false,
        details: { mode: "single", results: [{ agent: "specify-agent", task: "Specify.", exitCode: 0, messages: [
          { role: "assistant", content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: join(root, SPEC) } }] },
        ] }] },
      } as unknown as ToolResultEvent, { cwd: root, sessionManager: { getSessionId: () => owner } }, {
        parentSessions, emissionLaunchBridge: inertEmissionLaunchBridge,
        reviewWitnesses: createTrustedReviewWitnesses(), durableClaimReleases: piDurableClaimReleasePorts,
      }) ?? null);
    } finally {
      spy.mockRestore();
    }
  };

  it.each<[string, KeptChildStop | null, string]>([
    ["how often it was held", { kind: "judged", holds: heldOnce }, "specify-agent: this child checked itself and was held open 1 time(s) before it ended"],
    ["why its last check did not decide", { kind: "undecided", holds: heldOnce, reason: "the cap" },
      "specify-agent: this child was held open 1 time(s), and its last check of itself did not decide: the cap"],
    ["that it left no word", null, "specify-agent: this child left no word that it checked itself"],
  ])("says beside a refusal %s, and forgets the child's counts", async (_label, stop, told) => {
    const text = await settleSpecify("# spec\n", stop);
    expect(text).toContain("is not a canonical specification");
    expect(text).toContain(told);
    expect(readChildStop(KEY)).toEqual({ kind: "unchecked" });
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(KEY)).toEqual({ kind: "count", blocks: 0 });
  });

  it("says nothing of a child whose phase ended", async () => {
    expect(await settleSpecify(CANONICAL_SPEC, { kind: "judged", holds: heldOnce })).not.toContain("this child");
    expect(readChildStop(KEY)).toEqual({ kind: "unchecked" });
    expect(stderr).not.toContain("could not be removed");
  });

  it("names a stop record that cannot be removed on stderr, and settles all the same", async () => {
    mkdirSync(childStopPath(KEY), { recursive: true });
    expect(await settleSpecify(CANONICAL_SPEC, null)).toBe("null");
    expect(stderr).toMatch(/loom\(pi\): a child's stop record could not be removed: .*\.pi-child-stop\.json/);
  });
});

describe("dispatchPiSubagentStop — the decompose agent's result is captured, under its own agent id (ADR-0129, loom#328 B11)", () => {
  /**
   * A Git repository whose local TaskGraph is in `phase` over a model-free
   * plan; dispatch one `agent` result answering the admissible payload under
   * `callId`. Returns the response, the stderr and the graph after.
   */
  const dispatchOne = async (agent: string, callId: string, phase: TaskGraph["current_phase"] = "decompose") => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    process.env.CLAUDE_PROJECT_DIR = root;
    const plan = join(root, "plan.md");
    writeFileSync(plan, "# Plan\n\nNo models.\n");
    const statePath = join(root, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(root, ".claude", "state"), { recursive: true });
    const graph: TaskGraph = {
      current_phase: phase, verification_manifest: preI6DefaultVerificationManifest(), phase_artifacts: {}, skipped_phases: [],
      spec_file: null, plan_file: plan, tasks: [], wave_gates: {},
    };
    writeFileSync(statePath, JSON.stringify(graph));
    // The process runs in `engine/`: only the session's directory names this graph (loom#573).
    delete process.env.LOOM_STATE_PATH;
    const ports: PiSubagentStopPorts = {
      parentSessions: createPiParentSessions(),
      emissionLaunchBridge: inertEmissionLaunchBridge,
      reviewWitnesses: createTrustedReviewWitnesses(),
      durableClaimReleases: piDurableClaimReleasePorts,
    };
    const answer = JSON.stringify(singleTaskPayload(plan));
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      const response = await dispatchPiSubagentStop(
        {
          toolName: "subagent",
          toolCallId: callId,
          input: {},
          content: [],
          details: {
            mode: "single",
            results: [{ agent, task: "Decompose the plan.", exitCode: 0, messages: [{ role: "assistant", content: [{ type: "text", text: answer }] }] }],
          },
          isError: false,
        } as unknown as ToolResultEvent,
        { cwd: root, sessionManager: { getSessionId: () => owner } },
        ports,
      );
      return { response, stderr: stderr.join(""), after: JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph };
    } finally {
      spy.mockRestore();
    }
  };

  it("routes the decompose agent to capture, under the spawning call's id and its place in the batch", async () => {
    const { response, after } = await dispatchOne("decompose-agent", "call-decompose-7");
    expect(JSON.stringify(response ?? null)).not.toContain("decompose capture failed");
    expect(after.current_phase).toBe("decompose");
    expect(after.decompose_capture).toMatchObject({ kind: "admitted", agentId: "pi:call-decompose-7:0", attempt: 1 });
    expect(after.decompose_capture?.agentId).toMatch(/^pi:.+:\d+$/u);
  });

  it("leaves decompose_capture untouched when another phase agent's result settles", async () => {
    const { after } = await dispatchOne("architecture-agent", "call-architecture-1", "architecture");
    expect(after.decompose_capture).toBeUndefined();
  });

  it("refuses by name a decompose result with no tool call id, capturing nothing", async () => {
    const { response, after } = await dispatchOne("decompose-agent", "  ");
    expect(JSON.stringify(response)).toContain(
      "decompose capture failed: Pi result 1 carries no tool call id (\\\"  \\\"), so its answer cannot be attributed to one decompose agent",
    );
    expect(after.decompose_capture).toBeUndefined();
  });
});
