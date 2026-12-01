import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeClassLevelError,
  isClassLevelError,
  isCollectionErrorTestcase,
  isFileLevelTestcase,
  readTestReport,
  reportTestcases,
  type ReportTestcase,
} from "../../src/core/structured-test-report";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(__dirname, "..", "fixtures", "junit", name)));
const probe = fixture("vitest-acceptance-probe.xml");

describe("reportTestcases — the per-testcase projection of a JUnit report", () => {
  it("projects every testcase of a real Vitest report with its file, outcome and failure type", () => {
    const parsed = reportTestcases(readTestReport(probe));
    expect(parsed).toEqual({
      ok: true,
      value: [
        { file: "tests/green.test.ts", classname: "tests/green.test.ts", name: "plain", outcome: "passed", failureType: null, failureMessage: null },
        { file: "tests/green.test.ts", classname: "tests/green.test.ts", name: "skipped one", outcome: "skipped", failureType: null, failureMessage: null },
        // A file that never loads: Vitest names the synthetic testcase after the file.
        {
          file: "tests/acceptance/broken.acceptance.test.ts",
          classname: "tests/acceptance/broken.acceptance.test.ts",
          name: "tests/acceptance/broken.acceptance.test.ts",
          outcome: "failed",
          failureType: "Error",
          failureMessage: "Cannot find module '../../missing' imported from 'tests/acceptance/broken.acceptance.test.ts'",
        },
        {
          file: "tests/acceptance/red.acceptance.test.ts",
          classname: "tests/acceptance/red.acceptance.test.ts",
          name: "contract > AS-001: subtracts",
          outcome: "failed",
          failureType: "AssertionError",
          failureMessage: "expected +0 to be 2 // Object.is equality",
        },
        {
          file: "tests/acceptance/red.acceptance.test.ts",
          classname: "tests/acceptance/red.acceptance.test.ts",
          name: "contract > AS-002: throws stub",
          outcome: "failed",
          failureType: "Error",
          failureMessage: "unimplemented",
        },
      ],
    });
  });

  it("projects Surefire's per-class suites, where <error> fails a testcase like <failure>", () => {
    const surefire = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.acme.OrderAcceptanceTest" tests="3" failures="1" errors="1" skipped="0">
  <testcase name="AS-001 submits" classname="com.acme.OrderAcceptanceTest" time="0.01">
    <failure type="org.opentest4j.AssertionFailedError" message="expected 2"/>
  </testcase>
  <testcase name="AS-002 refuses" classname="com.acme.OrderAcceptanceTest">
    <error type="java.lang.UnsupportedOperationException"/>
  </testcase>
  <testcase name="AS-003 replays" classname="com.acme.OrderAcceptanceTest$Nested"/>
</testsuite>`;
    expect(reportTestcases(readTestReport(bytes(surefire)))).toEqual({
      ok: true,
      value: [
        { file: "com.acme.OrderAcceptanceTest", classname: "com.acme.OrderAcceptanceTest", name: "AS-001 submits", outcome: "failed", failureType: "org.opentest4j.AssertionFailedError", failureMessage: "expected 2" },
        { file: "com.acme.OrderAcceptanceTest", classname: "com.acme.OrderAcceptanceTest", name: "AS-002 refuses", outcome: "failed", failureType: "java.lang.UnsupportedOperationException", failureMessage: null },
        { file: "com.acme.OrderAcceptanceTest$Nested", classname: "com.acme.OrderAcceptanceTest$Nested", name: "AS-003 replays", outcome: "passed", failureType: null, failureMessage: null },
      ],
    });
  });

  it("identifies a real Bun testcase by its file attribute: classname is the describe chain, or empty at top level", () => {
    const bun = readFileSync(join(__dirname, "..", "fixtures", "bun-1.4.2-mixed.junit.xml"));
    expect(reportTestcases(readTestReport(new Uint8Array(bun)))).toEqual({
      ok: true,
      value: [
        { file: "src/b.test.ts", classname: "ok", name: "passes", outcome: "passed", failureType: null, failureMessage: null },
        { file: "src/c.test.ts", classname: "inner > outer", name: "nested passes", outcome: "passed", failureType: null, failureMessage: null },
        {
          file: "src/c.test.ts",
          classname: "outer",
          name: "fails",
          outcome: "failed",
          failureType: "AssertionError",
          failureMessage: "expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1\n",
        },
        { file: "src/c.test.ts", classname: "", name: "top level", outcome: "passed", failureType: null, failureMessage: null },
      ],
    });
  });

  it("reads a failing TODO case as skipped, as the count parser does", () => {
    const node = `<testsuites><testsuite name="s" tests="1" failures="0" skipped="1">
<testcase name="todo" classname="t.test.ts"><skipped type="todo"/><failure type="Error"/></testcase>
</testsuite></testsuites>`;
    expect(reportTestcases(readTestReport(bytes(node)))).toMatchObject({ ok: true, value: [{ name: "todo", outcome: "skipped" }] });
  });

  it("loom#242: an undercounted suite still projects its testcases", () => {
    expect(reportTestcases(readTestReport(bytes('<testsuite name="s" tests="5" failures="0"><testcase name="a" classname="c"/></testsuite>'))))
      .toEqual({ ok: true, value: [{ file: "c", classname: "c", name: "a", outcome: "passed", failureType: null, failureMessage: null }] });
  });

  it.each([
    ["Vitest JSON", JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 }), "unrecognized-format"],
    ["malformed XML", "<testsuites><testsuite>", "malformed-counts"],
    ["a claimed failure with no failing testcase", `<testsuite name="s" tests="1" failures="1"><testcase name="a" classname="c"/></testsuite>`, "malformed-counts"],
  ])("refuses %s with a named reason", (_name, text, reason) => {
    expect(reportTestcases(readTestReport(bytes(text)))).toMatchObject({ ok: false, error: { kind: "invalid-structured-test-report", reason } });
  });

  it("refuses a testcase that names no file (neither a file attribute nor a classname) instead of inventing one", () => {
    for (const testcase of ['<testcase name="a"/>', '<testcase name="a" classname=""/>', '<testcase name="a" classname="" file=" "/>', '<testcase name="" classname=" "/>']) {
      const report = `<testsuite name="s" tests="1" failures="0">${testcase}</testsuite>`;
      expect(reportTestcases(readTestReport(bytes(report))), testcase).toMatchObject({
        ok: false,
        error: { reason: "malformed-testcase", message: "1 JUnit testcase(s) name no file (neither a file attribute nor a classname)" },
      });
    }
  });

  it("loom#280: projects Surefire's class-level setup error (an empty name) as a file-level entry of its classname", () => {
    const parsed = reportTestcases(readTestReport(fixture("surefire-class-level-error.xml")));
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    expect(parsed.value).toHaveLength(3);
    const classLevel = parsed.value[2]!;
    expect(classLevel).toEqual({
      file: "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT",
      classname: "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT",
      name: "",
      outcome: "failed",
      failureType: "org.testcontainers.containers.ContainerLaunchException",
      failureMessage: "Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
    });
    expect(isFileLevelTestcase(classLevel)).toBe(true);
    expect(isCollectionErrorTestcase(classLevel)).toBe(true);
    expect(parsed.value.slice(0, 2).map(isFileLevelTestcase)).toEqual([false, false]);
    expect(describeClassLevelError(classLevel)).toBe(
      "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT failed outside any one test (a class-level error): " +
        "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
    );
  });

  it("projects a blank name, and a testcase with no name attribute, as file-level entries of the file they name", () => {
    for (const testcase of ['<testcase name="  " classname="c"><error type="E"/></testcase>', '<testcase classname="c" file="f"><error type="E"/></testcase>']) {
      const report = `<testsuite name="s" tests="1" errors="1">${testcase}</testsuite>`;
      expect(reportTestcases(readTestReport(bytes(report))), testcase).toMatchObject({ ok: true, value: [{ name: "", outcome: "failed", failureType: "E" }] });
    }
  });

  it("names a file-level failure's class with whatever of the exception the report wrote", () => {
    const at = (failureType: string | null, failureMessage: string | null): ReportTestcase =>
      ({ file: "com.acme.SetupIT", classname: "com.acme.SetupIT", name: "", outcome: "failed", failureType, failureMessage });
    expect(describeClassLevelError(at("java.lang.IllegalStateException", "Failed to load ApplicationContext\n\tat x")))
      .toBe("com.acme.SetupIT failed outside any one test (a class-level error): java.lang.IllegalStateException: Failed to load ApplicationContext");
    expect(describeClassLevelError(at(null, "boom"))).toBe("com.acme.SetupIT failed outside any one test (a class-level error): boom");
    expect(describeClassLevelError(at(null, null))).toBe("com.acme.SetupIT failed outside any one test (a class-level error): the report names no exception");
    expect(describeClassLevelError(at("E", "x".repeat(600))).length).toBeLessThan(400);
  });

  it("loom#264: Surefire's zero-test entry for a fixture class (name equals classname, no failure) is not a collection error", () => {
    const parsed = reportTestcases(readTestReport(fixture("surefire-zero-test-fixture.xml")));
    expect(parsed).toMatchObject({ ok: true, value: [{ outcome: "passed" }] });
    if (!parsed.ok) return;
    expect(isFileLevelTestcase(parsed.value[0]!)).toBe(true);
    expect(isCollectionErrorTestcase(parsed.value[0]!)).toBe(false);
  });
});

describe("the one file-level and collection-error rule", () => {
  const outcomes = fc.constantFrom("passed", "failed", "skipped") as fc.Arbitrary<ReportTestcase["outcome"]>;

  it("a collection error is exactly a failed file-level entry: one whose name is empty or its own classname", () => {
    fc.assert(fc.property(fc.string(), fc.string(), outcomes, fc.boolean(), (name, classname, outcome, sameName) => {
      const testcase = { name: sameName ? classname : name, classname, outcome };
      const fileLevel = testcase.name === "" || testcase.name === classname;
      expect(isFileLevelTestcase(testcase)).toBe(fileLevel);
      expect(isCollectionErrorTestcase(testcase)).toBe(fileLevel && outcome === "failed");
    }));
  });

  it("a class-level error is a failed entry with an empty name, and every class-level error is a collection error", () => {
    fc.assert(fc.property(fc.string(), fc.string(), outcomes, (name, classname, outcome) => {
      const testcase = { name, classname, outcome };
      expect(isClassLevelError(testcase)).toBe(name === "" && outcome === "failed");
      if (isClassLevelError(testcase)) expect(isCollectionErrorTestcase(testcase)).toBe(true);
    }));
    // Vitest's synthetic case for a file that never loaded is a collection error, not a class-level error.
    expect(isClassLevelError({ name: "tests/a.test.ts", outcome: "failed" })).toBe(false);
  });

  it("a passing or skipped entry is never a collection error, whatever it is named", () => {
    fc.assert(fc.property(fc.string(), fc.constantFrom("passed", "skipped") as fc.Arbitrary<ReportTestcase["outcome"]>, (classname, outcome) => {
      expect(isCollectionErrorTestcase({ name: classname, classname, outcome })).toBe(false);
      expect(isCollectionErrorTestcase({ name: "", classname, outcome })).toBe(false);
    }));
  });
});
