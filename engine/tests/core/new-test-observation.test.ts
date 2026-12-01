import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  JVM_TEST_ANNOTATIONS,
  runObservedNewTestFiles,
  testDefiningJvmAnnotations,
  type JvmAnnotationSource,
} from "../../src/core/new-test-observation";
import { readTestReportText, testRunSummary } from "../../src/core/structured-test-report";
import { AGENT_COMMAND_EVIDENCE, type TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../src/machine/types";

const ROOT = "/work/alert-bridge";
const NEW_TEST = "src/test/java/dk/acme/alert/AlertWindowTest.java";
const EXISTING_TEST = "src/test/java/dk/acme/alert/AlertRouterTest.java";

/**
 * What Surefire 3 writes for a jqwik class: jqwik reports its class by the
 * simple name (loom#242), one testcase per `@Example` method. This is T57's
 * retry from loom#281: four `@Example` cases and no `@Test`, `@Property` or
 * `@ParameterizedTest` anywhere.
 */
const JQWIK_EXAMPLES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://maven.apache.org/surefire/maven-surefire-plugin/xsd/surefire-test-report-3.0.xsd" version="3.0" name="AlertWindowTest" time="0.087" tests="4" errors="0" skipped="0" failures="0">
  <properties>
    <property name="java.version" value="21.0.2"/>
    <property name="surefire.test.class.path" value="/work/alert-bridge/target/test-classes"/>
  </properties>
  <testcase name="oneSecondAfterTheWindowIsLate" classname="AlertWindowTest" time="0.021"/>
  <testcase name="theWindowEdgeIsOnTime" classname="AlertWindowTest" time="0.002"/>
  <testcase name="fourSecondsFromFiveIsEarly" classname="AlertWindowTest" time="0.001"/>
  <testcase name="anEmptyWindowAcceptsNothing" classname="AlertWindowTest" time="0.001"/>
</testsuite>
`;

/** A Jupiter class in the same module: qualified classname, dynamic and repeated invocations. */
const JUPITER_ROUTER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="dk.acme.alert.AlertRouterTest" time="0.112" tests="3" errors="0" skipped="0" failures="0">
  <testcase name="routesByTenant" classname="dk.acme.alert.AlertRouterTest" time="0.040"/>
  <testcase name="retries()[1]" classname="dk.acme.alert.AlertRouterTest" time="0.003"/>
  <testcase name="retries()[2]" classname="dk.acme.alert.AlertRouterTest" time="0.002"/>
</testsuite>
`;

const FAILING_WINDOW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="AlertWindowTest" time="0.050" tests="2" errors="0" skipped="0" failures="1">
  <testcase name="oneSecondAfterTheWindowIsLate" classname="AlertWindowTest" time="0.021">
    <failure message="expected: LATE but was: ON_TIME" type="org.opentest4j.AssertionFailedError">org.opentest4j.AssertionFailedError: expected: LATE but was: ON_TIME</failure>
  </testcase>
  <testcase name="theWindowEdgeIsOnTime" classname="AlertWindowTest" time="0.002"/>
</testsuite>
`;

const SKIPPED_WINDOW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="AlertWindowTest" time="0.001" tests="1" errors="0" skipped="1" failures="0">
  <testcase name="oneSecondAfterTheWindowIsLate" classname="AlertWindowTest" time="0">
    <skipped message="@Disabled"/>
  </testcase>
</testsuite>
`;

function run(xml: string, exit = 0, origin: Extract<Evidence, { kind: "TestRun" }>["origin"] = AGENT_COMMAND_ORIGIN): Evidence {
  const report = testRunSummary(readTestReportText(xml), "junit-xml");
  if (report === null) throw new Error("fixture report must parse as a JUnit TestRun summary");
  return { kind: "TestRun", origin, command: "mvn -q test", exit, report };
}

const write = (path: string): Evidence => ({ kind: "FileWrite", path, via: "tool" });

describe("runObservedNewTestFiles: new tests decided from the run (ADR-0112)", () => {
  it("credits T57's jqwik @Example cases in a created test file, whatever annotation declares them", () => {
    const observed = runObservedNewTestFiles(
      [write(`${ROOT}/${NEW_TEST}`), run(JQWIK_EXAMPLES_XML)],
      [NEW_TEST],
      ROOT,
      AGENT_COMMAND_EVIDENCE,
    );
    expect(observed).toEqual([{ file: NEW_TEST, ran: 4, run: { index: 1, command: "mvn -q test" } }]);
  });

  it("never credits a test file that existed at the baseline: its testcases may all be old", () => {
    const observed = runObservedNewTestFiles(
      [write(`${ROOT}/${EXISTING_TEST}`), run(JUPITER_ROUTER_XML)],
      [NEW_TEST],
      ROOT,
      AGENT_COMMAND_EVIDENCE,
    );
    expect(observed).toEqual([]);
  });

  it("counts only the created file's testcases from a run over the whole module", () => {
    const merged = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
${JQWIK_EXAMPLES_XML.replace(/<\?xml[^>]*>\n/, "")}
${JUPITER_ROUTER_XML.replace(/<\?xml[^>]*>\n/, "")}
</testsuites>`;
    const observed = runObservedNewTestFiles([run(merged)], [NEW_TEST], ROOT, AGENT_COMMAND_EVIDENCE);
    expect(observed).toEqual([{ file: NEW_TEST, ran: 4, run: { index: 0, command: "mvn -q test" } }]);
  });

  it("needs a run of the final bytes: a run before the last write to the file observes nothing", () => {
    const observed = runObservedNewTestFiles(
      [run(JQWIK_EXAMPLES_XML), write(`${ROOT}/${NEW_TEST}`)],
      [NEW_TEST],
      ROOT,
      AGENT_COMMAND_EVIDENCE,
    );
    expect(observed).toEqual([]);
  });

  it("needs the file's testcases green: a failing run is no observation, a later green one is", () => {
    const events = [write(`${ROOT}/${NEW_TEST}`), run(FAILING_WINDOW_XML, 1)];
    expect(runObservedNewTestFiles(events, [NEW_TEST], ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
    expect(runObservedNewTestFiles([...events, run(JQWIK_EXAMPLES_XML)], [NEW_TEST], ROOT, AGENT_COMMAND_EVIDENCE))
      .toEqual([{ file: NEW_TEST, ran: 4, run: { index: 2, command: "mvn -q test" } }]);
  });

  it("needs a testcase that ran: a created file whose only case was skipped observes nothing", () => {
    expect(runObservedNewTestFiles([run(SKIPPED_WINDOW_XML)], [NEW_TEST], ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
  });

  it("admits only the runs the graph's test-evidence policy admits", () => {
    const engineRun: TestEvidencePolicy = { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "d".repeat(64) };
    expect(runObservedNewTestFiles([run(JQWIK_EXAMPLES_XML)], [NEW_TEST], ROOT, engineRun)).toEqual([]);
    const admitted = run(JQWIK_EXAMPLES_XML, 0, { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "d".repeat(64) });
    expect(runObservedNewTestFiles([admitted], [NEW_TEST], ROOT, engineRun)).toHaveLength(1);
  });

  it("reads no declaration: a Vitest JUnit report credits a created TypeScript test file", () => {
    const vitest = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="0.31">
  <testsuite name="src/window.test.ts" timestamp="2026-11-30T10:00:00.000Z" hostname="ci" tests="2" failures="0" errors="0" skipped="0" time="0.01">
    <testcase classname="src/window.test.ts" name="window &gt; rejects late alerts" time="0.002"/>
    <testcase classname="src/window.test.ts" name="window &gt; accepts the edge" time="0.001"/>
  </testsuite>
</testsuites>`;
    expect(runObservedNewTestFiles([run(vitest)], ["src/window.test.ts"], ROOT, AGENT_COMMAND_EVIDENCE))
      .toEqual([{ file: "src/window.test.ts", ran: 2, run: { index: 0, command: "mvn -q test" } }]);
  });

  it("observes nothing without created files or without runs", () => {
    expect(runObservedNewTestFiles([run(JQWIK_EXAMPLES_XML)], [], ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
    expect(runObservedNewTestFiles([write(`${ROOT}/${NEW_TEST}`)], [NEW_TEST], ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
  });
});

const source = (path: string, content: string): JvmAnnotationSource => ({ path, content });

const FAST_TEST = source("src/test/java/dk/acme/support/FastTest.java", `
package dk.acme.support;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

/** A fast unit test: {@code @Test} with the "fast" tag. */
@Target({ElementType.METHOD, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@Tag("fast")
@Test
public @interface FastTest {
}
`);

const SMOKE_TEST = source("src/test/java/dk/acme/support/SmokeTest.java", `
package dk.acme.support;

@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME)
@FastTest
@interface SmokeTest {}
`);

const NOT_A_TEST = source("src/main/java/dk/acme/Audited.java", `
package dk.acme;

// @Test would make this a test annotation; it is only a comment here.
@Retention(RetentionPolicy.RUNTIME)
@Documented
public @interface Audited {
  String value() default "@Test";
}
`);

describe("testDefiningJvmAnnotations: JUnit Platform meta-annotations", () => {
  it("covers every JUnit Jupiter and jqwik test-defining annotation without any source", () => {
    for (const name of ["Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate", "Property", "Example"]) {
      expect(JVM_TEST_ANNOTATIONS.has(name)).toBe(true);
    }
    expect(testDefiningJvmAnnotations([])).toEqual(JVM_TEST_ANNOTATIONS);
  });

  it("adds a custom annotation meta-annotated with a test-defining one", () => {
    expect(testDefiningJvmAnnotations([FAST_TEST]).has("FastTest")).toBe(true);
  });

  it("follows meta-annotations transitively, in any source order", () => {
    expect(testDefiningJvmAnnotations([SMOKE_TEST, FAST_TEST]).has("SmokeTest")).toBe(true);
    expect(testDefiningJvmAnnotations([FAST_TEST, SMOKE_TEST]).has("SmokeTest")).toBe(true);
    expect(testDefiningJvmAnnotations([SMOKE_TEST]).has("SmokeTest")).toBe(false);
  });

  it("reads no annotation out of a comment or a string literal", () => {
    expect(testDefiningJvmAnnotations([NOT_A_TEST]).has("Audited")).toBe(false);
  });

  it("finds an annotation type nested in a class", () => {
    const nested = source("src/test/java/dk/acme/Suite.java", `
class Suite {
  @org.junit.jupiter.api.RepeatedTest(3)
  void unrelated() {}

  @Retention(RetentionPolicy.RUNTIME) @net.jqwik.api.Example
  @interface Case {}
}
`);
    expect(testDefiningJvmAnnotations([nested]).has("Case")).toBe(true);
    expect(testDefiningJvmAnnotations([nested]).has("unrelated")).toBe(false);
  });
});

/** A chain FastTest0 ← FastTest1 ← … where each is meta-annotated with the previous; FastTest0 with @Test. */
const chain = (length: number): JvmAnnotationSource[] =>
  Array.from({ length }, (_, index) => source(
    `src/test/java/Chain${index}.java`,
    `@Retention(RetentionPolicy.RUNTIME)\n@${index === 0 ? "Test" : `Chain${index - 1}`}\npublic @interface Chain${index} {}\n`,
  ));

describe("testDefiningJvmAnnotations — properties", () => {
  it("resolves a chain of any length in any order (order does not matter)", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 12 }).chain((length) => fc.tuple(fc.constant(length), fc.shuffledSubarray(chain(length), { minLength: length, maxLength: length }))),
      ([length, shuffled]) => {
        const resolved = testDefiningJvmAnnotations(shuffled);
        for (let index = 0; index < length; index += 1) expect(resolved.has(`Chain${index}`)).toBe(true);
      },
    ));
  });

  it("is monotone: more sources never remove a test-defining annotation", () => {
    const pool = [FAST_TEST, SMOKE_TEST, NOT_A_TEST, ...chain(4)];
    fc.assert(fc.property(fc.subarray(pool), fc.subarray(pool), (some, more) => {
      const fewer = testDefiningJvmAnnotations(some);
      const wider = testDefiningJvmAnnotations([...some, ...more]);
      for (const name of fewer) expect(wider.has(name)).toBe(true);
    }));
  });

  it("never loses the built-in annotations", () => {
    fc.assert(fc.property(fc.array(fc.string()), (texts) => {
      const resolved = testDefiningJvmAnnotations(texts.map((content, index) => source(`F${index}.java`, content)));
      for (const name of JVM_TEST_ANNOTATIONS) expect(resolved.has(name)).toBe(true);
    }));
  });
});
