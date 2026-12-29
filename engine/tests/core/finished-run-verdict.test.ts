/** `judgeFinishedRun` and `outputEnds`: an affected run's report read beside its exit code, and its output when only that code failed (loom#420). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { emptyAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { judgeAffectedRun, judgeFinishedRun, NO_RED_ASKED, OUTPUT_END_CHARS, outputEnds } from "../../src/core/affected-stop-check";
import { parseJunitTestcasesUnder, parseRunRoot } from "../../src/core/report-run-root";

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
const CLEAN = { exitCode: 0, signal: null };
const failures = fc.constantFrom(...[1, 2, 7, 134].map((exitCode) => ({ exitCode, signal: null })), { exitCode: null, signal: "SIGSEGV" }, { exitCode: 0, signal: "SIGKILL" });

describe("judgeFinishedRun", () => {
  it("property: with a clean exit, or a failure in the report, the verdict is the report's", () => {
    const outcomes = fc.array(fc.constantFrom("passed" as const, "failed" as const), { maxLength: 4 });
    fc.assert(fc.property(outcomes, failures, (cases, exit) => {
      const report = reportOf(cases);
      const read = judgeAffectedRun(report, EXPECTATION, NO_RED_ASKED);
      expect(judgeFinishedRun(CLEAN, report, EXPECTATION, NO_RED_ASKED)).toEqual(read);
      expect(judgeFinishedRun(exit, report, EXPECTATION, NO_RED_ASKED)).toEqual(cases.includes("failed") ? read : { kind: "failed-exit", exitCode: exit.exitCode });
    }));
  });

  it("keeps an unreadable report unobservable, whatever the exit code", () => {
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
