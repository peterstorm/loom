/**
 * A JUnit report that is not well-formed XML 1.0 is refused as malformed XML,
 * naming the defect and where it stands, by every projection of the read:
 * never as a counts problem (a Surefire report with a raw U+FFFF in its
 * system-out once read as "missing, inconsistent, or unsafe counts").
 */

import { describe, expect, it } from "vitest";
import { classifyBaseline, classifyMutantRun } from "../../src/core/owner-verification/outcome";
import { parseJunitTestcasesUnder } from "../../src/core/report-run-root";
import {
  describeTestRunSummaryRefusal,
  junitReportRead,
  readTestReport,
  readTestReportText,
  readTestRunSummary,
  reportCounts,
  reportTestcases,
  reportedTestcases,
  type XmlWellFormednessDefect,
} from "../../src/core/structured-test-report";
import { RUN_ROOT } from "../fixtures/mocha-report";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A one-testcase Surefire-shaped report whose third line is `testcase`. */
const report = (testcase: string): string => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<testsuite name="s" tests="1" failures="0" errors="0" skipped="0">',
  testcase,
  "</testsuite>",
].join("\n");

const illegal = (codePoint: number, line: number, column: number): XmlWellFormednessDefect =>
  ({ kind: "illegal-character", codePoint, line, column });

const CASES: readonly (readonly [name: string, text: string, defect: XmlWellFormednessDefect, message: string])[] = [
  [
    "U+FFFF inside a system-out CDATA section",
    report('  <testcase classname="c" name="a"><system-out><![CDATA[before￿after]]></system-out></testcase>'),
    illegal(0xffff, 3, 63),
    "U+FFFF at line 3, column 63 is not an XML 1.0 character",
  ],
  [
    "U+FFFF inside an attribute value",
    report('  <testcase classname="c" name="a￿"/>'),
    illegal(0xffff, 3, 34),
    "U+FFFF at line 3, column 34 is not an XML 1.0 character",
  ],
  [
    "a lone high surrogate in character data (saxes alone accepts it)",
    report('  <testcase classname="c" name="a"><system-out>\uD800</system-out></testcase>'),
    illegal(0xd800, 3, 48),
    "U+D800 at line 3, column 48 is not an XML 1.0 character",
  ],
  [
    "a lone low surrogate in character data",
    report('  <testcase classname="c" name="a"><system-out>\uDC00</system-out></testcase>'),
    illegal(0xdc00, 3, 48),
    "U+DC00 at line 3, column 48 is not an XML 1.0 character",
  ],
  [
    "a C0 control other than TAB, LF and CR",
    report('  <testcase classname="c" name="a"><system-out>\u001B[31m</system-out></testcase>'),
    illegal(0x1b, 3, 48),
    "U+001B at line 3, column 48 is not an XML 1.0 character",
  ],
];

describe("a JUnit report that is not well-formed XML is refused as malformed XML, by name and position", () => {
  it.each(CASES)("%s", (_name, text, defect, where) => {
    const message = `structured test report is not well-formed XML: ${where}`;
    const read = readTestReportText(text);
    expect(read).toEqual({ kind: "malformed-xml", defect });
    expect(reportCounts(read)).toEqual({ ok: false, error: { kind: "invalid-structured-test-report", reason: "malformed-xml", message } });
    expect(reportTestcases(read)).toEqual({ ok: false, error: { kind: "invalid-structured-test-report", reason: "malformed-xml", message } });
    expect(reportedTestcases(read)).toBeNull();
    expect(junitReportRead(read)).toEqual({ kind: "refused", refusal: { kind: "malformed-xml", defect } });
    for (const format of ["junit-xml", "vitest-json"] as const) {
      const summary = readTestRunSummary(read, format);
      expect(summary).toEqual({ ok: false, error: { kind: "malformed-xml", defect } });
      expect(summary.ok ? null : describeTestRunSummaryRefusal(summary.error)).toBe(`is not well-formed XML: ${where}`);
    }
  });

  it.each(CASES.filter(([, text]) => !/[\uD800-\uDFFF]/u.test(text)))(
    "%s: the bytes a runner wrote read the same, through the rooted parse and Owner Verification",
    (_name, text, defect, where) => {
      const written = bytes(text);
      expect(readTestReport(written)).toEqual({ kind: "malformed-xml", defect });
      expect(parseJunitTestcasesUnder(written, RUN_ROOT)).toMatchObject({ ok: false, error: { reason: "malformed-xml" } });
      const run = { kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes: written, runRoot: RUN_ROOT } } as const;
      const failure = {
        kind: "infrastructure",
        failure: { kind: "report-unreadable", detail: `the report does not parse: structured test report is not well-formed XML: ${where}` },
      };
      expect(classifyMutantRun(run, "c")).toEqual(failure);
      expect(classifyBaseline(run, "c")).toEqual(failure);
    },
  );

  it("a surrogate encoded in the bytes is not UTF-8 at all, so the byte reader refuses it before any XML", () => {
    expect(readTestReport(Uint8Array.from([...bytes("<testsuite>"), 0xed, 0xa0, 0x80, ...bytes("</testsuite>")])))
      .toEqual({ kind: "unreadable", reason: "invalid-utf8" });
  });

  it("names a grammar error by saxes' wording and position", () => {
    expect(readTestReportText('<testsuite tests="1">\n<testcase></wrong>\n</testsuite>')).toEqual({
      kind: "malformed-xml",
      defect: { kind: "syntax", problem: "unexpected close tag", line: 2, column: 18 },
    });
  });

  it("names the defect that comes first in the document", () => {
    const syntaxFirst = '<testsuite tests="1">\n<testcase classname="c" name="a"></wrong>\n<system-out>￿</system-out></testsuite>';
    expect(readTestReportText(syntaxFirst)).toMatchObject({ kind: "malformed-xml", defect: { kind: "syntax", line: 2 } });
    const characterFirst = '<testsuite tests="1">\n<testcase classname="c" name="￿"></wrong>\n</testsuite>';
    expect(readTestReportText(characterFirst)).toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 2, 31) });
  });

  it("counts an astral character as one column and CR LF as one line break", () => {
    const text = '<testsuite tests="1">\r\n<testcase classname="c" name="\u{1F600}￿"/></testsuite>';
    expect(readTestReportText(text)).toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 2, 32) });
  });

  it("a document with no testsuite tag stays unrecognized, illegal character or not", () => {
    expect(readTestReportText("<coverage>￿</coverage>")).toEqual({ kind: "unrecognized" });
    expect(readTestReportText("plain \u0001 output")).toEqual({ kind: "unrecognized" });
  });
});

describe("a well-formed report holding legal non-ASCII characters still parses", () => {
  it("U+FFFD, astral characters, U+E000, U+D7FF, U+10FFFF, TAB, CR and LF in attributes and CDATA", () => {
    // A TAB in an attribute is legal, and attribute-value normalization reads it as a space.
    const text = report(
      '  <testcase classname="c" name="a � \u{1F600}\tb"><system-out><![CDATA[� \u{1F600}  ퟿ \u{10FFFF}\t\r\n]]></system-out></testcase>',
    );
    for (const read of [readTestReportText(text), readTestReport(bytes(text))]) {
      expect(reportCounts(read)).toEqual({ ok: true, value: { total: 1, failed: 0, source: "junit-xml" } });
      expect(reportTestcases(read)).toEqual({
        ok: true,
        value: [{ kind: "test", file: "c", classname: "c", name: "a � \u{1F600} b", outcome: "passed" }],
      });
    }
  });
});
