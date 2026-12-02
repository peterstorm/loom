/**
 * loom#226, tier 2: a reserved slot that came back absent or unusable is a
 * terminal capture rejection, and its diagnostic used to name no cause. The
 * launcher had the cause in scope all along (`errorMessage`, `stopReason`,
 * `exitCode`), exactly as #27 found for the agent-failed branch, so the
 * missing-slot diagnostic now carries it, and a batch whose every slot was
 * rejected that way is named once as the shared-infrastructure signature it is.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  piLauncherSignal,
  renderPiLauncherSignal,
  type PiLauncherSignal,
} from "../../../pi/subagent-result-batch";
import {
  allRunResultsRejectedNote,
  missingRunResultDiagnostics,
  type ReservedResultItem,
} from "../../../pi/reserved-results";
import { checkoutMoveRefusalOf, missingReservedResultsOf } from "../fixtures/reserved-slot-dispositions";

const CHECKOUT_KILL = "Emission readiness refused: the child reports revision sha256:bbbb, not the issued sha256:aaaa";
const killed = {
  agent: "code-reviewer",
  task: "Task: T1",
  exitCode: 1,
  stopReason: "aborted",
  errorMessage: CHECKOUT_KILL,
  messages: [],
};

describe("piLauncherSignal: what the launcher left at one slot", () => {
  it("reads every launcher field from a result the batch parse refused", () => {
    // `messages` missing makes the entry unusable, but its launcher fields still speak.
    const { messages: _messages, ...unusable } = killed;
    expect(piLauncherSignal([unusable], 0)).toEqual({
      kind: "signalled",
      errorMessage: CHECKOUT_KILL,
      stopReason: "aborted",
      exitCode: 1,
    });
  });

  it("is no-result when the launcher returned nothing at the slot", () => {
    expect(piLauncherSignal([], 0)).toEqual({ kind: "no-result" });
    expect(piLauncherSignal([killed, undefined], 1)).toEqual({ kind: "no-result" });
  });

  it("is no-signal when the slot holds a value with no launcher field", () => {
    expect(piLauncherSignal([{ agent: "code-reviewer" }], 0)).toEqual({ kind: "no-signal" });
    expect(piLauncherSignal(["garbage"], 0)).toEqual({ kind: "no-signal" });
  });

  it("ignores fields of the wrong type and a blank error message", () => {
    expect(piLauncherSignal([{ exitCode: "1", stopReason: 7, errorMessage: "   " }], 0)).toEqual({ kind: "no-signal" });
    expect(piLauncherSignal([{ exitCode: 1.5, stopReason: "error" }], 0))
      .toEqual({ kind: "signalled", errorMessage: null, stopReason: "error", exitCode: null });
  });

  it("collapses a multi-line error message to one bounded line", () => {
    const signal = piLauncherSignal([{ exitCode: 1, errorMessage: `first\n\n  second\t${"x".repeat(2_000)}` }], 0);
    expect(signal.kind).toBe("signalled");
    if (signal.kind !== "signalled") return;
    expect(signal.errorMessage?.startsWith("first second x")).toBe(true);
    expect(signal.errorMessage?.includes("\n")).toBe(false);
    expect((signal.errorMessage ?? "").length).toBeLessThanOrEqual(400);
  });

  it("never throws and never mints an empty signal, whatever the slot holds", () => {
    fc.assert(fc.property(fc.array(fc.anything()), fc.nat(5), (raw, index) => {
      const signal = piLauncherSignal(raw, index);
      if (signal.kind === "signalled") {
        expect([signal.errorMessage, signal.stopReason, signal.exitCode].some((field) => field !== null)).toBe(true);
      }
      expect(renderPiLauncherSignal(signal).length).toBeGreaterThan(0);
    }));
  });
});

describe("missingRunResultDiagnostics (the missing/mismatched branch)", () => {
  it("carries the launcher's error message, stop reason and exit code", () => {
    const signal = piLauncherSignal([killed], 0);
    expect(missingRunResultDiagnostics(0, "code-reviewer", signal)).toEqual({
      result: `request-bound result 1 for code-reviewer was absent or unusable (launcher: ${CHECKOUT_KILL}; exitCode=1, stopReason=aborted); ` +
        "no typed pre-prompt outcome exists; terminal capture rejection",
      capture: `request-bound result 1 for code-reviewer was missing or mismatched (launcher: ${CHECKOUT_KILL}; exitCode=1, stopReason=aborted); ` +
        "no typed pre-prompt outcome exists; terminal capture rejection",
    });
  });

  it("names the exit/stop pair alone when the launcher gave no error message", () => {
    expect(missingRunResultDiagnostics(2, "code-simplifier", piLauncherSignal([, , { exitCode: 137, stopReason: "error" }], 2)).result)
      .toBe("request-bound result 3 for code-simplifier was absent or unusable (launcher: exitCode=137, stopReason=error); " +
        "no typed pre-prompt outcome exists; terminal capture rejection");
  });

  it("says so when the launcher returned no result for the slot", () => {
    expect(missingRunResultDiagnostics(0, "code-reviewer", { kind: "no-result" }).capture)
      .toBe("request-bound result 1 for code-reviewer was missing or mismatched (launcher returned no result for this slot); " +
        "no typed pre-prompt outcome exists; terminal capture rejection");
  });

  it("says so when the slot's value carried no launcher field", () => {
    expect(missingRunResultDiagnostics(0, "code-reviewer", { kind: "no-signal" }).result)
      .toContain("(launcher reported no exit code, stop reason or error message)");
  });
});

describe("allRunResultsRejectedNote: every slot rejected at once", () => {
  const signal = (errorMessage: string): PiLauncherSignal =>
    ({ kind: "signalled", errorMessage, stopReason: "aborted", exitCode: 1 });

  it("names the shared-infrastructure signature with each distinct launcher cause once", () => {
    const note = allRunResultsRejectedNote([signal(CHECKOUT_KILL), signal(CHECKOUT_KILL), { kind: "no-result" }], 3);
    expect(note).not.toBeNull();
    expect(note).toContain("all 3 request-bound results in this batch were absent or unusable");
    expect(note).toContain("shared-infrastructure signature");
    expect(note).toContain("checkout");
    expect(note?.split(CHECKOUT_KILL)).toHaveLength(2);
    expect(note).toContain("launcher returned no result for this slot");
  });

  it("stays silent below two slots or when any reserved slot was not rejected", () => {
    expect(allRunResultsRejectedNote([signal("x")], 1)).toBeNull();
    expect(allRunResultsRejectedNote([signal("x"), signal("y")], 3)).toBeNull();
    expect(allRunResultsRejectedNote([], 0)).toBeNull();
  });
});

describe("classifyMissingReservedResults leaves slots its own dispatch guard refused", () => {
  const item = (agentType: string): ReservedResultItem => ({ agentType, taskId: "T1", kind: "non-implementation" });

  it("never reconciles a refused slot as missing, under run authority or not", () => {
    const items = [item("code-reviewer"), item("code-simplifier"), item("spec-check-invoker")];
    const runBound = missingReservedResultsOf(items, [], true, checkoutMoveRefusalOf([0, 2]));
    expect(runBound.runResults.map(({ index }) => index)).toEqual([1]);
    const graphBound = missingReservedResultsOf(items, [], false, checkoutMoveRefusalOf([0, 1, 2]));
    expect(graphBound.reviews).toEqual([]);
    expect(graphBound.specChecks).toEqual([]);
  });
});
