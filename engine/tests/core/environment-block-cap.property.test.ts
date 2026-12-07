/**
 * ADR-0130 (loom#332 C3): the Environment Block Cap and the agent-fault rule,
 * over generated settlement histories driven through the real Oracle.
 *
 * A generated history is a sequence of operator-visible events. Each event the
 * engine would act on is settled by `settleImplementationAttempt` at the
 * semantic attempt the lineage projection offers; an escalated lineage
 * settles nothing until a remediation retires it. Legacy blocks are receipts
 * minted the way the engine minted them before ADR-0130.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  AGENT_FAULT_KINDS,
  ENVIRONMENT_FAULT_KINDS,
  agentFault,
  environmentFault,
  receiptFaultOf,
  type AgentFaultKind,
  type EnvironmentFaultKind,
} from "../../src/core/attempt-fault";
import {
  ENVIRONMENT_BLOCK_CAP,
  NO_ENVIRONMENT_BLOCKS,
  countsTowardEnvironmentCap,
  environmentBlockStanding,
  environmentEscalationCount,
  stepEnvironmentBlocks,
} from "../../src/core/environment-block-cap";
import {
  createEscalationRemediationReceipt,
  observedByteScope,
  parseImplementationAttemptHistory,
  parseImplementationAttemptSettlementReceipt,
  settleImplementationAttempt,
  unavailableByteScope,
  type ImplementationAttemptAuthority,
  type ImplementationAttemptSettlementReceipt,
  type ImplementationCompletionTransition,
} from "../../src/core/implementation-completion";
import {
  authorizeImplementationSpawn,
  deriveImplementationRetryDisposition,
  type ImplementationEscalationCause,
  type ImplementationRetryDisposition,
} from "../../src/core/implementation-retry";
import { canonicalJson, type JsonValue } from "../../src/core/review-packet";
import { sha256Hex } from "../../src/core/digest";
import { value } from "../fixtures/parse-result";
import { attemptAuthority, faultObservation, observedImplementation, pendingProof } from "../fixtures/settlement-attempt";

type Event =
  | Readonly<{ kind: "environment"; fault: EnvironmentFaultKind }>
  | Readonly<{ kind: "legacy-block" }>
  | Readonly<{ kind: "agent"; fault: AgentFaultKind }>
  | Readonly<{ kind: "semantic-failure" }>
  | Readonly<{ kind: "implemented" }>
  | Readonly<{ kind: "remediate" }>;

const environmentEvent = fc.constantFrom(...ENVIRONMENT_FAULT_KINDS)
  .map((fault): Event => ({ kind: "environment", fault }));

/** Environment blocks dominate, so most runs reach the cap at least once. */
const event: fc.Arbitrary<Event> = fc.oneof(
  { weight: 6, arbitrary: environmentEvent },
  { weight: 1, arbitrary: fc.constant<Event>({ kind: "legacy-block" }) },
  { weight: 1, arbitrary: fc.constantFrom(...AGENT_FAULT_KINDS).map((fault): Event => ({ kind: "agent", fault })) },
  { weight: 1, arbitrary: fc.constant<Event>({ kind: "semantic-failure" }) },
  { weight: 1, arbitrary: fc.constant<Event>({ kind: "implemented" }) },
  { weight: 2, arbitrary: fc.constant<Event>({ kind: "remediate" }) },
);

const instant = (step: number): string => new Date(Date.UTC(2026, 8, 1) + step * 1_000).toISOString();

const authority = (semanticAttempt: 1 | 2, step: number): ImplementationAttemptAuthority =>
  attemptAuthority(semanticAttempt, `attempt-${step}`, instant(step));

const lineageTask = (history: readonly ImplementationAttemptSettlementReceipt[]) => ({
  id: "T1",
  implementation_attempt_history: history,
  implementation_retry_protocol: 2 as const,
  implementation_retry_history_start: 0,
});

const dispositionOf = (history: readonly ImplementationAttemptSettlementReceipt[]): ImplementationRetryDisposition =>
  deriveImplementationRetryDisposition(lineageTask(history), undefined);

/** A block as the engine minted it before ADR-0130: its failure kinds name no fault. */
function legacyBlock(attempt: ImplementationAttemptAuthority, observedAt: string): ImplementationAttemptSettlementReceipt {
  const body = {
    schemaVersion: 1,
    kind: "implementation-attempt-settlement",
    taskId: attempt.taskId,
    reservationId: attempt.reservationId,
    authorityDigest: attempt.authorityDigest,
    semanticAttempt: attempt.semanticAttempt,
    observedAt,
    transition: "infrastructure-blocked",
    consumesSemanticAttempt: false,
    failureKinds: ["implementation-observation-unavailable", "task-byte-scope-unavailable"],
  };
  return value(parseImplementationAttemptSettlementReceipt({
    ...body,
    receiptId: sha256Hex(canonicalJson(body as unknown as JsonValue)),
  }));
}

type Settled = Readonly<{
  event: Event;
  before: ImplementationRetryDisposition;
  transition: ImplementationCompletionTransition | null;
  receipt: ImplementationAttemptSettlementReceipt;
  history: readonly ImplementationAttemptSettlementReceipt[];
}>;

function settleEvent(
  history: readonly ImplementationAttemptSettlementReceipt[],
  next: Event,
  step: number,
): Readonly<{ transition: ImplementationCompletionTransition | null; receipt: ImplementationAttemptSettlementReceipt }> | null {
  const before = dispositionOf(history);
  if (before.kind === "invalid") throw new Error(`generated an invalid lineage: ${before.errors.join("; ")}`);
  const observedAt = instant(step);
  if (before.kind === "escalated") {
    if (next.kind !== "remediate") return null;
    const terminal = history.find((receipt) => receipt.receiptId === before.receiptId);
    if (terminal === undefined) throw new Error("escalated lineage names no receipt in its history");
    return {
      transition: null,
      receipt: value(createEscalationRemediationReceipt({
        taskId: "T1",
        reservationId: `remediation-${step}`,
        authorityDigest: terminal.authorityDigest,
        observedAt,
        failureKinds: before.failureKinds,
      })),
    };
  }
  if (next.kind === "remediate") return null;
  const attempt = authority(before.kind === "initial" ? 1 : 2, step);
  if (next.kind === "legacy-block") return { transition: null, receipt: legacyBlock(attempt, observedAt) };
  const [observation, byteScope] = ((): readonly [unknown, ReturnType<typeof observedByteScope>] => {
    switch (next.kind) {
      case "environment": {
        const fault = environmentFault(next.fault, `generated ${next.fault}`);
        return [faultObservation(fault, observedAt), unavailableByteScope(fault)];
      }
      case "agent":
        return [faultObservation(agentFault(next.fault, `generated ${next.fault}`), observedAt), observedByteScope([])];
      case "semantic-failure":
        return [observedImplementation(observedAt, false), observedByteScope([])];
      case "implemented":
        return [observedImplementation(observedAt, true), observedByteScope([])];
      default: {
        const unreachable: never = next;
        return unreachable;
      }
    }
  })();
  const settled = settleImplementationAttempt({
    id: "T1",
    status: "pending",
    proof: pendingProof(),
    active_implementation_attempt: attempt,
    implementation_attempt_history: history,
  }, attempt, attempt, observation, byteScope);
  if (!settled.ok || settled.value.kind === "ignored") throw new Error(`settlement failed: ${JSON.stringify(settled)}`);
  return { transition: settled.value, receipt: settled.value.receipt };
}

/** Run a generated event sequence; every event the engine acts on is one settled step. */
function run(events: readonly Event[]): readonly Settled[] {
  const steps: Settled[] = [];
  let history: readonly ImplementationAttemptSettlementReceipt[] = [];
  events.forEach((next, step) => {
    const before = dispositionOf(history);
    const settled = settleEvent(history, next, step);
    if (settled === null) return;
    history = [...history, settled.receipt];
    steps.push({ event: next, before, transition: settled.transition, receipt: settled.receipt, history });
  });
  return steps;
}

/**
 * The counted blocks since the last receipt that ended or reopened a semantic
 * attempt, read off the wire spelling directly rather than through the
 * engine's projection, so it is a reference the projection is checked against.
 */
function trailingCountedBlocks(history: readonly ImplementationAttemptSettlementReceipt[]): number {
  let count = 0;
  for (const receipt of history) {
    if (receipt.transition !== "infrastructure-blocked") count = 0;
    else if (receipt.failureKinds.some((kind) => kind.startsWith("environment-fault:"))) count += 1;
  }
  return count;
}

/** What the reference model says the lineage offers after an event. */
type ModelDisposition =
  | Readonly<{ kind: "initial" | "retry" }>
  | Readonly<{ kind: "escalated"; cause: ImplementationEscalationCause }>;

/**
 * An independent reference model of the lineage, folded over the generated
 * events rather than the receipts the Oracle minted: environment blocks count
 * up to the cap; a legacy block counts nothing and resets nothing; an agent
 * fault or a judged failure spends the semantic attempt; a success starts a
 * fresh lineage; a remediation retires an escalation. An event the engine
 * would not act on (anything but a remediation while escalated, a remediation
 * while not) yields no step, as `run` settles none.
 */
type ModelState = Readonly<{ lineage: ModelDisposition; blocks: number }>;

/** One event's effect on the model, or null when the engine would settle nothing for it. */
function modelStep({ lineage, blocks }: ModelState, next: Event): ModelState | null {
  if (lineage.kind === "escalated") return next.kind === "remediate" ? { lineage: { kind: "initial" }, blocks: 0 } : null;
  switch (next.kind) {
    case "remediate":
      return null;
    case "environment":
      return blocks + 1 === ENVIRONMENT_BLOCK_CAP
        ? { lineage: { kind: "escalated", cause: "environment-blocks-exhausted" }, blocks: 0 }
        : { lineage, blocks: blocks + 1 };
    case "legacy-block":
      return { lineage, blocks };
    case "agent":
    case "semantic-failure":
      return {
        lineage: lineage.kind === "initial" ? { kind: "retry" } : { kind: "escalated", cause: "semantic-attempts-exhausted" },
        blocks: 0,
      };
    case "implemented":
      return { lineage: { kind: "initial" }, blocks: 0 };
    default: {
      const unreachable: never = next;
      return unreachable;
    }
  }
}

function modelDispositions(events: readonly Event[]): readonly ModelDisposition[] {
  const steps: ModelDisposition[] = [];
  events.reduce<ModelState>((state, next) => {
    const stepped = modelStep(state, next);
    if (stepped === null) return state;
    steps.push(stepped.lineage);
    return stepped;
  }, { lineage: { kind: "initial" }, blocks: 0 });
  return steps;
}

const events = fc.array(event, { minLength: 1, maxLength: 40 });

describe("Environment Block Cap (ADR-0130)", () => {
  it("environment blocks never exceed the cap without a terminal escalation", () => {
    fc.assert(fc.property(events, (generated) => {
      for (const step of run(generated)) {
        const counted = trailingCountedBlocks(step.history);
        const after = dispositionOf(step.history);
        expect(counted).toBeLessThanOrEqual(ENVIRONMENT_BLOCK_CAP);
        if (counted === ENVIRONMENT_BLOCK_CAP && step.receipt.transition === "infrastructure-blocked") {
          expect(after).toMatchObject({
            kind: "escalated",
            cause: "environment-blocks-exhausted",
            receiptId: step.receipt.receiptId,
            failureKinds: step.receipt.failureKinds,
          });
          expect(step.transition).toMatchObject({ kind: "infrastructure-blocked", environmentBlocks: { kind: "cap-reached" } });
          expect(authorizeImplementationSpawn(lineageTask(step.history), "Task ID: T1", undefined)).toMatchObject({ ok: false });
        } else if (step.receipt.transition === "infrastructure-blocked" && step.transition !== null) {
          expect(after.kind).not.toBe("escalated");
          expect(step.transition).toMatchObject({ kind: "infrastructure-blocked", environmentBlocks: { kind: "below-cap", blocks: counted } });
        }
      }
    }), { numRuns: 300 });
  });

  it("an escalated lineage settles nothing until a remediation retires it", () => {
    fc.assert(fc.property(events, (generated) => {
      for (const step of run(generated)) {
        if (step.before.kind === "escalated") expect(step.receipt.transition).toBe("escalation-remediated");
      }
    }), { numRuns: 200 });
  });

  it("every agent fault consumes the semantic attempt it settles and names its defect", () => {
    fc.assert(fc.property(events, (generated) => {
      for (const step of run(generated)) {
        if (step.event.kind !== "agent") continue;
        expect(step.receipt.consumesSemanticAttempt).toBe(true);
        expect(step.receipt.transition).toBe(step.before.kind === "initial" ? "retry-required" : "escalation-required");
        expect(receiptFaultOf(step.receipt)).toMatchObject({
          party: "agent",
          faults: [{ kind: "recognized", fault: { party: "agent", kind: step.event.fault } }],
        });
        const after = dispositionOf(step.history);
        expect(after.kind).toBe(step.before.kind === "initial" ? "retry" : "escalated");
        if (after.kind === "retry") {
          expect(after.promptAppendix).toContain(`agent-fault:${step.event.fault}`);
          expect(after.promptAppendix).toContain(`generated ${step.event.fault}`);
        }
        if (after.kind === "escalated") expect(after.cause).toBe("semantic-attempts-exhausted");
      }
    }), { numRuns: 200 });
  });

  it("a success, a new semantic attempt or a remediation resets the count", () => {
    fc.assert(fc.property(events, (generated) => {
      for (const step of run(generated)) {
        if (step.receipt.transition === "infrastructure-blocked") continue;
        expect(environmentBlockStanding(step.history)).toEqual(NO_ENVIRONMENT_BLOCKS);
        expect(stepEnvironmentBlocks({ kind: "below-cap", blocks: 2 }, step.receipt)).toEqual(NO_ENVIRONMENT_BLOCKS);
      }
    }), { numRuns: 200 });
  });

  it("a block minted before ADR-0130 counts nothing and resets nothing", () => {
    fc.assert(fc.property(events, (generated) => {
      for (const step of run(generated)) {
        const withoutLegacy = step.history.filter((receipt) =>
          receipt.transition !== "infrastructure-blocked" || countsTowardEnvironmentCap(receipt));
        expect(environmentBlockStanding(step.history)).toEqual(environmentBlockStanding(withoutLegacy));
        const after = dispositionOf(step.history);
        const stripped = dispositionOf(withoutLegacy);
        expect(stripped.kind).toBe(after.kind);
        if (after.kind === "escalated" && stripped.kind === "escalated") expect(stripped.receiptId).toBe(after.receiptId);
      }
    }), { numRuns: 200 });
  });

  it("the projection agrees, step by step, with an independent reference model of the events", () => {
    fc.assert(fc.property(events, (generated) => {
      const projected = run(generated).map((step): ModelDisposition => {
        const after = dispositionOf(step.history);
        if (after.kind === "invalid") throw new Error(`generated an invalid lineage: ${after.errors.join("; ")}`);
        return after.kind === "escalated" ? { kind: "escalated", cause: after.cause } : { kind: after.kind };
      });
      expect(projected).toEqual(modelDispositions(generated));
    }), { numRuns: 300 });
  });

  it("the projection is deterministic under replay and agrees with the Oracle and the stepwise fold", () => {
    fc.assert(fc.property(events, (generated) => {
      const steps = run(generated);
      const last = steps.at(-1);
      if (last === undefined) return;
      const replayed = value(parseImplementationAttemptHistory(JSON.parse(JSON.stringify(last.history)) as unknown));
      expect(dispositionOf(replayed)).toEqual(dispositionOf(last.history));
      expect(environmentBlockStanding(replayed)).toEqual(environmentBlockStanding(last.history));
      expect(environmentEscalationCount(last.history)).toBe(steps.filter((step) =>
        step.transition?.kind === "infrastructure-blocked" && step.transition.environmentBlocks.kind === "cap-reached").length);
      for (const step of steps) {
        if (step.transition?.kind === "infrastructure-blocked") {
          expect(step.transition.environmentBlocks).toEqual(environmentBlockStanding(step.history));
        }
      }
    }), { numRuns: 200 });
  });

  it("the cap is reached by exactly ENVIRONMENT_BLOCK_CAP consecutive counted blocks", () => {
    fc.assert(fc.property(fc.array(fc.constantFrom(...ENVIRONMENT_FAULT_KINDS), {
      minLength: ENVIRONMENT_BLOCK_CAP,
      maxLength: ENVIRONMENT_BLOCK_CAP,
    }), (faults) => {
      const steps = run(faults.map((fault): Event => ({ kind: "environment", fault })));
      expect(steps).toHaveLength(ENVIRONMENT_BLOCK_CAP);
      steps.slice(0, -1).forEach((step) => expect(dispositionOf(step.history).kind).toBe("initial"));
      expect(dispositionOf(steps[ENVIRONMENT_BLOCK_CAP - 1].history)).toMatchObject({
        kind: "escalated",
        cause: "environment-blocks-exhausted",
      });
    }));
  });
});
