/** `failureSign`: what each runner's report shows of why a test failed, over the texts they were measured to write (loom#250). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { failureSign, type FailureSign, type FailureText } from "../../src/core/failure-sign";
import { isFailedReportTestcase, readTestReport, reportedFailure, reportedTestcases, reportTestcases } from "../../src/core/structured-test-report";

const PROPERTY = "Property failed after 1 tests\n{ seed: 1, path: \"0\" }\nCounterexample: [0]";

describe("failureSign", () => {
  it.each<[string, FailureSign, FailureText]>([
    ["the stub's throw", "stub", { type: "Error", message: "unimplemented: price", text: "" }],
    ["the stub's throw under Surefire", "stub", { type: "java.lang.UnsupportedOperationException", message: "unimplemented: price", text: "" }],
    ["a property over the stub, as Vitest writes it", "stub", { type: "Error", message: PROPERTY, text: "Error: …\nCaused by: Error: unimplemented: price\n" }],
    ["Vitest's assertion", "assertion", { type: "AssertionError", message: "expected 1 to be 2", text: "" }],
    ["Surefire's assertion", "assertion", { type: "org.opentest4j.AssertionFailedError", message: null, text: "" }],
    ["JUnit 4's string comparison", "assertion", { type: "org.junit.ComparisonFailure", message: null, text: "" }],
    ["AssertJ's soft assertions", "assertion", { type: "org.assertj.core.error.AssertJMultipleFailuresError", message: null, text: "" }],
    ["an element that is not rendered", "assertion", { type: "TestingLibraryElementError", message: "Unable to find an element", text: "" }],
    ["a property whose assertion failed", "assertion", { type: "Error", message: PROPERTY, text: "Caused by: AssertionError: expected +0 to be 1" }],
    ["a property that returned false", "assertion", { type: "Error", message: PROPERTY, text: "Caused by: Error: Property failed by returning false" }],
    ["Mocha's assertion, named only in the text", "assertion", { type: null, message: null, text: "status should be 200\n\n      AssertionError [ERR_ASSERTION]: status should be 200\n" }],
    ["Node's assertion, under Node's own type", "assertion", { type: "testCodeFailure", message: "1 == 2", text: "[Error [ERR_TEST_FAILURE]: 1 == 2] {\n  cause: AssertionError [ERR_ASSERTION]: 1 == 2\n" }],
    ["Chai's assertion under Node", "assertion", { type: "testCodeFailure", message: "expected 1 to equal 2", text: "  cause: Error [AssertionError]: expected 1 to equal 2\n" }],
    ["a fast-check 3 property over the stub", "stub", { type: null, message: null, text: `${PROPERTY}\nGot error: unimplemented: price\n` }],
    ["a fast-check 3 property whose assertion failed", "assertion", { type: null, message: null, text: `${PROPERTY}\nGot AssertionError [ERR_ASSERTION]: 1 == 2\n` }],
    ["a fast-check 3 property that returned false", "assertion", { type: null, message: null, text: `${PROPERTY}\nGot error: Property failed by returning false\n` }],
    ["a fast-check 3 property whose helper is null", "other", { type: null, message: null, text: `${PROPERTY}\nGot TypeError: x is undefined\n` }],
    ["a null helper under Mocha", "other", { type: null, message: null, text: "x is undefined\nTypeError: x is undefined\n" }],
    ["a null helper under Node", "other", { type: "testCodeFailure", message: "x is undefined", text: "  cause: TypeError: x is undefined\n" }],
    ["Node's time limit", "other", { type: "testTimeoutFailure", message: "test timed out after 60ms", text: "" }],
    ["a property as Bun writes it, without its cause", "unstated", { type: "Error", message: PROPERTY, text: "Error: Property failed after 1 tests" }],
    ["a failure that says nothing", "unstated", { type: null, message: null, text: " \n" }],
    ["a property whose helper is null", "other", { type: "Error", message: PROPERTY, text: "Caused by: TypeError: x is undefined" }],
    ["a null helper", "other", { type: "TypeError", message: "Cannot read properties of undefined (reading 'id')", text: "" }],
    ["a generator with impossible bounds", "other", { type: "Error", message: "fc.integer maximum value should be equal or greater than the minimum one", text: "" }],
    ["a jqwik generator that rejects every value", "other", { type: "net.jqwik.api.TooManyFilterMissesException", message: "missed more than 10000 times.", text: "" }],
    ["a time limit", "other", { type: "Error", message: "Test timed out in 50ms.", text: "" }],
    ["a failure that has only its text", "other", { type: null, message: null, text: "boom" }],
  ])("reads %s as %s", (_what, sign, failure) => {
    expect(failureSign(failure)).toBe(sign);
  });

  it("property: a stub's marker decides, wherever the report writes it and whatever surrounds it", () => {
    const type = fc.option(fc.string(), { nil: null });
    fc.assert(fc.property(type, fc.string(), fc.string(), fc.boolean(), (thrown, before, after, inText) => {
      const said = `${before} unimplemented: price ${after}`;
      expect(failureSign({ type: thrown, message: inText ? null : said, text: inText ? said : "" })).toBe("stub");
    }));
  });
});

describe("reportedFailure's message", () => {
  it.each<[string, FailureText, string | null]>([
    ["is the written one", { type: null, message: "boom", text: "other" }, "boom"],
    ["is the text's first line when the report writes neither type nor message", { type: null, message: null, text: "\n x is undefined\r\nTypeError" }, "x is undefined"],
    ["is null when a type alone says what was thrown", { type: "TypeError", message: null, text: "TypeError\n at x" }, null],
    ["is null when nothing is written", { type: null, message: null, text: " \n" }, null],
  ])("%s", (_what, failure, message) => {
    expect(reportedFailure(failure).message).toBe(message);
  });
});

it("a Vitest JSON report's failures state no cause: a failed test's, and a file's that never loaded", () => {
  const report = {
    numTotalTests: 1, numFailedTests: 1,
    testResults: [
      { name: "/r/a.test.ts", status: "failed", assertionResults: [{ status: "failed", fullName: "a", failureMessages: ["TypeError: x"] }] },
      { name: "/r/b.test.ts", status: "failed", assertionResults: [] },
    ],
  };
  const testcases = reportedTestcases(readTestReport(new TextEncoder().encode(JSON.stringify(report)))) ?? [];
  expect(testcases.filter(isFailedReportTestcase).map(({ kind, failure }) => [kind, failure.sign])).toEqual([["test", "unstated"], ["collection-error", "unstated"]]);
});

describe("a JUnit report's failures", () => {
  it.each([
    ["character data", "Caused by: Error: unimplemented: price"],
    ["a CDATA section", "<![CDATA[Caused by: Error: unimplemented: price]]>"],
  ])("take their sign from the element's %s too, and from no other element's", (_what, body) => {
    const report = `<testsuite name="s" tests="2" failures="2"><testcase classname="a.test.ts" name="one"><failure type="Error" message="${
      "Property failed after 1 tests"}">${body}</failure><system-out>unimplemented: other</system-out></testcase>` +
      `<testcase classname="a.test.ts" name="two"><system-out>unimplemented: other</system-out><failure type="TypeError"/></testcase></testsuite>`;
    const read = reportTestcases(readTestReport(new TextEncoder().encode(report)));
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.filter(isFailedReportTestcase).map(({ failure }) => failure.sign)).toEqual(["stub", "other"]);
  });
});
