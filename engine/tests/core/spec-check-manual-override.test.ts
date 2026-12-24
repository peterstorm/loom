/**
 * One predicate decides whether spec-check evidence may be written, and by whom.
 *
 * Before this module decided it, the Wave Gate façade, the Claude SubagentStop
 * hook, the Pi shell, and the manual `store-spec-check` helper each had their own
 * conjunct set for the same invariant — the shape that let a stdin-only helper
 * call flip a Wave's spec gate from `EVIDENCE_CAPTURE_FAILED` to `PASSED`, clear
 * the derived Wave block, and suppress the epoch's real spec-check spawn.
 */

import { describe, it, expect } from "vitest";
import { parseOrchestrationRunId, parseSlotId } from "../../src/core/orchestration-contract";
import { runStoreSpecCheck } from "../../src/handlers/helpers/store-spec-check";
import type { ParsedTaskGraph } from "../../src/state-manager";
import {
  decideSpecCheckManualOverride,
  specCheckAuthorityProblem,
  type SpecCheckRequestAuthority,
} from "../../src/core/spec-check";
import type { TaskGraph } from "../../src/types";
import { specCheckFooter } from "../fixtures/spec-check-footer";

const base = {
  current_phase: "execute",
  phase_artifacts: {},
  skipped_phases: [],
  spec_file: null,
  plan_file: null,
  tasks: [],
  wave_gates: {},
  current_wave: 1,
} as const;

/** Test double: only the fields the predicate reads are meaningful here. */
const graph = (extra: Record<string, unknown>): TaskGraph => ({ ...base, ...extra }) as TaskGraph;

const runId = (() => {
  const parsed = parseOrchestrationRunId("run.1");
  if (!parsed.ok) throw new Error(`fixture run id rejected: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
})();

const slotId = (() => {
  const parsed = parseSlotId("slot.1");
  if (!parsed.ok) throw new Error(`fixture slot id rejected: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
})();

const authority: SpecCheckRequestAuthority = {
  runId,
  slotId,
  attempt: 1,
  role: "spec-check-invoker",
};

const modernGraph = graph({ spec_trace_version: 2 });
const legacyGraph = graph({});

const documents = {
  spec: { path: null, contentDigest: null },
  plan: { path: null, contentDigest: null },
} as const;

const activeWave = graph({
  active_wave_gate: { runId, wave: 1, authorityDigest: "digest-one" },
  wave_review_epoch: {
    runId,
    wave: 1,
    batchEpoch: "epoch-one",
    specCheckDocuments: documents,
    specCheckSlotAuthority: { slot_id: slotId, attempted: 1 },
  },
});

describe("specCheckAuthorityProblem", () => {
  it("allows legacy evidence with no Wave authority at all", () => {
    expect(specCheckAuthorityProblem(legacyGraph, undefined)).toBeNull();
  });

  it("refuses modern evidence that carries no capture-correlated request authority", () => {
    expect(specCheckAuthorityProblem(modernGraph, undefined)).toContain(
      "no current capture-correlated request authority",
    );
  });

  it("refuses authority-free evidence on a graph whose only Wave authority history is a Task reopening", () => {
    const reopenedOnly = graph({
      task_reopening_history: [{
        schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, reopenedTaskIds: ["T1"],
        reason: "fix the advisory", abandonedRunId: null,
      }],
    });
    expect(specCheckAuthorityProblem(reopenedOnly, undefined)).toContain("no current capture-correlated request authority");
    expect(specCheckAuthorityProblem(graph({ task_reopening_history: [] }), undefined)).toBeNull();
  });

  it("refuses a captured request that matches no current Wave authority", () => {
    expect(specCheckAuthorityProblem(modernGraph, authority)).toContain("has no current Wave authority");
  });

  it("accepts the exact current epoch slot and attempt", () => {
    expect(specCheckAuthorityProblem(activeWave, authority, documents)).toBeNull();
  });

  it("refuses a retired attempt of the same slot", () => {
    expect(specCheckAuthorityProblem(activeWave, { ...authority, attempt: 2 }, documents))
      .toContain("does not match the exact current Wave epoch");
  });

  it("refuses a request belonging to another role", () => {
    expect(specCheckAuthorityProblem(activeWave, { ...authority, role: "code-reviewer" }, documents))
      .toContain("belongs to code-reviewer");
  });
});

describe("decideSpecCheckManualOverride", () => {
  const REASON = "FRs 12-14 land in wave 3";

  it("holds a graph with no Wave authority history to the same markers", () => {
    expect(decideSpecCheckManualOverride(legacyGraph, { wave: 1, overrideReason: null })).toEqual({ kind: "requires-reason" });
    expect(decideSpecCheckManualOverride(legacyGraph, { wave: 1, overrideReason: REASON })).toEqual({ kind: "allowed", wave: 1, reason: REASON });
  });

  it("never assumes the Wave an override is for (loom#335)", () => {
    expect(decideSpecCheckManualOverride(modernGraph, { wave: null, overrideReason: REASON })).toEqual({ kind: "requires-wave" });
    expect(decideSpecCheckManualOverride(modernGraph, { wave: 2, overrideReason: REASON })).toEqual({ kind: "other-wave", wave: 2, current: 1 });
    expect(decideSpecCheckManualOverride({}, { wave: 1, overrideReason: REASON })).toEqual({ kind: "other-wave", wave: 1, current: null });
  });

  it("refuses every manual write while a registered Wave Gate owns the Wave", () => {
    const decision = decideSpecCheckManualOverride(activeWave, { wave: 1, overrideReason: "operator says so" });
    expect(decision.kind).toBe("refused-active");
    // Even the exact captured authority does not make the manual route legal:
    // it carries no capture correlation of its own.
    expect(decideSpecCheckManualOverride(activeWave, { wave: 1, overrideReason: null }).kind).toBe("refused-active");
  });

  it("requires a reason before overriding on a modern graph with no active run", () => {
    expect(decideSpecCheckManualOverride(modernGraph, { wave: 1, overrideReason: null }).kind).toBe("requires-reason");
  });

  it("accepts a modern override only when it names its reason", () => {
    expect(decideSpecCheckManualOverride(modernGraph, { wave: 1, overrideReason: REASON })).toEqual({ kind: "allowed", wave: 1, reason: REASON });
  });

  it("refuses authority acquired before the locked manual write decision", async () => {
    let committed: TaskGraph = activeWave;
    const manager = {
      async updateAndReturn<T>(
        decide: (state: ParsedTaskGraph) => Readonly<{ state: TaskGraph; value: T }>,
      ): Promise<T> {
        // This is the state at lock acquisition. A pre-lock observation could
        // have seen modernGraph before the Wave Gate registered this authority.
        const result = decide(activeWave as ParsedTaskGraph);
        committed = result.state;
        return result.value;
      },
    };

    const result = await runStoreSpecCheck(
      specCheckFooter({ override: "stale operator observation" }), manager, "2026-08-30T00:00:00.000Z",
    );

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("registered Wave Gate owns") });
    expect(committed).toBe(activeWave);
    expect(committed.spec_check).toBeUndefined();
  });
});
