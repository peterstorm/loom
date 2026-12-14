/**
 * In-flight green-baseline feedback (ADR-0151 under ADR-0124): the refactor
 * write decision taken before a call and the notice taken after one, checked
 * against the stop verdict (`judgeGreenBaseline`) and against a reference
 * model over the I6 suites' abstract epoch steps (`fixtures/red-then-green-epochs.ts`).
 *
 * The claims:
 * - a refused write is one after which no continuation of the epoch shows the
 *   baseline, and every write the model says breaks the order is refused;
 * - a refusal and a notice name exactly the failure kind stop would mint;
 * - a notice is owed exactly by the write that breaks the order;
 * - a legitimate green-first epoch is never refused and never noticed;
 * - the trusted run's policy decides which greens count, as it does at stop.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { greenBaselineFailureKind, judgeGreenBaseline, type RefactorFiles } from "../../src/core/green-baseline";
import {
  decideRefactorWrite,
  greenBaselineNoticeAfter,
  type GreenBaselineFeedbackContext,
} from "../../src/core/green-baseline-feedback";
import { renderGreenBaselineNotice, renderRefactorWriteRefusal } from "../../src/core/green-baseline-wording";
import { trustedRunOf } from "../../src/core/red-then-green-feedback";
import { AGENT_COMMAND_EVIDENCE } from "../../src/core/test-evidence-policy";
import type { Evidence } from "../../src/machine/types";
import { engineRunPolicy } from "../fixtures/engine-run-policy";
import {
  FIXTURE,
  IMPL,
  IMPLEMENTATION_WRITES,
  ROOT,
  STEPS,
  TEST_A,
  TEST_B,
  WRITE_STEPS,
  epochArb,
  pendingWritesOf,
  render,
  renderAll,
  stepArb,
  type Step,
} from "../fixtures/red-then-green-epochs";

const FILES: RefactorFiles = { testFiles: [TEST_A, TEST_B], implementationFiles: [IMPL, FIXTURE] };
const RUN_TESTS = "bun '/loom/engine/src/cli.ts' helper run-tests --files 'engine/tests/core/ledger.test.ts' --files 'engine/tests/core/replay.test.ts'";

const AGENT_CONTEXT: GreenBaselineFeedbackContext = Object.freeze({
  files: FILES,
  repositoryRoot: ROOT,
  trustedRun: trustedRunOf(AGENT_COMMAND_EVIDENCE, () => RUN_TESTS, FILES.testFiles),
});

/** A graph that counts only the engine test run: none of the fixture's agent-command greens counts in it. */
const ENGINE_CONTEXT: GreenBaselineFeedbackContext = Object.freeze({
  ...AGENT_CONTEXT,
  trustedRun: trustedRunOf(engineRunPolicy(ROOT, "e".repeat(64), FILES.implementationFiles), () => RUN_TESTS, FILES.testFiles),
});

/** The facts of `steps`, numbered from `offset`, as a call appended after `offset` earlier facts mints them. */
const renderFrom = (steps: readonly Step[], offset: number): readonly Evidence[] =>
  steps.map((step, index) => render(step, offset + index));

const stopVerdict = (events: readonly Evidence[]) => judgeGreenBaseline(events, FILES, ROOT, false, AGENT_COMMAND_EVIDENCE);

// --- The reference model, over abstract steps only ---

const hasImplementationWrite = (steps: readonly Step[]): boolean => steps.some((step) => IMPLEMENTATION_WRITES.has(step));
/** The one step that is a green over the scope's test files under the agent-command policy. */
const hasGreen = (steps: readonly Step[]): boolean => steps.includes("green");
/** Whether `step`, after `earlier`, is the write that breaks the green-first order. */
const breaksOrder = (earlier: readonly Step[], step: Step): boolean =>
  IMPLEMENTATION_WRITES.has(step) && !hasImplementationWrite(earlier) && !hasGreen(earlier);

const implementationWriteArb = fc.constantFrom(...IMPLEMENTATION_WRITES);

describe("decideRefactorWrite: before a call", () => {
  it("refuses only a write after which no continuation of the epoch shows the baseline", () => {
    fc.assert(fc.property(epochArb, fc.constantFrom(...WRITE_STEPS), epochArb, (steps, pending, suffix) => {
      const decision = decideRefactorWrite(renderAll(steps), pendingWritesOf(pending), AGENT_CONTEXT);
      if (decision.kind === "admit") return;
      const continued = [...renderAll(steps), ...pendingWritesOf(pending), ...renderFrom(suffix, steps.length + 1)];
      expect(stopVerdict(continued)).toMatchObject({ kind: "unproven", gap: { kind: "green-missing" } });
    }), { numRuns: 2000 });
  });

  it("refuses exactly the first implementation write of an epoch with no green yet", () => {
    fc.assert(fc.property(epochArb, fc.constantFrom(...WRITE_STEPS), (steps, pending) => {
      const decision = decideRefactorWrite(renderAll(steps), pendingWritesOf(pending), AGENT_CONTEXT);
      expect(decision.kind).toBe(breaksOrder(steps, pending) ? "refuse" : "admit");
    }), { numRuns: 2000 });
  });

  it("a refusal names the failure kind stop would mint if the write landed, and the write it refuses", () => {
    fc.assert(fc.property(epochArb, implementationWriteArb, (steps, pending) => {
      const pendingFacts = pendingWritesOf(pending);
      const decision = decideRefactorWrite(renderAll(steps), pendingFacts, AGENT_CONTEXT);
      if (decision.kind !== "refuse") return;
      const verdict = stopVerdict([...renderAll(steps), ...pendingFacts]);
      expect(verdict.kind).toBe("unproven");
      if (verdict.kind === "unproven") expect(decision.stopVerdict).toBe(greenBaselineFailureKind(verdict.gap));
      expect([IMPL, FIXTURE]).toContain(decision.implementationWrite);
    }), { numRuns: 1000 });
  });

  it("a red before the write is no baseline: the write is still refused", () => {
    expect(decideRefactorWrite(renderAll(["red"]), pendingWritesOf("write-impl"), AGENT_CONTEXT)).toEqual({
      kind: "refuse",
      implementationWrite: IMPL,
      stopVerdict: "proof:green-baseline-unproven:green-missing",
      untrustedRunSeen: false,
    });
  });

  it("marks a refusal after a run that could not count", () => {
    expect(decideRefactorWrite(renderAll(["untrusted-green"]), pendingWritesOf("write-impl"), AGENT_CONTEXT))
      .toMatchObject({ kind: "refuse", untrustedRunSeen: true });
  });

  it("counts only the run the graph's policy counts: an agent's own green admits nothing under engine-run", () => {
    const events = renderAll(["green"]);
    expect(decideRefactorWrite(events, pendingWritesOf("write-impl"), AGENT_CONTEXT)).toEqual({ kind: "admit" });
    expect(decideRefactorWrite(events, pendingWritesOf("write-impl"), ENGINE_CONTEXT)).toMatchObject({ kind: "refuse", untrustedRunSeen: true });
  });

  it("a test-file write and a write outside the scope are never refused", () => {
    expect(decideRefactorWrite([], pendingWritesOf("write-test"), AGENT_CONTEXT).kind).toBe("admit");
    expect(decideRefactorWrite([], pendingWritesOf("write-outside"), AGENT_CONTEXT).kind).toBe("admit");
  });
});

describe("greenBaselineNoticeAfter: after a call", () => {
  /** The notice after the last step of `steps`, the call that minted it. */
  const noticeAt = (steps: readonly Step[]) =>
    greenBaselineNoticeAfter(renderAll(steps.slice(0, -1)), renderFrom(steps.slice(-1), steps.length - 1), AGENT_CONTEXT);

  it("the first implementation write before any green is noticed as the broken order", () => {
    expect(noticeAt(["write-test", "red", "shell-write-impl"])).toEqual({
      kind: "order-broken",
      implementationWrite: IMPL,
      stopVerdict: "proof:green-baseline-unproven:green-missing",
    });
  });

  it("a baseline green, a later write, a later green and a second broken write are not noticed", () => {
    expect(noticeAt(["green"])).toBeNull();
    expect(noticeAt(["green", "write-impl"])).toBeNull();
    expect(noticeAt(["green", "write-impl", "green"])).toBeNull();
    expect(noticeAt(["write-impl", "write-fixture"])).toBeNull();
    expect(greenBaselineNoticeAfter(renderAll(["write-test"]), [], AGENT_CONTEXT)).toBeNull();
  });

  it("notices exactly the write that breaks the order, naming the kind stop mints at that event", () => {
    fc.assert(fc.property(fc.array(stepArb, { minLength: 1, maxLength: 12 }), (steps) => {
      const notice = noticeAt(steps);
      const last = steps[steps.length - 1];
      const breaking = last !== undefined && breaksOrder(steps.slice(0, -1), last);
      expect(notice?.kind ?? null).toBe(breaking ? "order-broken" : null);
      if (notice === null) return;
      const verdict = stopVerdict(renderAll(steps));
      expect(verdict.kind).toBe("unproven");
      if (verdict.kind === "unproven") expect(notice.stopVerdict).toBe(greenBaselineFailureKind(verdict.gap));
    }), { numRuns: 2000 });
  });
});

describe("a legitimate green-first epoch", () => {
  /** Any step but an implementation write or a qualifying green: the work before the baseline, reds included. */
  const beforeGreenArb = fc.constantFrom(...STEPS.filter((step) => !IMPLEMENTATION_WRITES.has(step) && step !== "green"));
  /** Any step but an implementation write: what happens between the green and the first write. */
  const betweenArb = fc.constantFrom(...STEPS.filter((step) => !IMPLEMENTATION_WRITES.has(step)));
  const legitimateArb = fc.tuple(
    fc.array(beforeGreenArb, { maxLength: 6 }),
    fc.array(betweenArb, { maxLength: 4 }),
    implementationWriteArb,
    fc.array(stepArb, { maxLength: 6 }),
  ).map(([before, between, write, after]): readonly Step[] => [...before, "green", ...between, write, ...after]);

  it("is shown at stop, and no step of it is refused or noticed", () => {
    fc.assert(fc.property(legitimateArb, (steps) => {
      expect(stopVerdict(renderAll(steps)).kind).toBe("shown");
      steps.forEach((step, index) => {
        const earlier = renderAll(steps.slice(0, index));
        expect(decideRefactorWrite(earlier, pendingWritesOf(step), AGENT_CONTEXT).kind).toBe("admit");
        expect(greenBaselineNoticeAfter(earlier, [render(step, index)], AGENT_CONTEXT)).toBeNull();
      });
    }), { numRuns: 500 });
  });
});

describe("the words the Agent reads", () => {
  const refusal = decideRefactorWrite(renderAll(["untrusted-green"]), pendingWritesOf("write-impl"), ENGINE_CONTEXT);
  if (refusal.kind !== "refuse") throw new Error("fixture write must be refused");

  it("a refusal names the write, the failure kind, the test files, the exact run and why earlier runs did not count", () => {
    const text = renderRefactorWriteRefusal(refusal, ENGINE_CONTEXT);
    for (const part of [`\`${IMPL}\``, "proof:green-baseline-unproven:green-missing", `\`${TEST_A}\``, `\`${TEST_B}\``, RUN_TESTS,
      "this TaskGraph counts only the engine test run above", "not a behaviour-preserving change"]) {
      expect(text).toContain(part);
    }
  });

  it("a refusal with no uncounted run says nothing about earlier runs, and names the agent's own command form", () => {
    const clean = decideRefactorWrite([], pendingWritesOf("write-impl"), AGENT_CONTEXT);
    if (clean.kind !== "refuse") throw new Error("expected a refusal");
    const text = renderRefactorWriteRefusal(clean, AGENT_CONTEXT);
    expect(text).not.toContain("did not count");
    expect(text).toContain("one bare report-writing command");
  });

  it("a notice names the write and the failure kind, and says to stop", () => {
    const text = renderGreenBaselineNotice({ kind: "order-broken", implementationWrite: FIXTURE, stopVerdict: "proof:green-baseline-unproven:green-missing" });
    expect(text).toContain(`\`${FIXTURE}\``);
    expect(text).toContain("proof:green-baseline-unproven:green-missing");
    expect(text).toContain("stop and report it");
  });
});
