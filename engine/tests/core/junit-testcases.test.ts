import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  classLevelErrorOf,
  classifyTestcase,
  reportedFailure,
  describeClassLevelError,
  isCollectionErrorTestcase,
  readTestReport,
  reportTestcases,
  type ReportedFailure,
  type TestcaseEntry,
} from "../../src/core/structured-test-report";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(__dirname, "..", "fixtures", "junit", name)));
const probe = fixture("vitest-acceptance-probe.xml");

describe("reportTestcases — the per-testcase projection of a JUnit report", () => {
  it("projects every testcase of a real Vitest report with its file, kind, outcome and failure", () => {
    const parsed = reportTestcases(readTestReport(probe));
    expect(parsed).toEqual({
      ok: true,
      value: [
        { kind: "test", file: "tests/green.test.ts", classname: "tests/green.test.ts", name: "plain", outcome: "passed" },
        { kind: "test", file: "tests/green.test.ts", classname: "tests/green.test.ts", name: "skipped one", outcome: "skipped" },
        // A file that never loads: Vitest names the synthetic testcase after the file.
        {
          kind: "collection-error",
          file: "tests/acceptance/broken.acceptance.test.ts",
          classname: "tests/acceptance/broken.acceptance.test.ts",
          name: "tests/acceptance/broken.acceptance.test.ts",
          outcome: "failed",
          failure: { type: "Error", message: "Cannot find module '../../missing' imported from 'tests/acceptance/broken.acceptance.test.ts'", sign: "other" },
        },
        {
          kind: "test",
          file: "tests/acceptance/red.acceptance.test.ts",
          classname: "tests/acceptance/red.acceptance.test.ts",
          name: "contract > AS-001: subtracts",
          outcome: "failed",
          failure: { type: "AssertionError", message: "expected +0 to be 2 // Object.is equality", sign: "assertion" },
        },
        {
          kind: "test",
          file: "tests/acceptance/red.acceptance.test.ts",
          classname: "tests/acceptance/red.acceptance.test.ts",
          name: "contract > AS-002: throws stub",
          outcome: "failed",
          failure: { type: "Error", message: "unimplemented", sign: "other" },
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
        {
          kind: "test",
          file: "com.acme.OrderAcceptanceTest",
          classname: "com.acme.OrderAcceptanceTest",
          name: "AS-001 submits",
          outcome: "failed",
          failure: { type: "org.opentest4j.AssertionFailedError", message: "expected 2", sign: "assertion" },
        },
        {
          kind: "test",
          file: "com.acme.OrderAcceptanceTest",
          classname: "com.acme.OrderAcceptanceTest",
          name: "AS-002 refuses",
          outcome: "failed",
          failure: { type: "java.lang.UnsupportedOperationException", message: null, sign: "other" },
        },
        { kind: "test", file: "com.acme.OrderAcceptanceTest$Nested", classname: "com.acme.OrderAcceptanceTest$Nested", name: "AS-003 replays", outcome: "passed" },
      ],
    });
  });

  it("identifies a real Bun testcase by its file attribute: classname is the describe chain, or empty at top level", () => {
    const bun = readFileSync(join(__dirname, "..", "fixtures", "bun-1.4.2-mixed.junit.xml"));
    expect(reportTestcases(readTestReport(new Uint8Array(bun)))).toEqual({
      ok: true,
      value: [
        { kind: "test", file: "src/b.test.ts", classname: "ok", name: "passes", outcome: "passed" },
        { kind: "test", file: "src/c.test.ts", classname: "inner > outer", name: "nested passes", outcome: "passed" },
        {
          kind: "test",
          file: "src/c.test.ts",
          classname: "outer",
          name: "fails",
          outcome: "failed",
          failure: { type: "AssertionError", message: "expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1\n", sign: "assertion" },
        },
        { kind: "test", file: "src/c.test.ts", classname: "", name: "top level", outcome: "passed" },
      ],
    });
  });

  it("reads a failing TODO case as skipped, as the count parser does", () => {
    const node = `<testsuites><testsuite name="s" tests="1" failures="0" skipped="1">
<testcase name="todo" classname="t.test.ts"><skipped type="todo"/><failure type="Error"/></testcase>
</testsuite></testsuites>`;
    expect(reportTestcases(readTestReport(bytes(node)))).toEqual({
      ok: true,
      value: [{ kind: "test", file: "t.test.ts", classname: "t.test.ts", name: "todo", outcome: "skipped" }],
    });
  });

  it("loom#242: an undercounted suite still projects its testcases", () => {
    expect(reportTestcases(readTestReport(bytes('<testsuite name="s" tests="5" failures="0"><testcase name="a" classname="c"/></testsuite>'))))
      .toEqual({ ok: true, value: [{ kind: "test", file: "c", classname: "c", name: "a", outcome: "passed" }] });
  });

  it.each([
    ["Vitest JSON", JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 }), "unrecognized-format"],
    ["malformed XML", "<testsuites><testsuite>", "malformed-xml"],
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

  it("loom#280: projects Surefire's class-level setup error (an empty name) as a class-level error of its classname", () => {
    const parsed = reportTestcases(readTestReport(fixture("surefire-class-level-error.xml")));
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    expect(parsed.value.map(({ kind }) => kind)).toEqual(["test", "test", "class-level-error"]);
    const classLevel = parsed.value[2]!;
    expect(classLevel).toEqual({
      kind: "class-level-error",
      file: "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT",
      classname: "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT",
      name: "",
      outcome: "failed",
      failure: {
        type: "org.testcontainers.containers.ContainerLaunchException",
        message: "Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
        sign: "other",
      },
    });
    expect(isCollectionErrorTestcase(classLevel)).toBe(true);
    if (classLevel.kind !== "class-level-error") return;
    expect(describeClassLevelError(classLevelErrorOf(classLevel))).toBe(
      "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT failed outside any one test (a class-level error): " +
        "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
    );
  });

  it("projects a blank name, and a testcase with no name attribute, as class-level errors of the file they name", () => {
    for (const testcase of ['<testcase name="  " classname="c"><error type="E"/></testcase>', '<testcase classname="c" file="f"><error type="E"/></testcase>']) {
      const report = `<testsuite name="s" tests="1" errors="1">${testcase}</testsuite>`;
      expect(reportTestcases(readTestReport(bytes(report))), testcase)
        .toMatchObject({ ok: true, value: [{ kind: "class-level-error", name: "", outcome: "failed", failure: { type: "E" } }] });
    }
  });

  it("names a class-level error's class with whatever of the exception the report wrote", () => {
    const at = (type: string | null, message: string | null): string => {
      const testcase = classifyTestcase({ file: "com.acme.SetupIT", classname: "com.acme.SetupIT", name: "", skipped: false, failure: reportedFailure({ type, message, text: "" }) });
      if (testcase.kind !== "class-level-error") throw new Error("fixture is not a class-level error");
      return describeClassLevelError(classLevelErrorOf(testcase));
    };
    expect(at("java.lang.IllegalStateException", "Failed to load ApplicationContext\n\tat x"))
      .toBe("com.acme.SetupIT failed outside any one test (a class-level error): java.lang.IllegalStateException: Failed to load ApplicationContext");
    expect(at(null, "boom")).toBe("com.acme.SetupIT failed outside any one test (a class-level error): boom");
    expect(at(null, null)).toBe("com.acme.SetupIT failed outside any one test (a class-level error): the report names no exception");
    expect(at("E", "x".repeat(600)).length).toBeLessThan(400);
  });

  it("loom#264: Surefire's zero-test entry for a fixture class (name equals classname, no failure) is not a collection error", () => {
    const parsed = reportTestcases(readTestReport(fixture("surefire-zero-test-fixture.xml")));
    expect(parsed).toMatchObject({ ok: true, value: [{ kind: "zero-test", outcome: "passed" }] });
    if (!parsed.ok) return;
    expect(isCollectionErrorTestcase(parsed.value[0]!)).toBe(false);
  });
});

describe("classifyTestcase — the one classification of a testcase entry", () => {
  const failures: fc.Arbitrary<ReportedFailure | null> = fc.option(
    fc.record({ type: fc.option(fc.string(), { nil: null }), message: fc.option(fc.string(), { nil: null }), text: fc.string() }).map(reportedFailure),
    { nil: null },
  );
  const names = (classname: string): fc.Arbitrary<string | undefined> =>
    fc.oneof(fc.constant(undefined), fc.constantFrom("", " ", "\t"), fc.constant(classname), fc.string());
  const entries: fc.Arbitrary<TestcaseEntry> = fc.string().chain((classname) => fc.record({
    file: fc.string({ minLength: 1 }),
    classname: fc.constant(classname),
    name: names(classname),
    skipped: fc.boolean(),
    failure: failures,
  }));

  it("property: every entry gets exactly one kind, and that kind agrees with what the entry wrote", () => {
    fc.assert(fc.property(entries, (entry) => {
      const testcase = classifyTestcase(entry);
      const failed = !entry.skipped && entry.failure !== null;
      const unnamed = entry.name === undefined || entry.name.trim() === "";
      const speaksForFile = unnamed || entry.name === entry.classname;
      // Identity is kept as written, and only a failed entry carries a failure.
      expect({ file: testcase.file, classname: testcase.classname }).toEqual({ file: entry.file, classname: entry.classname });
      expect(testcase.outcome).toBe(failed ? "failed" : entry.skipped ? "skipped" : "passed");
      expect("failure" in testcase).toBe(failed);
      // A test is named, and never after its own class; every other kind speaks for the whole file.
      expect(testcase.kind === "test").toBe(!speaksForFile);
      if (testcase.kind === "test") expect(testcase.name.trim()).not.toBe("");
      expect(testcase.kind === "zero-test").toBe(speaksForFile && !failed);
      expect(testcase.kind === "class-level-error").toBe(unnamed && failed);
      expect(testcase.kind === "collection-error").toBe(!unnamed && entry.name === entry.classname && failed);
      // A collection error is exactly a failed entry that speaks for its file.
      expect(isCollectionErrorTestcase(testcase)).toBe(speaksForFile && failed);
      expect(Object.isFrozen(testcase)).toBe(true);
    }));
  });

  it("Vitest's synthetic case for a file that never loaded is a collection error, not a class-level error", () => {
    const failure = reportedFailure({ type: "Error", message: null, text: "" });
    expect(classifyTestcase({ file: "tests/a.test.ts", classname: "tests/a.test.ts", name: "tests/a.test.ts", skipped: false, failure }).kind)
      .toBe("collection-error");
  });
});
