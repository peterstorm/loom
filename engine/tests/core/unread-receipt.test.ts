/**
 * A receipt the recorder cannot read is no fact, and the agent hears of it: the
 * helper told it that all went well, and nothing else would say that no record
 * holds the result.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ENGINE_TEST_RUN_RECEIPT_PREFIX } from "../../src/core/engine-test-run";
import { unreadReceiptNotice, withCutOutput } from "../../src/core/unread-receipt";
import { extractEvidence, isEngineTestRunCommand, isProblemReportCommand, unstoredReceipts } from "../../src/machine/extract-evidence";
import { claudeCall } from "../fixtures/claude-tool-call";
import { BUG, receiptLine, reportingAttempt } from "../fixtures/problem-report";

const CLI = "/loom/engine/src/cli.ts";
const isEngineCli = (word: string): boolean => word === CLI;
const RUN_TESTS = `bun ${CLI} helper run-tests --files a.test.ts`;
const REPORT = `bun ${CLI} helper report-problem --task T1 --kind bug --file src/a.ts --statement 'x'`;
const REPORTED = receiptLine(reportingAttempt(), BUG);

const extracted = (command: string, response: Readonly<Record<string, unknown>>, engineCli = isEngineCli) =>
  extractEvidence(claudeCall("Bash", { command }, response), () => null, engineCli);

describe("a helper that succeeded and whose receipt cannot be read", () => {
  it.each([
    ["run-tests", RUN_TESTS, "all green", "the last output line is not an engine test-run receipt"],
    ["run-tests", RUN_TESTS, `${ENGINE_TEST_RUN_RECEIPT_PREFIX}{"cut`, "the receipt is not JSON"],
    ["report-problem", REPORT, `${REPORTED}\nand more`, "the last output line is not a problem-report receipt"],
    ["report-problem", REPORT, REPORTED.slice(0, -1), "the receipt is not JSON"],
  ])("%s mints nothing, and says why", (helper, command, stdout, error) => {
    expect(extracted(command, { exit_code: 0, stdout })).toEqual({ events: [], unreadReceipts: [{ helper, cause: { kind: "unparsed", error } }] });
  });

  it.each([["run-tests", RUN_TESTS], ["report-problem", REPORT]])("%s mints nothing from the background either, whatever it printed so far", (helper, command) => {
    const launched = { events: [], unreadReceipts: [{ helper, cause: { kind: "background" } }] };
    expect(extracted(command, { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1" })).toEqual(launched);
    expect(extracted(command, { exit_code: 0, stdout: REPORTED, backgroundTaskId: "b1" })).toEqual(launched);
  });

  it("is named by nothing once its receipt is read", () => {
    const { events, unreadReceipts } = extracted(REPORT, { exit_code: 0, stdout: REPORTED });
    expect(events.map(({ kind }) => kind)).toEqual(["ProblemReport"]);
    expect(unreadReceipts).toEqual([]);
  });
});

describe("a call that promised no receipt", () => {
  it.each([
    ["a helper that refused", REPORT, { exit_code: 1, stdout: "" }],
    ["a test run that could not start", RUN_TESTS, { exit_code: 1, stdout: "" }],
    ["a call that was killed", RUN_TESTS, { exit_code: 0, stdout: "half", interrupted: true }],
    ["a call that ended nobody knows how", RUN_TESTS, { stdout: "half", returnCodeInterpretation: "unknown" }],
    ["a command that prints such a line", `echo '${ENGINE_TEST_RUN_RECEIPT_PREFIX}{"cut'`, { exit_code: 0, stdout: `${ENGINE_TEST_RUN_RECEIPT_PREFIX}{"cut` }],
    ["a search for the helper", "grep -rn 'helper run-tests' docs", { exit_code: 0, stdout: "docs/a.md: helper run-tests" }],
    ["another command in the background", "npx tsc --noEmit", { stdout: "", interrupted: false, backgroundTaskId: "b1" }],
    ["another helper", `bun ${CLI} helper orchestration status`, { exit_code: 0, stdout: "ok" }],
  ])("%s gets no word of a lost one", (_label, command, response) => {
    expect(extracted(command, response)).toEqual({ events: [], unreadReceipts: [] });
  });

  it("is also the same command of a CLI that is not this engine's", () => {
    expect(extracted(RUN_TESTS, { exit_code: 0, stdout: "x" }, () => false)).toEqual({ events: [], unreadReceipts: [] });
  });
});

describe("unstoredReceipts", () => {
  const unstored = (command: string, response: Readonly<Record<string, unknown>>, tool = "Bash") =>
    unstoredReceipts(claudeCall(tool, { command }, response), "disk full", isEngineCli);

  it("names a helper that succeeded, with the failure, whatever its output was", () => {
    expect(unstored(REPORT, { exit_code: 0, stdout: REPORTED })).toEqual([{ helper: "report-problem", cause: { kind: "not-stored", error: "disk full" } }]);
    expect(unstored(RUN_TESTS, { exit_code: 0, stdout: "x" })).toEqual([{ helper: "run-tests", cause: { kind: "not-stored", error: "disk full" } }]);
  });

  it("names a helper in the background for that, since a stored call would not have been recorded either", () => {
    expect(unstored(RUN_TESTS, { stdout: "", interrupted: false, backgroundTaskId: "b1" })).toEqual([{ helper: "run-tests", cause: { kind: "background" } }]);
  });

  it.each([
    ["a helper that refused", REPORT, { exit_code: 1, stdout: "" }, "Bash"],
    ["a killed helper", REPORT, { stdout: "", interrupted: true }, "Bash"],
    ["another command", "ls", { exit_code: 0, stdout: "" }, "Bash"],
    ["another tool", REPORT, { exit_code: 0, stdout: "" }, "Read"],
  ])("names nothing for %s", (_label, command, response, tool) => {
    expect(unstored(command, response, tool)).toEqual([]);
  });
});

describe("unreadReceiptNotice", () => {
  it("owes no word without a lost receipt", () => {
    expect(unreadReceiptNotice([])).toBeNull();
  });

  it("says what was not recorded, why, and what to do", () => {
    expect(unreadReceiptNotice([{ helper: "run-tests", cause: { kind: "unparsed", error: "the receipt is not JSON" } }])).toBe(
      "Loom did not record this `helper run-tests` call: the receipt is not JSON. The run proves nothing for your Task, although " +
        "the command succeeded. Run the same command again, unchanged. If Loom says this again, say in your final message that " +
        "the call was not recorded, and why.",
    );
    expect(unreadReceiptNotice([{ helper: "report-problem", cause: { kind: "unparsed", error: "the receipt is not JSON" } }]))
      .toContain("helper report-problem` call: the receipt is not JSON. The operator is not told of the problem, although the command succeeded.");
  });

  it("never advises to repeat a call whose output would be cut again", () => {
    const cut = (helper: "run-tests" | "report-problem") => unreadReceiptNotice([{ helper, cause: { kind: "output-cut", detail: "the file is over the cap" } }]);
    expect(cut("run-tests")).toBe(
      "Loom did not record this `helper run-tests` call: the file is over the cap. The run proves nothing for your Task, although the command " +
        "succeeded. The same command would print as much again, so do not repeat it unchanged: name fewer test files in each call. If that " +
        "is not possible, or Loom says this again, say in your final message that the call was not recorded, and why.",
    );
    expect(cut("report-problem")).toContain("do not repeat it unchanged: state the problem in fewer words. If that");
  });

  it("asks for the foreground, and claims no success of a call that may still run", () => {
    expect(unreadReceiptNotice([{ helper: "run-tests", cause: { kind: "background" } }])).toBe(
      "Loom did not record this `helper run-tests` call: it went to the background, and Loom records only a call that ended in the foreground. " +
        "The run proves nothing for your Task. Stop it or let it end, then run the same command in the foreground, with a timeout long enough for it to end.",
    );
  });

  it("says that the record could not be stored", () => {
    expect(unreadReceiptNotice([{ helper: "run-tests", cause: { kind: "not-stored", error: "disk full" } }])).toContain(
      "call: Loom could not store the record (disk full). The run proves nothing for your Task, although the command succeeded. Run the same command again, unchanged. If",
    );
  });

  it("gives an output that was cut as the cause only of a receipt that did not parse", () => {
    const background = { helper: "run-tests", cause: { kind: "background" } } as const;
    expect(withCutOutput([{ helper: "run-tests", cause: { kind: "unparsed", error: "x" } }, background], "cut")).toEqual([
      { helper: "run-tests", cause: { kind: "output-cut", detail: "cut" } }, background,
    ]);
  });

  it("tells of a call only what its own command may be told: that command is the bare form Loom admits", () => {
    expect(isEngineTestRunCommand(RUN_TESTS, isEngineCli)).toBe(true);
    expect(isProblemReportCommand(REPORT, isEngineCli)).toBe(true);
  });

  it("never loses a receipt without a word: a finished helper mints its fact or is named", () => {
    fc.assert(fc.property(fc.constantFrom(RUN_TESTS, REPORT), fc.oneof(fc.string(), fc.constant(REPORTED)), (command, stdout) => {
      const { events, unreadReceipts } = extracted(command, { exit_code: 0, stdout });
      expect(events.length + unreadReceipts.length).toBe(1);
      expect(unreadReceiptNotice(unreadReceipts) === null).toBe(events.length === 1);
    }));
  });
});
