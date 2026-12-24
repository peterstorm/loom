/** `failureSign`: what each runner's report shows of why a test failed, over the texts they were measured to write (loom#250). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { failureSign, type FailureSign, type FailureText } from "../../src/core/failure-sign";
import { isFailedReportTestcase, readTestReport, reportTestcases } from "../../src/core/structured-test-report";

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
