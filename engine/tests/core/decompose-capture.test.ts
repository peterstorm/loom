import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DECOMPOSE_CAPTURE_ATTEMPTS,
  decideDecomposeCapture,
  decompositionDigest,
  decomposeRespawnRequirement,
  parseDecomposeCapture,
  populationCaptureRefusal,
  renderDecomposeRetryBlock,
  type DecomposeCapture,
} from "../../src/core/decompose-capture";

const agentId = fc.stringMatching(/^a[0-9a-f]{4,12}$/);
const defects = fc.array(fc.string({ minLength: 1 }).filter((text) => text.trim() !== ""), { minLength: 1, maxLength: 4 });
const payload = fc.jsonValue();

describe("decompositionDigest", () => {
  it("is the same for the same JSON value whatever its key order or whitespace", () => {
    fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (record) => {
      const reversed = Object.fromEntries(Object.entries(record).reverse());
      expect(decompositionDigest(JSON.parse(JSON.stringify(reversed, null, 2)))).toBe(decompositionDigest(record));
    }));
  });

  it("differs when one Task field differs", () => {
    expect(decompositionDigest({ tasks: [{ id: "T1", depends_on: [] }] }))
      .not.toBe(decompositionDigest({ tasks: [{ id: "T1", depends_on: ["T2"] }] }));
  });
});

describe("decideDecomposeCapture", () => {
  it("admits an admitted payload and records its digest", () => {
    fc.assert(fc.property(agentId, payload, (agent, value) => {
      const decided = decideDecomposeCapture(undefined, agent, { ok: true, digest: decompositionDigest(value) }, false);
      expect(decided).toEqual({
        kind: "admitted",
        record: { kind: "admitted", payloadSha256: decompositionDigest(value), agentId: agent, attempt: 1 },
      });
    }));
  });

  it("holds the same agent open with every defect while attempts remain, then refuses with the remedy", () => {
    fc.assert(fc.property(agentId, defects, (agent, named) => {
      let previous: DecomposeCapture | undefined;
      for (let attempt = 1; attempt <= DECOMPOSE_CAPTURE_ATTEMPTS; attempt += 1) {
        const decided = decideDecomposeCapture(previous, agent, { ok: false, defects: named as [string, ...string[]] }, false);
        expect(decided.record).toEqual({ kind: "refused", agentId: agent, attempt, defects: named });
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
      const refusal = { ok: false as const, defects: named as [string, ...string[]] };
      expect(decideDecomposeCapture(undefined, first, refusal, true).kind).toBe("refused");
      const earlier: DecomposeCapture = { kind: "refused", agentId: first, attempt: 2, defects: refusal.defects };
      expect(decideDecomposeCapture(earlier, second, refusal, false).record.attempt).toBe(1);
    }));
  });
});

describe("the stored record", () => {
  it("round-trips through its wire form and refuses any other shape", () => {
    fc.assert(fc.property(agentId, payload, defects, fc.integer({ min: 1, max: 3 }), (agent, value, named, attempt) => {
      const records: DecomposeCapture[] = [
        { kind: "admitted", payloadSha256: decompositionDigest(value), agentId: agent, attempt },
        { kind: "refused", agentId: agent, attempt, defects: named as [string, ...string[]] },
      ];
      for (const record of records) {
        expect(parseDecomposeCapture(JSON.parse(JSON.stringify(record)))).toEqual({ ok: true, value: record });
      }
    }));
    for (const raw of [null, {}, { kind: "admitted" }, { kind: "refused", agentId: "a1", attempt: 1, defects: [] },
      { kind: "refused", agentId: "a1", attempt: 1, defects: ["x"], extra: 1 },
      { kind: "admitted", payloadSha256: "x", agentId: "a1", attempt: 1 }, { kind: "admitted", payloadSha256: "0".repeat(64), agentId: "a1", attempt: 0 }]) {
      expect(parseDecomposeCapture(raw).ok).toBe(false);
    }
  });
});

describe("population reads only the captured, admitted payload (loom#328 B11)", () => {
  it("admits exactly the captured digest", () => {
    fc.assert(fc.property(agentId, payload, payload, (agent, captured, piped) => {
      const capture: DecomposeCapture = { kind: "admitted", payloadSha256: decompositionDigest(captured), agentId: agent, attempt: 1 };
      const refusal = populationCaptureRefusal(capture, decompositionDigest(piped));
      expect(refusal === null).toBe(decompositionDigest(captured) === decompositionDigest(piped));
    }));
  });

  it("refuses when nothing was captured, and when the last capture was refused, naming the remedy", () => {
    const digest = decompositionDigest({});
    expect(populationCaptureRefusal(undefined, digest)).toMatch(/records no captured decompose output.*spawn decompose-agent/);
    const refused: DecomposeCapture = { kind: "refused", agentId: "a1", attempt: 3, defects: ["Task T1: missing required 'depends_on'"] };
    expect(populationCaptureRefusal(refused, digest)).toContain("Task T1: missing required 'depends_on'");
  });
});

describe("a refused decomposition reaches the re-spawn as data", () => {
  it("requires the re-spawn prompt to carry the rendered retry block, verbatim", () => {
    fc.assert(fc.property(agentId, defects, fc.string(), (agent, named, prompt) => {
      const refused: DecomposeCapture = { kind: "refused", agentId: agent, attempt: 3, defects: named as [string, ...string[]] };
      const block = renderDecomposeRetryBlock(refused.defects);
      expect(decomposeRespawnRequirement(refused, `${prompt}\n${block}`)).toBeNull();
      expect(decomposeRespawnRequirement(refused, prompt.replace(block, ""))).toContain(block);
    }));
    expect(decomposeRespawnRequirement(undefined, "anything")).toBeNull();
  });
});
