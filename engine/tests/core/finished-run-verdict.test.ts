/** `judgeFinishedRun`: an affected run's report read beside its exit code (loom#420). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { emptyAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { judgeAffectedRun, judgeFinishedRun } from "../../src/core/affected-stop-check";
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
const failedExit = fc.constantFrom(1, 2, 7, 134, null);

describe("judgeFinishedRun", () => {
  it("property: with a clean exit, or a failure in the report, the verdict is the report's", () => {
    const outcomes = fc.array(fc.constantFrom("passed" as const, "failed" as const), { maxLength: 4 });
    fc.assert(fc.property(outcomes, failedExit, (cases, exitCode) => {
      const report = reportOf(cases);
      const read = judgeAffectedRun(report, EXPECTATION);
      expect(judgeFinishedRun(0, report, EXPECTATION)).toEqual(read);
      expect(judgeFinishedRun(exitCode, report, EXPECTATION)).toEqual(cases.includes("failed") ? read : { kind: "failed-exit", exitCode });
    }));
  });

  it("keeps an unreadable report unobservable, whatever the exit code", () => {
    const unreadable = parsed("not xml");
    for (const exitCode of [0, 1]) expect(judgeFinishedRun(exitCode, unreadable, EXPECTATION).kind).toBe("unobservable");
  });
});
