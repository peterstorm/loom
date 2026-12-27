/** Claude Code's half of a refused phase end, over a recording block counter instead of files. */

import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseClaudeTranscript } from "../../../src/core/claude-transcript-projection";
import { PHASE_END_MAX_BLOCKS } from "../../../src/core/phase-end-refusal";
import {
  refusePhaseEnd,
  releasePhaseAgent,
  stoppedPhaseAgent,
  type PhaseAgentStop,
  type StoppedPhaseAgent,
} from "../../../src/handlers/subagent-stop/phase-end-hold";
import type { PhaseEndBlockCounter } from "../../../src/handlers/subagent-stop/stop-block-counters";
import { drainStopCheckNotes } from "../../../src/stop-check-note-sidecar";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { finalAssistantText, handedBackText } from "../../fixtures/decompose-capture";

const SESSION = "session-1";
const REACHABLE: StoppedPhaseAgent = { kind: "reachable", agentId: "agent-1" };
const NAMELESS: StoppedPhaseAgent = { kind: "unreachable", agentId: null, why: "its stop carries no agent_id" };
const stopOf = (agent: StoppedPhaseAgent): PhaseAgentStop => ({ sessionId: SESSION, phase: "architecture", agent });

const savedDirectory = process.env.LOOM_SUBAGENT_DIR;
let directory: string;
beforeEach(() => {
  directory = canonicalTempDir("loom-phase-end-hold-");
  process.env.LOOM_SUBAGENT_DIR = directory;
});
afterEach(() => {
  if (savedDirectory === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = savedDirectory;
  rmSync(directory, { recursive: true, force: true });
});

/** A counter with `blocks` issued to every agent, and the calls made to it. */
function counting(blocks: number, overrides: Partial<PhaseEndBlockCounter> = {}) {
  const calls: (readonly [string, ...(string | number)[]])[] = [];
  const counter: PhaseEndBlockCounter = {
    issued: () => ({ kind: "count", blocks }),
    record: (key, count) => { calls.push(["record", key, count]); },
    clear: (key) => { calls.push(["clear", key]); },
    ...overrides,
  };
  return { counter, calls };
}

const toldRefusals = () => drainStopCheckNotes(SESSION).phaseRefusals;

describe("stoppedPhaseAgent — whether a block can reach the agent", () => {
  const live = parseClaudeTranscript([finalAssistantText("done")]);
  const ended = parseClaudeTranscript(handedBackText("done").split("\n"));

  it.each<readonly [string, string | null, Parameters<typeof stoppedPhaseAgent>[1], StoppedPhaseAgent]>([
    ["a live agent", "agent-1", live, REACHABLE],
    ["an agent without an id", null, live, NAMELESS],
    ["an agent without a transcript", "agent-1", null, { kind: "unreachable", agentId: "agent-1", why: "its transcript is unavailable" }],
    ["an agent that handed back", "agent-1", ended, { kind: "unreachable", agentId: "agent-1", why: "it already handed back" }],
  ])("judges %s", (_name, agentId, transcript, expected) => {
    expect(stoppedPhaseAgent(agentId, transcript)).toEqual(expected);
  });
});

describe("releasePhaseAgent — forgetting an agent's blocks", () => {
  it("clears the count kept under the session and the agent", () => {
    const { counter, calls } = counting(1);
    releasePhaseAgent(stopOf(REACHABLE), counter);
    expect(calls).toEqual([["clear", "session-1.agent-1"]]);
  });

  it("clears nothing for an agent without an id: none was counted", () => {
    const { counter, calls } = counting(1);
    releasePhaseAgent(stopOf(NAMELESS), counter);
    expect(calls).toEqual([]);
  });

  it("says why a count could not be cleared, and does not throw", () => {
    const { counter } = counting(1, { clear: () => { throw new Error("EROFS: read-only"); } });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      releasePhaseAgent(stopOf(REACHABLE), counter);
      expect(stderr.mock.calls).toEqual([["advance-phase: the phase agent's block count could not be cleared: EROFS: read-only\n"]]);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("refusePhaseEnd — hold the agent, or settle and tell the orchestrator", () => {
  it("counts the block it issues, and tells nobody else", () => {
    const { counter, calls } = counting(1);
    expect(refusePhaseEnd(stopOf(REACHABLE), "INV-1 has no tier", counter)).toEqual({
      kind: "block", message: expect.stringMatching(/^advance-phase: INV-1 has no tier\n[\s\S]*\(block 2 of 3\)\.$/u),
    });
    expect(calls).toEqual([["record", "session-1.agent-1", 2]]);
    expect(toldRefusals()).toEqual([]);
  });

  it.each<readonly [string, StoppedPhaseAgent, number, Partial<PhaseEndBlockCounter>, string]>([
    ["cannot be reached", { kind: "unreachable", agentId: "agent-1", why: "it already handed back" }, 0, {}, "it already handed back"],
    ["was held as often as it may be", REACHABLE, PHASE_END_MAX_BLOCKS, {}, "the agent was held open 3 times over it"],
    ["cannot be counted", REACHABLE, 0, { record: () => { throw new Error("EROFS: read-only"); } }, "this block cannot be counted: EROFS: read-only"],
  ])("settles refused, clears the count and leaves the note when the agent %s", (_name, agent, issued, overrides, why) => {
    const { counter, calls } = counting(issued, overrides);
    expect(refusePhaseEnd(stopOf(agent), "INV-1 has no tier", counter)).toEqual({
      kind: "error",
      message: `advance-phase: INV-1 has no tier\nphase NOT advanced, and the agent cannot be held open: ${why}. ` +
        "Re-spawn it with this refusal in its prompt.",
    });
    expect(calls).toEqual([["clear", "session-1.agent-1"]]);
    expect(toldRefusals()).toEqual([{ kind: "phase-refused", phase: "architecture", message: "INV-1 has no tier" }]);
  });
});
