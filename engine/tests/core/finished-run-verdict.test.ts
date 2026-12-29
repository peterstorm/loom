/** `unexplainedExit`, `judgeFinishedRun` and `outputEnds`: an affected run's report read beside how its runner exited, and its output when only that exit failed (loom#420, loom#469). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { emptyAcceptanceExpectation, graphAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { judgeAffectedRun, judgeFinishedRun, NO_RED_ASKED, OUTPUT_END_CHARS, outputEnds, unexplainedExit } from "../../src/core/affected-stop-check";
import type { AffectedRunVerdict } from "../../src/core/affected-stop-check-types";
import { describeExit, type RunnerExit } from "../../src/core/owner-verification/outcome";
import { parseJunitTestcasesUnder, parseRunRoot } from "../../src/core/report-run-root";
import { contract, surface, task } from "../fixtures/contract-status-fixtures";

const EXPECTATION = emptyAcceptanceExpectation(1);
const parsed = (xml: string) => {
  const root = parseRunRoot("/repo");
  if (!root.ok) throw new Error(root.error);
  return parseJunitTestcasesUnder(new TextEncoder().encode(xml), root.value);
};
const reportOf = (outcomes: readonly ("passed" | "failed")[]) => parsed(
  `<testsuites><testsuite name="s" tests="${outcomes.length}">${
    outcomes.map((outcome, index) => `<testcase classname="src/a.test.ts" name="case ${index}">${outcome === "failed" ? "<failure/>" : ""}</testcase>`).join("")
  }</testsuite></testsuites>`);
const CLEAN: RunnerExit = { exitCode: 0, signal: null };
const failures: fc.Arbitrary<RunnerExit> = fc.constantFrom(...[1, 2, 7, 134].map((exitCode) => ({ exitCode, signal: null })), { exitCode: null, signal: "SIGSEGV" }, { exitCode: 0, signal: "SIGKILL" });

/** A Wave in which every testcase of the contract's acceptance file must fail, and a report of one that ended as `outcome`. */
const SURFACE = surface("payload");
const RED_WAVE = graphAcceptanceExpectation({
  acceptance_contracts: [contract({ id: "CT-1", surface: SURFACE, anchors: ["AS-001"], freeze: { state: "awaiting-red" } })],
  tasks: [task("T1", 1, [SURFACE.types, SURFACE.acceptance])],
}, 1);
const acceptanceReport = (outcome: "passed" | "failed") => parsed(
  `<testsuites><testsuite name="s" tests="1"><testcase classname="${SURFACE.acceptance}" name="AS-001: one call wins">${outcome === "failed" ? "<failure/>" : ""}</testcase></testsuite></testsuites>`);
const EARLY_PASS = acceptanceReport("passed");

describe("unexplainedExit", () => {
  const judged = (report: ReturnType<typeof parsed>, expectation = EXPECTATION) => judgeAffectedRun(report, expectation, NO_RED_ASKED);

  it.each<[string, AffectedRunVerdict, AffectedRunVerdict["kind"], boolean]>([
    ["a pass", judged(reportOf(["passed"])), "passed", false],
    ["a report of no test", judged(reportOf([])), "passed", false],
    ["a failure", judged(reportOf(["passed", "failed"])), "failing", true],
    ["an excused failure", judged(acceptanceReport("failed"), RED_WAVE), "excused", true],
    ["an acceptance testcase refused for passing", judged(EARLY_PASS, RED_WAVE), "failing", false],
    ["a report nobody could read, whose reason is its own", judged(parsed("not xml")), "unobservable", true],
  ])("reads %s", (_what, verdict, kind, explains) => {
    expect(verdict.kind).toBe(kind);
    expect(unexplainedExit(verdict, CLEAN)).toBeNull();
    expect(unexplainedExit(verdict, { exitCode: 7, signal: null })).toBe(explains ? null : "the runner exited with code 7 and signal null");
    expect(unexplainedExit(verdict, { exitCode: 0, signal: "SIGKILL" })).toBe(explains ? null : "the runner exited with code 0 and signal SIGKILL");
  });
});

describe("describeExit", () => {
  it("names the signal only when one ended the runner", () => {
    expect([describeExit({ exitCode: 7, signal: null }), describeExit({ exitCode: null, signal: "SIGSEGV" })]).toEqual(["exit code 7", "exit code null, signal SIGSEGV"]);
  });
});

describe("judgeFinishedRun", () => {
  it("still blocks for an acceptance testcase that passed too early, whatever the exit", () => {
    expect(judgeFinishedRun({ exitCode: 1, signal: null }, EARLY_PASS, RED_WAVE, NO_RED_ASKED)).toMatchObject({ kind: "failing", testcases: [{ kind: "not-red" }] });
  });

  it("property: with a clean exit, or a failure in the report, the verdict is the report's", () => {
    const outcomes = fc.array(fc.constantFrom("passed" as const, "failed" as const), { maxLength: 4 });
    fc.assert(fc.property(outcomes, failures, (cases, exit) => {
      const report = reportOf(cases);
      const read = judgeAffectedRun(report, EXPECTATION, NO_RED_ASKED);
      expect(judgeFinishedRun(CLEAN, report, EXPECTATION, NO_RED_ASKED)).toEqual(read);
      expect(judgeFinishedRun(exit, report, EXPECTATION, NO_RED_ASKED)).toEqual(cases.includes("failed") ? read : { kind: "failed-exit", exit });
    }));
  });

  it("keeps an unreadable report unobservable, whatever the exit", () => {
    const unreadable = parsed("not xml");
    for (const exitCode of [0, 1]) expect(judgeFinishedRun({ ...CLEAN, exitCode }, unreadable, EXPECTATION, NO_RED_ASKED).kind).toBe("unobservable");
  });
});

describe("outputEnds", () => {
  it("shows both streams, so a warning on one never hides the cause on the other", () => {
    expect(outputEnds({ stdout: "1 passed\nERROR: coverage below threshold\n\n", stderr: "(node:1) deprecated\n" }))
      .toEqual(["stdout ends: 1 passed ERROR: coverage below threshold", "stderr ends: (node:1) deprecated"]);
  });

  it("leaves out a blank stream", () => {
    expect(outputEnds({ stdout: " \n", stderr: "" })).toEqual([]);
    expect(outputEnds({ stdout: "", stderr: "killed" })).toEqual(["stderr ends: killed"]);
  });

  it("property: a long stream keeps its end, marked as cut, and a short one is whole", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 2 * OUTPUT_END_CHARS }), (padding) => {
      const [shown] = outputEnds({ stdout: `${"x".repeat(padding)}END`, stderr: "" });
      expect(shown?.endsWith("END")).toBe(true);
      expect(shown?.includes("…")).toBe(padding + 3 > OUTPUT_END_CHARS);
      expect(shown?.length).toBeLessThanOrEqual("stdout ends: …".length + OUTPUT_END_CHARS);
    }));
  });
});
