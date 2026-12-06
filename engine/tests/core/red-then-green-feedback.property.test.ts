/**
 * In-flight I6 feedback (loom#298, ADR-0124): the progress reading, the
 * implementation-write decision taken before a call, and the notice taken
 * after one, checked against the stop verdict and against the independent
 * reference model over abstract epoch steps (`fixtures/red-then-green-epochs.ts`).
 *
 * The claims:
 * - the progress reading places every epoch where the reference model's stop
 *   verdict puts it;
 * - a refused write is one after which no continuation of the epoch is ever
 *   shown, and every write the model says breaks the order is refused;
 * - a notice names exactly the failure kind stop would mint at that event;
 * - a legitimate red-first epoch is never refused and never warned.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { judgeRedThenGreen, readRedThenGreen, redThenGreenFailureKind } from "../../src/core/red-then-green";
import {
  decideImplementationWrite,
  redThenGreenNoticeAfter,
  trustedRunOf,
  type RedThenGreenFeedbackContext,
  type RedThenGreenTrustedRun,
} from "../../src/core/red-then-green-feedback";
import { renderImplementationWriteRefusal, renderRedThenGreenNotice } from "../../src/core/red-then-green-wording";
import type { RedThenGreenObservation, TestFileClassification } from "../../src/core/red-then-green-types";
import { AGENT_COMMAND_EVIDENCE, type TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import type { Evidence } from "../../src/machine/types";
import { engineRunPolicy, preImplementationScope } from "../fixtures/engine-run-policy";
import {
  CLASSIFIED,
  IMPL,
  IMPLEMENTATION_WRITES,
  NO_TEST_FILES,
  ROOT,
  STEPS,
  TEST_A,
  TEST_B,
  WRITE_STEPS,
  classifiedFor,
  commandAt,
  epochArb,
  expected,
  pendingWritesOf,
  redSteps,
  render,
  renderAll,
  stepArb,
  type Step,
} from "../fixtures/red-then-green-epochs";

const RUN_TESTS = "bun '/loom/engine/src/cli.ts' helper run-tests --files 'engine/tests/core/ledger.test.ts' --files 'engine/tests/core/replay.test.ts'";

const AGENT_RUN: RedThenGreenTrustedRun = trustedRunOf(AGENT_COMMAND_EVIDENCE, () => RUN_TESTS, CLASSIFIED.testFiles);
const DIGEST = "e".repeat(64);
const ENGINE_POLICY: TestEvidencePolicy = engineRunPolicy(ROOT, DIGEST, CLASSIFIED.implementationFiles);
const ENGINE_RUN: RedThenGreenTrustedRun = trustedRunOf(ENGINE_POLICY, () => RUN_TESTS, CLASSIFIED.testFiles);

const contextFor = (classification: TestFileClassification, trustedRun: RedThenGreenTrustedRun = AGENT_RUN): RedThenGreenFeedbackContext =>
  Object.freeze({ classification, repositoryRoot: ROOT, trustedRun });

/** The fixture's own policy: the Agent's bare commands count, so every qualifying step counts. */
const AGENT_CONTEXT = contextFor(CLASSIFIED);
/** A graph that counts only the engine test run: the agent-command steps do not count in it. */
const ENGINE_CONTEXT = contextFor(CLASSIFIED, ENGINE_RUN);

/** The same fact as the engine test run ENGINE_POLICY counts would record it. */
const asEngineRun = (event: Evidence): Evidence =>
  event.kind === "TestRun"
    ? { ...event, origin: { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: DIGEST }, scope: preImplementationScope(CLASSIFIED.implementationFiles) }
    : event;

/** The facts of `steps`, numbered from `offset`, as a call appended after `offset` earlier facts mints them. */
const renderFrom = (steps: readonly Step[], offset: number): readonly Evidence[] =>
  steps.map((step, index) => render(step, offset + index));

const stopVerdict = (events: readonly Evidence[], classification: TestFileClassification): RedThenGreenObservation =>
  judgeRedThenGreen(events, classification, ROOT, false, AGENT_COMMAND_EVIDENCE);

const progressOf = (steps: readonly Step[], classification: TestFileClassification = CLASSIFIED) =>
  readRedThenGreen(renderAll(steps), classification, ROOT, AGENT_COMMAND_EVIDENCE).progress;

const hasImplementationWrite = (steps: readonly Step[]): boolean => steps.some((step) => IMPLEMENTATION_WRITES.has(step));
const hasRed = (steps: readonly Step[], creates: boolean): boolean => steps.some((step) => redSteps(creates).has(step));

const nonImplementationWriteArb = fc.constantFrom(...STEPS.filter((step) => !IMPLEMENTATION_WRITES.has(step)));
const implementationWriteArb = fc.constantFrom(...IMPLEMENTATION_WRITES);

describe("readRedThenGreen: where an epoch stands", () => {
  it("names each stage of the order", () => {
    expect(progressOf([])).toEqual({ kind: "red-owed" });
    expect(progressOf(["write-test", "green"])).toEqual({ kind: "red-owed" });
    expect(progressOf(["red"])).toEqual({ kind: "implementation-open", red: { index: 0, command: commandAt(0) }, green: null });
    expect(progressOf(["red", "green"])).toEqual({
      kind: "implementation-open",
      red: { index: 0, command: commandAt(0) },
      green: { index: 1, command: commandAt(1) },
    });
    expect(progressOf(["write-impl"])).toEqual({ kind: "order-broken", implementationWrite: IMPL, laterRed: null });
    expect(progressOf(["write-impl", "red"])).toEqual({ kind: "order-broken", implementationWrite: IMPL, laterRed: { index: 1, command: commandAt(1) } });
    expect(progressOf(["red", "write-impl"])).toEqual({ kind: "green-owed", red: { index: 0, command: commandAt(0) }, implementationWrite: IMPL });
    expect(progressOf(["red", "write-impl", "green"])).toEqual({
      kind: "shown",
      red: { index: 0, command: commandAt(0) },
      implementationWrite: IMPL,
      green: { index: 2, command: commandAt(2) },
    });
    expect(progressOf(["red", "write-impl"], NO_TEST_FILES)).toEqual({ kind: "no-test-files" });
  });

  it("a green before the red is not the green after it", () => {
    expect(progressOf(["green", "red"])).toEqual({ kind: "implementation-open", red: { index: 1, command: commandAt(1) }, green: null });
  });

  it("places every epoch where the reference model's stop verdict puts it", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), (steps, creates) => {
      const progress = progressOf(steps, classifiedFor(creates));
      const verdict = expected(steps, CLASSIFIED, false, creates);
      const gap = verdict.kind === "unproven" ? verdict.gap.kind : "shown";
      const expectedKind = (() => {
        switch (gap) {
          case "implementation-write-missing": return hasRed(steps, creates) ? "implementation-open" : "red-owed";
          case "red-missing":
          case "red-after-first-implementation-write": return "order-broken";
          case "green-missing": return "green-owed";
          case "shown": return "shown";
          default: return gap;
        }
      })();
      expect(progress.kind).toBe(expectedKind);
    }), { numRuns: 2000 });
  });

  it("once the order is broken or shown, no later fact changes that", () => {
    fc.assert(fc.property(epochArb, epochArb, fc.boolean(), (steps, suffix, creates) => {
      const before = progressOf(steps, classifiedFor(creates));
      const after = progressOf([...steps, ...suffix], classifiedFor(creates));
      if (before.kind === "order-broken") expect(after).toMatchObject({ kind: "order-broken", implementationWrite: before.implementationWrite });
      if (before.kind === "shown") expect(after).toEqual(before);
    }), { numRuns: 1000 });
  });
});

describe("decideImplementationWrite: before a call", () => {
  it("refuses only a write after which no continuation of the epoch is ever shown", () => {
    fc.assert(fc.property(epochArb, fc.constantFrom(...WRITE_STEPS), epochArb, fc.boolean(), (steps, pending, suffix, creates) => {
      const classification = classifiedFor(creates);
      const decision = decideImplementationWrite(renderAll(steps), pendingWritesOf(pending), contextFor(classification));
      if (decision.kind === "admit") return;
      const continued = [...renderAll(steps), ...pendingWritesOf(pending), ...renderFrom(suffix, steps.length + 1)];
      expect(stopVerdict(continued, classification).kind).toBe("unproven");
    }), { numRuns: 2000 });
  });

  it("refuses exactly the first implementation write of an epoch with no red yet", () => {
    fc.assert(fc.property(epochArb, fc.constantFrom(...WRITE_STEPS), fc.boolean(), (steps, pending, creates) => {
      const decision = decideImplementationWrite(renderAll(steps), pendingWritesOf(pending), contextFor(classifiedFor(creates)));
      const breaks = IMPLEMENTATION_WRITES.has(pending) && !hasImplementationWrite(steps) && !hasRed(steps, creates);
      expect(decision.kind).toBe(breaks ? "refuse" : "admit");
    }), { numRuns: 2000 });
  });

  it("a refusal names the failure kind stop would mint if the write landed", () => {
    fc.assert(fc.property(fc.array(nonImplementationWriteArb, { maxLength: 8 }), implementationWriteArb, (steps, pending) => {
      const pendingFacts = pendingWritesOf(pending);
      const decision = decideImplementationWrite(renderAll(steps), pendingFacts, AGENT_CONTEXT);
      if (decision.kind !== "refuse") return;
      const verdict = stopVerdict([...renderAll(steps), ...pendingFacts], CLASSIFIED);
      expect(verdict.kind).toBe("unproven");
      if (verdict.kind === "unproven") expect(decision.stopVerdict).toBe(redThenGreenFailureKind(verdict.gap));
    }), { numRuns: 1000 });
  });

  it("a Task with no test files is never refused: stop owes it no-test-files whatever it writes", () => {
    fc.assert(fc.property(epochArb, fc.constantFrom(...WRITE_STEPS), (steps, pending) => {
      expect(decideImplementationWrite(renderAll(steps), pendingWritesOf(pending), contextFor(NO_TEST_FILES)).kind).toBe("admit");
    }), { numRuns: 300 });
  });

  it("a collection error is the red that admits the write in a Task creating its module (FR-007a), and not otherwise", () => {
    const events = renderAll(["write-test", "json-collection-red"]);
    const pending = pendingWritesOf("write-impl");
    expect(decideImplementationWrite(events, pending, contextFor(classifiedFor(true))).kind).toBe("admit");
    expect(decideImplementationWrite(events, pending, contextFor(classifiedFor(false))).kind).toBe("refuse");
  });

  it("a test-file write and a write outside the Task are never refused", () => {
    expect(decideImplementationWrite([], pendingWritesOf("write-test"), AGENT_CONTEXT).kind).toBe("admit");
    expect(decideImplementationWrite([], pendingWritesOf("write-outside"), AGENT_CONTEXT).kind).toBe("admit");
  });
});

describe("redThenGreenNoticeAfter: after a call", () => {
  /** The notice after the last step of `steps`, the call that minted it. */
  const noticeAt = (steps: readonly Step[], classification: TestFileClassification = CLASSIFIED) =>
    redThenGreenNoticeAfter(renderAll(steps.slice(0, -1)), renderFrom(steps.slice(-1), steps.length - 1), contextFor(classification));

  it("a green run after the red with no implementation write is noticed at once", () => {
    expect(noticeAt(["red", "write-test", "green"])).toEqual({
      kind: "green-without-implementation-write",
      red: { index: 0, command: commandAt(0) },
      green: { index: 2, command: commandAt(2) },
      stopVerdict: "proof:red-then-green-unproven:implementation-write-missing",
    });
  });

  it("the first implementation write before any red is noticed as the broken order", () => {
    expect(noticeAt(["write-test", "write-impl"])).toEqual({
      kind: "order-broken",
      implementationWrite: IMPL,
      stopVerdict: "proof:red-then-green-unproven:red-missing",
    });
  });

  it("a baseline green before any red, a red, a later write and a green after the write are not noticed", () => {
    expect(noticeAt(["green"])).toBeNull();
    expect(noticeAt(["write-test", "red"])).toBeNull();
    expect(noticeAt(["red", "write-impl"])).toBeNull();
    expect(noticeAt(["red", "write-impl", "green"])).toBeNull();
    expect(noticeAt(["write-impl", "write-impl"])).toBeNull();
  });

  it("every notice names the failure kind stop would mint at that event", () => {
    fc.assert(fc.property(fc.array(stepArb, { minLength: 1, maxLength: 12 }), fc.boolean(), (steps, creates) => {
      const classification = classifiedFor(creates);
      const notice = noticeAt(steps, classification);
      if (notice === null) return;
      const verdict = stopVerdict(renderAll(steps), classification);
      expect(verdict.kind).toBe("unproven");
      if (verdict.kind === "unproven") expect(notice.stopVerdict).toBe(redThenGreenFailureKind(verdict.gap));
    }), { numRuns: 2000 });
  });

  it("notices exactly the green after a red with no implementation write, and the write that breaks the order", () => {
    fc.assert(fc.property(fc.array(stepArb, { minLength: 1, maxLength: 12 }), fc.boolean(), (steps, creates) => {
      const notice = noticeAt(steps, classifiedFor(creates));
      const earlier = steps.slice(0, -1);
      const last = steps[steps.length - 1];
      const greenAfterRed = last === "green" && !hasImplementationWrite(steps) && hasRed(earlier, creates);
      const breaking = last !== undefined && IMPLEMENTATION_WRITES.has(last) && !hasImplementationWrite(earlier) && !hasRed(earlier, creates);
      expect(notice?.kind ?? null).toBe(greenAfterRed ? "green-without-implementation-write" : breaking ? "order-broken" : null);
    }), { numRuns: 2000 });
  });
});

describe("a legitimate red-first epoch", () => {
  /** Any step but an implementation write or a red: the work before the red, baseline greens included. */
  const beforeRedArb = fc.constantFrom(...STEPS.filter((step) => !IMPLEMENTATION_WRITES.has(step) && step !== "red"));
  /** Any step but an implementation write or a qualifying green: what happens between the red and the first write. */
  const betweenArb = fc.constantFrom(...STEPS.filter((step) => !IMPLEMENTATION_WRITES.has(step) && step !== "green"));
  const legitimateArb = fc.tuple(
    fc.array(beforeRedArb, { maxLength: 6 }),
    fc.array(betweenArb, { maxLength: 4 }),
    implementationWriteArb,
    fc.array(stepArb, { maxLength: 6 }),
  ).map(([before, between, write, after]): readonly Step[] => [...before, "red", ...between, write, ...after, "green"]);

  it("is shown at stop, and no step of it is refused or noticed", () => {
    fc.assert(fc.property(legitimateArb, (steps) => {
      expect(stopVerdict(renderAll(steps), CLASSIFIED).kind).toBe("shown");
      steps.forEach((step, index) => {
        const before = renderAll(steps.slice(0, index));
        expect(decideImplementationWrite(before, pendingWritesOf(step), AGENT_CONTEXT).kind).toBe("admit");
        expect(redThenGreenNoticeAfter(before, renderFrom([step], index), AGENT_CONTEXT)).toBeNull();
      });
    }), { numRuns: 1000 });
  });
});

describe("the messages name the exact next step", () => {
  it("a refusal names the engine test run over the Task's test files, the files, and the red it needs", () => {
    const decision = decideImplementationWrite([], pendingWritesOf("write-impl"), ENGINE_CONTEXT);
    expect(decision.kind).toBe("refuse");
    if (decision.kind !== "refuse") return;
    const message = renderImplementationWriteRefusal(decision, ENGINE_CONTEXT);
    expect(message).toContain(`\`${IMPL}\``);
    expect(message).toContain(RUN_TESTS);
    expect(message).toContain(TEST_A);
    expect(message).toContain(TEST_B);
    expect(message).toContain("proof:red-then-green-unproven:red-missing");
    expect(message).toContain("at least one testcase in one of your test files fails");
  });

  it("a refusal in a Task creating its module says a load error is red", () => {
    const context = contextFor(classifiedFor(true));
    const decision = decideImplementationWrite([], pendingWritesOf("write-impl"), context);
    if (decision.kind !== "refuse") throw new Error("expected a refusal");
    expect(renderImplementationWriteRefusal(decision, context)).toContain("IS red");
  });

  it("a refusal in a graph that admits the agent's own command names the bare report-writing run", () => {
    const context = AGENT_CONTEXT;
    const decision = decideImplementationWrite([], pendingWritesOf("write-impl"), context);
    if (decision.kind !== "refuse") throw new Error("expected a refusal");
    const message = renderImplementationWriteRefusal(decision, context);
    expect(message).not.toContain("run-tests");
    expect(message).toContain("one bare report-writing command");
  });

  it("a refusal after runs that did not count says so", () => {
    const events = renderAll(["untrusted-red"]);
    const decision = decideImplementationWrite(events, pendingWritesOf("write-impl"), ENGINE_CONTEXT);
    if (decision.kind !== "refuse") throw new Error("expected a refusal");
    expect(decision.untrustedRunSeen).toBe(true);
    expect(renderImplementationWriteRefusal(decision, ENGINE_CONTEXT)).toContain("did not count");
  });

  it("each notice names the stop verdict and the next step", () => {
    const green = redThenGreenNoticeAfter(renderAll(["red"]).map(asEngineRun), renderFrom(["green"], 1).map(asEngineRun), ENGINE_CONTEXT);
    if (green === null) throw new Error("expected a notice");
    const greenText = renderRedThenGreenNotice(green, ENGINE_CONTEXT);
    expect(greenText).toContain("proof:red-then-green-unproven:implementation-write-missing");
    expect(greenText).toContain(IMPL);
    expect(greenText).toContain(RUN_TESTS);

    const broken = redThenGreenNoticeAfter([], renderFrom(["write-impl"], 0), ENGINE_CONTEXT);
    if (broken === null) throw new Error("expected a notice");
    const brokenText = renderRedThenGreenNotice(broken, ENGINE_CONTEXT);
    expect(brokenText).toContain("proof:red-then-green-unproven:red-missing");
    expect(brokenText).toContain(IMPL);
  });
});

describe("the context's trusted run is the run its policy counts", () => {
  it("names the engine test run over the Task's test files only under the engine-run policy, holding that policy", () => {
    expect(trustedRunOf(AGENT_COMMAND_EVIDENCE, () => RUN_TESTS, [TEST_A])).toEqual({ policy: AGENT_COMMAND_EVIDENCE });
    expect(trustedRunOf(ENGINE_POLICY, (files) => `run ${files.join(" ")}`, [TEST_A, TEST_B]))
      .toEqual({ policy: ENGINE_POLICY, command: `run ${TEST_A} ${TEST_B}` });
  });

  it("a refusal asks for the engine test run exactly when the context's policy counts only that run", () => {
    fc.assert(fc.property(fc.boolean(), fc.array(nonImplementationWriteArb, { maxLength: 6 }), (engine, steps) => {
      const context = contextFor(CLASSIFIED, trustedRunOf(engine ? ENGINE_POLICY : AGENT_COMMAND_EVIDENCE, () => RUN_TESTS, CLASSIFIED.testFiles));
      const decision = decideImplementationWrite(renderAll(steps), pendingWritesOf("write-impl"), context);
      if (decision.kind !== "refuse") return;
      const message = renderImplementationWriteRefusal(decision, context);
      expect(message.includes(RUN_TESTS)).toBe(engine);
      expect(message.includes("one bare report-writing command")).toBe(!engine);
    }), { numRuns: 300 });
  });
});

describe("a decision is handed only the writes the minting rule reads from the call", () => {
  it("rejects any other facts at compile time", () => {
    // @ts-expect-error a TestRun is not a pending write: only pendingWriteFacts mints PendingWrites
    const decision = decideImplementationWrite([], renderAll(["write-impl"]), AGENT_CONTEXT);
    expect(decision.kind).toBe("refuse");
  });

  it("reads a call's writes resolved against its cwd, as the recorder appends them", () => {
    expect(pendingWritesOf("write-impl")).toEqual([{ kind: "FileWrite", path: `${ROOT}/${IMPL}`, via: "tool" }]);
    expect(pendingWritesOf("shell-write-impl")).toEqual([{ kind: "FileWrite", path: `${ROOT}/${IMPL}`, via: "shell" }]);
    expect(pendingWritesOf("red")).toEqual([]);
    expect(pendingWritesOf("read-impl")).toEqual([]);
  });
});
