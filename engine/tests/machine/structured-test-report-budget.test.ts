import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { judgeAffectedRun, NO_RED_ASKED } from "../../src/core/affected-stop-check";
import { readEngineRunReport } from "../../src/core/engine-test-run";
import { parseJunitTestcasesUnder, parseRunRoot } from "../../src/core/report-run-root";
import {
  describeTestRunSummaryRefusal,
  executedTestCount,
  MAX_READ_ONCE_REPORT_BYTES,
  MAX_STORED_REPORT_BYTES,
  readTestReport,
  readTestReportText,
  readTestRunSummary,
  reportCounts,
} from "../../src/core/structured-test-report";
import { classifyTaskBaseline } from "../../src/core/task-mutation-check";
import { findReport } from "../../src/machine/report-discovery";
import { countedReport, reportBytes, summarizedReport } from "./report-summary";

const MIB = 1024 * 1024;

describe("structured report resource budget", () => {
  it("keeps what is stored at 8 MiB and reads a report that is dropped after up to 4 times that", () => {
    expect(MAX_STORED_REPORT_BYTES).toBe(8 * MIB);
    expect(MAX_READ_ONCE_REPORT_BYTES).toBe(4 * MAX_STORED_REPORT_BYTES);
  });

  it("accepts exactly the read-once limit and refuses limit+1 before accessing bytes for decoding", () => {
    const xml = '<testsuite tests="1" failures="0"/>';
    expect(countedReport(xml.padEnd(MAX_READ_ONCE_REPORT_BYTES, " ")).ok).toBe(true);
    let decoded = false;
    const Decoder = globalThis.TextDecoder;
    // Counting adapter delegates to the real decoder; it changes no decoding
    // behavior and proves the budget refusal happens before decoder loading.
    globalThis.TextDecoder = class extends Decoder {
      override decode(...args: Parameters<TextDecoder["decode"]>): string {
        decoded = true;
        return super.decode(...args);
      }
    };
    try {
      expect(reportCounts(readTestReport(new Uint8Array(MAX_READ_ONCE_REPORT_BYTES + 1)))).toMatchObject({
        ok: false, error: { reason: "resource-limit", message: `structured test report exceeds ${MAX_READ_ONCE_REPORT_BYTES} byte limit` },
      });
      expect(decoded).toBe(false);
    } finally { globalThis.TextDecoder = Decoder; }
    const overLimit = readTestRunSummary(readTestReportText(xml.padEnd(MAX_READ_ONCE_REPORT_BYTES + 1, " ")), "junit-xml");
    expect(overLimit).toEqual({ ok: false, error: { kind: "unreadable", reason: "resource-limit" } });
    if (!overLimit.ok) expect(describeTestRunSummaryRefusal(overLimit.error)).toBe(`exceeds the ${MAX_READ_ONCE_REPORT_BYTES} byte limit`);
  });

  it("bounds actual XML structure to depth 128, including diagnostic elements", () => {
    const nested = (depth: number) => '<testsuite tests="1" failures="0">' + '<detail>'.repeat(depth - 1) + '</detail>'.repeat(depth - 1) + '</testsuite>';
    expect(countedReport(nested(128)).ok).toBe(true);
    expect(countedReport(nested(129)).ok).toBe(false);
    expect(summarizedReport(nested(129), "junit-xml")).toBeNull();
    expect(countedReport(nested(20_000)).ok).toBe(false);
  });

  it("never authorizes generated over-depth XML, including recursive suite traversals", () => {
    fc.assert(fc.property(fc.integer({ min: 129, max: 1024 }), (depth) => {
      const xml = '<testsuite tests="1">'.repeat(depth) + '</testsuite>'.repeat(depth);
      expect(countedReport(xml).ok).toBe(false);
      expect(summarizedReport(xml, "junit-xml")).toBeNull();
    }), { numRuns: 30 });
  });
});

/**
 * The report of a whole-suite run, larger than a stored report may be. The
 * long names keep the testcase count, and so the parse, small.
 */
describe("a wide run's report, larger than a stored one may be", () => {
  const FILES = 100;
  const CASES_PER_FILE = 60;
  const TOTAL = FILES * CASES_PER_FILE;
  const longName = "reads a report ".repeat(100);
  const wide = `<testsuites>${Array.from({ length: FILES }, (_, file) => {
    const cases = Array.from({ length: CASES_PER_FILE }, (_case, index) =>
      `<testcase classname="tests/f${file}.test.ts" name="${longName}${index}"/>`).join("");
    return `<testsuite name="tests/f${file}.test.ts" tests="${CASES_PER_FILE}" failures="0">${cases}</testsuite>`;
  }).join("")}</testsuites>`;
  const bytes = reportBytes(wide);
  const root = parseRunRoot("/repo");
  if (!root.ok) throw new Error(root.error);

  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("is over the stored limit and under the read-once one", () => {
    expect(bytes.byteLength).toBeGreaterThan(MAX_STORED_REPORT_BYTES);
    expect(bytes.byteLength).toBeLessThan(MAX_READ_ONCE_REPORT_BYTES);
  });

  it("is judged by the affected run", () => {
    expect(judgeAffectedRun(parseJunitTestcasesUnder(bytes, root.value), emptyAcceptanceExpectation(1), NO_RED_ASKED))
      .toEqual({ kind: "passed", observed: "some-tests" });
  });

  it("is judged by the Task mutation check", () => {
    expect(classifyTaskBaseline({
      kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes, runRoot: root.value },
    }, emptyAcceptanceExpectation(1))).toEqual({ kind: "green" });
  });

  it("is summarized by the engine's test runner", () => {
    const report = readEngineRunReport(["tests/f0.test.ts"], 0, { kind: "text", path: "report.xml", text: wide });
    expect(report.kind).toBe("summarized");
    expect(report.summary === null ? null : executedTestCount(report.summary)).toBe(TOTAL);
  });

  it("is captured as test evidence, in Claude Code and Pi alike", () => {
    const dir = mkdtempSync(join(tmpdir(), "wide-report-"));
    dirs.push(dir);
    const callStartMs = Date.now() - 1_000;
    writeFileSync(join(dir, "wide.json"), JSON.stringify({
      numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
      testResults: [{ name: "/repo/a.test.ts", status: "passed", assertionResults: [{ status: "passed", fullName: "a" }] }],
      padding: "x".repeat(MAX_STORED_REPORT_BYTES),
    }));
    expect(findReport("vitest run --reporter=json --outputFile=wide.json", dir, { output: "", exit: 0 },
      { nowMs: Date.now(), callStartMs })).toMatchObject({ total: 1, failed: 0, source: "vitest-json" });
  });
});
