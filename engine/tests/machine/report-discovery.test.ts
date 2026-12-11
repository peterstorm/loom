import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CALL_START_SLACK_MS,
  bunJunitOutputFileFromCommand,
  findReport,
  literalShellWords,
  outputFileFromCommand,
} from "../../src/machine/report-discovery";

/** A finished run with no output and no attributed exit: no console fact can vouch. */
const NO_RUN = { output: "", exit: null } as const;

describe("literalShellWords — refusal and quote/escape branches (round-29)", () => {
  it("parses plain words with quoted parts collapsed and escapes resolved", () => {
    expect(literalShellWords('bun test --reporter=junit --out="my report.xml"')).toEqual([
      { value: "bun", optionEligible: false },
      { value: "test", optionEligible: false },
      { value: "--reporter=junit", optionEligible: true },
      { value: "--out=my report.xml", optionEligible: true },
    ]);
    expect(literalShellWords("bun test --out=it\\'s.xml")).toEqual([
      { value: "bun", optionEligible: false },
      { value: "test", optionEligible: false },
      { value: "--out=it's.xml", optionEligible: true },
    ]);
    expect(literalShellWords("bun test --out=a\\\nb.xml")).toEqual([
      { value: "bun", optionEligible: false },
      { value: "test", optionEligible: false },
      { value: "--out=ab.xml", optionEligible: true },
    ]);
    expect(literalShellWords('bun test --reporter "junit" --out "a\\"b".xml')).toEqual([
      { value: "bun", optionEligible: false },
      { value: "test", optionEligible: false },
      { value: "--reporter", optionEligible: true },
      { value: "junit", optionEligible: false },
      { value: "--out", optionEligible: true },
      { value: "a\"b.xml", optionEligible: false },
    ]);
  });

  it("refuses dynamic expansions and substitutions outright", () => {
    for (const command of [
      "bun test --out=$FILE.xml",
      "bun test --out=${FILE}.xml",
      "bun test --out=$(printf x).xml",
      "bun test --out=`printf x`.xml",
      'bun test --reporter "--out=$FILE.xml"',
      'bun test --reporter "--out=`printf x`.xml"',
      'bun test --reporter "$(printf x)"',
    ]) {
      expect(literalShellWords(command), command).toBeNull();
    }
  });

  it("refuses unterminated quotes and a trailing backslash", () => {
    for (const command of [
      "bun test --out='unterminated",
      'bun test --out="unterminated',
      "bun test --out=trailing\\",
      'bun test --out="trailing backslash\\',
      'bun test --out="under \\',
    ]) {
      expect(literalShellWords(command), command).toBeNull();
    }
  });

  it("keeps a $ inside single quotes literal (no expansion there)", () => {
    expect(literalShellWords("bun test --out='$FILE.xml'")).toEqual([
      { value: "bun", optionEligible: false },
      { value: "test", optionEligible: false },
      { value: "--out=$FILE.xml", optionEligible: true },
    ]);
  });
});

describe("outputFileFromCommand", () => {
  it("extracts --outputFile=path", () => {
    expect(outputFileFromCommand("npx vitest run --reporter=json --outputFile=out.json")).toBe("out.json");
  });

  it("extracts --outputFile path and quoted forms", () => {
    expect(outputFileFromCommand("npx vitest --outputFile out.json")).toBe("out.json");
    expect(outputFileFromCommand('npx vitest --outputFile="my out.json"')).toBe("my out.json");
    expect(outputFileFromCommand("npx vitest --outputFile='o.json'")).toBe("o.json");
  });

  it("returns null when absent", () => {
    expect(outputFileFromCommand("npm test")).toBeNull();
  });
});

describe("bunJunitOutputFileFromCommand", () => {
  it.each([
    ["equals options", "bun test --reporter=junit --reporter-outfile=report.xml", "report.xml"],
    ["space options", "bun test --reporter junit --reporter-outfile report.xml", "report.xml"],
    ["double-quoted equals path", 'bun test --reporter=junit --reporter-outfile="reports/my report.xml"', "reports/my report.xml"],
    ["single-quoted equals path", "bun test --reporter=junit --reporter-outfile='reports/my report.xml'", "reports/my report.xml"],
    ["separate double-quoted path", 'bun test --reporter "junit" --reporter-outfile "reports/my report.xml"', "reports/my report.xml"],
    ["focused test before options", "bun test engine/tests/example.test.ts --reporter=junit --reporter-outfile=report.xml", "report.xml"],
  ])("extracts Bun JUnit outfile for %s", (_label, command, expected) => {
    expect(bunJunitOutputFileFromCommand(command)).toBe(expected);
  });

  it.each([
    ["non-Bun runner", "npm test --reporter=junit --reporter-outfile=report.xml"],
    ["bun run rather than bun test", "bun run test --reporter=junit --reporter-outfile=report.xml"],
    ["missing reporter", "bun test --reporter-outfile=report.xml"],
    ["non-JUnit reporter", "bun test --reporter=json --reporter-outfile=report.xml"],
    ["missing outfile", "bun test --reporter=junit"],
    ["empty outfile", "bun test --reporter=junit --reporter-outfile="],
    ["duplicate outfiles", "bun test --reporter=junit --reporter-outfile=a.xml --reporter-outfile=b.xml"],
    ["option-looking test pattern", "bun test --test-name-pattern='--reporter=junit' --reporter-outfile=report.xml"],
    ["options after argument terminator", "bun test -- --reporter=junit --reporter-outfile=report.xml"],
    ["dynamic path", "bun test --reporter=junit --reporter-outfile=$REPORT"],
  ])("fails closed for %s", (_label, command) => {
    expect(bunJunitOutputFileFromCommand(command)).toBeNull();
  });
});

describe("findReport — Bun JUnit artifacts", () => {
  let cwd: string;
  let callStart: number;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "loom-bun-report-"));
    callStart = Date.now() - 1000;
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("parses an explicit fresh Bun JUnit artifact via testRunSummary", () => {
    writeFileSync(join(cwd, "report.xml"), '<testsuites><testsuite tests="7" failures="1" errors="1"/></testsuites>');

    expect(findReport(
      "bun test --reporter=junit --reporter-outfile=report.xml",
      cwd,
      NO_RUN,
      { nowMs: Date.now(), callStartMs: callStart },
    )).toEqual({ total: 7, failed: 2, source: "junit-xml" });
  });

  it("resolves a quoted relative outfile against the command cwd", () => {
    const dir = join(cwd, "test reports");
    mkdirSync(dir);
    writeFileSync(join(dir, "bun.xml"), '<testsuite tests="3" failures="0" errors="0"/>');

    expect(findReport(
      'bun test --reporter junit --reporter-outfile "test reports/bun.xml"',
      cwd,
      NO_RUN,
      { nowMs: Date.now(), callStartMs: callStart },
    )).toEqual({ total: 3, failed: 0, source: "junit-xml" });
  });

  it("supports an absolute Bun reporter path", () => {
    const path = join(cwd, "absolute.xml");
    writeFileSync(path, '<testsuite tests="2" failures="0" errors="0"/>');

    expect(findReport(
      `bun test --reporter=junit --reporter-outfile='${path}'`,
      join(cwd, "unused-command-cwd"),
      NO_RUN,
      { nowMs: Date.now(), callStartMs: callStart },
    )).toEqual({ total: 2, failed: 0, source: "junit-xml" });
  });

  it("requires both the Bun runner and explicit JUnit reporter before reading the artifact", () => {
    writeFileSync(join(cwd, "report.xml"), '<testsuite tests="5" failures="0" errors="0"/>');
    const times = { nowMs: Date.now(), callStartMs: callStart };

    expect(findReport("bun test --reporter-outfile=report.xml", cwd, NO_RUN, times)).toBeNull();
    expect(findReport("bun test --reporter=json --reporter-outfile=report.xml", cwd, NO_RUN, times)).toBeNull();
    expect(findReport("npm test --reporter=junit --reporter-outfile=report.xml", cwd, NO_RUN, times)).toBeNull();
  });

  it("applies the agent-authored-artifact veto to the resolved absolute path", () => {
    const path = join(cwd, "report.xml");
    writeFileSync(path, '<testsuite tests="5" failures="0" errors="0"/>');
    const seen: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=report.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: callStart },
        (candidate) => {
          seen.push(candidate);
          return true;
        },
      )).toBeNull();
      expect(seen).toEqual([path]);
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join(""))
        .toContain("rejecting --reporter-outfile");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("fails closed with a diagnostic when the call-start stamp is missing", () => {
    writeFileSync(join(cwd, "report.xml"), '<testsuite tests="5" failures="0" errors="0"/>');
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=report.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: null },
      )).toBeNull();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join(""))
        .toContain("no call-start stamp");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("rejects and diagnoses an artifact that predates this call", () => {
    const path = join(cwd, "report.xml");
    writeFileSync(path, '<testsuite tests="5" failures="0" errors="0"/>');
    const stale = (Date.now() - 5 * 60 * 1000) / 1000;
    utimesSync(path, stale, stale);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=report.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: Date.now() - 1000 },
      )).toBeNull();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join(""))
        .toContain("stale report");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("fails closed and diagnoses an unreadable Bun artifact", () => {
    mkdirSync(join(cwd, "report.xml"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=report.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: callStart },
      )).toBeNull();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join(""))
        .toContain("cannot read Bun JUnit report");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("fails closed and diagnoses malformed JUnit XML", () => {
    writeFileSync(join(cwd, "report.xml"), '<testsuite tests="4" failures="5" errors="0"/>');
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=report.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: callStart },
      )).toBeNull();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join(""))
        .toContain("malformed Bun JUnit report");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("names the XML defect of a report that is not well-formed, never its counts", () => {
    const path = join(cwd, "report.xml");
    writeFileSync(path, '<testsuite tests="1" failures="0">\n<testcase classname="c" name="a"><system-out>￿</system-out></testcase>\n</testsuite>');
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=report.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: callStart },
      )).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("is not well-formed XML: U+FFFF at line 2, column 46 is not an XML 1.0 character");
      expect(text).not.toContain("counts");
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

describe("findReport", () => {
  let cwd: string;
  /** Call-start stamp predating the artifacts each test writes — the honest
   *  shape: the runner wrote its report AFTER the call began. */
  let callStart: number;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "loom-report-"));
    callStart = Date.now() - 1000;
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("reads an explicit --outputFile vitest report", () => {
    writeFileSync(join(cwd, "out.json"), JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    const report = findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
    expect(report).toEqual({ total: 3, failed: 0, source: "vitest-json" });
  });

  describe("a refused --outputFile report is named with why it cannot vouch", () => {
    const refusedOutputFile = (content: string): Readonly<{ report: unknown; text: string; path: string }> => {
      const path = join(cwd, "out.json");
      writeFileSync(path, content);
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const report = findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
        return { report, text: stderrSpy.mock.calls.map((c) => String(c[0])).join(""), path };
      } finally {
        stderrSpy.mockRestore();
      }
    };

    it("a JUnit report where Vitest JSON must be: the other format, not 'malformed'", () => {
      const { report, text, path } = refusedOutputFile('<testsuite tests="1" failures="0"><testcase classname="a" name="x"/></testsuite>');
      expect(report).toBeNull();
      expect(text).toContain(`findReport: --outputFile report '${path}' is junit-xml, not the vitest-json report it must be`);
      expect(text).not.toContain("malformed");
    });

    it("per-file results that skip the tests its counts say ran: the executed-count disagreement (ADR-0100)", () => {
      const { report, text, path } = refusedOutputFile(JSON.stringify({
        numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
        testResults: [{ name: "/repo/a.test.ts", status: "passed", assertionResults: [{ status: "skipped" }, { status: "skipped" }] }],
      }));
      expect(report).toBeNull();
      expect(text).toContain(
        `findReport: --outputFile report '${path}' lists 0 executed test(s) in its per-file results, but its counts say 2 ran`,
      );
    });

    it("impossible counts keep the 'malformed' wording", () => {
      const { report, text, path } = refusedOutputFile(JSON.stringify({ numTotalTests: 1, numFailedTests: 2 }));
      expect(report).toBeNull();
      expect(text).toContain(`findReport: malformed --outputFile report '${path}' has missing, inconsistent or unsafe counts`);
    });
  });

  it("names why stdout carried no summary when a JSON reporter was requested", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport("npx vitest run --reporter=json", cwd, { output: "5 passing", exit: 0 }, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join(""))
        .toContain("stdout carried no parseable summary: what it printed is neither Vitest JSON nor JUnit XML");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("parses JSON from stdout when a JSON reporter was requested", () => {
    const stdout = JSON.stringify({ numTotalTests: 8, numFailedTests: 1 });
    const report = findReport("npx vitest run --reporter=json", cwd, { output: stdout, exit: 0 }, { nowMs: Date.now(), callStartMs: callStart });
    expect(report).toEqual({ total: 8, failed: 1, source: "vitest-json" });
  });

  it("finds fresh surefire XML reports", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TEST-a.xml"), '<testsuite tests="4" failures="0" errors="0"/>');
    const report = findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
    expect(report).toEqual({ total: 4, failed: 0, source: "junit-xml" });
  });

  it("finds reports one module level down (multi-module builds)", () => {
    const dir = join(cwd, "core/target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TEST-a.xml"), '<testsuite tests="2" failures="1" errors="0"/>');
    const report = findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
    expect(report).toEqual({ total: 2, failed: 1, source: "junit-xml" });
  });

  it("runner-family scoping: fresh surefire XML cannot vouch for a non-JVM command", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TEST-a.xml"), '<testsuite tests="4" failures="0" errors="0"/>');
    // A sibling JVM run's artifact must not vouch for `npm test` — even though
    // npm is a JS test runner, its scan is scoped to Loom's own report dir.
    expect(findReport("npm test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
  });

  it("discovers a fresh Loom completion-suite JUnit artifact for a JS-runner script invocation", () => {
    const dir = join(cwd, ".loom/completion-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "verify.junit.xml"), '<testsuite tests="9563" failures="0" errors="0"/>');
    const report = findReport("npm run test:unit", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
    expect(report).toEqual({ total: 9563, failed: 0, source: "junit-xml" });
    // A vitest segment reaches the same scan (the runner the script invokes).
    const report2 = findReport("npx vitest run tests/x.test.ts", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
    expect(report2).toEqual({ total: 9563, failed: 0, source: "junit-xml" });
  });

  it("JS-runner scoping: a stale completion-suite artifact cannot vouch for a later command", () => {
    const dir = join(cwd, ".loom/completion-reports");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "verify.junit.xml");
    writeFileSync(file, '<testsuite tests="9563" failures="0" errors="0"/>');
    const old = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(file, old, old);
    expect(findReport("npm run test:unit", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: Date.now() - 1000 })).toBeNull();
    // A non-test command gets no scan at all.
    expect(findReport("bun /tmp/script.ts", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
  });

  it("ignores a stale explicit --outputFile report — freshness bounds cross-run attribution", () => {
    const file = join(cwd, "out.json");
    writeFileSync(file, JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    const old = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(file, old, old);
    // Even a call-start stamp from an hour ago cannot resurrect it: the
    // recency window is the belt-and-braces upper bound.
    expect(
      findReport(
        "npx vitest run --reporter=json --outputFile=out.json",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: Date.now() - 2 * 60 * 60 * 1000 },
      ),
    ).toBeNull();
  });

  it("ignores stale reports — an old artifact cannot vouch for this run", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "TEST-a.xml");
    writeFileSync(file, '<testsuite tests="4" failures="0" errors="0"/>');
    const old = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(file, old, old);
    expect(findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: Date.now() - 2 * 60 * 60 * 1000 })).toBeNull();
  });

  it("returns null when no artifact exists (echo-spoof shape)", () => {
    expect(findReport('echo "npm test: 5 passing"', cwd, { output: 'npm test: 5 passing', exit: 0 }, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
  });

  it("an unreadable explicit --outputFile falls through instead of crashing (TestRun keeps report: null)", () => {
    // A DIRECTORY at the declared path: exists + fresh, but readFileSync throws
    mkdirSync(join(cwd, "out.json"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      let report: unknown = "unset";
      expect(() => {
        report = findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart });
      }).not.toThrow();
      expect(report).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("cannot read --outputFile");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("distinguishes inaccessible explicit artifacts from missing files", () => {
    const bunPath = join(cwd, "loop.xml");
    const vitestPath = join(cwd, "loop.json");
    symlinkSync("loop.xml", bunPath);
    symlinkSync("loop.json", vitestPath);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(
        "bun test --reporter=junit --reporter-outfile=loop.xml",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: callStart },
      )).toBeNull();
      expect(findReport(
        "npx vitest run --reporter=json --outputFile=loop.json",
        cwd,
        NO_RUN,
        { nowMs: Date.now(), callStartMs: callStart },
      )).toBeNull();
      const text = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
      expect(text).toContain("cannot inspect Bun JUnit report");
      expect(text).toContain("cannot inspect --outputFile report");
      expect(text).toMatch(/ELOOP|too many levels of symbolic links/i);
      expect(text).not.toContain("does not exist");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("an inaccessible JUnit dir stays fail-closed but says so on stderr", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(join(cwd, "target"), { recursive: true });
    symlinkSync(dir, dir);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("cannot read JUnit dir");
      expect(text).toContain("ELOOP");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("a non-directory JUnit path stays fail-closed but says so on stderr", () => {
    // A FILE where a report DIR is expected: existsSync passes, readdirSync throws
    mkdirSync(join(cwd, "target"), { recursive: true });
    writeFileSync(join(cwd, "target/surefire-reports"), "not a directory");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("cannot read JUnit dir");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("an unlistable cwd (module-dir walk) stays fail-closed but says so on stderr", () => {
    const notADir = join(cwd, "plain-file");
    writeFileSync(notADir, "x");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport("mvn test", notADir, NO_RUN, { nowMs: Date.now(), callStartMs: callStart })).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("cannot list module dirs");
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

describe("findReport — a run's JUnit reports vouch together or not at all (INV-8)", () => {
  let cwd: string;
  let callStart: number;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "loom-report-dir-"));
    callStart = Date.now() - 1000;
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  const stderrOf = (run: () => unknown): Readonly<{ result: unknown; text: string }> => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = run();
      return { result, text: stderrSpy.mock.calls.map((c) => String(c[0])).join("") };
    } finally {
      stderrSpy.mockRestore();
    }
  };

  it("a malformed report beside a valid one voids the run, never a merge of the valid rest", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TEST-a.xml"), '<testsuite tests="4" failures="0" errors="0"/>');
    writeFileSync(join(dir, "TEST-b.xml"), '<testsuite tests="1" failures="2" errors="0"/>');
    const { result, text } = stderrOf(() => findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart }));
    expect(result).toBeNull();
    expect(text).toContain("malformed JUnit report");
  });

  it("a sibling XML that is not a JUnit report (failsafe-summary.xml) is skipped, and the valid reports still merge", () => {
    const dir = join(cwd, "target/failsafe-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TEST-a.xml"), '<testsuite tests="4" failures="1" errors="0"/>');
    writeFileSync(join(dir, "TEST-b.xml"), '<testsuite tests="2" failures="0" errors="0"/>');
    writeFileSync(join(dir, "failsafe-summary.xml"),
      '<?xml version="1.0"?><failsafe-summary result="255" timeout="false"><completed>6</completed><errors>0</errors><failures>1</failures><skipped>0</skipped></failsafe-summary>');
    const { result, text } = stderrOf(() => findReport("mvn verify", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart }));
    expect(result).toEqual({ total: 6, failed: 1, source: "junit-xml" });
    expect(text).toContain("not a JUnit report");
  });

  it("a refused report in one module's dir voids the reports of every other module", () => {
    mkdirSync(join(cwd, "core/target/surefire-reports"), { recursive: true });
    mkdirSync(join(cwd, "api/target/surefire-reports"), { recursive: true });
    writeFileSync(join(cwd, "core/target/surefire-reports/TEST-a.xml"), '<testsuite tests="4" failures="0" errors="0"/>');
    writeFileSync(join(cwd, "api/target/surefire-reports/TEST-b.xml"), "<testsuite>");
    const { result } = stderrOf(() => findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart }));
    expect(result).toBeNull();
  });
});

describe("findReport — call-start ordering (a window bounds, the stamp orders)", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "loom-report-order-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("an --outputFile artifact from BEFORE the call start is rejected even inside the recency window", () => {
    const file = join(cwd, "out.json");
    writeFileSync(file, JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    // Artifact is 5 minutes old (well inside the 15-minute window)…
    const mtime = (Date.now() - 5 * 60 * 1000) / 1000;
    utimesSync(file, mtime, mtime);
    // …but the CALL started just now: a run that produced nothing must not
    // re-vouch the sibling artifact.
    expect(
      findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: Date.now() - 1000 }),
    ).toBeNull();
  });

  it("a JUnit artifact from BEFORE the call start is rejected — `mvn test -DskipTests` cannot re-vouch stale surefire XML", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "TEST-a.xml");
    writeFileSync(file, '<testsuite tests="4" failures="0" errors="0"/>');
    const mtime = (Date.now() - 5 * 60 * 1000) / 1000;
    utimesSync(file, mtime, mtime);
    expect(findReport("mvn test -DskipTests", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: Date.now() - 1000 })).toBeNull();
  });

  it("a mixed-mtime JUnit dir counts ONLY files fresh for this call — a stale failing XML beside a fresh passing one does not pollute the merge", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    // Stale FAILING report from a previous run (5 minutes before the call)…
    const stale = join(dir, "TEST-old.xml");
    writeFileSync(stale, '<testsuite tests="6" failures="3" errors="0"/>');
    const staleMtime = (Date.now() - 5 * 60 * 1000) / 1000;
    utimesSync(stale, staleMtime, staleMtime);
    // …beside a fresh PASSING report written during this call.
    writeFileSync(join(dir, "TEST-new.xml"), '<testsuite tests="4" failures="0" errors="0"/>');
    const report = findReport("mvn test", cwd, NO_RUN, {
      nowMs: Date.now(),
      callStartMs: Date.now() - 1000,
    });
    expect(report).toEqual({ total: 4, failed: 0, source: "junit-xml" });
  });

  it("an artifact at/after the call start (within slack) is accepted", () => {
    const file = join(cwd, "out.json");
    writeFileSync(file, JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    // Call "started" slightly AFTER the write — coarse-mtime slack absorbs it.
    const callStart = Date.now() + CALL_START_SLACK_MS - 500;
    expect(
      findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: callStart }),
    ).toEqual({ total: 3, failed: 0, source: "vitest-json" });
  });

  it("an artifact older than the slack allowance before the call start is rejected", () => {
    const file = join(cwd, "out.json");
    writeFileSync(file, JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    const mtime = (Date.now() - CALL_START_SLACK_MS - 5000) / 1000;
    utimesSync(file, mtime, mtime);
    expect(
      findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: Date.now() }),
    ).toBeNull();
  });

  it("null call start → the --outputFile source fails closed with a loud stderr line", () => {
    const file = join(cwd, "out.json");
    writeFileSync(file, JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: null }),
      ).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("no call-start stamp");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("null call start → JUnit dirs fail closed with a loud stderr line", () => {
    const dir = join(cwd, "target/surefire-reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TEST-a.xml"), '<testsuite tests="4" failures="0" errors="0"/>');
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport("mvn test", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: null })).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("no call-start stamp");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("null call start → stdout reporter JSON STILL vouches (inherently call-scoped)", () => {
    const stdout = JSON.stringify({ numTotalTests: 8, numFailedTests: 1 });
    expect(findReport("npx vitest run --reporter=json", cwd, { output: stdout, exit: 0 }, { nowMs: Date.now(), callStartMs: null })).toEqual({
      total: 8,
      failed: 1,
      source: "vitest-json",
    });
  });

  it("null call start: a vetoed --outputFile still reports the VETO, not the missing stamp", () => {
    const file = join(cwd, "out.json");
    writeFileSync(file, JSON.stringify({ numTotalTests: 3, numFailedTests: 0 }));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        findReport("npx vitest run --reporter=json --outputFile=out.json", cwd, NO_RUN, { nowMs: Date.now(), callStartMs: null }, () => true),
      ).toBeNull();
      const text = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(text).toContain("rejecting --outputFile");
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
