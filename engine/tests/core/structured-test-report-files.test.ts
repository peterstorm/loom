/**
 * Per-file results on TestReportSummary (G4 slice 2, AD-2, INV-8 owner).
 *
 * Unit and property tests over the owner module: the reconcile laws of
 * `reconcileFileResults`, the per-file projection of the Vitest JSON and JUnit
 * parsers, `mergeSummaries` merging per-file results, and the wire-compatibility
 * law that an unrecorded summary keeps the exact pre-feature keys and bytes.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  bunRunSummary,
  mergeSummaries,
  parseBunConsoleCollectionErrors,
  parseReportSource,
  REPORT_SOURCES,
  describeTestRunSummaryRefusal,
  MAX_STRUCTURED_REPORT_BYTES,
  junitReportRead,
  parseReportCounts,
  parseReportSummary,
  readTestReport,
  readTestReportText,
  readTestRunSummary,
  reportedTestcases,
  reportedTestFiles,
  reportCounts,
  reconcileFileResults,
  type TestFileResult,
  type TestReportFiles,
  type StructuredReportFormat,
  type TestReportRead,
  type TestReportSummary,
  type TestRunSummaryRefusal,
} from "../../src/core/structured-test-report";
import { judgeTestRun } from "../../src/machine/test-report";
import { countedReport, reportSummary, summarizedReport } from "../machine/report-summary";

/** The TestRun summary of a JUnit XML or a Vitest JSON report text, or null. */
const junitSummary = (xml: string): TestReportSummary | null => summarizedReport(xml, "junit-xml");
const vitestSummary = (json: string): TestReportSummary | null => summarizedReport(json, "vitest-json");
import type { BunVersion } from "../../scripts/bun-version-pin";
import { bunFixture, optionalBunFixture, RECORDED_BUN_RELEASES } from "../fixtures/bun-console-fixtures";
import { VITEST_COLLECTED_NOTHING } from "../fixtures/test-collection";

const result = (file: string, executed: number, failed: number, collectionError = false, skipped = 0): TestFileResult =>
  ({ file, executed, failed, skipped, collectionError });

const recorded = (results: readonly TestFileResult[]): TestReportFiles => ({ kind: "recorded", results });

const sum = (results: readonly TestFileResult[], field: "executed" | "failed"): number =>
  results.reduce((total, entry) => total + entry[field], 0);

const mint = (
  results: readonly TestFileResult[],
  source: TestReportSummary["source"] = "junit-xml",
): TestReportSummary | null => parseReportSummary(sum(results, "executed"), sum(results, "failed"), source, recorded(results));

const bytes = (content: string): Uint8Array => new TextEncoder().encode(content);

// --- Generators ---

/** A behavioral (non-collection-error) per-file result under either format. */
const behavioralResult = (file: string) =>
  fc.integer({ min: 0, max: 20 }).chain((executed) =>
    fc.integer({ min: 0, max: executed }).chain((failed) =>
      fc.integer({ min: 0, max: executed - failed }).map((skipped) => result(file, executed, failed, false, skipped))));

/** Distinct-file per-file results, valid under both formats' rules. */
const resultsArb = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}\/[a-z]{1,6}\.test\.ts$/u), { maxLength: 6 })
  .chain((files) => fc.tuple(...files.map(behavioralResult)) as fc.Arbitrary<TestFileResult[]>);

const sourceArb = fc.constantFrom<TestReportSummary["source"]>("junit-xml", "vitest-json");

describe("reconcileFileResults (INV-8 reconcile laws)", () => {
  it("FR-003: per-file results whose sums equal the summary counts are accepted unchanged", () => {
    fc.assert(fc.property(resultsArb, sourceArb, (results, source) => {
      const reconciled = reconcileFileResults(source, sum(results, "executed"), sum(results, "failed"), recorded(results));
      expect(reconciled).toEqual({ ok: true, value: recorded(results) });
    }));
  });

  it("FR-003: any executed or failed sum that disagrees with the summary counts is refused", () => {
    fc.assert(fc.property(
      resultsArb,
      sourceArb,
      fc.integer({ min: -3, max: 3 }).filter((delta) => delta !== 0),
      fc.boolean(),
      (results, source, delta, perturbTotal) => {
        const total = sum(results, "executed") + (perturbTotal ? delta : 0);
        const failed = sum(results, "failed") + (perturbTotal ? 0 : delta);
        expect(reconcileFileResults(source, total, failed, recorded(results)).ok).toBe(false);
      },
    ));
  });

  it("FR-004: absent per-file results read as unrecorded, under any sane counts", () => {
    fc.assert(fc.property(fc.nat(50), fc.nat(50), sourceArb, (a, b, source) => {
      const total = Math.max(a, b);
      expect(reconcileFileResults(source, total, Math.min(a, b), undefined)).toEqual({ ok: true, value: { kind: "unrecorded" } });
    }));
  });

  it("AS-002: a per-file shape that is not exactly a TestReportFiles is refused with a named reason", () => {
    const shapes: readonly unknown[] = [
      null,
      "recorded",
      { kind: "partial", results: [] },
      { kind: "recorded" },
      { kind: "recorded", results: {} },
      { kind: "recorded", results: [], extra: true },
      { kind: "unrecorded", results: [] },
      { kind: "recorded", results: [{ file: "a.test.ts", executed: 1, failed: 0 }] },
      // The four-field shape that predates `skipped` is refused, never defaulted.
      { kind: "recorded", results: [{ file: "a.test.ts", executed: 1, failed: 0, collectionError: false }] },
      { kind: "recorded", results: [result("a.test.ts", 1, 0, false, 2)] },
      { kind: "recorded", results: [{ ...result("a.test.ts", 1, 0), note: "x" }] },
      { kind: "recorded", results: [result(" ", 1, 0)] },
      { kind: "recorded", results: [result("a.test.ts", 1, 2)] },
      { kind: "recorded", results: [result("a.test.ts", Number.MAX_SAFE_INTEGER + 1, 0)] },
      { kind: "recorded", results: [result("a.test.ts", 1, 0), result("a.test.ts", 0, 0)] },
    ];
    for (const files of shapes) {
      const reconciled = reconcileFileResults("junit-xml", 1, 0, files);
      expect(reconciled.ok, JSON.stringify(files)).toBe(false);
      if (!reconciled.ok) expect(reconciled.error.kind).toBe("unreconciled-file-results");
    }
  });

  it("FR-001: a collection error must look like one under the report format's own rule", () => {
    // JUnit: the synthetic testcase is itself a failing testcase.
    expect(reconcileFileResults("junit-xml", 1, 1, recorded([result("a.test.ts", 1, 1, true)])).ok).toBe(true);
    expect(reconcileFileResults("junit-xml", 1, 0, recorded([result("a.test.ts", 1, 0, true)])).ok).toBe(false);
    // Vitest JSON: a file that never collected contributes no test.
    expect(reconcileFileResults("vitest-json", 0, 0, recorded([result("/r/a.test.ts", 0, 0, true)])).ok).toBe(true);
    expect(reconcileFileResults("vitest-json", 1, 1, recorded([result("/r/a.test.ts", 1, 1, true)])).ok).toBe(false);
  });
});

describe("parseReportSummary with per-file results (sole constructor)", () => {
  it("AS-002: a summary exists only when its per-file results reconcile with its counts", () => {
    fc.assert(fc.property(resultsArb, sourceArb, (results, source) => {
      const summary = mint(results, source);
      expect(summary).not.toBeNull();
      expect(summary?.files).toEqual(recorded(results));
      expect(parseReportSummary(sum(results, "executed") + 1, sum(results, "failed"), source, recorded(results))).toBeNull();
    }));
  });

  it("AS-003: a TestRun summary with absent per-file results carries files unrecorded but keeps the pre-feature JSON bytes", () => {
    const summary = parseReportSummary(5, 2, "junit-xml", undefined);
    expect(summary?.files).toEqual({ kind: "unrecorded" });
    expect(summary !== null && "files" in summary).toBe(true);
    expect(Object.keys(summary ?? {})).toEqual(["total", "failed", "source"]);
    expect(JSON.stringify(summary)).toBe('{"total":5,"failed":2,"source":"junit-xml"}');
  });

  it("FR-004: counts alone have exactly the three pre-feature own keys, for exact-key wire records", () => {
    const counts = parseReportCounts(5, 2, "junit-xml");
    expect(counts).not.toBeNull();
    expect(Reflect.ownKeys(counts ?? {})).toEqual(["total", "failed", "source"]);
    expect("files" in (counts ?? {})).toBe(false);
  });

  it("FR-004: counts alone can never stand as a TestRun fact's report", () => {
    // @ts-expect-error ReportCounts carries no per-file results, so it is not a TestReportSummary.
    const asTestRunReport: TestReportSummary | null = parseReportCounts(5, 2, "junit-xml");
    expect(asTestRunReport).not.toBeNull();
  });

  it("AS-001: a recorded summary serializes its per-file results and is deeply frozen", () => {
    const summary = mint([result("tests/a.test.ts", 2, 1)]);
    expect(JSON.parse(JSON.stringify(summary))).toEqual({
      total: 2, failed: 1, source: "junit-xml",
      files: { kind: "recorded", results: [{ file: "tests/a.test.ts", executed: 2, failed: 1, skipped: 0, collectionError: false }] },
    });
    expect(Object.isFrozen(summary)).toBe(true);
    expect(Object.isFrozen(summary?.files)).toBe(true);
    if (summary?.files?.kind === "recorded") {
      expect(Object.isFrozen(summary.files.results)).toBe(true);
      expect(Object.isFrozen(summary.files.results[0])).toBe(true);
    }
  });

  it("FR-003: the minted per-file results are a re-minted copy, never the caller's objects", () => {
    const input: { file: string; executed: number; failed: number; skipped: number; collectionError: boolean }[] =
      [{ file: "tests/a.test.ts", executed: 1, failed: 0, skipped: 0, collectionError: false }];
    const summary = mint(input);
    input[0]!.failed = 1;
    expect(summary?.files).toEqual(recorded([result("tests/a.test.ts", 1, 0)]));
  });
});

describe("Vitest JSON per-file projection", () => {
  const report = (testResults: unknown, counts = { total: 3, passed: 2, failed: 1 }) => JSON.stringify({
    numTotalTests: counts.total, numPassedTests: counts.passed, numFailedTests: counts.failed,
    numPendingTests: 0, numTodoTests: 0, testResults,
  });
  const assertion = (status: string) => ({ status, title: status, ancestorTitles: [], failureMessages: [] });

  it("AS-001: each testResults entry becomes one file under its reported name, with executed and failed assertions", () => {
    const summary = vitestSummary(report([
      { name: "/repo/tests/a.test.ts", status: "passed", assertionResults: [assertion("passed")] },
      { name: "/repo/tests/b.test.ts", status: "failed", assertionResults: [assertion("passed"), assertion("failed")] },
    ]));
    expect(summary?.files).toEqual(recorded([
      result("/repo/tests/a.test.ts", 1, 0),
      result("/repo/tests/b.test.ts", 2, 1),
    ]));
  });

  it("FR-001: a failed entry with no assertionResults is a collection error, not a failing testcase", () => {
    const summary = vitestSummary(report([
      { name: "/repo/tests/broken.test.ts", status: "failed", assertionResults: [], message: "Cannot find module" },
      { name: "/repo/tests/b.test.ts", status: "failed", assertionResults: [assertion("passed"), assertion("passed"), assertion("failed")] },
    ]));
    expect(summary?.files).toEqual(recorded([
      result("/repo/tests/broken.test.ts", 0, 0, true),
      result("/repo/tests/b.test.ts", 3, 1),
    ]));
  });

  it("FR-006: an assertion that neither passed nor failed is a declared testcase that never ran", () => {
    const summary = vitestSummary(report(
      [{
        name: "/repo/tests/a.test.ts",
        status: "passed",
        assertionResults: [assertion("passed"), assertion("skipped"), assertion("pending"), assertion("todo")],
      }],
      { total: 4, passed: 1, failed: 0 },
    ));
    expect(summary?.files).toEqual(recorded([result("/repo/tests/a.test.ts", 4, 0, false, 3)]));
  });

  it("keeps each assertion as a testcase named by its fullName, and a file that failed to load as a collection error (ADR-0118)", () => {
    const named = (status: string, fullName: string) => ({ ...assertion(status), fullName });
    const read = readTestReportText(report([
      { name: "/repo/tests/broken.test.ts", status: "failed", assertionResults: [], message: "Cannot find module" },
      { name: "/repo/tests/b.test.ts", status: "failed", assertionResults: [named("passed", "b routes"), named("skipped", "b later"), named("failed", "b breaks")] },
    ]));
    expect(reportedTestcases(read)).toEqual([
      expect.objectContaining({ file: "/repo/tests/broken.test.ts", kind: "collection-error" }),
      { file: "/repo/tests/b.test.ts", classname: "", kind: "test", name: "b routes", outcome: "passed" },
      { file: "/repo/tests/b.test.ts", classname: "", kind: "test", name: "b later", outcome: "skipped" },
      expect.objectContaining({ file: "/repo/tests/b.test.ts", kind: "test", name: "b breaks", outcome: "failed" }),
    ]);
  });

  it("names no testcases when an assertion carries no fullName, and none for what is no report", () => {
    expect(reportedTestcases(readTestReportText(report([
      { name: "/repo/tests/a.test.ts", status: "passed", assertionResults: [assertion("passed")] },
    ], { total: 1, passed: 1, failed: 0 })))).toBeNull();
    expect(reportedTestcases(readTestReportText("not a report"))).toBeNull();
  });

  it("FR-004: a report without testResults keeps its summary with per-file results unrecorded", () => {
    expect(vitestSummary(JSON.stringify({ numTotalTests: 4, numFailedTests: 0 }))?.files).toEqual({ kind: "unrecorded" });
  });

  it("AS-002: testResults that are malformed or contradict the counts make the report untrusted", () => {
    const valid = { name: "/repo/tests/a.test.ts", status: "failed", assertionResults: [assertion("passed"), assertion("passed"), assertion("failed")] };
    for (const testResults of [
      "tests",
      [{ ...valid, name: "" }],
      [{ ...valid, name: 7 }],
      [{ ...valid, assertionResults: "none" }],
      [{ ...valid, assertionResults: [null] }],
      [{ ...valid, assertionResults: [{ title: "no status" }] }],
      [valid, valid],
      [{ ...valid, assertionResults: [assertion("passed")] }],
    ]) {
      expect(vitestSummary(report(testResults)), JSON.stringify(testResults)).toBeNull();
    }
  });
});

describe("JUnit per-file projection", () => {
  it("AS-001: testcases group by classname, and a synthetic testcase named after its classname is a collection error", () => {
    const summary = junitSummary(`<testsuites tests="4" failures="2">
      <testsuite name="tests/broken.test.ts" tests="1" failures="1">
        <testcase classname="tests/broken.test.ts" name="tests/broken.test.ts"><failure type="Error"/></testcase>
      </testsuite>
      <testsuite name="tests/red.test.ts" tests="3" failures="1">
        <testcase classname="tests/red.test.ts" name="passes"/>
        <testcase classname="tests/red.test.ts" name="skips"><skipped/></testcase>
        <testcase classname="tests/red.test.ts" name="fails"><failure type="AssertionError"/></testcase>
      </testsuite>
    </testsuites>`);
    expect(summary).toMatchObject({ total: 4, failed: 2, source: "junit-xml" });
    expect(summary?.files).toEqual(recorded([
      result("tests/broken.test.ts", 1, 1, true),
      result("tests/red.test.ts", 3, 1, false, 1),
    ]));
  });

  it("AS-001: one classname reported under several suites is one file", () => {
    const summary = junitSummary(`<testsuites>
      <testsuite tests="1"><testcase classname="com.example.A" name="one"/></testsuite>
      <testsuite tests="1" failures="1"><testcase classname="com.example.A" name="two"><failure/></testcase></testsuite>
    </testsuites>`);
    expect(summary?.files).toEqual(recorded([result("com.example.A", 2, 1)]));
  });

  it("FR-004: summary-only reports and testcases without a classname keep the summary with per-file results unrecorded", () => {
    expect(junitSummary('<testsuite tests="3" failures="1"/>')?.files).toEqual({ kind: "unrecorded" });
    const unattributed = junitSummary('<testsuite tests="2"><testcase classname="a" name="x"/><testcase name="y"/></testsuite>');
    expect(unattributed).toMatchObject({ total: 2, failed: 0 });
    expect(unattributed?.files).toEqual({ kind: "unrecorded" });
  });

  it("loom#242: testcase elements govern an undercounted suite, while a claimed failure no testcase shows stays untrusted", () => {
    expect(junitSummary('<testsuite tests="2" failures="0"><testcase classname="a" name="x"/></testsuite>'))
      .toMatchObject({ total: 1, failed: 0 });
    expect(junitSummary('<testsuite tests="1" failures="1"><testcase classname="a" name="x"/></testsuite>')).toBeNull();
  });

  it("loom#242: a Surefire mixed-engine suite counts its testcase invocations, not its tests attribute", () => {
    const cases = Array.from({ length: 12 }, (_, index) => `<testcase classname="dk.FooTest" name="case-${index}"/>`).join("");
    const xml = `<testsuite name="dk.FooTest" tests="7" failures="0" errors="0" skipped="0">${cases}</testsuite>`;
    const summary = junitSummary(xml);
    expect(summary).toMatchObject({ total: 12, failed: 0, source: "junit-xml" });
    expect(summary?.files).toEqual(recorded([result("dk.FooTest", 12, 0)]));
    expect(judgeTestRun(0, summary)).toEqual({ verdict: "trusted-pass" });
  });

  it("loom#242: an undercounted outer suite takes its nested suites' testcase counts", () => {
    const cases = Array.from({ length: 15 }, (_, index) => `<testcase classname="dk.Outer$Inner" name="nested-${index}"/>`).join("");
    const xml = `<testsuite name="dk.Outer" tests="0" failures="0"><testsuite name="dk.Outer$Inner" tests="15" failures="0">${cases}</testsuite></testsuite>`;
    expect(junitSummary(xml)).toMatchObject({ total: 15, failed: 0 });
    expect(junitSummary(xml)?.files).toEqual(recorded([result("dk.Outer$Inner", 15, 0)]));
  });

  it("loom#242: a JUnit suite's counts always follow its testcases, never its attributes", () => {
    const outcome = fc.constantFrom("passed", "failed", "skipped");
    fc.assert(fc.property(fc.array(outcome, { minLength: 1, maxLength: 24 }), fc.nat(24), (outcomes, claimedTests) => {
      const cases = outcomes.map((value, index) => {
        const body = value === "failed" ? "<failure/>" : value === "skipped" ? "<skipped/>" : "";
        return `<testcase classname="dk.FooTest" name="case-${index}">${body}</testcase>`;
      }).join("");
      const xml = `<testsuite tests="${claimedTests}" failures="0">${cases}</testsuite>`;
      const summary = junitSummary(xml);
      const failed = outcomes.filter((value) => value === "failed").length;
      const skipped = outcomes.filter((value) => value === "skipped").length;
      expect(summary).toMatchObject({ total: outcomes.length, failed });
      expect(summary?.files).toEqual(recorded([result("dk.FooTest", outcomes.length, failed, false, skipped)]));
      expect(countedReport(xml)).toEqual({ ok: true, value: { total: outcomes.length - skipped, failed, source: "junit-xml" } });
    }));
  });

  it("loom#242: a testcase-bearing suite's skipped and disabled attributes are metadata in value only and must still be numeric", () => {
    const metadata = '<testsuite tests="9" skipped="2" disabled="1"><testcase classname="a" name="x"/><testcase classname="a" name="y"/><testcase classname="a" name="z"/></testsuite>';
    expect(junitSummary(metadata)).toMatchObject({ total: 3, failed: 0 });
    expect(countedReport(metadata)).toEqual({ ok: true, value: { total: 3, failed: 0, source: "junit-xml" } });
    expect(junitSummary('<testsuite tests="1" skipped="invalid"><testcase classname="a" name="x"/></testsuite>')).toBeNull();
  });

  it("loom#242: a nested suite that overclaims failures is refused even under a green root", () => {
    expect(junitSummary('<testsuites><testsuite name="a" tests="1" failures="0"><testcase classname="a" name="x"/></testsuite><testsuite name="b" tests="1" failures="2"><testcase classname="b" name="y"/></testsuite></testsuites>')).toBeNull();
  });

  it.each([
    ["a missing tests attribute", '<testsuite><testcase classname="a" name="x"/></testsuite>'],
    ["a non-numeric tests attribute", '<testsuite tests="one"><testcase classname="a" name="x"/></testsuite>'],
    ["a non-numeric failures attribute", '<testsuite tests="1" failures="abc"><testcase classname="a" name="x"/></testsuite>'],
    ["a non-numeric errors attribute", '<testsuite tests="1" errors="abc"><testcase classname="a" name="x"/></testsuite>'],
    ["a non-numeric disabled attribute", '<testsuite tests="1" disabled="abc"><testcase classname="a" name="x"/></testsuite>'],
  ])("loom#242: a testcase-bearing suite is refused with %s — the attributes must still parse", (_name, xml) => {
    expect(junitSummary(xml)).toBeNull();
  });

  it("loom#242: failures and errors each within the observed count still refuse when their sum exceeds it", () => {
    expect(junitSummary('<testsuite tests="2" failures="1" errors="1"><testcase classname="a" name="x"><failure/></testcase></testsuite>')).toBeNull();
  });

  it("AS-002: Maven failsafe's failsafe-summary.xml is not a JUnit report at all, so it is told apart from a refused one", () => {
    // The real failsafe default: written beside TEST-*.xml in target/failsafe-reports.
    const failsafeSummary = `<?xml version="1.0" encoding="UTF-8"?>
<failsafe-summary xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://maven.apache.org/surefire/maven-surefire-plugin/xsd/failsafe-summary.xsd" result="255" timeout="false">
    <completed>3</completed>
    <errors>0</errors>
    <failures>1</failures>
    <skipped>0</skipped>
    <failureMessage xsi:nil="true" />
</failsafe-summary>`;
    expect(junitReportRead(readTestReportText(failsafeSummary))).toEqual({ kind: "not-junit" });
    expect(junitReportRead(readTestReportText("<coverage><package name=\"a\"/></coverage>"))).toEqual({ kind: "not-junit" });
    expect(junitSummary(failsafeSummary)).toBeNull();
  });

  it("AS-002: a malformed or unreconciled JUnit report is refused, never mistaken for a non-report document", () => {
    const malformed = { kind: "malformed-counts" } as const;
    const unrecognized = { kind: "unrecognized" } as const;
    for (const [refused, refusal] of [
      ['<testsuite tests="1" failures="2"/>', malformed], // impossible counts
      ['<testsuite tests="2" failures="1"><testcase classname="a" name="x"/></testsuite>', malformed], // claimed failure, no failing testcase
      ["<testsuite>", { kind: "malformed-xml", defect: { kind: "syntax", problem: "unclosed tag: testsuite", line: 1, column: 11 } }], // unterminated
      ["<testcase classname=\"a\" name=\"x\"/>", unrecognized], // a bare testcase root is JUnit-shaped, not foreign
      ["<wrapper><testsuite tests=\"1\"/></wrapper>", malformed], // JUnit content under a foreign root
      ['<x:testsuite xmlns:x="urn:x" tests="1"/>', unrecognized], // a namespaced JUnit root
      ["not xml at all", unrecognized], // undeterminable: fail closed
      ["", unrecognized],
    ] as const) {
      expect(junitReportRead(readTestReportText(refused)), refused).toEqual({ kind: "refused", refusal });
    }
  });

  it("AS-001: a valid JUnit report parses to the same summary testRunSummary projects", () => {
    const xml = '<testsuite tests="2" failures="1"><testcase classname="a" name="x"/><testcase classname="a" name="y"><failure/></testcase></testsuite>';
    const read = junitReportRead(readTestReportText(xml));
    expect(read.kind).toBe("parsed");
    expect(read.kind === "parsed" ? read.summary : null).toEqual(junitSummary(xml));
    expect(read.kind === "parsed" ? read.summary.files : null).toEqual(recorded([result("a", 2, 1)]));
  });

  it("AS-004: per-file identity is the testcase's own file attribute when written, else its classname — never a suite's", () => {
    const withFile = junitSummary('<testsuite name="ignored-suite-name" file="ignored/file.ts" tests="1"><testcase classname="./weird path/x.test.ts" name="t" file="other.ts"/></testsuite>');
    expect(withFile?.files).toEqual(recorded([result("other.ts", 1, 0)]));
    const classnameOnly = junitSummary('<testsuite name="ignored-suite-name" file="ignored/file.ts" tests="1"><testcase classname="./weird path/x.test.ts" name="t"/></testsuite>');
    expect(classnameOnly?.files).toEqual(recorded([result("./weird path/x.test.ts", 1, 0)]));
  });

  it.each(RECORDED_BUN_RELEASES)("AS-004: a real Bun %s report groups by the file attribute: describe titles and top-level tests' empty classname are not files", (release) => {
    // Bun writes the describe chain (or "" at top level) as classname and the
    // test file as the testcase's file attribute.
    const summary = junitSummary(bunFixture(release, "mixed.junit.xml"));
    expect(summary).toMatchObject({ total: 4, failed: 1, source: "junit-xml" });
    expect(summary?.files).toEqual(recorded([result("src/b.test.ts", 1, 0), result("src/c.test.ts", 3, 1)]));
  });
});

describe("Bun console collection errors", () => {
  it.each(RECORDED_BUN_RELEASES)("names exactly the files whose section reports an unhandled error between tests (Bun %s)", (release) => {
    // c.test.ts fails behaviorally (with a code frame), b.test.ts passes (a
    // section only in the plain console), a.test.ts never loads.
    const plain = optionalBunFixture(release, "mixed.plain.console.txt");
    const consoles = [bunFixture(release, "mixed.console.txt"), bunFixture(release, "load-failure-only.console.txt"), ...(plain === null ? [] : [plain])];
    for (const output of consoles) expect(parseBunConsoleCollectionErrors(output)).toEqual(["src/a.test.ts"]);
  });

  it("reads through ANSI colour and CRLF, and lists a file once", () => {
    const output = [
      "\u001b[1msrc/x.test.ts:\u001b[0m",
      "# Unhandled error between tests",
      "error: boom",
      "# Unhandled error between tests",
      "error: again",
      "",
    ].join("\r\n");
    expect(parseBunConsoleCollectionErrors(output)).toEqual(["src/x.test.ts"]);
  });

  it("never reads a code-frame line, an error before any file section, a shard notice, or prose as a file", () => {
    const output = [
      "--shard=1/3: running 2/6 test files",
      "# Unhandled error between tests",
      "4 |   it('x.test.ts:', () => {});",
      "note: see src/y.test.ts:",
      "src/z.ts:",
      "# Unhandled error between tests",
    ].join("\n");
    expect(parseBunConsoleCollectionErrors(output)).toEqual([]);
  });

  it("property: is total and lists each file at most once", () => {
    fc.assert(fc.property(fc.string({ maxLength: 400 }), (output) => {
      const files = parseBunConsoleCollectionErrors(output);
      expect(new Set(files).size).toBe(files.length);
    }));
  });
});

describe("bunRunSummary — Bun's JUnit report with its console collection errors", () => {
  const junit = (release: BunVersion): TestReportSummary => junitSummary(bunFixture(release, "mixed.junit.xml"))!;

  it.each(RECORDED_BUN_RELEASES)("adds a file that never loaded as Bun %s counts it: one failing testcase that is a collection error", (release) => {
    // Bun's own summary for this run: "Ran 5 tests across 3 files", "2 fail".
    const summary = bunRunSummary(junit(release), ["src/a.test.ts"]);
    expect(summary).toMatchObject({ total: 5, failed: 2, source: "junit-xml" });
    expect(summary?.files).toEqual(recorded([
      result("src/b.test.ts", 1, 0),
      result("src/c.test.ts", 3, 1),
      result("src/a.test.ts", 1, 1, true),
    ]));
  });

  it.each(RECORDED_BUN_RELEASES)("gives a file Bun %s reported that also errored between tests one more failing testcase, never a collection error", (release) => {
    // It loaded, so its genuine failures stay behavioral: an error between
    // tests must not hide an assertion failure behind a collection error.
    const summary = bunRunSummary(junit(release), ["src/b.test.ts", "src/c.test.ts"]);
    expect(summary).toMatchObject({ total: 6, failed: 3 });
    expect(summary?.files).toEqual(recorded([result("src/b.test.ts", 2, 1), result("src/c.test.ts", 4, 2)]));
  });

  it("names one closed source vocabulary and parses nothing outside it", () => {
    expect(REPORT_SOURCES).toEqual(["vitest-json", "junit-xml", "bun-console", "runner-crash"]);
    for (const source of REPORT_SOURCES) expect(parseReportSource(source)).toBe(source);
    for (const raw of ["bun", "JUNIT-XML", "", null, undefined, 1, {}]) expect(parseReportSource(raw)).toBeNull();
  });

  it.each(RECORDED_BUN_RELEASES)("keeps Bun %s's JUnit summary unchanged when the console reports no collection error", (release) => {
    expect(bunRunSummary(junit(release), [])).toEqual(junit(release));
  });

  it("mints a bun-console summary when every file failed to load and Bun wrote no JUnit report", () => {
    const summary = bunRunSummary(null, ["src/a.test.ts"]);
    expect(summary).toMatchObject({ total: 1, failed: 1, source: "bun-console" });
    expect(summary?.files).toEqual(recorded([result("src/a.test.ts", 1, 1, true)]));
    expect(judgeTestRun(1, summary)).toEqual({ verdict: "trusted-fail" });
    expect(bunRunSummary(null, [])).toBeNull();
  });

  it("cannot attribute collection errors to a JUnit summary whose testcases were unrecorded, so it stays as it was", () => {
    const unrecorded = junitSummary('<testsuite tests="3" failures="1"/>')!;
    expect(bunRunSummary(unrecorded, ["src/a.test.ts"])).toEqual(unrecorded);
  });

  it("a bun-console summary carries only collection errors, one failing testcase each", () => {
    expect(reconcileFileResults("bun-console", 1, 1, recorded([result("src/a.test.ts", 1, 1, true)])).ok).toBe(true);
    expect(reconcileFileResults("bun-console", 1, 0, recorded([result("src/a.test.ts", 1, 0, false)])).ok).toBe(false);
    expect(reconcileFileResults("bun-console", 2, 2, recorded([result("src/a.test.ts", 2, 2, true)])).ok).toBe(false);
  });
});

describe("strict structured-report parser keeps the remediation wire shape", () => {
  it("FR-004: executed-count summaries are counts alone and keep exactly total, failed and source", () => {
    const parsed = reportCounts(readTestReport(bytes('<testsuite tests="2" failures="1"><testcase classname="a" name="x"/><testcase classname="a" name="y"><failure/></testcase></testsuite>')));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect("files" in parsed.value).toBe(false);
    expect(Reflect.ownKeys(parsed.value)).toEqual(["total", "failed", "source"]);
  });
});

describe("mergeSummaries merges per-file results", () => {
  it("AS-001: merging recorded summaries lists every file once, summing a file reported in several reports", () => {
    const merged = mergeSummaries([
      mint([result("com.example.A", 2, 1)])!,
      mint([result("com.example.B", 1, 0), result("com.example.A", 1, 0)])!,
    ]);
    expect(merged).toMatchObject({ total: 4, failed: 1, source: "junit-xml" });
    expect(merged?.files).toEqual(recorded([result("com.example.A", 3, 1), result("com.example.B", 1, 0)]));
  });

  it("FR-004: one unrecorded part makes the merged per-file results unrecorded, never a partial list", () => {
    const merged = mergeSummaries([mint([result("com.example.A", 2, 1)])!, reportSummary(3, 0, "junit-xml")]);
    expect(merged).toMatchObject({ total: 5, failed: 1 });
    expect(merged?.files).toEqual({ kind: "unrecorded" });
  });

  it("FR-003: merge is associative over per-file results and counts", () => {
    const summaryArb = fc.tuple(resultsArb, fc.boolean()).map(([results, legacy]) =>
      legacy ? reportSummary(sum(results, "executed"), sum(results, "failed"), "junit-xml") : mint(results)!);
    fc.assert(fc.property(summaryArb, summaryArb, summaryArb, (a, b, c) => {
      const flat = mergeSummaries([a, b, c]);
      const left = mergeSummaries([mergeSummaries([a, b])!, c]);
      const right = mergeSummaries([a, mergeSummaries([b, c])!]);
      expect(left).toEqual(flat);
      expect(left?.files).toEqual(flat?.files);
      expect(right).toEqual(flat);
      expect(right?.files).toEqual(flat?.files);
    }));
  });
});

describe("judgeTestRun over per-file results", () => {
  /** Vitest JSON counts no testcase for a file that failed to import, so a run
   *  whose only failure is a collection error reports numFailedTests: 0. */
  const collectionOnly = vitestSummary(JSON.stringify({
    numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    testResults: [
      { name: "/repo/tests/broken.test.ts", status: "failed", message: "Cannot find module", assertionResults: [] },
      { name: "/repo/tests/green.test.ts", status: "passed", assertionResults: [{ status: "passed" }, { status: "passed" }] },
    ],
  }));

  it("FR-001: a run whose only failure is a recorded collection error is a trusted fail, never a trusted pass", () => {
    expect(collectionOnly).toMatchObject({ total: 2, failed: 0, source: "vitest-json" });
    expect(judgeTestRun(0, collectionOnly)).toEqual({ verdict: "trusted-fail" });
    expect(judgeTestRun(null, collectionOnly)).toEqual({ verdict: "trusted-fail" });
  });

  it("FR-004: unrecorded summaries are judged on their counts alone", () => {
    expect(judgeTestRun(0, vitestSummary(JSON.stringify({ numTotalTests: 2, numFailedTests: 0 })))).toEqual({ verdict: "trusted-pass" });
    expect(judgeTestRun(0, reportSummary(2, 0, "junit-xml"))).toEqual({ verdict: "trusted-pass" });
    expect(judgeTestRun(0, mint([result("tests/green.test.ts", 2, 0)]))).toEqual({ verdict: "trusted-pass" });
  });
});

describe("readTestRunSummary — why a report cannot stand as a TestRun summary", () => {
  const vitestCounts = { numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 };
  const junitXml = '<testsuite tests="1" failures="0"><testcase classname="a" name="x"/></testsuite>';

  it.each<[name: string, read: () => TestReportRead, format: StructuredReportFormat, refusal: TestRunSummaryRefusal]>([
    ["over the byte budget", () => readTestReport(new Uint8Array(MAX_STRUCTURED_REPORT_BYTES + 1)), "junit-xml",
      { kind: "unreadable", reason: "resource-limit" }],
    ["not UTF-8", () => readTestReport(Uint8Array.from([0xc3, 0x28])), "vitest-json", { kind: "unreadable", reason: "invalid-utf8" }],
    ["neither format", () => readTestReportText("plain output"), "vitest-json", { kind: "unrecognized" }],
    ["foreign XML", () => readTestReportText('<failsafe-summary result="0"/>'), "junit-xml", { kind: "unrecognized" }],
    ["a JUnit report asked for as Vitest JSON", () => readTestReportText(junitXml), "vitest-json",
      { kind: "other-format", expected: "vitest-json", found: "junit-xml" }],
    ["a Vitest report asked for as JUnit XML", () => readTestReportText(JSON.stringify(vitestCounts)), "junit-xml",
      { kind: "other-format", expected: "junit-xml", found: "vitest-json" }],
    ["impossible counts", () => readTestReportText('<testsuite tests="1" failures="2"/>'), "junit-xml", { kind: "malformed-counts" }],
    ["per-file results that skip what the counts say ran (ADR-0100)", () => readTestReportText(JSON.stringify({
      ...vitestCounts,
      testResults: [{ name: "/repo/a.test.ts", status: "passed", assertionResults: [{ status: "skipped" }, { status: "skipped" }] }],
    })), "vitest-json", { kind: "executed-count-disagreement", declared: 0, executed: 2 }],
  ])("refuses %s, by name", (_name, read, format, refusal) => {
    expect(readTestRunSummary(read(), format)).toEqual({ ok: false, error: refusal });
  });

  it("summarizes an ambiguous Vitest report as the Vitest JSON it parsed as, while the executed-count rule refuses it", () => {
    const ambiguous = readTestReportText(JSON.stringify({ ...vitestCounts, attachment: '<testsuite tests="1" failures="0"/>' }));
    expect(reportCounts(ambiguous)).toMatchObject({ ok: false, error: { reason: "ambiguous-format" } });
    expect(readTestRunSummary(ambiguous, "vitest-json")).toEqual({ ok: true, value: { total: 2, failed: 0, source: "vitest-json" } });
    expect(readTestRunSummary(ambiguous, "junit-xml")).toEqual({
      ok: false, error: { kind: "other-format", expected: "junit-xml", found: "vitest-json" },
    });
  });

  it("describes every refusal distinctly, naming the counts that disagree", () => {
    const refusals: readonly TestRunSummaryRefusal[] = [
      { kind: "unreadable", reason: "resource-limit" },
      { kind: "unreadable", reason: "invalid-utf8" },
      { kind: "unrecognized" },
      { kind: "other-format", expected: "junit-xml", found: "vitest-json" },
      { kind: "malformed-xml", defect: { kind: "illegal-character", codePoint: 0xffff, line: 3, column: 8 } },
      { kind: "malformed-counts" },
      { kind: "executed-count-disagreement", declared: 0, executed: 2 },
    ];
    const described = refusals.map(describeTestRunSummaryRefusal);
    expect(new Set(described).size).toBe(refusals.length);
    expect(describeTestRunSummaryRefusal({ kind: "other-format", expected: "junit-xml", found: "vitest-json" }))
      .toBe("is vitest-json, not the junit-xml report it must be");
    expect(describeTestRunSummaryRefusal({ kind: "executed-count-disagreement", declared: 0, executed: 2 }))
      .toBe("lists 0 executed test(s) in its per-file results, but its counts say 2 ran");
    expect(describeTestRunSummaryRefusal({ kind: "malformed-xml", defect: { kind: "illegal-character", codePoint: 0xffff, line: 3, column: 8 } }))
      .toBe("is not well-formed XML: U+FFFF at line 3, column 8 is not an XML 1.0 character");
  });
});

describe("reportedTestFiles", () => {
  const files = (text: string) => reportedTestFiles(readTestReportText(text));

  it("names each file once, in report order, whatever its testcases did", () => {
    expect(files('<testsuites><testsuite name="s" tests="3"><testcase classname="b.test.ts" name="x"/>' +
      '<testcase classname="a.test.ts" name="a.test.ts"><failure/></testcase><testcase classname="b.test.ts" name="y"/></testsuite></testsuites>'))
      .toEqual(["b.test.ts", "a.test.ts"]);
    expect(files(JSON.stringify({ numTotalTests: 0, numFailedTests: 0, testResults: [{ name: "/r/a.test.ts", status: "failed", assertionResults: [] }] })))
      .toEqual(["/r/a.test.ts"]);
  });

  it.each([
    ["Vitest's JUnit report of no collected file", VITEST_COLLECTED_NOTHING],
    ["an empty JUnit suite", '<testsuite name="s" tests="0"/>'],
    ["Vitest's JSON report of no collected file", JSON.stringify({ numTotalTests: 0, numFailedTests: 0, testResults: [] })],
  ])("names nothing for %s", (_, text) => {
    expect(files(text)).toEqual([]);
  });

  it.each([
    ["no report", "nothing here"],
    ["a claimed test it does not list", '<testsuites tests="1"/>'],
    ["a claimed failure it does not list", '<testsuites tests="0" failures="1"/>'],
    ["a claimed error it does not list", '<testsuites tests="0" errors="1"/>'],
    ["a claimed skip it does not list", '<testsuites tests="0" skipped="1"/>'],
    ["a claimed disabled test it does not list", '<testsuites tests="0" disabled="1"/>'],
    ["an unreadable count", '<testsuites tests="none"/>'],
    ["a suite it says nothing about", '<testsuites tests="0"><testsuite name="a.test.ts" tests="0"/></testsuites>'],
    ["an entry that names no file", '<testsuites><testsuite tests="1"><testcase name="x"/></testsuite></testsuites>'],
    ["a JSON count without its files", JSON.stringify({ numTotalTests: 0, numFailedTests: 0 })],
    ["malformed JSON results", JSON.stringify({ numTotalTests: 0, numFailedTests: 0, testResults: {} })],
    ["a document with a DTD", '<!DOCTYPE x><testsuites tests="0"/>'],
  ])("cannot tell the files of %s", (_, text) => {
    expect(files(text)).toBeNull();
  });
});
