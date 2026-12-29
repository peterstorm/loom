import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cliChildReportLine, parseCliChildJob, parseCliChildReport, type CliChildReport } from "../../src/core/cli-child-report";
import { value } from "../fixtures/parse-result";

const JOB = { backend: "agy", work: "read", task: "T1", systemPrompt: "s", model: "opus", effort: "high", cwd: "/repo", directory: "/tmp/x" };

describe("the job", () => {
  it("is the same after its way over the process's input", () => {
    expect(value(parseCliChildJob(JSON.parse(JSON.stringify(JOB))))).toEqual(JOB);
  });

  it.each(Object.keys(JOB))("is refused without its %s", (key) => {
    expect(parseCliChildJob({ ...JOB, [key]: undefined })).toMatchObject({ ok: false });
  });

  it("is refused for a program Loom does not know", () => {
    expect(parseCliChildJob({ ...JOB, backend: "pi" })).toMatchObject({ ok: false });
  });

  it("is refused for work Loom does not know, which would else run with some tools", () => {
    expect(parseCliChildJob({ ...JOB, work: "write" })).toMatchObject({ ok: false });
  });

  it("is refused when it is no object", () => {
    expect(parseCliChildJob([JOB])).toMatchObject({ ok: false });
  });
});

describe("the report", () => {
  it("is one line, and the same when it is read back", () => {
    const report: fc.Arbitrary<CliChildReport> = fc.oneof(
      fc.record({ kind: fc.constant("messages" as const), messages: fc.array(fc.dictionary(fc.string(), fc.string()).map((said) => ({ ...said }))) }),
      fc.record({ kind: fc.constant("fault" as const), reason: fc.string({ unit: "binary" }) }),
      fc.record({ kind: fc.constant("unable" as const), scope: fc.constantFrom("backend" as const, "model" as const), reason: fc.string({ unit: "binary" }) }),
    );
    fc.assert(fc.property(report, (given) => {
      const line = cliChildReportLine(given);
      expect(line).not.toContain("\n");
      expect(parseCliChildReport(line)).toEqual(JSON.parse(JSON.stringify(given)));
    }));
  });

  it.each([
    "", "no json", "[]",
    JSON.stringify({ type: "result", report: { kind: "fault", reason: "x" } }),
    JSON.stringify({ type: "loom_cli_child", report: { kind: "messages" } }),
    JSON.stringify({ type: "loom_cli_child", report: { kind: "fault" } }),
    JSON.stringify({ type: "loom_cli_child", report: { kind: "unable", reason: "x" } }),
    JSON.stringify({ type: "loom_cli_child", report: { kind: "unable", scope: "task", reason: "x" } }),
    JSON.stringify({ type: "loom_cli_child", report: { kind: "unable", scope: "model" } }),
    JSON.stringify({ type: "loom_cli_child", report: { kind: "done" } }),
    JSON.stringify({ type: "loom_cli_child" }),
  ])("is none in the line %s", (line) => {
    expect(parseCliChildReport(line)).toBeNull();
  });
});
