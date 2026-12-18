import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AGY_WORKER_OUTCOMES,
  AGY_WORKER_RESULT_FIELDS,
  EMPTY_WORKER_USAGE,
  PI_WORKER_RESULT_FIELDS,
  WORKER_BACKENDS,
  WORKER_EVIDENCE_CAPABILITIES,
  WORKER_OUTCOMES,
  WORKER_RESULT_SCHEMA_VERSION,
  WORKER_USAGE_FIELDS,
  agyWorkerResultOf,
  parseWorkerResult,
  piWorkerOutcome,
  piWorkerResultOf,
  workerResultFailed,
} from "../../src/core/worker-result";

type RawRecord = Record<string, unknown>;

const without = (record: RawRecord, key: string): RawRecord => {
  const copy = { ...record };
  delete copy[key];
  return copy;
};

const usage = (): RawRecord => ({
  input: 10,
  output: 20,
  cacheRead: 3,
  cacheWrite: 4,
  cost: 0.25,
  contextTokens: 33,
  turns: 2,
});

const common = (): RawRecord => ({
  schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
  agent: "code-reviewer",
  task: "Review the change",
  outcome: "success",
  exitCode: 0,
  stopReason: "stop",
  errorMessage: null,
  model: "gemini-4-hydrogen-low",
  usage: usage(),
});

const piEnvelope = (): RawRecord => ({
  ...common(),
  backend: "pi",
  evidence: "pi-transcript",
  messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
});

const agyEnvelope = (): RawRecord => ({
  ...common(),
  backend: "agy",
  evidence: "agy-result",
  conversationId: "conversation-1",
  response: "done",
  structuredOutput: null,
  deniedActions: [],
  durationSeconds: 1.5,
  numTurns: 2,
});

const nullableStringArb = fc.oneof(fc.constant(null), fc.string({ maxLength: 16 }));
const costArb = fc.integer({ min: 0, max: 100_000 }).map((value) => value / 100);

const commonArb = fc.record({
  agent: fc.string({ minLength: 1, maxLength: 20 }).filter((text) => text.trim() !== ""),
  task: fc.string({ maxLength: 30 }),
  outcome: fc.constantFrom(...WORKER_OUTCOMES),
  exitCode: fc.integer({ min: -1, max: 255 }),
  stopReason: nullableStringArb,
  errorMessage: nullableStringArb,
  model: nullableStringArb,
  usage: fc.record({
    input: fc.nat({ max: 1_000_000 }),
    output: fc.nat({ max: 1_000_000 }),
    cacheRead: fc.nat({ max: 1_000_000 }),
    cacheWrite: fc.nat({ max: 1_000_000 }),
    cost: costArb,
    contextTokens: fc.nat({ max: 1_000_000 }),
    turns: fc.nat({ max: 500 }),
  }),
});

const piEnvelopeArb = fc.tuple(commonArb, fc.array(fc.jsonValue(), { maxLength: 3 })).map(([base, messages]) => ({
  schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
  backend: "pi" as const,
  evidence: "pi-transcript" as const,
  ...base,
  messages,
}));

const agyEnvelopeArb = fc.tuple(
  commonArb,
  nullableStringArb,
  nullableStringArb,
  fc.jsonValue(),
  fc.array(fc.jsonValue(), { maxLength: 3 }),
  fc.oneof(fc.constant(null), fc.nat({ max: 10_000 }).map((value) => value / 10)),
  fc.oneof(fc.constant(null), fc.nat({ max: 500 })),
).map(([base, conversationId, response, structuredOutput, deniedActions, durationSeconds, numTurns]) => ({
  schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
  backend: "agy" as const,
  evidence: "agy-result" as const,
  ...base,
  conversationId,
  response,
  structuredOutput,
  deniedActions,
  durationSeconds,
  numTurns,
}));

const workerResultArb = fc.oneof(piEnvelopeArb, agyEnvelopeArb);

describe("parseWorkerResult", () => {
  it("binds pi-transcript evidence to the pi backend and agy-result evidence to the agy backend", () => {
    const pi = parseWorkerResult(piEnvelope());
    const agy = parseWorkerResult(agyEnvelope());

    expect(pi).toMatchObject({ ok: true, value: { backend: "pi", evidence: "pi-transcript" } });
    expect(agy).toMatchObject({ ok: true, value: { backend: "agy", evidence: "agy-result" } });
    expect(PI_WORKER_RESULT_FIELDS).toContain("messages");
    expect(PI_WORKER_RESULT_FIELDS).not.toContain("response");
    expect(AGY_WORKER_RESULT_FIELDS).toContain("response");
    expect(AGY_WORKER_RESULT_FIELDS).not.toContain("messages");
    expect(WORKER_USAGE_FIELDS).toHaveLength(7);
  });

  it("property: every valid envelope round-trips through JSON unchanged", () => {
    fc.assert(fc.property(workerResultArb, (envelope) => {
      const wire: unknown = JSON.parse(JSON.stringify(envelope));
      const parsed = parseWorkerResult(wire);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toEqual(wire);
    }));
  });

  it.each([
    ["pi with agy evidence", { ...piEnvelope(), evidence: "agy-result" }, "evidence must be \"pi-transcript\" for backend \"pi\", got \"agy-result\""],
    ["agy with pi evidence", { ...agyEnvelope(), evidence: "pi-transcript" }, "evidence must be \"agy-result\" for backend \"agy\", got \"pi-transcript\""],
  ])("refuses %s", (_name, raw, issue) => {
    expect(parseWorkerResult(raw)).toEqual({
      ok: false,
      error: { kind: "invalid-worker-result", issues: [issue] },
    });
  });

  it("property: backend and evidence must agree for every backend", () => {
    fc.assert(fc.property(fc.constantFrom(...WORKER_BACKENDS), (backend) => {
      const expected = WORKER_EVIDENCE_CAPABILITIES[backend];
      const wrong = backend === "pi" ? "agy-result" : "pi-transcript";
      const base = backend === "pi" ? piEnvelope() : agyEnvelope();
      const parsed = parseWorkerResult({ ...base, evidence: wrong });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.issues[0]).toBe(
          `evidence must be ${JSON.stringify(expected)} for backend ${JSON.stringify(backend)}, got ${JSON.stringify(wrong)}`,
        );
      }
    }));
  });

  it("refuses variant fields that belong to the other backend, missing fields, and surplus fields", () => {
    const cases: readonly [string, unknown, string][] = [
      ["pi carrying agy response", { ...piEnvelope(), response: "done" }, "worker result.response is not allowed"],
      ["agy carrying a transcript", { ...agyEnvelope(), messages: [] }, "worker result.messages is not allowed"],
      ["missing transcript", without(piEnvelope(), "messages"), "worker result.messages is required"],
      ["missing schemaVersion", without(piEnvelope(), "schemaVersion"), "worker result.schemaVersion is required"],
      ["surplus field", { ...piEnvelope(), extra: true }, "worker result.extra is not allowed"],
      ["not a plain object", null, "worker result must be a plain object"],
      ["an array", [], "worker result must be a plain object"],
    ];
    for (const [name, raw, issue] of cases) {
      const parsed = parseWorkerResult(raw);
      expect(parsed.ok, name).toBe(false);
      if (!parsed.ok) expect(parsed.error.issues.join(" | "), name).toContain(issue);
    }
  });

  it.each([
    ["unknown backend", { ...piEnvelope(), backend: "claude" }, "backend must be one of pi, agy, got \"claude\""],
    ["wrong schema version", { ...piEnvelope(), schemaVersion: 2 }, "schemaVersion must be 1, got 2"],
    ["blank agent", { ...piEnvelope(), agent: "   " }, "agent must be a non-empty string"],
    ["non-string task", { ...piEnvelope(), task: 7 }, "task must be a string"],
    ["unknown outcome", { ...piEnvelope(), outcome: "done" }, "outcome must be one of success, failed, aborted, timed-out, soft-denied, got \"done\""],
    ["fractional exitCode", { ...piEnvelope(), exitCode: 1.5 }, "exitCode must be a finite safe integer"],
    ["non-string stopReason", { ...piEnvelope(), stopReason: 5 }, "stopReason must be a string or null, got 5"],
    ["non-string errorMessage", { ...piEnvelope(), errorMessage: { text: "boom" } }, "errorMessage must be a string or null, got object"],
    ["non-string model", { ...piEnvelope(), model: true }, "model must be a string or null, got true"],
    ["non-array transcript", { ...piEnvelope(), messages: "not-a-transcript" }, "messages must be an array for a pi-transcript result"],
  ])("refuses invalid common field: %s", (_name, raw, issue) => {
    expect(parseWorkerResult(raw)).toEqual({
      ok: false,
      error: { kind: "invalid-worker-result", issues: [issue] },
    });
  });

  it("refuses invalid usage fields", () => {
    const cases: readonly [string, unknown, string][] = [
      ["usage not a record", { ...piEnvelope(), usage: [] }, "usage must be a plain object"],
      ["usage missing input", { ...piEnvelope(), usage: without(usage(), "input") }, "worker result usage.input is required"],
      ["usage surplus field", { ...piEnvelope(), usage: { ...usage(), extra: 1 } }, "worker result usage.extra is not allowed"],
      ["negative input", { ...piEnvelope(), usage: { ...usage(), input: -1 } }, "usage.input must be a non-negative safe integer"],
      ["fractional turns", { ...piEnvelope(), usage: { ...usage(), turns: 1.5 } }, "usage.turns must be a non-negative safe integer"],
      ["infinite cost", { ...piEnvelope(), usage: { ...usage(), cost: Number.POSITIVE_INFINITY } }, "usage.cost must be a finite non-negative number"],
    ];
    for (const [name, raw, issue] of cases) {
      const parsed = parseWorkerResult(raw);
      expect(parsed.ok, name).toBe(false);
      if (!parsed.ok) expect(parsed.error.issues.join(" | "), name).toContain(issue);
    }
  });

  it("refuses invalid agy-only fields", () => {
    const cases: readonly [string, unknown, string][] = [
      ["non-string conversationId", { ...agyEnvelope(), conversationId: 4 }, "conversationId must be a string or null, got 4"],
      ["non-string response", { ...agyEnvelope(), response: 3 }, "response must be a string or null, got 3"],
      ["undefined structuredOutput", { ...agyEnvelope(), structuredOutput: undefined }, "structuredOutput must be a JSON value or null"],
      ["non-array deniedActions", { ...agyEnvelope(), deniedActions: null }, "deniedActions must be an array"],
      ["negative duration", { ...agyEnvelope(), durationSeconds: -1 }, "durationSeconds must be a finite non-negative number or null, got -1"],
      ["fractional numTurns", { ...agyEnvelope(), numTurns: 1.2 }, "numTurns must be a non-negative safe integer or null, got 1.2"],
    ];
    for (const [name, raw, issue] of cases) {
      const parsed = parseWorkerResult(raw);
      expect(parsed.ok, name).toBe(false);
      if (!parsed.ok) expect(parsed.error.issues.join(" | "), name).toContain(issue);
    }
  });

  it("property: arbitrary wire input is refused with issues or accepted, never thrown", () => {
    fc.assert(fc.property(fc.anything(), (raw) => {
      const parsed = parseWorkerResult(raw);
      if (!parsed.ok) {
        expect(parsed.error.kind).toBe("invalid-worker-result");
        expect(parsed.error.issues.length).toBeGreaterThan(0);
      }
    }));
  });
});

describe("mapping backend results into the envelope", () => {
  it("maps a Pi subagent result to transcript evidence and derives its outcome", () => {
    const messages = [{ role: "assistant", content: [{ type: "text", text: "done" }] }];
    const mapped = piWorkerResultOf({
      agent: "code-reviewer",
      task: "Review the change",
      exitCode: 0,
      stopReason: "stop",
      errorMessage: 17,
      messages,
      model: "pi-model",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, contextTokens: 5, turns: 1 },
    });

    expect(mapped).toMatchObject({
      backend: "pi",
      evidence: "pi-transcript",
      outcome: "success",
      exitCode: 0,
      stopReason: "stop",
      errorMessage: null,
      model: "pi-model",
    });
    expect(mapped.messages).toEqual(messages);
    expect(Object.isFrozen(mapped.messages)).toBe(true);
    expect(mapped.usage).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, contextTokens: 5, turns: 1 });

    const bare = piWorkerResultOf({ agent: "a", task: "t", exitCode: 0, messages: [] });
    expect(bare).toMatchObject({ outcome: "success", stopReason: null, errorMessage: null, model: null, usage: EMPTY_WORKER_USAGE });
    expect(bare.exitCode).toBe(0);
  });

  it("property: Pi mapping preserves the lifecycle outcome and produces a parseable envelope", () => {
    fc.assert(fc.property(
      fc.integer({ min: -100, max: 255 }),
      fc.oneof(fc.constant(null), fc.constantFrom("stop", "error", "aborted", "other")),
      (exitCode, stopReason) => {
        const mapped = piWorkerResultOf({ agent: "a", task: "t", exitCode, stopReason, messages: [] });
        expect(mapped.outcome).toBe(piWorkerOutcome({ exitCode, stopReason }));
        expect(workerResultFailed(mapped)).toBe(mapped.outcome !== "success");
        expect(parseWorkerResult(JSON.parse(JSON.stringify(mapped)) as unknown).ok).toBe(true);
      },
    ));
  });

  it("maps a normalized agy result to answer evidence without synthesizing a Pi transcript", () => {
    const mapped = agyWorkerResultOf({
      agent: "code-reviewer",
      task: "Review the change",
      outcome: "success",
      model: "gemini-4-hydrogen-low",
      usage: { input: 10, output: 20, cacheRead: 1, cacheWrite: 0, cost: 0, contextTokens: 31, turns: 2 },
      conversationId: "conversation-1",
      response: "done",
      structuredOutput: { verdict: "ok" },
      deniedActions: [{ action: "command", display_name: "Bash" }],
      durationSeconds: 1.5,
      numTurns: 2,
    });

    expect(mapped).toMatchObject({
      backend: "agy",
      evidence: "agy-result",
      outcome: "success",
      exitCode: 0,
      stopReason: "stop",
      errorMessage: null,
      conversationId: "conversation-1",
      response: "done",
      structuredOutput: { verdict: "ok" },
      deniedActions: [{ action: "command", display_name: "Bash" }],
      durationSeconds: 1.5,
      numTurns: 2,
    });
    expect(Object.hasOwn(mapped, "messages")).toBe(false);
    expect(parseWorkerResult(JSON.parse(JSON.stringify(mapped)) as unknown).ok).toBe(true);
  });

  it("maps every agy lifecycle outcome to its exit code and fails closed on every non-success", () => {
    const expected: Record<(typeof AGY_WORKER_OUTCOMES)[number], readonly [string, number]> = {
      success: ["success", 0],
      soft_denied: ["soft-denied", 1],
      timeout: ["timed-out", 124],
      error: ["failed", 1],
    };
    for (const outcome of AGY_WORKER_OUTCOMES) {
      const mapped = agyWorkerResultOf({ agent: "a", task: "t", outcome });
      const [neutralOutcome, exitCode] = expected[outcome];
      expect(mapped.outcome).toBe(neutralOutcome);
      expect(mapped.exitCode).toBe(exitCode);
      expect(mapped.stopReason).toBe(outcome === "success" ? "stop" : "error");
      expect(workerResultFailed(mapped)).toBe(outcome !== "success");
      expect(mapped.deniedActions).toEqual([]);
      expect(mapped.usage).toEqual(EMPTY_WORKER_USAGE);
      expect(parseWorkerResult(JSON.parse(JSON.stringify(mapped)) as unknown).ok).toBe(true);
    }
    const aborted = agyWorkerResultOf({ agent: "a", task: "t", outcome: "error", stopReason: "aborted" });
    expect(aborted).toMatchObject({ outcome: "failed", stopReason: "aborted", exitCode: 1 });
  });
});

describe("worker result classification", () => {
  it("treats every outcome except success as a settlement failure, including soft-denial at exit 0", () => {
    for (const outcome of WORKER_OUTCOMES) {
      const parsed = parseWorkerResult({ ...agyEnvelope(), outcome, exitCode: outcome === "success" ? 0 : 1 });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(workerResultFailed(parsed.value)).toBe(outcome !== "success");
    }
    const softDenied = parseWorkerResult({ ...agyEnvelope(), outcome: "soft-denied", exitCode: 0 });
    expect(softDenied.ok).toBe(true);
    if (softDenied.ok) expect(workerResultFailed(softDenied.value)).toBe(true);
  });

  it("maps Pi exit/stop signals to the neutral outcome with abort and timeout distinct", () => {
    expect(piWorkerOutcome({ exitCode: 0, stopReason: "stop" })).toBe("success");
    expect(piWorkerOutcome({ exitCode: 0 })).toBe("success");
    expect(piWorkerOutcome({ exitCode: 0, stopReason: "error" })).toBe("failed");
    expect(piWorkerOutcome({ exitCode: 1, stopReason: "stop" })).toBe("failed");
    expect(piWorkerOutcome({ exitCode: 124, stopReason: "stop" })).toBe("timed-out");
    expect(piWorkerOutcome({ exitCode: 0, stopReason: "aborted" })).toBe("aborted");
    expect(piWorkerOutcome({ exitCode: 124, stopReason: "aborted" })).toBe("aborted");
  });

  it("exposes the evidence capability per backend", () => {
    const capabilities: Record<string, string> = {};
    for (const backend of WORKER_BACKENDS) capabilities[backend] = WORKER_EVIDENCE_CAPABILITIES[backend];
    expect(capabilities).toEqual({ pi: "pi-transcript", agy: "agy-result" });
  });
});
