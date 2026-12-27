import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  createEscalationRemediationReceipt,
  parseImplementationAttemptSettlementReceipt,
  observedByteScope,
  settleImplementationAttempt,
  type ImplementationAttemptAuthority,
  type ImplementationAttemptSettlementReceipt,
} from "../../src/core/implementation-completion";
import { changedFileLintFailureKind, lintFindingOf } from "../../src/core/changed-file-lint";
import { distillBaselineFailureKind } from "../../src/core/distill-baseline";
import { nonEmptyOf } from "../../src/core/orchestration-contract/identity";
import { environmentFault } from "../../src/core/attempt-fault";
import {
  authorizeImplementationSpawn,
  createImplementationAttemptContext,
  deriveImplementationRetryDisposition,
  redBaselineBefore,
  parseImplementationAttemptContext,
  parseImplementationRetryContext,
  renderImplementationRetryContext,
} from "../../src/core/implementation-retry";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { canonicalJson, type JsonValue } from "../../src/core/review-packet";
import { sha256Hex } from "../../src/core/digest";
import {
  CONTRACT_VIOLATED_FAILURE_KIND_PREFIX,
  contractViolatedFailureKind,
  derivePendingTaskProof,
} from "../../src/core/proof-obligations";
import { compareStrings } from "../../src/core/ordering";
import { ENVIRONMENT_BLOCK_CAP } from "../../src/core/environment-block-cap";
import type { ExportBinding } from "../../src/core/skeleton/types";
import { binding } from "../fixtures/skeleton-builders";
import { siblingTaskFixture, trustedPassEvidence } from "../fixtures/task-lifecycle";
import {
  attemptAuthority,
  faultObservation,
  observedImplementation as observation,
  pendingProof,
} from "../fixtures/settlement-attempt";

/** The authority of one attempt reserved `second` seconds into the fixture minute. */
const authority = (semanticAttempt: 1 | 2, reservationId: string, second: number, taskId = "T1"): ImplementationAttemptAuthority =>
  attemptAuthority(semanticAttempt, reservationId, `2026-09-01T00:00:${String(second).padStart(2, "0")}.000Z`, taskId);

const TRANSPORT_FAILURE = environmentFault("agent-process-failed", "temporary transport failure");

/** An environment block's observation: the agent process failed before its evidence completed. */
const unavailable = (observedAt: string) => faultObservation(TRANSPORT_FAILURE, observedAt);

function settle(
  attempt: ImplementationAttemptAuthority,
  history: readonly ImplementationAttemptSettlementReceipt[],
  observed: unknown,
): ImplementationAttemptSettlementReceipt {
  const result = settleImplementationAttempt({
    id: "T1",
    status: "pending",
    proof: pendingProof(),
    active_implementation_attempt: attempt,
    implementation_attempt_history: history,
  }, attempt, attempt, observed, observedByteScope([]));
  if (!result.ok || result.value.kind === "ignored") throw new Error("settlement fixture failed");
  return result.value.receipt;
}

function retryReceipt(): ImplementationAttemptSettlementReceipt {
  const attempt = authority(1, "attempt-one", 1);
  return settle(attempt, [], observation("2026-09-01T00:01:00.000Z", false));
}

function retryTask(history: readonly ImplementationAttemptSettlementReceipt[]) {
  return {
    id: "T1",
    implementation_attempt_history: history,
    implementation_retry_protocol: 2 as const,
    implementation_retry_history_start: 0,
  };
}

describe("bounded implementation retry admission", () => {
  it("starts a fresh lineage at semantic attempt 1 and rejects invented retry context", () => {
    const task = retryTask([]);
    expect(deriveImplementationRetryDisposition(task, undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
    expect(authorizeImplementationSpawn(task, "Task ID: T1", undefined)).toMatchObject({
      ok: true,
      kind: "initial",
      semanticAttempt: 1,
    });

    const foreign = deriveImplementationRetryDisposition(retryTask([retryReceipt()]), undefined);
    if (foreign.kind !== "retry") throw new Error("retry fixture failed");
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${foreign.promptAppendix}`, undefined)).toEqual({
      ok: false,
      error: "Task T1 has no current retry authority; refusing a caller-supplied retry context",
    });
  });

  it("refuses a protocol-2 Task that records no retry history start instead of minting authority", () => {
    // An empty history derives `initial` without reading the history start,
    // so the spawn admission is where its absence must fail closed.
    const { implementation_retry_history_start: _start, ...unstarted } = retryTask([]);
    expect(deriveImplementationRetryDisposition(unstarted, undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
    expect(authorizeImplementationSpawn(unstarted, "Task ID: T1", undefined)).toEqual({
      ok: false,
      error: "Task T1 uses retry protocol 2 but records no retry history start",
    });
  });

  it("refuses a predecessor seed on an empty history before the first settlement can brick the graph", () => {
    // A state-authoring payload that writes a protocol-2 predecessor seed while
    // implementation_attempt_history is empty used to derive {kind: "initial"}
    // and pass the load boundary; after the Task's FIRST settlement the same
    // Task derived kind "invalid" ("initial compatibility prefix cannot carry
    // a retry predecessor"), making the whole graph unloadable until the
    // operator re-populated it. The seed is now refused up front, with the
    // exact diagnostic the walked prefix proves for a non-empty history.
    const seeded = {
      ...retryTask([]),
      implementation_retry_predecessor_receipt_id: retryReceipt().receiptId,
    };
    expect(deriveImplementationRetryDisposition(seeded, undefined)).toMatchObject({
      kind: "invalid",
      errors: ["initial compatibility prefix cannot carry a retry predecessor"],
    });
    expect(authorizeImplementationSpawn(seeded, "Task ID: T1", undefined)).toMatchObject({ ok: false });
    // An unseeded empty history stays a fresh lineage.
    expect(deriveImplementationRetryDisposition(retryTask([]), undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
  });

  it("requires the byte-exact current retry appendix before minting semantic attempt 2", () => {
    const receipt = retryReceipt();
    const task = retryTask([receipt]);
    const disposition = deriveImplementationRetryDisposition(task, undefined);
    expect(disposition.kind).toBe("retry");
    if (disposition.kind !== "retry") return;

    expect(authorizeImplementationSpawn(task, "Task ID: T1", undefined)).toEqual({
      ok: false,
      error: "Task T1 requires the exact attempt-2 retry context from orchestration status",
    });
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${disposition.promptAppendix}`, undefined)).toMatchObject({
      ok: true,
      kind: "retry",
      taskId: "T1",
      semanticAttempt: 2,
      promptDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      retryContext: disposition.context,
      predecessorReceiptId: receipt.receiptId,
    });
    const tampered = disposition.promptAppendix.replace(receipt.receiptId, "f".repeat(64));
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${tampered}`, undefined)).toMatchObject({ ok: false });
    const reformatted = disposition.promptAppendix.replace(": {", ": { ");
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${reformatted}`, undefined)).toEqual({
      ok: false,
      error: `Task T1 retry context bytes do not match current receipt ${receipt.receiptId}`,
    });
    expect(authorizeImplementationSpawn(
      task,
      `Task ID: T1\n${disposition.promptAppendix}\n${disposition.promptAppendix}`, undefined,
    )).toEqual({
      ok: false,
      error: "implementation prompt must contain at most one retry context",
    });
  });

  it("keeps both unknown-input parsers total", () => {
    fc.assert(fc.property(fc.anything(), (raw) => {
      expect(() => parseImplementationRetryContext(raw)).not.toThrow();
      expect(() => parseImplementationAttemptContext(raw)).not.toThrow();
    }));
  });

  it("round-trips exact retry and attempt contexts and rejects digest tampering", () => {
    const receipt = retryReceipt();
    const disposition = deriveImplementationRetryDisposition(retryTask([receipt]), undefined);
    if (disposition.kind !== "retry") throw new Error("retry fixture failed");
    const parsedRetry = parseImplementationRetryContext(JSON.parse(
      renderImplementationRetryContext(disposition.context, undefined).split(": ", 2)[1]!,
    ));
    expect(parsedRetry).toEqual({ ok: true, value: disposition.context });
    expect(parseImplementationRetryContext({ ...disposition.context, extra: true })).toMatchObject({ ok: false });
    expect(parseImplementationRetryContext({
      ...disposition.context,
      failureKinds: [...disposition.context.failureKinds, disposition.context.failureKinds[0]],
    })).toMatchObject({ ok: false });
    expect(parseImplementationRetryContext({
      ...disposition.context,
      semanticAttempt: 1,
    })).toMatchObject({ ok: false });

    const attempt = authority(2, "attempt-two", 2);
    const prompt = `Task ID: T1\n${disposition.promptAppendix}`;
    const admission = authorizeImplementationSpawn(retryTask([receipt]), prompt, undefined);
    if (!admission.ok || admission.kind !== "retry") throw new Error("retry admission fixture failed");
    const context = createImplementationAttemptContext({
      authority: attempt,
      prompt,
      admission,
    });
    expect(parseImplementationAttemptContext(JSON.parse(JSON.stringify(context)))).toEqual({
      ok: true,
      value: context,
    });
    expect(parseImplementationAttemptContext({ ...context, promptDigest: "b".repeat(64) })).toMatchObject({ ok: false });

    const initialAdmission = authorizeImplementationSpawn(retryTask([]), "Task ID: T1", undefined);
    if (!initialAdmission.ok) throw new Error("initial admission fixture failed");
    expect(() => createImplementationAttemptContext({
      authority: attempt,
      prompt: "Task ID: T1",
      admission: initialAdmission,
    })).toThrow("spawn admission authorizes 1");
    expect(() => createImplementationAttemptContext({
      authority: authority(2, "foreign-task", 3, "T2"),
      prompt,
      admission,
    })).toThrow("belongs to Task T2, but spawn admission belongs to T1");
    expect(() => createImplementationAttemptContext({
      authority: attempt,
      prompt: `${prompt}\nrepresentation drift`,
      admission,
    })).toThrow("does not match admitted prompt bytes");
    expect(() => createImplementationAttemptContext({
      authority: attempt,
      prompt,
      admission: {
        ...admission,
        retryContext: { ...admission.retryContext, taskId: "T2" as typeof admission.taskId },
      },
    })).toThrow("contradictory nested authority");
  });

  it("rejects settlement failure kinds that cannot inhabit Retry Context", () => {
    const receipt = retryReceipt();
    const { receiptId: _receiptId, ...body } = receipt;
    const oversized = {
      ...body,
      failureKinds: Array.from({ length: 65 }, (_, index) => `failure-${String(index).padStart(2, "0")}`),
    };
    expect(parseImplementationAttemptSettlementReceipt({
      ...oversized,
      receiptId: sha256Hex(canonicalJson(oversized as unknown as JsonValue)),
    })).toMatchObject({
      ok: false,
      error: { errors: [expect.stringContaining("must contain at most 64 entries")] },
    });
  });

  it("terminalizes attempt-2 semantic failure as explicit escalation", () => {
    const retry = retryReceipt();
    const attempt2 = authority(2, "attempt-two", 2);
    const escalation = settle(
      attempt2,
      [retry],
      observation("2026-09-01T00:02:00.000Z", false),
    );
    const task = retryTask([retry, escalation]);
    expect(deriveImplementationRetryDisposition(task, undefined)).toMatchObject({
      kind: "escalated",
      receiptId: escalation.receiptId,
    });
    expect(authorizeImplementationSpawn(task, "Task ID: T1", undefined)).toMatchObject({
      ok: false,
      error: expect.stringContaining("requires escalation"),
    });
  });

  it("terminalizes attempt-1 attestation drift instead of refreshing its baseline for a retry", () => {
    const attempt = authority(1, "attestation-drift", 12);
    const attestationProof = derivePendingTaskProof({
      verificationPolicy: {
        regression: { kind: "required" },
        newTests: { kind: "waived", reason: "existing-tests-sufficient" },
      },
      declaredArtifacts: ["src/a.ts"],
      declaredArtifactExpectation: "attested",
    });
    const result = settleImplementationAttempt({
      id: "T1",
      status: "pending",
      proof: attestationProof,
      active_implementation_attempt: attempt,
      implementation_attempt_history: [],
    }, attempt, attempt, {
      ...observation("2026-09-01T00:12:00.000Z", true),
      evidence: trustedPassEvidence(["src/extra.ts"], { newTestsWritten: false }),
    }, observedByteScope([]));
    if (!result.ok || result.value.kind !== "retry-required") throw new Error("attestation drift fixture failed");
    const terminalTask = {
      ...retryTask([result.value.receipt]),
      implementation_attestation: true as const,
      proof: attestationProof,
    };
    expect(deriveImplementationRetryDisposition(terminalTask, undefined)).toMatchObject({
      kind: "escalated",
      receiptId: result.value.receipt.receiptId,
      failureKinds: expect.arrayContaining(["proof:attempt-scope-drifted"]),
    });
    const remediation = createEscalationRemediationReceipt({
      taskId: "T1",
      reservationId: "attestation-drift-remediation",
      authorityDigest: result.value.receipt.authorityDigest,
      observedAt: "2026-09-01T00:13:00.000Z",
      failureKinds: result.value.receipt.failureKinds,
    });
    if (!remediation.ok) throw new Error(remediation.error.errors.join("; "));
    expect(deriveImplementationRetryDisposition({
      ...terminalTask,
      implementation_attempt_history: [...terminalTask.implementation_attempt_history, remediation.value],
    }, undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
  });

  it("starts a new attempt-1 lineage after an accepted implementation is deliberately reopened", () => {
    const retry = retryReceipt();
    const attempt2 = authority(2, "attempt-two", 2);
    const implemented = settle(
      attempt2,
      [retry],
      observation("2026-09-01T00:02:00.000Z", true),
    );
    expect(deriveImplementationRetryDisposition({
      id: "T1",
      implementation_attempt_history: [retry, implemented],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
    }, undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
  });

  it("rejects every contradictory settlement transition in wire order", () => {
    const retry = retryReceipt();
    const attempt2Infrastructure = settle(
      authority(2, "attempt-two-infrastructure", 2),
      [retry],
      unavailable("2026-09-01T00:02:00.000Z"),
    );
    const escalation = settle(
      authority(2, "attempt-two-escalation", 3),
      [retry],
      observation("2026-09-01T00:03:00.000Z", false),
    );
    const attempt1Implemented = settle(
      authority(1, "attempt-one-implemented", 4),
      [],
      observation("2026-09-01T00:04:00.000Z", true),
    );
    const afterEscalation = settle(
      authority(2, "attempt-two-after-escalation", 5),
      [retry],
      unavailable("2026-09-01T00:05:00.000Z"),
    );

    const contradictory = [
      [attempt2Infrastructure, retry],
      [escalation, retry],
      [retry, attempt1Implemented],
      [retry, escalation, afterEscalation],
    ];
    for (const history of contradictory) {
      expect(deriveImplementationRetryDisposition(retryTask(history), undefined)).toMatchObject({ kind: "invalid" });
    }
    for (const receipt of [attempt2Infrastructure, escalation]) {
      expect(deriveImplementationRetryDisposition({
        id: "T1",
        implementation_attempt_history: [receipt],
      }, undefined)).toMatchObject({
        kind: "invalid",
        errors: [expect.stringContaining("attempt history requires protocol-2 retry lineage")],
      });
    }
  });

  it("refuses attempt history without protocol-2 retry lineage instead of projecting it", () => {
    const retry = retryReceipt();
    const implemented = settle(
      authority(1, "legacy-implemented", 6),
      [],
      observation("2026-09-01T00:06:00.000Z", true),
    );
    const infrastructure = settle(
      authority(1, "legacy-infrastructure", 7),
      [],
      unavailable("2026-09-01T00:07:00.000Z"),
    );
    const repeatedRetry = settle(
      authority(1, "legacy-repeated-retry", 8),
      [],
      observation("2026-09-01T00:08:00.000Z", false),
    );

    // Non-empty history without the protocol-2 fields is refused outright.
    for (const history of [
      [retry],
      [retry, implemented],
      [retry, infrastructure],
      [retry, repeatedRetry],
    ]) {
      expect(deriveImplementationRetryDisposition({ id: "T1", implementation_attempt_history: history }, undefined))
        .toMatchObject({
          kind: "invalid",
          errors: [expect.stringContaining("attempt history requires protocol-2 retry lineage")],
        });
    }
    // An empty history is a fresh lineage with or without protocol metadata.
    expect(deriveImplementationRetryDisposition({ id: "T1" }, undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
    expect(deriveImplementationRetryDisposition(retryTask([]), undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
    // With the protocol-2 fields the SAME attempt-1 receipts project, and only
    // attempt-2 receipts may follow a retry authorization (wire order holds).
    expect(deriveImplementationRetryDisposition(retryTask([retry]), undefined))
      .toMatchObject({ kind: "retry", predecessor: { receiptId: retry.receiptId } });
    const attempt2Implemented = settle(
      authority(2, "protocol-impl-2", 10),
      [retry],
      observation("2026-09-01T00:10:00.000Z", true),
    );
    expect(deriveImplementationRetryDisposition(retryTask([retry, attempt2Implemented]), undefined))
      .toEqual({ kind: "initial", semanticAttempt: 1 });
    const attempt2Infrastructure = settle(
      authority(2, "protocol-infra-2", 11),
      [retry],
      unavailable("2026-09-01T00:11:00.000Z"),
    );
    expect(deriveImplementationRetryDisposition(retryTask([retry, attempt2Infrastructure]), undefined))
      .toMatchObject({ kind: "retry", semanticAttempt: 2 });
    // Attempt-1 receipts after a retry authorization are contradictions.
    expect(deriveImplementationRetryDisposition(retryTask([retry, implemented]), undefined))
      .toMatchObject({ kind: "invalid" });
    expect(deriveImplementationRetryDisposition(retryTask([retry, infrastructure]), undefined))
      .toMatchObject({ kind: "invalid" });
    expect(deriveImplementationRetryDisposition(retryTask([retry, repeatedRetry]), undefined))
      .toMatchObject({ kind: "invalid" });
    // History-start bounds and terminal-skip guards still apply.
    expect(deriveImplementationRetryDisposition({
      ...retryTask([retry, attempt2Infrastructure]),
      implementation_retry_history_start: 2,
    }, undefined)).toMatchObject({ kind: "invalid" });
    const attempt2 = authority(2, "legacy-terminal", 9);
    const escalation = settle(
      attempt2,
      [retry],
      observation("2026-09-01T00:09:00.000Z", false),
    );
    expect(deriveImplementationRetryDisposition({
      ...retryTask([retry, escalation]),
      implementation_retry_history_start: 2,
    }, undefined)).toMatchObject({ kind: "invalid" });
    expect(deriveImplementationRetryDisposition(retryTask([retry, escalation]), undefined))
      .toMatchObject({ kind: "escalated", receiptId: escalation.receiptId });
  });

  it("infrastructure receipts below the Environment Block Cap never consume the semantic attempt budget", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.uuid(), { maxLength: ENVIRONMENT_BLOCK_CAP - 1 }),
      (reservationIds) => {
        const infrastructure = reservationIds.map((reservationId, index) => {
          const attempt = authority(1, reservationId, 10 + index);
          return settle(
            attempt,
            [],
            unavailable(`2026-09-01T00:03:${String(index).padStart(2, "0")}.000Z`),
          );
        });
        const retry = retryReceipt();
        expect(deriveImplementationRetryDisposition(retryTask([...infrastructure, retry]), undefined)).toMatchObject({
          kind: "retry",
          semanticAttempt: 2,
        });
      },
    ));
  });

  it("escalates the consecutive environment block that reaches the cap, on either semantic attempt (ADR-0130)", () => {
    for (const semanticAttempt of [1, 2] as const) {
      const retry = retryReceipt();
      const prefix = semanticAttempt === 1 ? [] : [retry];
      const blocks = Array.from({ length: ENVIRONMENT_BLOCK_CAP }, (_, index) => settle(
        authority(semanticAttempt, `cap-${semanticAttempt}-${index}`, 30 + index),
        prefix,
        unavailable(`2026-09-01T00:06:${String(index).padStart(2, "0")}.000Z`),
      ));
      const capping = blocks[ENVIRONMENT_BLOCK_CAP - 1]!;
      expect(deriveImplementationRetryDisposition(retryTask([...prefix, ...blocks]), undefined)).toMatchObject({
        kind: "escalated",
        cause: "environment-blocks-exhausted",
        receiptId: capping.receiptId,
      });
      expect(deriveImplementationRetryDisposition(retryTask([...prefix, ...blocks.slice(0, -1)]), undefined))
        .toMatchObject({ kind: semanticAttempt === 1 ? "initial" : "retry", semanticAttempt });
    }
  });

  it("preserves semantic attempt 2 across infrastructure failures below the Environment Block Cap", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.uuid(), { minLength: 1, maxLength: ENVIRONMENT_BLOCK_CAP - 1 }),
      (reservationIds) => {
        const retry = retryReceipt();
        const infrastructure = reservationIds.map((reservationId, index) => settle(
          authority(2, reservationId, 10 + index),
          [retry],
          unavailable(`2026-09-01T00:04:${String(index).padStart(2, "0")}.000Z`),
        ));
        expect(deriveImplementationRetryDisposition(retryTask([retry, ...infrastructure]), undefined)).toMatchObject({
          kind: "retry",
          semanticAttempt: 2,
          predecessor: { receiptId: retry.receiptId },
        });
      },
    ));
  });
});

describe("the retry appendix carries the predecessor's contract violations (FR-021)", () => {
  const VIOLATED = contractViolatedFailureKind({
    kind: "declared-artifact-contract-violated",
    artifact: "src/order/pricing.ts",
    violations: [
      { subject: "priceOrder", reason: "still-unimplemented", remedy: "replace the body that throws unimplemented: priceOrder" },
      { subject: "OrderState", reason: "re-lists-frozen-variants", remedy: null },
    ],
  }, 4_096);
  const UNPARSEABLE = `${CONTRACT_VIOLATED_FAILURE_KIND_PREFIX}{"artifact": "src/order/legacy.ts", truncated`;

  /** An attempt-1 retry receipt whose failure kinds are exactly `kinds`, with its canonical id. */
  function retryReceiptWith(kinds: readonly string[]): ImplementationAttemptSettlementReceipt {
    const { receiptId: _receiptId, ...body } = retryReceipt();
    const rewritten = { ...body, failureKinds: [...new Set(kinds)].sort(compareStrings) };
    const parsed = parseImplementationAttemptSettlementReceipt({
      ...rewritten,
      receiptId: sha256Hex(canonicalJson(rewritten as unknown as JsonValue)),
    });
    if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
    return parsed.value;
  }

  function retryOf(kinds: readonly string[]) {
    const receipt = retryReceiptWith(kinds);
    const task = retryTask([receipt]);
    const disposition = deriveImplementationRetryDisposition(task, undefined);
    if (disposition.kind !== "retry") throw new Error(`retry fixture failed: ${disposition.kind}`);
    return { receipt, task, disposition };
  }

  it("refuses a prompt with the exact authority line but a missing or edited violation section", () => {
    const { receipt, task, disposition } = retryOf(["proof:task-completed", VIOLATED]);
    const [authorityLine, ...violationLines] = disposition.promptAppendix.split("\n");
    expect(violationLines).toContain("src/order/pricing.ts:");
    expect(violationLines).toContain("  - priceOrder: still-unimplemented — replace the body that throws unimplemented: priceOrder");
    expect(violationLines).toContain("  - OrderState: re-lists-frozen-variants");

    const refusal = {
      ok: false,
      error: `Task T1 retry appendix must carry the exact contract violations of receipt ${receipt.receiptId}`,
    };
    // Omitted: the authority line alone.
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${authorityLine}`, undefined)).toEqual(refusal);
    // Edited: one violation's remedy reworded below the (untouched) authority line.
    const edited = [authorityLine, ...violationLines.map((line) => line.replace("replace the body", "rewrite the body"))].join("\n");
    expect(edited).not.toBe(disposition.promptAppendix);
    expect(edited.startsWith(`${authorityLine}\n`)).toBe(true);
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${edited}`, undefined)).toEqual(refusal);
    // Dropped: one violation line removed.
    const dropped = [authorityLine, ...violationLines.filter((line) => !line.includes("OrderState"))].join("\n");
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${dropped}`, undefined)).toEqual(refusal);
    // Control: the exact appendix is admitted.
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${disposition.promptAppendix}`, undefined)).toMatchObject({ ok: true, kind: "retry" });
  });

  it("renders an unparseable contract-violated kind verbatim as an unreadable receipt entry, and never drops it", () => {
    const { task, disposition } = retryOf([VIOLATED, UNPARSEABLE]);
    const lines = disposition.promptAppendix.split("\n");
    expect(lines).toContain(`unreadable receipt entry: ${JSON.stringify(UNPARSEABLE)}`);
    // The readable entry beside it still renders whole.
    expect(lines).toContain("src/order/pricing.ts:");
    expect(lines.filter((line) => line.startsWith("Declared-artifact contract violations"))).toHaveLength(1);
    expect(renderImplementationRetryContext(disposition.context, undefined)).toBe(disposition.promptAppendix);
    // And the gate holds a prompt to it: dropping the unreadable entry is refused.
    const withoutUnreadable = lines.filter((line) => !line.startsWith("unreadable receipt entry:")).join("\n");
    expect(authorizeImplementationSpawn(task, `Task ID: T1\n${withoutUnreadable}`, undefined)).toMatchObject({
      ok: false,
      error: expect.stringContaining("retry appendix must carry the exact contract violations"),
    });

    const alone = retryOf([UNPARSEABLE]).disposition.promptAppendix.split("\n");
    expect(alone.slice(1)).toEqual([
      expect.stringMatching(/^Declared-artifact contract violations/),
      `unreadable receipt entry: ${JSON.stringify(UNPARSEABLE)}`,
    ]);
  });

  it("adds no violation section to a retry whose predecessor violated no contract", () => {
    const { disposition } = retryOf(["proof:task-completed"]);
    expect(disposition.promptAppendix.split("\n")).toHaveLength(1);
  });

  describe("the lint section (ADR-0164)", () => {
    const findingAt = (line: number) => lintFindingOf({ path: "src/order.ts", line, rule: "no-nested-ternary", text: "x ".repeat(80), fixHint: "use match" });
    const many = nonEmptyOf(findingAt(1), ...Array.from({ length: 39 }, (_, index) => findingAt(index + 2)));

    it("leads with the skew, then lists the findings that fit and counts the rest", () => {
      const { disposition } = retryOf([changedFileLintFailureKind({ findings: many, skew: "other rules ran" }, 4_096)]);
      const lines = disposition.promptAppendix.split("\n");
      const heading = lines.findIndex((line) => line.startsWith("Full-lint findings"));
      expect(lines[heading + 1]).toBe("  ⚠ other rules ran");
      expect(lines[heading + 2]).toBe(`  - ${many[0]}`);
      const shown = lines.filter((line) => line.startsWith("  - src/order.ts:")).length;
      expect(shown).toBeGreaterThan(1);
      expect(shown).toBeLessThan(many.length);
      expect(lines).toContain(`  - and ${many.length - shown} more findings not shown`);
    });

    it("shows an entry it cannot read verbatim", () => {
      const unreadable = "proof:changed-files-fail-lint {\"omitted\":0, truncated";
      expect(retryOf([unreadable]).disposition.promptAppendix.split("\n")).toContain(`  - unreadable receipt entry: ${JSON.stringify(unreadable)}`);
    });
  });

  describe("the red-baseline section (ADR-0177)", () => {
    const redKind = (files: readonly string[]) => distillBaselineFailureKind(
      { kind: "baseline-red", run: { index: 0, command: "npx vitest run" }, files: nonEmptyOf(files[0] ?? "", ...files.slice(1)) }, 4_096);

    it("names the red files that fit, counts the rest, and owes the run", () => {
      const files = Array.from({ length: 60 }, (_, index) => `tests/${"deep/".repeat(20)}${index}.test.ts`);
      const lines = retryOf([redKind(files)]).disposition.promptAppendix.split("\n");
      const heading = lines.findIndex((line) => line.startsWith("Red distill baseline"));
      const shown = lines.filter((line) => line.startsWith("  - tests/")).length;
      expect(lines[heading + 1]).toBe(`  - ${files[0]}`);
      expect(shown).toBeLessThan(files.length);
      expect(lines).toContain(`  - and ${files.length - shown} more files not shown`);
      expect(lines.at(-1)).toMatch(/^Run them before any edit/);
    });

    it("shows an entry it cannot read verbatim", () => {
      const unreadable = "proof:distill-baseline-unproven:baseline-red {\"omitted\":0, truncated";
      expect(retryOf([unreadable]).disposition.promptAppendix.split("\n")).toContain(`  - unreadable receipt entry: ${JSON.stringify(unreadable)}`);
    });

    const RUN_FAILED = "proof:distill-baseline-unproven:baseline-run-failed";

    it("says when the attempt before had only a run that failed and reported no results", () => {
      const lines = retryOf([RUN_FAILED]).disposition.promptAppendix.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/^Failed baseline run \(ADR-0177\): .*exited non-zero and reported no test results\. Run the tests that cover your files before any edit/);
    });

    it("reads the red files a retry must run again, and that a run is owed when none can be named", () => {
      const before = (kind: string) => redBaselineBefore(retryOf([kind]).task);
      expect(before(redKind(["tests/a.test.ts", "tests/b.test.ts"]))).toEqual({ files: ["tests/a.test.ts", "tests/b.test.ts"] });
      expect(before(RUN_FAILED)).toEqual({ files: [] });
      expect(before("proof:distill-baseline-unproven:baseline-red {\"omitted\":0, truncated")).toEqual({ files: [] });
      expect(before("proof:distill-baseline-unproven:baseline-not-rerun")).toBeNull();
      expect(before("proof:task-completed")).toBeNull();
      expect(redBaselineBefore(retryTask([]))).toBeNull();
    });

    it("still owes the files after an environment fault blocked attempt 2", () => {
      const { receipt, task } = retryOf([redKind(["tests/a.test.ts"])]);
      const blocked = settle(authority(2, "attempt-two-blocked", 3), [receipt], unavailable("2026-09-01T00:03:00.000Z"));
      expect(blocked.transition).toBe("infrastructure-blocked");
      expect(redBaselineBefore({ ...task, implementation_attempt_history: [receipt, blocked] })).toEqual({ files: ["tests/a.test.ts"] });
    });
  });

  describe("an amended export binding withdraws what the stamp no longer binds (ADR-0105)", () => {
    const PRICING = "src/order/pricing.ts";
    const stamp = (...names: readonly string[]): readonly ExportBinding[] => names.length === 0
      ? []
      : [binding(PRICING, "CT-1", ...names.map((name) => [name, "PriceOrderFn"] as const))];
    const WITHDRAWN = "Contract violations the previous attempt left that an amended export binding no longer owes";
    /** Both pricing.ts exports left unimplemented by the predecessor. */
    const BOTH_UNIMPLEMENTED = contractViolatedFailureKind({
      kind: "declared-artifact-contract-violated",
      artifact: PRICING,
      violations: [
        { subject: "priceOrder", reason: "still-unimplemented", remedy: null },
        { subject: "parseOrder", reason: "still-unimplemented", remedy: null },
      ],
    }, 4_096);
    const appendixWith = (kinds: readonly string[], bindings: readonly ExportBinding[]): readonly string[] => {
      const amended = deriveImplementationRetryDisposition(retryOf(kinds).task, bindings);
      if (amended.kind !== "retry") throw new Error(amended.kind);
      return amended.promptAppendix.split("\n").slice(1);
    };

    it("withdraws by path: the export bound at another file does not keep pricing.ts's violation owed", () => {
      const twoFiles = [binding(PRICING, "CT-1", ["parseOrder", "ParseOrderFn"]), binding("src/order/quotes.ts", "CT-1", ["priceOrder", "PriceOrderFn"])];
      expect(appendixWith(["proof:task-completed", VIOLATED], twoFiles)).toEqual([
        expect.stringMatching(/^Declared-artifact contract violations/),
        `${PRICING}:`,
        "  - OrderState: re-lists-frozen-variants",
        expect.stringContaining(WITHDRAWN),
        `${PRICING}:`,
        "  - priceOrder: still-unimplemented — replace the body that throws unimplemented: priceOrder",
      ]);
    });

    it("a stamp binding a different export at the file withdraws only the unbound subject", () => {
      expect(appendixWith([BOTH_UNIMPLEMENTED], stamp("parseOrder"))).toEqual([
        expect.stringMatching(/^Declared-artifact contract violations/),
        `${PRICING}:`,
        "  - parseOrder: still-unimplemented",
        expect.stringContaining(WITHDRAWN),
        `${PRICING}:`,
        "  - priceOrder: still-unimplemented",
      ]);
    });

    it("lists a withdrawn bound-export violation apart and never demands it; a frozen-ADT violation stays owed", () => {
      const { task, disposition } = retryOf(["proof:task-completed", VIOLATED]);
      const amended = deriveImplementationRetryDisposition(task, stamp());
      if (amended.kind !== "retry") throw new Error(amended.kind);
      const [authorityLine, ...lines] = amended.promptAppendix.split("\n");
      expect(authorityLine).toBe(disposition.promptAppendix.split("\n")[0]);
      expect(lines).toEqual([
        expect.stringMatching(/^Declared-artifact contract violations/),
        "src/order/pricing.ts:",
        "  - OrderState: re-lists-frozen-variants",
        expect.stringContaining(WITHDRAWN),
        "src/order/pricing.ts:",
        "  - priceOrder: still-unimplemented — replace the body that throws unimplemented: priceOrder",
      ]);
      // The spawn gate measures with the same stamp: the amended appendix is admitted, the receipt's is not.
      expect(authorizeImplementationSpawn(task, `Task ID: T1\n${amended.promptAppendix}`, stamp())).toMatchObject({ ok: true, kind: "retry" });
      expect(authorizeImplementationSpawn(task, `Task ID: T1\n${disposition.promptAppendix}`, stamp())).toMatchObject({ ok: false });
      // The dispatch reads that stamp off the graph, so it sends the appendix the gate admits.
      expect(deriveTaskImplementationDispatch({ ...siblingTaskFixture({ id: "T1" }), ...task }, { export_bindings: stamp() }))
        .toMatchObject({ kind: "dispatch", dispatch: { kind: "retry-implementation", promptAppendix: amended.promptAppendix } });
    });

    it("demands nothing when the only violation was the withdrawn export", () => {
      const onlyBound = contractViolatedFailureKind({
        kind: "declared-artifact-contract-violated",
        artifact: "src/order/pricing.ts",
        violations: [{ subject: "priceOrder", reason: "still-unimplemented", remedy: null }],
      }, 4_096);
      const { task } = retryOf([onlyBound]);
      const amended = deriveImplementationRetryDisposition(task, stamp());
      if (amended.kind !== "retry") throw new Error(amended.kind);
      expect(amended.promptAppendix).not.toContain("fix every one before completing");
      expect(amended.promptAppendix.split("\n").slice(1)).toEqual([
        expect.stringContaining(WITHDRAWN), "src/order/pricing.ts:", "  - priceOrder: still-unimplemented",
      ]);
    });

    it("withdraws nothing while the stamp still binds the export, or when no stamp is given", () => {
      const { task, disposition } = retryOf(["proof:task-completed", VIOLATED]);
      const still = deriveImplementationRetryDisposition(task, stamp("priceOrder"));
      expect(still.kind === "retry" && still.promptAppendix).toBe(disposition.promptAppendix);
      expect(disposition.promptAppendix).not.toContain(WITHDRAWN);
      expect(renderImplementationRetryContext(disposition.context, undefined)).toBe(disposition.promptAppendix);
    });
  });
});

describe("escalation remediation closes the terminal lineage", () => {
  const remediationReceiptFor = (
    escalationDigest: string,
    failureKinds: readonly string[],
    observedAt = "2026-09-01T00:10:00.000Z",
  ): ImplementationAttemptSettlementReceipt => {
    const remediation = createEscalationRemediationReceipt({
      taskId: "T1",
      reservationId: "remediation-fixture-1",
      authorityDigest: escalationDigest,
      observedAt,
      failureKinds: [...failureKinds],
    });
    if (!remediation.ok) throw new Error(remediation.error.errors.join("; "));
    return remediation.value;
  };

  const escalatedTask = () => {
    const retry = retryReceipt();
    const attempt2 = authority(2, "legacy-terminal", 9);
    const escalation = settle(attempt2, [retry], observation("2026-09-01T00:09:00.000Z", false));
    return {
      retry,
      attempt2,
      escalation,
      task: {
        id: "T1",
        implementation_attempt_history: [retry, escalation],
        implementation_retry_protocol: 2 as const,
        implementation_retry_history_start: 0,
      },
    };
  };

  it("round-trips the remediation receipt through the exact history parser", () => {
    const { attempt2, escalation } = escalatedTask();
    const remediation = remediationReceiptFor(attempt2.authorityDigest, escalation.failureKinds);
    expect(remediation.transition).toBe("escalation-remediated");
    expect(remediation.consumesSemanticAttempt).toBe(false);
    expect(remediation.semanticAttempt).toBe(2);
    expect(remediation.authorityDigest).toBe(attempt2.authorityDigest);
    const reparsed = parseImplementationAttemptSettlementReceipt(remediation);
    expect(reparsed).toMatchObject({ ok: true, value: { receiptId: remediation.receiptId } });
  });

  it("rejects remediation that does not bind the exact terminal authority and failure set", () => {
    const { attempt2, escalation, task } = escalatedTask();
    const wrongAuthority = remediationReceiptFor("f".repeat(64), escalation.failureKinds);
    expect(deriveImplementationRetryDisposition({
      ...task,
      implementation_attempt_history: [...task.implementation_attempt_history, wrongAuthority],
    }, undefined)).toMatchObject({ kind: "invalid", errors: [expect.stringContaining("exact terminal authority and failure set")] });
    const wrongFailures = remediationReceiptFor(attempt2.authorityDigest, ["different-terminal-failure"]);
    expect(deriveImplementationRetryDisposition({
      ...task,
      implementation_attempt_history: [...task.implementation_attempt_history, wrongFailures],
    }, undefined)).toMatchObject({ kind: "invalid", errors: [expect.stringContaining("exact terminal authority and failure set")] });
  });

  it("resets an escalated lineage to a fresh attempt 1 and lets the cycle repeat", () => {
    const { attempt2, escalation, task } = escalatedTask();
    expect(deriveImplementationRetryDisposition(task, undefined)).toMatchObject({
      kind: "escalated",
      receiptId: escalation.receiptId,
    });
    const remediation = remediationReceiptFor(attempt2.authorityDigest, escalation.failureKinds);
    const remediated = {
      ...task,
      implementation_attempt_history: [task.implementation_attempt_history[0]!, task.implementation_attempt_history[1]!, remediation],
    };
    expect(deriveImplementationRetryDisposition(remediated, undefined)).toEqual({ kind: "initial", semanticAttempt: 1 });
    const freshPrompt = "Task ID: T1";
    const admission = authorizeImplementationSpawn(remediated, freshPrompt, undefined);
    expect(admission).toMatchObject({ ok: true, kind: "initial", semanticAttempt: 1 });
    // The full cycle repeats: a fresh attempt-1 failure re-arms the retry budget.
    const freshAttempt = authority(1, "fresh-attempt", 11);
    const freshRetry = settle(freshAttempt, remediated.implementation_attempt_history,
      observation("2026-09-01T00:11:00.000Z", false));
    expect(freshRetry.transition).toBe("retry-required");
    expect(deriveImplementationRetryDisposition({
      ...remediated,
      implementation_attempt_history: [...remediated.implementation_attempt_history, freshRetry],
    }, undefined)).toMatchObject({ kind: "retry", semanticAttempt: 2 });
  });

  it("refuses remediation without a terminal escalation and attempt-2 work after one", () => {
    const { attempt2, escalation, task } = escalatedTask();
    const remediation = remediationReceiptFor(attempt2.authorityDigest, escalation.failureKinds);
    // No escalation in the lineage: the remediation receipt is a contradiction.
    expect(deriveImplementationRetryDisposition({
      ...task,
      implementation_attempt_history: [task.implementation_attempt_history[0]!, remediation],
    }, undefined)).toMatchObject({ kind: "invalid" });
    // After the reset, the next receipt must be a fresh attempt 1: an
    // escalation-required receipt with no new retry authorization is invalid.
    expect(deriveImplementationRetryDisposition({
      ...task,
      implementation_attempt_history: [
        task.implementation_attempt_history[0]!,
        task.implementation_attempt_history[1]!,
        remediation,
        task.implementation_attempt_history[1]!,
      ],
    }, undefined)).toMatchObject({ kind: "invalid" });
  });

  it("rejects malformed remediation receipts at the exact parser", () => {
    const { attempt2, escalation } = escalatedTask();
    const base = {
      schemaVersion: 1,
      kind: "implementation-attempt-settlement",
      taskId: "T1",
      reservationId: "remediation-fixture-2",
      authorityDigest: attempt2.authorityDigest,
      observedAt: "2026-09-01T00:12:00.000Z",
      transition: "escalation-remediated",
      failureKinds: [...escalation.failureKinds],
    };
    // Attempt 1 cannot carry a remediation (it never held the escalation).
    expect(parseImplementationAttemptSettlementReceipt({
      ...base, semanticAttempt: 1, consumesSemanticAttempt: false, receiptId: "0".repeat(64),
    })).toMatchObject({ ok: false });
    // Remediation never consumes a semantic attempt.
    expect(parseImplementationAttemptSettlementReceipt({
      ...base, semanticAttempt: 2, consumesSemanticAttempt: true, receiptId: "0".repeat(64),
    })).toMatchObject({ ok: false });
    // The declared id must be the canonical receipt body's digest.
    const minted = remediationReceiptFor(attempt2.authorityDigest, escalation.failureKinds,
      "2026-09-01T00:12:00.000Z");
    expect(parseImplementationAttemptSettlementReceipt({
      ...base, semanticAttempt: 2, consumesSemanticAttempt: false, receiptId: "1".repeat(64),
    })).toMatchObject({ ok: false });
    expect(minted.receiptId).not.toBe("1".repeat(64));
  });
});
