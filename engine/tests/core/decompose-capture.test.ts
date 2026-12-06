import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DECOMPOSE_CAPTURE_ATTEMPTS,
  decideDecomposeCapture,
  decomposeReplyFrom,
  decomposeReplyOf,
  decomposeRespawnRequirement,
  parseDecomposeAgentId,
  parseDecomposeAnswer,
  parseDecomposeCapture,
  populationCaptureRefusal,
  recordedPlanPath,
  renderDecomposeRetryBlock,
  type AgentLiveness,
  type CapturedAdmission,
  type DecomposeAgentId,
  type DecomposeCapture,
} from "../../src/core/decompose-capture";
import { parseArtifactDigest, type ArtifactDigest, type NonEmpty } from "../../src/core/orchestration-contract/identity";
import type { JsonValue } from "../../src/core/review-packet";

const agentIdOf = (raw: string): DecomposeAgentId => {
  const id = parseDecomposeAgentId(raw);
  if (!id.ok) throw new Error(id.error);
  return id.value;
};
const digestOf = (hex: string): ArtifactDigest => {
  const digest = parseArtifactDigest(hex);
  if (!digest.ok) throw new Error(digest.error.message);
  return digest.value;
};

const agentId = fc.stringMatching(/^a[0-9a-f]{4,12}$/).map(agentIdOf);
const defects = fc.tuple(
  fc.string({ minLength: 1 }).filter((text) => text.trim() !== ""),
  fc.array(fc.string({ minLength: 1 }).filter((text) => text.trim() !== ""), { maxLength: 3 }),
).map(([first, rest]): NonEmpty<string> => [first, ...rest]);
const payload = fc.jsonValue().map((value) => value as JsonValue);
const planDigest = fc.option(fc.stringMatching(/^[0-9a-f]{64}$/).map(digestOf), { nil: null });
const LIVE: AgentLiveness = { kind: "live" };
const HANDED_BACK: AgentLiveness = { kind: "handed-back" };
const digestOfValue = (value: JsonValue) => decomposeReplyOf(value).digest;

const stop = (agent: DecomposeAgentId, admission: CapturedAdmission, liveness: AgentLiveness = LIVE, plan: ArtifactDigest | null = null) =>
  ({ agentId: agent, liveness, planSha256: plan, admission });

describe("the decompose reply and its digest", () => {
  it("is the same for the same JSON value whatever its key order or whitespace", () => {
    fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (record) => {
      const reversed = Object.fromEntries(Object.entries(record).reverse());
      const reparsed = decomposeReplyFrom(JSON.parse(JSON.stringify(reversed, null, 2)));
      const original = decomposeReplyFrom(record);
      expect(reparsed.ok && original.ok && reparsed.value.digest === original.value.digest).toBe(true);
    }));
  });

  it("differs when one Task field differs", () => {
    expect(digestOfValue({ tasks: [{ id: "T1", depends_on: [] }] }))
      .not.toBe(digestOfValue({ tasks: [{ id: "T1", depends_on: ["T2"] }] }));
  });

  it("refuses a value that is not JSON data, naming why", () => {
    expect(decomposeReplyFrom({ at: undefined })).toMatchObject({ ok: false });
    expect(decomposeReplyFrom(Number.NaN)).toMatchObject({ ok: false });
  });

  it("reads a final message as one JSON value or names the defect, never salvaging JSON out of prose", () => {
    const parsed = parseDecomposeAnswer("{\"tasks\":[]}");
    expect(parsed.ok && parsed.value.digest).toBe(digestOfValue({ tasks: [] }));
    expect(parseDecomposeAnswer("here it is: {\"tasks\":[]}")).toMatchObject({
      ok: false,
      defect: expect.stringContaining("the final message is not one JSON value"),
    });
  });
});

describe("a decompose agent id", () => {
  it("is a trimmed, non-empty string, and nothing else", () => {
    expect(parseDecomposeAgentId("a1")).toEqual({ ok: true, value: "a1" });
    for (const raw of [undefined, null, "", "   ", " a1", "a1\n", 7]) {
      expect(parseDecomposeAgentId(raw)).toMatchObject({ ok: false, error: expect.stringContaining("a decompose agent id must be") });
    }
  });
});

describe("decideDecomposeCapture", () => {
  it("admits an admitted payload and records its digest", () => {
    fc.assert(fc.property(agentId, payload, (agent, value) => {
      const decided = decideDecomposeCapture(undefined, stop(agent, { ok: true, digest: digestOfValue(value) }));
      expect(decided).toEqual({
        kind: "admitted",
        record: { kind: "admitted", payloadSha256: digestOfValue(value), agentId: agent, attempt: 1 },
      });
    }));
  });

  it("holds the same live agent open with every defect while attempts remain, then refuses with the remedy", () => {
    fc.assert(fc.property(agentId, defects, planDigest, (agent, named, plan) => {
      let previous: DecomposeCapture | undefined;
      for (let attempt = 1; attempt <= DECOMPOSE_CAPTURE_ATTEMPTS; attempt += 1) {
        const decided = decideDecomposeCapture(previous, stop(agent, { ok: false, defects: named }, LIVE, plan));
        expect(decided.record).toEqual({ kind: "refused", agentId: agent, attempt, defects: named, planSha256: plan });
        expect(decided.kind).toBe(attempt < DECOMPOSE_CAPTURE_ATTEMPTS ? "hold-open" : "refused");
        if (decided.kind === "admitted") throw new Error("a refused admission must never record admitted");
        for (const defect of named) expect(decided.message).toContain(defect);
        previous = decided.record;
      }
    }));
  });

  it("never holds open an agent that already handed back, and counts a new agent from attempt 1", () => {
    fc.assert(fc.property(agentId, agentId, defects, (first, second, named) => {
      fc.pre(first !== second);
      const refusal = { ok: false as const, defects: named };
      expect(decideDecomposeCapture(undefined, stop(first, refusal, HANDED_BACK)).kind).toBe("refused");
      const earlier: DecomposeCapture = { kind: "refused", agentId: first, attempt: 2, defects: named, planSha256: null };
      expect(decideDecomposeCapture(earlier, stop(second, refusal)).record.attempt).toBe(1);
    }));
  });

  it("restarts the count after an admitted capture, even for the same agent", () => {
    fc.assert(fc.property(agentId, payload, defects, (agent, value, named) => {
      const admitted: DecomposeCapture = { kind: "admitted", payloadSha256: digestOfValue(value), agentId: agent, attempt: 2 };
      expect(decideDecomposeCapture(admitted, stop(agent, { ok: false, defects: named })).record.attempt).toBe(1);
    }));
  });
});

describe("the stored record", () => {
  it("round-trips through its wire form and refuses any other shape", () => {
    fc.assert(fc.property(agentId, payload, defects, fc.integer({ min: 1, max: 3 }), planDigest, (agent, value, named, attempt, plan) => {
      const records: DecomposeCapture[] = [
        { kind: "admitted", payloadSha256: digestOfValue(value), agentId: agent, attempt },
        { kind: "refused", agentId: agent, attempt, defects: named, planSha256: plan },
      ];
      for (const record of records) {
        expect(parseDecomposeCapture(JSON.parse(JSON.stringify(record)))).toEqual({ ok: true, value: record });
      }
    }));
    for (const raw of [null, {}, { kind: "admitted" }, { kind: "refused", agentId: "a1", attempt: 1, defects: [], planSha256: null },
      { kind: "refused", agentId: "a1", attempt: 1, defects: ["x"], planSha256: null, extra: 1 },
      { kind: "refused", agentId: "a1", attempt: 1, defects: ["x"] },
      { kind: "refused", agentId: "a1", attempt: 1, defects: ["x"], planSha256: "nope" },
      { kind: "refused", agentId: " a1", attempt: 1, defects: ["x"], planSha256: null },
      { kind: "admitted", payloadSha256: "x", agentId: "a1", attempt: 1 }, { kind: "admitted", payloadSha256: "0".repeat(64), agentId: "a1", attempt: 0 }]) {
      expect(parseDecomposeCapture(raw).ok).toBe(false);
    }
  });
});

describe("population reads only the captured, admitted payload (loom#328 B11)", () => {
  it("admits exactly the captured digest", () => {
    fc.assert(fc.property(agentId, payload, payload, (agent, captured, piped) => {
      const capture: DecomposeCapture = { kind: "admitted", payloadSha256: digestOfValue(captured), agentId: agent, attempt: 1 };
      const refusal = populationCaptureRefusal(capture, digestOfValue(piped));
      expect(refusal === null).toBe(digestOfValue(captured) === digestOfValue(piped));
    }));
  });

  it("refuses when nothing was captured, and when the last capture was refused, naming the remedy", () => {
    const digest = digestOfValue({});
    expect(populationCaptureRefusal(undefined, digest)).toMatch(/records no captured decompose output.*spawn decompose-agent/);
    const refused: DecomposeCapture = {
      kind: "refused", agentId: agentIdOf("a1"), attempt: 3, defects: ["Task T1: missing required 'depends_on'"], planSha256: null,
    };
    expect(populationCaptureRefusal(refused, digest)).toContain("Task T1: missing required 'depends_on'");
  });
});

describe("a refused decomposition reaches the re-spawn as data, while the plan is the plan it judged", () => {
  it("requires the re-spawn prompt to carry the rendered retry block, verbatim, under the same plan", () => {
    fc.assert(fc.property(agentId, defects, fc.string(), planDigest, (agent, named, prompt, plan) => {
      const refused: DecomposeCapture = { kind: "refused", agentId: agent, attempt: 3, defects: named, planSha256: plan };
      const block = renderDecomposeRetryBlock(refused.defects);
      expect(decomposeRespawnRequirement(refused, `${prompt}\n${block}`, plan)).toBeNull();
      expect(decomposeRespawnRequirement(refused, prompt.replace(block, ""), plan)).toContain(block);
    }));
    expect(decomposeRespawnRequirement(undefined, "anything", null)).toBeNull();
  });

  it("binds nothing once the plan changed: a fresh decomposition of a new plan needs no retry block", () => {
    fc.assert(fc.property(agentId, defects, planDigest, planDigest, (agent, named, judged, current) => {
      fc.pre(judged !== current);
      const refused: DecomposeCapture = { kind: "refused", agentId: agent, attempt: 3, defects: named, planSha256: judged };
      expect(decomposeRespawnRequirement(refused, "a fresh prompt", current)).toBeNull();
    }));
  });

  it("never binds after an admitted capture", () => {
    fc.assert(fc.property(agentId, payload, planDigest, (agent, value, plan) => {
      const admitted: DecomposeCapture = { kind: "admitted", payloadSha256: digestOfValue(value), agentId: agent, attempt: 1 };
      expect(decomposeRespawnRequirement(admitted, "anything", plan)).toBeNull();
    }));
  });
});

describe("recordedPlanPath", () => {
  it("is the recorded plan_file, then the recorded architecture artifact, then none", () => {
    expect(recordedPlanPath({ plan_file: "p.md", phase_artifacts: { architecture: "a.md" } })).toBe("p.md");
    expect(recordedPlanPath({ plan_file: null, phase_artifacts: { architecture: "a.md" } })).toBe("a.md");
    expect(recordedPlanPath({ plan_file: null, phase_artifacts: {} })).toBeNull();
  });
});
