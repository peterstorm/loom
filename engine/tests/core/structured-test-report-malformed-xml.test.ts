/**
 * A JUnit report that is not well-formed XML 1.0 is refused as malformed XML,
 * naming the first defect and where it stands, by every projection of the
 * read. Invariant: a malformed document is never reported as a counts problem.
 */

import { describe, expect, it } from "vitest";
import { classifyBaseline, classifyMutantRun } from "../../src/core/owner-verification/outcome";
import { parseJunitTestcasesUnder } from "../../src/core/report-run-root";
import {
  describeTestRunSummaryRefusal,
  junitReportRead,
  MAX_STRUCTURED_REPORT_XML_DEPTH,
  readTestReport,
  readTestReportText,
  readTestRunSummary,
  reportCounts,
  reportTestcases,
  reportedTestcases,
} from "../../src/core/structured-test-report";
import type { XmlWellFormednessDefect } from "../../src/core/xml-well-formedness";
import { RUN_ROOT } from "../fixtures/mocha-report";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A one-testcase Surefire-shaped report whose third line is `testcase`. */
const report = (testcase: string): string => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<testsuite name="s" tests="1" failures="0" errors="0" skipped="0">',
  testcase,
  "</testsuite>",
].join("\n");

/** The same report around a system-out CDATA section whose text starts on line 3, column 57. */
const CDATA_HEAD = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<testsuite name="s" tests="1" failures="0" errors="0" skipped="0">',
  '  <testcase classname="c" name="a"><system-out><![CDATA[',
].join("\n");
const CDATA_TAIL = "]]></system-out></testcase>\n</testsuite>";

/** The code units saxes reads per write in `parseJunitDocument`. */
const PARSER_CHUNK = 4096;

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

  it("names the grammar error when it stands earlier on the same line as the illegal character", () => {
    const text = '<testsuite tests="1">\n<testcase classname="c" name="a"></wrong><system-out>￿</system-out>\n</testsuite>';
    expect(readTestReportText(text)).toEqual({
      kind: "malformed-xml",
      defect: { kind: "syntax", problem: "unexpected close tag", line: 2, column: 41 },
    });
  });

  // saxes and `firstIllegalXmlCharacter` must place a line the same way, or the earlier defect is misjudged.
  it.each([
    ["CR", "\r"],
    ["CR LF", "\r\n"],
  ])("places both defects alike after %s line breaks, whichever comes first on the line", (_name, lineBreak) => {
    const document = (testcase: string): string =>
      ['<testsuite tests="1">', "", testcase, "</testsuite>"].join(lineBreak);
    expect(readTestReportText(document('<testcase classname="c" name="￿" & />')))
      .toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 3, 31) });
    expect(readTestReportText(document('<testcase classname="c" name="a" & ￿/>'))).toEqual({
      kind: "malformed-xml",
      defect: { kind: "syntax", problem: "disallowed character in attribute name", line: 3, column: 34 },
    });
  });

  it("counts an astral character as one column and CR LF as one line break", () => {
    const text = '<testsuite tests="1">\r\n<testcase classname="c" name="\u{1F600}￿"/></testsuite>';
    expect(readTestReportText(text)).toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 2, 32) });
  });

  it("places an illegal character beyond the parser's first 4096-code-unit chunk", () => {
    const text = `${CDATA_HEAD}${"y".repeat(5000)}￿${CDATA_TAIL}`;
    expect(readTestReportText(text)).toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 3, 5057) });
  });

  it("names an illegal character in a document that also declares a DTD", () => {
    const text = '<!DOCTYPE testsuite>\n<testsuite tests="1"><testcase classname="c" name="￿"/></testsuite>';
    expect(readTestReportText(text)).toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 2, 52) });
  });

  describe("a document nested past the depth limit, whose parse stops early", () => {
    const deep = (before: string, after: string): string =>
      `<testsuite tests="1">\n${before}${"<a>".repeat(MAX_STRUCTURED_REPORT_XML_DEPTH + 2)}${after}${"</a>".repeat(MAX_STRUCTURED_REPORT_XML_DEPTH + 2)}</testsuite>`;
    const beyondFirstChunk = " ".repeat(5000);

    it("names an illegal character within the text the parser read", () => {
      expect(readTestReportText(deep('<testcase name="￿"/>\n', "")))
        .toEqual({ kind: "malformed-xml", defect: illegal(0xffff, 2, 17) });
    });

    it("names a grammar error the parser read, not an illegal character further on", () => {
      expect(readTestReportText(deep('<testcase name="a" & />\n', `${beyondFirstChunk}￿`))).toEqual({
        kind: "malformed-xml",
        defect: { kind: "syntax", problem: "disallowed character in attribute name", line: 2, column: 20 },
      });
    });

    it("judges only the text it read: a later illegal character could follow a grammar error it never reached", () => {
      for (const after of [`${beyondFirstChunk}<b & />￿`, `${beyondFirstChunk}￿`]) {
        expect(reportCounts(readTestReportText(deep("", after)))).toMatchObject({ ok: false, error: { reason: "malformed-counts" } });
      }
    });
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

describe("a legal astral character split across the parser's chunks still parses", () => {
  it("U+1F600 whose high surrogate ends the first chunk and whose low surrogate starts the next", () => {
    const text = `${CDATA_HEAD}${"x".repeat(PARSER_CHUNK - 1 - CDATA_HEAD.length)}\u{1F600}${CDATA_TAIL}`;
    expect(text.indexOf("\u{1F600}")).toBe(PARSER_CHUNK - 1);
    expect(reportCounts(readTestReportText(text))).toEqual({ ok: true, value: { total: 1, failed: 0, source: "junit-xml" } });
  });
});
