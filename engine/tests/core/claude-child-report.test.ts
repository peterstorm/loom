import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { claudeChildReportLine, parseClaudeChildJob, parseClaudeChildReport, type ClaudeChildReport } from "../../src/core/claude-child-report";
import { value } from "../fixtures/parse-result";

const JOB = { task: "T1", systemPrompt: "s", model: "opus", effort: "high", cwd: "/repo", directory: "/tmp/x" };

describe("the job", () => {
  it("is the same after its way over the process's input", () => {
    expect(value(parseClaudeChildJob(JSON.parse(JSON.stringify(JOB))))).toEqual(JOB);
  });

  it.each(Object.keys(JOB))("is refused without its %s", (key) => {
    expect(parseClaudeChildJob({ ...JOB, [key]: undefined })).toMatchObject({ ok: false });
  });

  it("is refused when it is no object", () => {
    expect(parseClaudeChildJob([JOB])).toMatchObject({ ok: false });
  });
});

describe("the report", () => {
  it("is one line, and the same when it is read back", () => {
    const report: fc.Arbitrary<ClaudeChildReport> = fc.oneof(
      fc.record({ kind: fc.constant("messages" as const), messages: fc.array(fc.dictionary(fc.string(), fc.string()).map((said) => ({ ...said }))) }),
      fc.record({ kind: fc.constantFrom("fault" as const, "unable" as const), reason: fc.string({ unit: "binary" }) }),
    );
    fc.assert(fc.property(report, (given) => {
      const line = claudeChildReportLine(given);
      expect(line).not.toContain("\n");
      expect(parseClaudeChildReport(line)).toEqual(JSON.parse(JSON.stringify(given)));
    }));
  });

  it.each([
    "", "no json", "[]",
    JSON.stringify({ type: "result", report: { kind: "fault", reason: "x" } }),
    JSON.stringify({ type: "loom_claude_child", report: { kind: "messages" } }),
    JSON.stringify({ type: "loom_claude_child", report: { kind: "fault" } }),
    JSON.stringify({ type: "loom_claude_child", report: { kind: "done" } }),
    JSON.stringify({ type: "loom_claude_child" }),
  ])("is none in the line %s", (line) => {
    expect(parseClaudeChildReport(line)).toBeNull();
  });
});
