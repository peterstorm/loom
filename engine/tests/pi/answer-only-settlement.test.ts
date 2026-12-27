import { describe, expect, it } from "vitest";
import { applyImplementationPiResult, applyPhaseAgentPiResult, type TaskGraphStore } from "../../../pi/subagent-result";
import type { PiSubagentResult } from "../../../pi/subagent-result-batch";

const forbidden = (): never => {
  throw new Error("an answer-only refusal must return before this port is read");
};

const untouchedStore: TaskGraphStore = {
  load: forbidden,
  update: async () => forbidden(),
  updateAndReturn: async () => forbidden(),
};

const agyResult = (agent: string): PiSubagentResult => Object.freeze({
  agent,
  task: "Task: T1",
  exitCode: 0,
  messages: [{ role: "assistant", content: [{ type: "text", text: "answer" }] }],
  backend: "agy",
  evidence: "agy-result",
  outcome: "success",
});

describe("answer-only agy evidence at transcript-dependent appliers", () => {
  it("refuses a phase artifact settlement without touching the store or parsing the answer as a transcript", async () => {
    const result = await applyPhaseAgentPiResult({
      store: untouchedStore,
      agentType: "architecture-agent",
      completedPhase: "architecture",
      result: agyResult("architecture-agent"),
      now: "2026-12-18T00:00:00.000Z",
      phaseArtifactBaseDir: "/",
    });

    expect(result).toEqual({
      log: [
        "loom(pi): architecture-agent result carries answer-only evidence, not a Pi transcript — " +
          "phase settlement was not attempted; protected state unchanged; run it on a Pi backend",
      ],
      processingErrors: [
        "architecture-agent result carries answer-only evidence, not a Pi transcript — " +
          "phase settlement was not attempted; protected state unchanged; run it on a Pi backend",
      ],
    });
  });

  it("refuses an implementation settlement without touching the store or repository", async () => {
    const result = await applyImplementationPiResult({
      store: untouchedStore,
      repository: { root: forbidden, isRepo: () => false },
      authoritativeStatePath: "/unused-state.json",
      agentType: "code-implementer-agent",
      result: agyResult("code-implementer-agent"),
      reservedSlot: undefined,
      ledger: { kind: "read", events: [] },
    });

    expect(result).toEqual({
      log: [
        "loom(pi): code-implementer-agent result carries answer-only evidence, not a Pi transcript — " +
          "implementation settlement was not attempted; protected state unchanged; run it on a Pi backend",
      ],
      processingErrors: [
        "code-implementer-agent result carries answer-only evidence, not a Pi transcript — " +
          "implementation settlement was not attempted; protected state unchanged; run it on a Pi backend",
      ],
    });
  });
});
