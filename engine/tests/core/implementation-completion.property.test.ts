import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  canonicalArtifactBaselineDigest,
  createImplementationAttemptAuthority,
  parseArtifactBaselineDigest,
  parseCanonicalArtifactBaseline,
  parseGitSha,
  parseImplementationAttemptAuthority,
  parseImplementationAttemptHistory,
  parseImplementationAttemptSettlementReceipt,
  parseImplementationAuthorityDigest,
  parseImplementationObservation,
  parseIsoInstant,
  parseReservationId,
  parseSemanticAttempt,
  parseTaskId,
  parseWave,
  observedByteScope,
  settleImplementationAttempt,
  unavailableByteScope,
  type ImplementationAttemptAuthority,
  type ImplementationAttemptSettlementReceipt,
  type TaskByteScopeOutcome,
} from "../../src/core/implementation-completion";
import { parseReviewPath } from "../../src/core/review-packet";
import { UNKNOWN_SCHEME_BASELINE } from "../../src/core/artifact-baseline";
import {
  CLAUDE_CONTENT_BLOCK_TYPES,
  parseCompleteClaudeJsonl,
} from "../../src/core/claude-transcript-integrity";
import { CLAUDE_CONVERSATION_RECORD_TYPES } from "../../src/core/claude-record-kind";
import {
  PI_STRUCTURED_EVIDENCE_POLICY,
  TRUSTED_LEDGER_ONLY_POLICY,
  derivePendingTaskProof,
  evaluateProofObligations,
} from "../../src/core/proof-obligations";
import { value } from "../fixtures/parse-result";
import { environmentFault, MAX_FAULT_DETAIL_LENGTH } from "../../src/core/attempt-fault";
import { observedEvidence, trustedPassEvidence } from "../fixtures/task-lifecycle";

const baseline = (entries: readonly [string, string | null][]) => entries.map(([artifact, digest]) => ({
  artifact,
  snapshot: digest === null ? { kind: "missing" } : { kind: "sha256", digest },
}));

const taskBaseline = baseline([
  ["engine/src/a.ts", "a".repeat(64)],
  ["engine/tests/a.test.ts", null],
]);
const dirtyBaseline = baseline([
  ["README.md", "b".repeat(64)],
  ["engine/src/a.ts", "a".repeat(64)],
]);

function authority(
  semanticAttempt: 1 | 2 = 1,
  reservationId = `reservation-${semanticAttempt}`,
): ImplementationAttemptAuthority {
  return value(createImplementationAttemptAuthority({
    taskId: "T1",
    wave: 2,
    semanticAttempt,
    reservationId,
    headSha: "c".repeat(40),
    reservedAt: `2026-08-23T00:00:0${semanticAttempt}.000Z`,
    taskScopeBaseline: taskBaseline,
    dirtySetBaseline: dirtyBaseline,
  }));
}

const ACCEPTED_BYTE_SCOPE: TaskByteScopeOutcome = observedByteScope([]);
const OUT_OF_SCOPE_WRITES: TaskByteScopeOutcome = observedByteScope([value(parseReviewPath("foreign.ts"))]);
const UNAVAILABLE_BYTE_SCOPE: TaskByteScopeOutcome = unavailableByteScope(
  environmentFault("byte-observation-unavailable", "baseline missing"),
);

const authoredProof = () => derivePendingTaskProof({
  declaredArtifactExpectation: "changed",
  newTestsRequired: true,
  declaredArtifacts: ["engine/src/a.ts", "engine/tests/a.test.ts"],
});

function observation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: "implementation-observed",
    observedAt: "2026-08-23T00:01:00.000Z",
    evidence: trustedPassEvidence(["engine/src/a.ts", "engine/tests/a.test.ts"], { newTestEvidence: "vitest: pass" }),
    proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
    ...overrides,
  };
}

/** The authored Proof, satisfied by the default observation's evidence. */
function satisfiedProof() {
  const parsedObservation = value(parseImplementationObservation(observation()));
  const satisfied = evaluateProofObligations(
    authoredProof().obligations,
    parsedObservation.kind === "implementation-observed"
      ? parsedObservation.evidence
      : observedEvidence({ taskCompleted: false, filesModified: [] }),
  );
  if (satisfied.state !== "satisfied") throw new Error("fixture must satisfy proof");
  return satisfied;
}

function task(
  attempt: ImplementationAttemptAuthority,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: "T1",
    status: "pending" as const,
    proof: authoredProof(),
    active_implementation_attempt: attempt,
    implementation_attempt_history: [],
    ...overrides,
  };
}

function settledValue(result: ReturnType<typeof settleImplementationAttempt>) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.kind);
  return result.value;
}

function acceptedTransition(attempt = authority()) {
  return settledValue(settleImplementationAttempt(
    task(attempt),
    attempt,
    attempt,
    observation(),
    ACCEPTED_BYTE_SCOPE,
  ));
}

function deepFrozen(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return true;
  return Object.isFrozen(raw) && Object.values(raw).every(deepFrozen);
}

const parsers = [
  parseTaskId,
  parseWave,
  parseSemanticAttempt,
  parseReservationId,
  parseGitSha,
  parseIsoInstant,
  parseArtifactBaselineDigest,
  parseImplementationAuthorityDigest,
  (raw: unknown) => parseCanonicalArtifactBaseline(raw, "baseline", UNKNOWN_SCHEME_BASELINE),
  canonicalArtifactBaselineDigest,
  parseImplementationAttemptAuthority,
  parseImplementationObservation,
  parseImplementationAttemptSettlementReceipt,
  parseImplementationAttemptHistory,
] as const;

describe("implementation completion exact parsers", () => {
  it("parses real modern Claude record variants and preserves forward-compatible surplus fields", () => {
    const valid = readFileSync(new URL("../fixtures/claude-modern-transcript.jsonl", import.meta.url), "utf8");
    const complete = parseCompleteClaudeJsonl(valid);
    expect(complete.kind).toBe("complete");
    if (complete.kind !== "complete") return;
    expect(complete.transcript).toBe(valid);
    expect(complete.records).toHaveLength(7);
    expect(complete.records[0]).toMatchObject({
      kind: "harness",
      record: { type: "system", forward_compatible: { protocol: 2 } },
    });
    expect(complete.records[2]).toMatchObject({ kind: "conversation", record: { type: "assistant" } });
    const conversationMessage = (index: number) => {
      const entry = complete.records[index];
      return entry?.kind === "conversation" ? entry.record.message : undefined;
    };
    const message = conversationMessage(2) as { content?: readonly unknown[] } | undefined;
    expect(message?.content?.[0]).toMatchObject({ future_block_field: 1 });
    const nestedResult = conversationMessage(4) as { content?: readonly { content?: readonly unknown[] }[] } | undefined;
    expect(nestedResult?.content?.[0]?.content?.[0]).toMatchObject({
      type: "tool_reference",
      tool_name: "Bash",
      future_reference_field: true,
    });
    expect(nestedResult?.content?.[0]?.content?.[1]).toMatchObject({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: expect.stringMatching(/^iVBOR/),
      },
      future_image_field: "retained",
    });
  });

  it("accepts Claude Code harness records whose message is a request copy, not conversation", () => {
    const valid = readFileSync(new URL("../fixtures/claude-harness-records-transcript.jsonl", import.meta.url), "utf8");
    const complete = parseCompleteClaudeJsonl(valid);
    expect(complete).toMatchObject({ kind: "complete", transcript: valid });
    if (complete.kind !== "complete") return;
    expect(complete.records.map((entry) => [entry.kind, entry.record.type])).toEqual([
      ["conversation", "user"], ["harness", "api-request-shape"], ["harness", "api-request-blob"],
      ["harness", "api-request"], ["conversation", "assistant"], ["conversation", "user"],
      ["conversation", "assistant"], ["conversation", "user"], ["harness", "api-request-blob"],
      ["harness", "api-request-blob"], ["conversation", "assistant"], ["harness", "attachment"],
    ]);
  });

  it("property: a harness record's message is never schema-validated, whatever it holds", () => {
    fc.assert(fc.property(
      fc.string({ minLength: 1, maxLength: 30 })
        .filter((type) => type.trim() !== "" && !(CLAUDE_CONVERSATION_RECORD_TYPES as readonly string[]).includes(type)),
      fc.anything({ maxDepth: 3 }),
      (type, message) => {
        expect(parseCompleteClaudeJsonl(`${JSON.stringify({ type, message })}\n`)).toMatchObject({
          kind: "complete",
          records: [{ kind: "harness", record: { type } }],
        });
      },
    ), { numRuns: 300 });
  });

  it("property: a conversation record's message stays strictly validated", () => {
    fc.assert(fc.property(
      fc.constantFrom(...CLAUDE_CONVERSATION_RECORD_TYPES),
      fc.constantFrom("system", "developer", "tool", ""),
      (type, role) => {
        const parsed = parseCompleteClaudeJsonl(`${JSON.stringify({ type, message: { role, content: "x" } })}\n`);
        expect(parsed).toMatchObject({ kind: "malformed", line: 1, reason: expect.stringContaining("role") });
      },
    ), { numRuns: 50 });
  });

  it.each([
    ["empty transcript", "", "at least one supported record", null],
    ["blank transcript", "\n\n", "at least one supported record", null],
    ["empty object", "{}", "type", 1],
    ["null", "null", "plain object", 1],
    ["scalar", "42", "plain object", 1],
    ["array", "[]", "plain object", 1],
    ["missing message role", '{"type":"user","message":{"content":"hello"}}', "role", 1],
    ["non-string message role", '{"type":"user","message":{"role":1,"content":"hello"}}', "role", 1],
    ["unsupported message content", '{"type":"user","message":{"role":"user","content":null}}', "string or an array", 1],
    ["non-object block", '{"type":"user","message":{"role":"user","content":["hello"]}}', "plain object", 1],
    ["missing block type", '{"type":"assistant","message":{"role":"assistant","content":[{}]}}', "type", 1],
    ["malformed text block", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":7}]}}', "text", 1],
    ["redacted thinking without data", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"redacted_thinking"}]}}', "data", 1],
    ["redacted thinking with empty data", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"redacted_thinking","data":"   "}]}}', "non-empty", 1],
    ["redacted thinking with non-string data", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"redacted_thinking","data":7}]}}', "non-empty", 1],
    ["malformed tool-use block", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"tool-1","name":"Bash","input":[]}]}}', "input", 1],
    ["malformed tool-result block", '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool-1","content":null}]}}', "content", 1],
    ["malformed tool-reference block", '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool-1","content":[{"type":"tool_reference","tool_name":"   "}]}]}}', "tool_name", 1],
    ["image without source", '{"type":"user","message":{"role":"user","content":[{"type":"image"}]}}', "source must be a plain object", 1],
    ["image with URL source", '{"type":"user","message":{"role":"user","content":[{"type":"image","source":{"type":"url","media_type":"image/png","data":"https://example.test/x.png"}}]}}', "type must equal base64", 1],
    ["image with unsupported media type", '{"type":"user","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/svg+xml","data":"PHN2Zz4="}}]}}', "media_type", 1],
    ["image with empty data", '{"type":"user","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":""}}]}}', "data must be a non-empty string", 1],
    ["image with surplus source field", '{"type":"user","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AA==","url":"https://example.test"}}]}}', "exactly type, media_type, and data", 1],
    ["unknown block discriminant", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"future_block","text":"no"}]}}', "must be one of", 1],
    ["misspelled block discriminant", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_uses","id":"tool-1","name":"Bash","input":{}}]}}', "must be one of", 1],
    ["malformed fallback block", '{"type":"assistant","message":{"role":"assistant","content":[{"type":"fallback","from":{"model":""},"to":{"model":"claude"}}]}}', "model", 1],
  ] as const)("rejects the %s record through the bounded schema", (_name, line, expectedReason, expectedLine) => {
    const parsed = parseCompleteClaudeJsonl(`${line}\n`);
    expect(parsed).toMatchObject({ kind: "malformed", line: expectedLine, reason: expect.stringContaining(expectedReason) });
    expect(parsed).not.toHaveProperty("transcript");
  });

  it("accepts every explicit supported arm with surplus fields", () => {
    const blocks = [
      { type: "text", text: "done", future: true },
      { type: "thinking", thinking: "work", signature: "sig", future: true },
      { type: "redacted_thinking", data: "opaque-provider-data", future: true },
      { type: "tool_use", id: "tool-1", name: "Bash", input: {}, future: true },
      { type: "server_tool_use", id: "server-1", name: "search", input: {}, future: true },
      { type: "tool_result", tool_use_id: "tool-1", content: "pass", is_error: false, future: true },
      { type: "tool_reference", tool_name: "Bash", future: true },
      { type: "image", source: { type: "base64", media_type: "image/webp", data: "UklGRg==" }, future: true },
      { type: "fallback", from: { model: "claude-fable", future: true }, to: { model: "claude-opus" }, future: true },
    ];
    expect(blocks.map(({ type }) => type)).toEqual(CLAUDE_CONTENT_BLOCK_TYPES);
    for (const block of blocks) {
      expect(parseCompleteClaudeJsonl(JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [block], future_message_field: true },
        future_record_field: true,
      }) + "\n").kind).toBe("complete");
    }
  });

  it("property: every unsupported nonblank block discriminant fails closed", () => {
    fc.assert(fc.property(
      fc.string({ minLength: 1, maxLength: 40 })
        .filter((type) => type.trim() !== "" && !(CLAUDE_CONTENT_BLOCK_TYPES as readonly string[]).includes(type)),
      (type) => {
        const parsed = parseCompleteClaudeJsonl(JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type, text: "plausible" }] },
        }));
        expect(parsed.kind).toBe("malformed");
        expect(parsed).not.toHaveProperty("transcript");
      },
    ), { numRuns: 500 });
  });

  it("rejects a syntactically malformed tail without exposing partial transcript authority", () => {
    const valid = '{"type":"user"}\n\n{"type":"assistant"}\n';
    const malformed = parseCompleteClaudeJsonl(`${valid}{"type":"assistant"`);
    expect(malformed).toMatchObject({
      kind: "malformed",
      line: 4,
      reason: expect.stringContaining("malformed or truncated"),
    });
    expect(malformed).not.toHaveProperty("transcript");
  });

  it("is total over unknown Claude transcript inputs and arbitrary strings", () => {
    fc.assert(fc.property(fc.anything({ maxDepth: 5 }), (raw) => {
      expect(() => parseCompleteClaudeJsonl(raw)).not.toThrow();
      expect(["complete", "malformed"]).toContain(parseCompleteClaudeJsonl(raw).kind);
    }), { numRuns: 500 });
    fc.assert(fc.property(fc.string(), (raw) => {
      expect(() => parseCompleteClaudeJsonl(raw)).not.toThrow();
    }), { numRuns: 500 });
  });

  it("are total over arbitrary unknown input", () => {
    fc.assert(fc.property(fc.anything({ maxDepth: 5 }), (raw) => {
      parsers.forEach((parser) => {
        expect(() => parser(raw)).not.toThrow();
        expect(typeof parser(raw).ok).toBe("boolean");
      });
    }), { numRuns: 500 });
  });

  it("uses exact branded primitive grammars", () => {
    expect(parseTaskId("T42").ok).toBe(true);
    expect(parseTaskId("task-42").ok).toBe(false);
    expect(parseWave(1).ok).toBe(true);
    expect(parseWave(0).ok).toBe(false);
    expect(parseSemanticAttempt(1).ok).toBe(true);
    expect(parseSemanticAttempt(3).ok).toBe(false);
    expect(parseReservationId("reservation:1").ok).toBe(true);
    expect(parseReservationId("../reservation").ok).toBe(false);
    expect(parseGitSha("a".repeat(40)).ok).toBe(true);
    expect(parseGitSha("A".repeat(40)).ok).toBe(false);
    expect(parseIsoInstant("2026-08-23T00:00:00.000Z").ok).toBe(true);
    expect(parseIsoInstant("2026-08-23T00:00:00Z").ok).toBe(false);
  });

  it("rejects surplus keys at every authority, observation, outcome, and receipt arm", () => {
    const attempt = authority();
    const transition = acceptedTransition(attempt);
    if (transition.kind !== "implemented") throw new Error("fixture must implement");
    const cases = [
      parseImplementationAttemptAuthority({ ...attempt, surplus: true }),
      parseImplementationObservation({ ...observation(), surplus: true }),
      parseImplementationObservation({
        schemaVersion: 1,
        kind: "implementation-observation-unavailable",
        observedAt: "2026-08-23T00:01:00.000Z",
        failure: {
          kind: "observation-unavailable",
          fault: { party: "environment", kind: "transcript-unavailable", detail: "read failed" },
          surplus: true,
        },
      }),
      parseImplementationAttemptSettlementReceipt({ ...transition.receipt, surplus: true }),
      parseCanonicalArtifactBaseline([{
        ...taskBaseline[0],
        surplus: true,
      }], "baseline", UNKNOWN_SCHEME_BASELINE),
      parseCanonicalArtifactBaseline([{
        artifact: "engine/src/a.ts",
        snapshot: { kind: "missing", surplus: true },
      }], "baseline", UNKNOWN_SCHEME_BASELINE),
    ];
    cases.forEach((parsed) => expect(parsed.ok).toBe(false));
  });

  it("round-trips canonical authority, observation, receipt, and history immutably", () => {
    const attempt = authority();
    const observed = value(parseImplementationObservation(observation()));
    const transition = acceptedTransition(attempt);
    if (transition.kind !== "implemented") throw new Error("fixture must implement");
    const valuesAndParsers = [
      [attempt, parseImplementationAttemptAuthority],
      [observed, parseImplementationObservation],
      [transition.receipt, parseImplementationAttemptSettlementReceipt],
      [[transition.receipt], parseImplementationAttemptHistory],
    ] as const;
    valuesAndParsers.forEach(([value, parser]) => {
      const parsed = parser(JSON.parse(JSON.stringify(value)));
      expect(parsed).toEqual({ ok: true, value });
      expect(parsed.ok && deepFrozen(parsed.value)).toBe(true);
    });
  });
});

describe("canonical baseline and self-digest policy", () => {
  it("treats baseline arrays as unordered path-keyed sets", () => {
    fc.assert(fc.property(fc.boolean(), (reverse) => {
      const input = reverse ? [...taskBaseline].reverse() : taskBaseline;
      expect(value(canonicalArtifactBaselineDigest(input)))
        .toBe(value(canonicalArtifactBaselineDigest(taskBaseline)));
      expect(value(parseCanonicalArtifactBaseline(input, "baseline", UNKNOWN_SCHEME_BASELINE)).map((entry) => entry.artifact))
        .toEqual(["engine/src/a.ts", "engine/tests/a.test.ts"]);
    }));
  });

  it("changes baseline digest with path, missing/present state, or bytes and rejects duplicates", () => {
    const original = value(canonicalArtifactBaselineDigest(taskBaseline));
    const mutations = [
      baseline([["engine/src/renamed.ts", "a".repeat(64)], ["engine/tests/a.test.ts", null]]),
      baseline([["engine/src/a.ts", null], ["engine/tests/a.test.ts", null]]),
      baseline([["engine/src/a.ts", "d".repeat(64)], ["engine/tests/a.test.ts", null]]),
    ];
    mutations.forEach((mutation) => expect(value(canonicalArtifactBaselineDigest(mutation))).not.toBe(original));
    expect(parseCanonicalArtifactBaseline([taskBaseline[0], taskBaseline[0]], "baseline", UNKNOWN_SCHEME_BASELINE).ok).toBe(false);
  });

  it("rejects authority and receipt self-digest tampering", () => {
    const attempt = authority();
    for (const mutation of [
      { ...attempt, reservationId: "tampered" },
      { ...attempt, semanticAttempt: 2 },
      { ...attempt, taskScopeBaselineDigest: "d".repeat(64) },
      { ...attempt, authorityDigest: "e".repeat(64) },
    ]) expect(parseImplementationAttemptAuthority(mutation).ok).toBe(false);

    const transition = acceptedTransition(attempt);
    if (transition.kind !== "implemented") throw new Error("fixture must implement");
    expect(parseImplementationAttemptSettlementReceipt({
      ...transition.receipt,
      observedAt: "2026-08-23T00:02:00.000Z",
    }).ok).toBe(false);
  });
});

describe("Implementation Completion Oracle", () => {
  it("implements only with an accepted byte scope and satisfied Proof", () => {
    const attempt = authority();
    const transition = acceptedTransition(attempt);
    expect(transition.kind).toBe("implemented");
    if (transition.kind !== "implemented") return;
    expect(transition.proof.state).toBe("satisfied");
    expect(transition.receipt.transition).toBe("implemented");
    expect(transition.receipt.consumesSemanticAttempt).toBe(false);
  });

  it("preserves Pi structured provenance under the supplied ProofEvaluationPolicy", () => {
    const attempt = authority();
    const piObservation = observation({
      evidence: observedEvidence({
        taskCompleted: true,
        testResult: { verdict: "untrusted", passed: true, label: "pi-structured: tool-result", provenance: "pi-structured" },
        filesModified: ["engine/src/a.ts", "engine/tests/a.test.ts"],
        newTestsWritten: true,
      }),
      proofEvaluationPolicy: PI_STRUCTURED_EVIDENCE_POLICY,
    });
    const transition = settledValue(settleImplementationAttempt(
      task(attempt), attempt, attempt, piObservation, ACCEPTED_BYTE_SCOPE,
    ));
    expect(transition.kind).toBe("implemented");
    if (transition.kind === "implemented") {
      expect(transition.proof.evidence).toContainEqual(expect.objectContaining({
        kind: "regression-test-pass",
        provenance: "pi-structured",
        verdict: "untrusted-pass",
      }));
      expect(transition.proof.evidence).not.toContainEqual(expect.objectContaining({
        kind: "regression-test-pass",
        provenance: "evidence-ledger",
      }));
    }
  });

  it("classifies attempt-1 semantic failure as retry-required", () => {
    const attempt = authority(1);
    const failing = observation({
      evidence: observedEvidence({
        taskCompleted: true,
        testResult: { verdict: "trusted-fail" },
        filesModified: [],
        newTestsWritten: false,
      }),
    });
    const transition = settledValue(settleImplementationAttempt(
      task(attempt), attempt, attempt, failing, ACCEPTED_BYTE_SCOPE,
    ));
    expect(transition.kind).toBe("retry-required");
    if (transition.kind === "retry-required") {
      expect(transition.attempt).toBe(2);
      expect(transition.receipt.consumesSemanticAttempt).toBe(true);
    }
  });

  it("classifies attempt-2 semantic failure as escalation-required and never retries", () => {
    fc.assert(fc.property(fc.constantFrom("trusted-fail", "missing-artifacts"), (failureMode) => {
      const attempt = authority(2, `reservation-attempt-2-${failureMode}`);
      const failedObservation = failureMode === "trusted-fail"
        ? observation({ evidence: observedEvidence({
          taskCompleted: true,
          testResult: { verdict: "trusted-fail" },
          filesModified: ["engine/src/a.ts", "engine/tests/a.test.ts"],
          newTestsWritten: true,
        }) })
        : observation({ evidence: trustedPassEvidence([]) });
      const transition = settledValue(settleImplementationAttempt(
        task(attempt), attempt, attempt, failedObservation, ACCEPTED_BYTE_SCOPE,
      ));
      expect(transition.kind).toBe("escalation-required");
      if (transition.kind === "escalation-required") {
        expect(transition.receipt.consumesSemanticAttempt).toBe(true);
      }
    }));
  });

  it("does not consume a semantic attempt for observation or byte-scope infrastructure uncertainty", () => {
    const attempt = authority();
    const transcriptFault = environmentFault("transcript-unavailable", "harness evidence missing");
    const unavailableObservation = {
      schemaVersion: 1,
      kind: "implementation-observation-unavailable",
      observedAt: "2026-08-23T00:01:00.000Z",
      failure: { kind: "observation-unavailable", fault: transcriptFault },
    };
    for (const [observed, byteScope, failure, recorded] of [
      [unavailableObservation, ACCEPTED_BYTE_SCOPE, { kind: "implementation-observation-unavailable", fault: transcriptFault },
        "environment-fault:transcript-unavailable"],
      [observation(), UNAVAILABLE_BYTE_SCOPE, {
        kind: "task-byte-scope-unavailable",
        fault: environmentFault("byte-observation-unavailable", "baseline missing"),
      }, "environment-fault:byte-observation-unavailable"],
    ] as const) {
      const transition = settledValue(settleImplementationAttempt(task(attempt), attempt, attempt, observed, byteScope));
      expect(transition.kind).toBe("infrastructure-blocked");
      if (transition.kind === "infrastructure-blocked") {
        expect(transition.failures).toEqual([failure]);
        // Receipt failure kinds are sorted, so the recorded fault precedes its failure.
        expect(transition.receipt.failureKinds).toEqual([recorded, failure.kind]);
        expect(transition.receipt.consumesSemanticAttempt).toBe(false);
      }
    }
  });

  it("classifies stale, duplicate, and already-completed settlement idempotently", () => {
    const current = authority(1, "reservation-current");
    const stale = authority(1, "reservation-stale");
    expect(settledValue(settleImplementationAttempt(
      task(current), current, stale, observation(), ACCEPTED_BYTE_SCOPE,
    ))).toEqual({ kind: "ignored", reason: "stale" });

    const implemented = acceptedTransition(current);
    if (implemented.kind !== "implemented") throw new Error("fixture must implement");
    expect(settledValue(settleImplementationAttempt(
      task(current, { implementation_attempt_history: [implemented.receipt] }),
      current,
      current,
      observation(),
      ACCEPTED_BYTE_SCOPE,
    ))).toEqual({ kind: "ignored", reason: "duplicate" });

    expect(settledValue(settleImplementationAttempt(
      task(current, {
        status: "completed",
        proof: satisfiedProof(),
        active_implementation_attempt: undefined,
      }),
      current,
      current,
      observation(),
      ACCEPTED_BYTE_SCOPE,
    ))).toEqual({ kind: "ignored", reason: "already-completed" });
  });

  it("cannot implement an out-of-scope write even when Proof itself is satisfied", () => {
    const attempt = authority();
    const transition = settledValue(settleImplementationAttempt(
      task(attempt),
      attempt,
      attempt,
      observation(),
      OUT_OF_SCOPE_WRITES,
    ));
    expect(transition).toMatchObject({ kind: "retry-required", basis: "judged" });
    if (transition.kind === "retry-required" && transition.basis === "judged") {
      expect(transition.proof.state).toBe("satisfied");
      expect(transition.failures).toEqual([{ kind: "task-byte-scope-violation", paths: ["foreign.ts"] }]);
      expect(transition.receipt.failureKinds).toEqual(["task-byte-scope-violation"]);
      expect(transition.receipt.consumesSemanticAttempt).toBe(true);
    }
  });

  it("settlement is deterministic and does not mutate any input", () => {
    const attempt = authority();
    const inputTask = task(attempt);
    const inputObservation = observation();
    const before = JSON.stringify([inputTask, attempt, inputObservation, OUT_OF_SCOPE_WRITES]);
    const first = settleImplementationAttempt(inputTask, attempt, attempt, inputObservation, OUT_OF_SCOPE_WRITES);
    const second = settleImplementationAttempt(inputTask, attempt, attempt, inputObservation, OUT_OF_SCOPE_WRITES);
    expect(second).toEqual(first);
    expect(JSON.stringify([inputTask, attempt, inputObservation, OUT_OF_SCOPE_WRITES])).toBe(before);
  });

  it("settles several unsorted duplicate outside paths into one violation naming each path once, sorted", () => {
    const attempt = authority();
    const outside = ["z.ts", "a.ts", "z.ts"].map((path) => value(parseReviewPath(path)));
    const transition = settledValue(settleImplementationAttempt(
      task(attempt), attempt, attempt, observation(), observedByteScope(outside),
    ));
    expect(transition).toMatchObject({ kind: "retry-required", basis: "judged" });
    if (transition.kind === "retry-required" && transition.basis === "judged") {
      expect(transition.failures).toEqual([{ kind: "task-byte-scope-violation", paths: ["a.ts", "z.ts"] }]);
    }
  });

  it("settles a blank unavailable detail as the default detail, exactly as minted, and records its environment fault", () => {
    const attempt = authority();
    const fault = environmentFault("byte-observation-unavailable", "");
    const transition = settledValue(settleImplementationAttempt(
      task(attempt), attempt, attempt, observation(), unavailableByteScope(fault),
    ));
    expect(transition.kind).toBe("infrastructure-blocked");
    if (transition.kind === "infrastructure-blocked") {
      expect(transition.failures).toEqual([
        { kind: "task-byte-scope-unavailable", fault: { party: "environment", kind: "byte-observation-unavailable", detail: "no detail was recorded" } },
      ]);
      expect(transition.receipt.failureKinds).toContain("environment-fault:byte-observation-unavailable");
      expect(transition.environmentBlocks).toEqual({ kind: "below-cap", blocks: 1 });
    }
  });

  it("refuses a Task whose status and Proof disagree, or whose Proof does not parse, as invalid-task", () => {
    const attempt = authority();
    const satisfied = satisfiedProof();
    const settle = (overrides: Record<string, unknown>) =>
      settleImplementationAttempt(task(attempt, overrides), attempt, attempt, observation(), ACCEPTED_BYTE_SCOPE);

    for (const status of ["implemented", "completed"] as const) {
      expect(settle({ status })).toEqual({
        ok: false,
        error: { kind: "invalid-task", errors: ["implementation-bearing modern Task must carry satisfied Proof"] },
      });
    }
    expect(settle({ status: "failed", proof: satisfied })).toEqual({
      ok: false,
      error: { kind: "invalid-task", errors: ["failed Task must carry failed Proof"] },
    });
    expect(settle({ proof: { ...authoredProof(), state: "bogus" } })).toEqual({
      ok: false,
      error: { kind: "invalid-task", errors: ["proof.state must be pending, failed, or satisfied"] },
    });
  });
});

describe("settlement receipt history", () => {
  it("preserves ordered roundtrip history while rejecting duplicate receipt and reservation identities", () => {
    const first = acceptedTransition(authority(1, "receipt-reservation-1"));
    const secondAttempt = authority(2, "receipt-reservation-2");
    const second = settledValue(settleImplementationAttempt(
      task(secondAttempt),
      secondAttempt,
      secondAttempt,
      observation({ evidence: observedEvidence({
        taskCompleted: false,
        testResult: { verdict: "trusted-fail" },
        filesModified: [],
        newTestsWritten: false,
      }) }),
      ACCEPTED_BYTE_SCOPE,
    ));
    if (first.kind !== "implemented" || second.kind !== "escalation-required") {
      throw new Error("fixtures must settle");
    }
    const history: readonly ImplementationAttemptSettlementReceipt[] = [first.receipt, second.receipt];
    expect(value(parseImplementationAttemptHistory(history))).toEqual(history);
    expect(parseImplementationAttemptHistory([first.receipt, first.receipt]).ok).toBe(false);
    expect(parseImplementationAttemptHistory([
      first.receipt,
      { ...second.receipt, reservationId: first.receipt.reservationId },
    ]).ok).toBe(false);
  });
});

describe("the byte-scope outcome's constructors — the only way to mint one", () => {
  const reviewPath = fc.constantFrom("a.ts", "b/c.ts", "b/d.ts", "z.md", "Z.md").map((path) => value(parseReviewPath(path)));

  it("accepts exactly when nothing was written outside, and otherwise names each outside path once, sorted", () => {
    fc.assert(fc.property(fc.array(reviewPath, { maxLength: 8 }), (outside) => {
      const outcome = observedByteScope(outside);
      if (outside.length === 0) {
        expect(outcome).toEqual({ kind: "accepted" });
        return;
      }
      expect(outcome.kind).toBe("out-of-scope-writes");
      if (outcome.kind !== "out-of-scope-writes") return;
      expect(new Set(outcome.paths)).toEqual(new Set(outside));
      expect(new Set(outcome.paths).size).toBe(outcome.paths.length);
      expect(outcome.paths.every((path, index) => index === 0 || outcome.paths[index - 1]! < path)).toBe(true);
      // Canonical: the order the shell observed the paths in never shows.
      expect(observedByteScope([...outside].reverse())).toEqual(outcome);
    }));
  });

  it("bounds an environment fault's detail: one non-blank line, at most MAX_FAULT_DETAIL_LENGTH characters", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.string({ minLength: 4_000, maxLength: 5_000 }), fc.constantFrom("", "  \n\t")), (text) => {
      const { fault } = unavailableByteScope(environmentFault("byte-observation-unavailable", text));
      expect(fault.detail.trim()).not.toBe("");
      expect(fault.detail).not.toMatch(/[\r\n]/u);
      expect(fault.detail.length).toBeLessThanOrEqual(MAX_FAULT_DETAIL_LENGTH);
      const line = text.replace(/[\r\n]+/gu, " ").trim();
      if (line !== "") expect(line.startsWith(fault.detail)).toBe(true);
    }));
    expect(unavailableByteScope(environmentFault("byte-observation-unavailable", "   ")).fault.detail).toBe("no detail was recorded");
  });

  it("refuses an unminted outcome at compile time", () => {
    // @ts-expect-error a literal is not a minted byte-scope outcome
    const forged: TaskByteScopeOutcome = { kind: "accepted" };
    void forged;
  });
});
