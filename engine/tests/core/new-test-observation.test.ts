import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  analyzeNewTests,
  decideModifiedTestFiles,
  decideNewTestEvidence,
  ranTestcaseCount,
  runObservedNewTestFiles,
  type JvmAnnotationSourcesRead,
  type NewTestObservationInput,
} from "../../src/core/new-test-observation";
import { createdDiffFiles, modifiedDiffFiles, type CreatedFile, type ModifiedFile } from "../../src/core/new-test-source-text";
import {
  parseTestcaseIdentity,
  type ArmObservation,
  type ObservedOutcome,
  type TestcaseComparison,
} from "../../src/core/testcase-comparison";
import { readTestReportText, testRunSummary } from "../../src/core/structured-test-report";
import { AGENT_COMMAND_EVIDENCE, type TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../src/machine/types";
import { createdPatch, modifiedPatch } from "../fixtures/git-patch";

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

/** A created file reaches the run rule only from the diff that creates it. */
const created = (...paths: string[]): readonly CreatedFile[] =>
  createdDiffFiles(paths.map((path) => createdPatch(path, "class Fixture {}")).join("\n"));

describe("runObservedNewTestFiles: new tests decided from the run (ADR-0112)", () => {
  it("credits T57's jqwik @Example cases in a created test file, whatever annotation declares them", () => {
    const observed = runObservedNewTestFiles(
      [write(`${ROOT}/${NEW_TEST}`), run(JQWIK_EXAMPLES_XML)],
      created(NEW_TEST),
      ROOT,
      AGENT_COMMAND_EVIDENCE,
    );
    expect(observed).toEqual([{ file: NEW_TEST, ran: 4, run: { index: 1, command: "mvn -q test" } }]);
  });

  it("never credits a test file that existed at the baseline: its testcases may all be old", () => {
    const observed = runObservedNewTestFiles(
      [write(`${ROOT}/${EXISTING_TEST}`), run(JUPITER_ROUTER_XML)],
      created(NEW_TEST),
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
    const observed = runObservedNewTestFiles([run(merged)], created(NEW_TEST), ROOT, AGENT_COMMAND_EVIDENCE);
    expect(observed).toEqual([{ file: NEW_TEST, ran: 4, run: { index: 0, command: "mvn -q test" } }]);
  });

  it("needs a run of the final bytes: a run before the last write to the file observes nothing", () => {
    const observed = runObservedNewTestFiles(
      [run(JQWIK_EXAMPLES_XML), write(`${ROOT}/${NEW_TEST}`)],
      created(NEW_TEST),
      ROOT,
      AGENT_COMMAND_EVIDENCE,
    );
    expect(observed).toEqual([]);
  });

  it("needs the file's testcases green: a failing run is no observation, a later green one is", () => {
    const events = [write(`${ROOT}/${NEW_TEST}`), run(FAILING_WINDOW_XML, 1)];
    expect(runObservedNewTestFiles(events, created(NEW_TEST), ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
    expect(runObservedNewTestFiles([...events, run(JQWIK_EXAMPLES_XML)], created(NEW_TEST), ROOT, AGENT_COMMAND_EVIDENCE))
      .toEqual([{ file: NEW_TEST, ran: 4, run: { index: 2, command: "mvn -q test" } }]);
  });

  it("needs a testcase that ran: a created file whose only case was skipped observes nothing", () => {
    expect(runObservedNewTestFiles([run(SKIPPED_WINDOW_XML)], created(NEW_TEST), ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
  });

  it("admits only the runs the graph's test-evidence policy admits", () => {
    const engineRun: TestEvidencePolicy = { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "d".repeat(64) };
    expect(runObservedNewTestFiles([run(JQWIK_EXAMPLES_XML)], created(NEW_TEST), ROOT, engineRun)).toEqual([]);
    const admitted = run(JQWIK_EXAMPLES_XML, 0, { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "d".repeat(64) });
    expect(runObservedNewTestFiles([admitted], created(NEW_TEST), ROOT, engineRun)).toHaveLength(1);
  });

  it("reads no declaration: a Vitest JUnit report credits a created TypeScript test file", () => {
    const vitest = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="0.31">
  <testsuite name="src/window.test.ts" timestamp="2026-11-30T10:00:00.000Z" hostname="ci" tests="2" failures="0" errors="0" skipped="0" time="0.01">
    <testcase classname="src/window.test.ts" name="window &gt; rejects late alerts" time="0.002"/>
    <testcase classname="src/window.test.ts" name="window &gt; accepts the edge" time="0.001"/>
  </testsuite>
</testsuites>`;
    expect(runObservedNewTestFiles([run(vitest)], created("src/window.test.ts"), ROOT, AGENT_COMMAND_EVIDENCE))
      .toEqual([{ file: "src/window.test.ts", ran: 2, run: { index: 0, command: "mvn -q test" } }]);
  });

  it("observes nothing without created files or without runs", () => {
    expect(runObservedNewTestFiles([run(JQWIK_EXAMPLES_XML)], [], ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
    expect(runObservedNewTestFiles([write(`${ROOT}/${NEW_TEST}`)], created(NEW_TEST), ROOT, AGENT_COMMAND_EVIDENCE)).toEqual([]);
  });
});

describe("ranTestcaseCount: a run observes new tests only when one ran", () => {
  it("admits exactly the whole counts of at least one", () => {
    fc.assert(fc.property(fc.integer({ min: -1_000, max: 1_000 }), (ran) => {
      expect(ranTestcaseCount(ran)).toBe(ran >= 1 ? ran : null);
    }));
    expect(ranTestcaseCount(1.5)).toBeNull();
    expect(ranTestcaseCount(Number.NaN)).toBeNull();
    expect(ranTestcaseCount(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

/** A supplier that counts its calls, so a test can pin when the declarations are read. */
function countingSupplier(read: JvmAnnotationSourcesRead): Readonly<{ supply: () => JvmAnnotationSourcesRead; calls: () => number }> {
  let calls = 0;
  return {
    supply: () => {
      calls += 1;
      return read;
    },
    calls: () => calls,
  };
}

const NO_DECLARATIONS: JvmAnnotationSourcesRead = { ok: true, sources: [], unread: [] };
const FAST_TEST_SOURCE = {
  path: "src/test/java/dk/acme/support/FastTest.java",
  content: "@Retention(RUNTIME)\n@Test\npublic @interface FastTest {}\n",
};
const FAST_TEST_DECLARATION: JvmAnnotationSourcesRead = { ok: true, sources: [FAST_TEST_SOURCE], unread: [] };

const sourceTextInput = (diff: string): NewTestObservationInput =>
  ({ diff, requirement: { kind: "required" }, createdFiles: [], modifiedFiles: [], baselineRevision: null, runs: null });

describe("decideNewTestEvidence: the two-pass widening (ADR-0112)", () => {
  const customAnnotated = modifiedPatch(EXISTING_TEST, "  @FastTest", "  void routesByTenant() {", "    assertThat(route).isEqualTo(EU);");

  it("decides from the built-in annotations without reading any declaration", () => {
    const supplier = countingSupplier(FAST_TEST_DECLARATION);
    const decided = decideNewTestEvidence(
      sourceTextInput(modifiedPatch(EXISTING_TEST, "  @RepeatedTest(3)", "  void retries() {", "    assertThat(r).isTrue();")),
      supplier.supply,
    );
    expect(decided).toMatchObject({ ok: true, value: { kind: "written" } });
    expect(supplier.calls()).toBe(0);
  });

  it("reads no declaration when no added Java test line applies an unknown annotation", () => {
    const supplier = countingSupplier(FAST_TEST_DECLARATION);
    const stub = decideNewTestEvidence(sourceTextInput(modifiedPatch(EXISTING_TEST, "  @Test", "  void stub() {}")), supplier.supply);
    expect(stub).toMatchObject({ ok: true, value: { kind: "not-written", evidence: "1 test methods but 0 assertions (empty stubs?)" } });
    expect(supplier.calls()).toBe(0);
  });

  it("widens to the repository's meta-annotations once, when the built-in pass leaves new tests unobserved", () => {
    const supplier = countingSupplier(FAST_TEST_DECLARATION);
    expect(decideNewTestEvidence(sourceTextInput(customAnnotated), supplier.supply)).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: "1 new test methods, 1 assertions (java: 1 test-defining annotations)" },
    });
    expect(supplier.calls()).toBe(1);
  });

  it("returns the unreadable declarations as an error, never as a verdict", () => {
    expect(decideNewTestEvidence(sourceTextInput(customAnnotated), () => ({ ok: false, error: "git grep failed" }))).toEqual({
      ok: false,
      error: { kind: "annotation-sources-unreadable", message: "git grep failed" },
    });
  });

  it("reads nothing for a waived requirement", () => {
    const supplier = countingSupplier({ ok: false, error: "must not be read" });
    const decided = decideNewTestEvidence(
      { ...sourceTextInput(customAnnotated), requirement: { kind: "waived", reason: "documentation-only" } },
      supplier.supply,
    );
    expect(decided).toEqual({
      ok: true,
      value: { kind: "not-written", written: false, evidence: "verification_policy.new_tests waived: documentation-only" },
    });
    expect(supplier.calls()).toBe(0);
  });

  it("decides a created file from its trusted run, whatever annotation declares its tests, without reading any declaration", () => {
    const supplier = countingSupplier({ ok: false, error: "must not be read" });
    const diff = createdPatch(NEW_TEST, "class AlertWindowTest {", "  @Edge", "  void late() {", "    assertThat(late).isTrue();", "  }", "}");
    const decided = decideNewTestEvidence(
      {
        diff,
        requirement: { kind: "required" },
        createdFiles: createdDiffFiles(diff),
        modifiedFiles: [],
        baselineRevision: null,
        runs: { events: [run(JQWIK_EXAMPLES_XML)], repositoryRoot: ROOT, policy: AGENT_COMMAND_EVIDENCE },
      },
      supplier.supply,
    );
    expect(decided).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: `4 new testcases ran and passed in a trusted run (${NEW_TEST}: 4), 1 assertions` },
    });
    expect(supplier.calls()).toBe(0);
  });

  it("is monotone in the declarations it reads: more sources never un-observe a new test", () => {
    const declarations = [
      { path: "A.java", content: "@Test\n@interface FastTest {}\n" },
      { path: "B.java", content: "@FastTest\n@interface SmokeTest {}\n" },
      { path: "C.java", content: "@Documented\n@interface Audited {}\n" },
    ];
    const diffs = ["FastTest", "SmokeTest", "Audited", "Edge"].map((name) =>
      modifiedPatch(EXISTING_TEST, `  @${name}`, "  void routes() {", "    assertThat(route).isEqualTo(EU);"));
    fc.assert(fc.property(fc.subarray(declarations), fc.subarray(declarations), fc.constantFrom(...diffs), (some, more, diff) => {
      const read = (sources: typeof declarations) => (): JvmAnnotationSourcesRead => ({ ok: true, sources, unread: [] });
      const fewer = decideNewTestEvidence(sourceTextInput(diff), read(some));
      const wider = decideNewTestEvidence(sourceTextInput(diff), read([...some, ...more]));
      if (fewer.ok && fewer.value.written) expect(wider).toMatchObject({ ok: true, value: { written: true } });
    }));
  });

  it("names unread declarations only on the verdict they could have changed", () => {
    const unread: JvmAnnotationSourcesRead = {
      ok: true,
      sources: [],
      unread: [{ path: "src/test/java/Generated.java", reason: "over-read-budget" }],
    };
    expect(decideNewTestEvidence(sourceTextInput(customAnnotated), () => unread)).toMatchObject({
      ok: true,
      value: {
        written: false,
        evidence: "no test declarations found in modified files; annotation declarations left unread, so a test annotation " +
          "they declare is not counted: src/test/java/Generated.java (over the read budget)",
      },
    });
    expect(decideNewTestEvidence(sourceTextInput(customAnnotated), () => ({ ...unread, sources: [FAST_TEST_SOURCE] })))
      .toMatchObject({ ok: true, value: { written: true, evidence: "1 new test methods, 1 assertions (java: 1 test-defining annotations)" } });
  });

  it("matches the source-text verdict of analyzeNewTests when no run observed anything and no declaration is needed", () => {
    const diff = modifiedPatch(EXISTING_TEST, "  @Example", "  void edge() {", "    assertThat(edge).isTrue();");
    expect(decideNewTestEvidence(sourceTextInput(diff), countingSupplier(NO_DECLARATIONS).supply))
      .toEqual({ ok: true, value: analyzeNewTests(diff, { kind: "required" }) });
  });
});

// --- A modified file: its run against its baseline run (ADR-0118) ---

const START_SHA = "5".repeat(40);
const ROUTER = "dk.acme.alert.AlertRouterTest";

/** One arm as the receipt records it: each name the router class's testcase, passed unless the entry says otherwise. */
const arm = (...entries: readonly (string | readonly [string, ObservedOutcome])[]): ArmObservation => ({
  kind: "observed",
  testcases: entries.map((entry) => {
    const [name, outcome] = typeof entry === "string" ? [entry, "passed" as const] : entry;
    const identity = parseTestcaseIdentity(`${ROUTER}#${name}`);
    if (identity === null) throw new Error("fixture names are never blank");
    return { identity, outcome };
  }),
});

const BASELINE_ROUTER = arm("routesByTenant", "retries()[1]", "retries()[2]");

const comparison = (current: ArmObservation, overrides: Partial<TestcaseComparison> = {}): TestcaseComparison =>
  ({ file: EXISTING_TEST, baselineRevision: START_SHA, baseline: BASELINE_ROUTER, current, ...overrides });

/** The router class's Surefire report after the change, one more testcase per name given. */
const routerXml = (...added: readonly (readonly [string, "passed" | "skipped"])[]): string => JUPITER_ROUTER_XML
  .replace('tests="3"', `tests="${3 + added.length}"`)
  .replace('skipped="0"', `skipped="${added.filter(([, outcome]) => outcome === "skipped").length}"`)
  .replace("</testsuite>", `${added.map(([name, outcome]) =>
    `  <testcase name="${name}" classname="${ROUTER}" time="0.001">${outcome === "skipped" ? '<skipped message="@Disabled"/>' : ""}</testcase>\n`).join("")}</testsuite>`);

const ENGINE = { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "e".repeat(64) } as const;

/** An engine run that compared the modified file with its baseline. */
function comparedRun(xml: string, comparisons: readonly TestcaseComparison[]): Evidence {
  const plain = run(xml, 0, ENGINE);
  if (plain.kind !== "TestRun") throw new Error("unreachable");
  return { ...plain, testcases: comparisons };
}

const modified = (diff: string): readonly ModifiedFile[] => modifiedDiffFiles(diff);

const decide = (diff: string, events: readonly Evidence[], baselineRevision: string | null = START_SHA) =>
  decideNewTestEvidence(
    {
      diff,
      requirement: { kind: "required" },
      createdFiles: createdDiffFiles(diff),
      modifiedFiles: modified(diff),
      baselineRevision,
      runs: { events, repositoryRoot: ROOT, policy: ENGINE },
    },
    countingSupplier(NO_DECLARATIONS).supply,
  );

describe("loom#297 acceptance: a modified test file is decided by what the runner executed", () => {
  it("counts a test in a form no grammar knows when the trusted run executed it beyond its baseline run", () => {
    const diff = modifiedPatch(EXISTING_TEST, "  @Edge", "  void escalates() {", "    assertThat(route).isEqualTo(EU);", "  }");
    // Source text alone cannot see it: @Edge is no annotation any grammar or declaration names.
    expect(decideNewTestEvidence(sourceTextInput(diff), countingSupplier(NO_DECLARATIONS).supply))
      .toMatchObject({ ok: true, value: { written: false } });
    const current = arm("routesByTenant", "retries()[1]", "retries()[2]", "escalates");
    expect(decide(diff, [write(`${ROOT}/${EXISTING_TEST}`), comparedRun(routerXml(["escalates", "passed"]), [comparison(current)])])).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: `1 new testcases ran and passed in a trusted run (${EXISTING_TEST}: 1 beyond its baseline run (${ROUTER}#escalates)), 1 assertions`,
      },
    });
  });

  it("does not count a declaration-looking line the runner never executed", () => {
    const diff = modifiedPatch(EXISTING_TEST, "  @Test", "  @Disabled(\"flaky\")", "  void later() {", "    assertThat(route).isEqualTo(EU);", "  }");
    // Source text alone credits it: it reads `@Test`, not whether anything ran.
    expect(decideNewTestEvidence(sourceTextInput(diff), countingSupplier(NO_DECLARATIONS).supply))
      .toMatchObject({ ok: true, value: { written: true } });
    const current = arm("routesByTenant", "retries()[1]", "retries()[2]", ["later", "skipped"]);
    expect(decide(diff, [comparedRun(routerXml(["later", "skipped"]), [comparison(current)])])).toEqual({
      ok: true,
      value: {
        kind: "not-written",
        written: false,
        evidence: "no test declarations found in modified files outside those a trusted run compared; " +
          `the trusted run compared each with its baseline run and found no new testcase it ran: ${EXISTING_TEST} ` +
          "(3 testcases at the baseline, 4 now)",
      },
    });
  });

  it("does not count a declaration in a class the runner never collected: the arms hold the same testcases", () => {
    const diff = modifiedPatch(EXISTING_TEST, "  static class Unreached {", "    @Test void ghost() { assertThat(1).isOne(); }", "  }");
    const decided = decide(diff, [comparedRun(JUPITER_ROUTER_XML, [comparison(BASELINE_ROUTER)])]);
    expect(decided).toMatchObject({ ok: true, value: { written: false, evidence: expect.stringContaining("(3 testcases at the baseline, 3 now)") } });
  });
});

describe("decideModifiedTestFiles: each modified file's decision and its typed fallback (ADR-0118)", () => {
  const file = modified(modifiedPatch(EXISTING_TEST, "  void x() {}"));
  const grown = arm("routesByTenant", "retries()[1]", "retries()[2]", "escalates");
  const evidence = (events: readonly Evidence[]) => ({ events, repositoryRoot: ROOT, policy: ENGINE });

  it("credits the testcases the run added beyond its baseline, from the first passing run that compared the file", () => {
    const events = [run(JUPITER_ROUTER_XML, 0, ENGINE), comparedRun(routerXml(["escalates", "passed"]), [comparison(grown)])];
    expect(decideModifiedTestFiles(evidence(events), file, START_SHA)).toEqual([{
      kind: "run-observed", file: EXISTING_TEST, credited: 1, newRan: [`${ROUTER}#escalates`], run: { index: 1, command: "mvn -q test" },
    }]);
  });

  it.each<[string, readonly Evidence[], string | null, unknown]>([
    ["no trusted run passed it", [], START_SHA, { kind: "no-trusted-passing-run" }],
    ["only a run before the last write to it compared it",
      [comparedRun(routerXml(["escalates", "passed"]), [comparison(grown)]), write(`${ROOT}/${EXISTING_TEST}`)], START_SHA, { kind: "no-trusted-passing-run" }],
    ["a run passed it but compared nothing", [run(JUPITER_ROUTER_XML, 0, ENGINE)], START_SHA, { kind: "no-baseline-arm" }],
    ["the Task records no start_sha", [comparedRun(routerXml(["escalates", "passed"]), [comparison(grown)])], null, { kind: "no-baseline-revision" }],
    ["the arm ran another revision", [comparedRun(routerXml(["escalates", "passed"]), [comparison(grown, { baselineRevision: "6".repeat(40) })])],
      START_SHA, { kind: "baseline-revision-mismatch", revision: "6".repeat(40) }],
    ["the baseline arm did not collect it", [comparedRun(routerXml(["escalates", "passed"]), [comparison(grown, { baseline: { kind: "unobserved", reason: "not-collected" } })])],
      START_SHA, { kind: "arm-unobserved", arm: "baseline", reason: "not-collected" }],
    ["the current arm reported no identities", [comparedRun(routerXml(["escalates", "passed"]), [comparison({ kind: "unobserved", reason: "identities-unreported" })])],
      START_SHA, { kind: "arm-unobserved", arm: "current", reason: "identities-unreported" }],
  ])("falls back to source text when %s", (_label, events, revision, fallback) => {
    expect(decideModifiedTestFiles(evidence(events), file, revision)).toEqual([{ kind: "source-text", file: EXISTING_TEST, fallback }]);
  });

  it("falls back for every file without a ledger", () => {
    expect(decideModifiedTestFiles(null, file, START_SHA)).toEqual([{ kind: "source-text", file: EXISTING_TEST, fallback: { kind: "no-trusted-passing-run" } }]);
  });

  it("names a fallback a passing run could not resolve, and lets source text decide the file", () => {
    const diff = modifiedPatch(EXISTING_TEST, "  @Test", "  void escalates() {", "    assertThat(route).isEqualTo(EU);");
    expect(decide(diff, [run(routerXml(["escalates", "passed"]), 0, ENGINE)])).toMatchObject({
      ok: true, value: { written: true, evidence: "1 new test methods, 1 assertions (java: 1 test-defining annotations)" },
    });
    const stub = modifiedPatch(EXISTING_TEST, "  @Edge", "  void escalates() {", "    assertThat(route).isEqualTo(EU);");
    expect(decide(stub, [run(routerXml(["escalates", "passed"]), 0, ENGINE)])).toMatchObject({
      ok: true,
      value: {
        written: false,
        evidence: "no test declarations found in modified files; source text decided, as no run compared them with their baseline: " +
          `${EXISTING_TEST} (no passing run ran its baseline)`,
      },
    });
  });

  it("judges a created file and a modified file from their runs together, reading neither's source text", () => {
    const diff = [
      createdPatch(NEW_TEST, "class AlertWindowTest {", "  @Example void late() { assertThat(late).isTrue(); }", "}"),
      modifiedPatch(EXISTING_TEST, "  @Test", "  void escalates() {", "    assertThat(route).isEqualTo(EU);"),
    ].join("\n");
    const merged = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
${JQWIK_EXAMPLES_XML.replace(/<\?xml[^>]*>\n/, "")}
${routerXml(["escalates", "passed"]).replace(/<\?xml[^>]*>\n/, "")}
</testsuites>`;
    expect(decide(diff, [comparedRun(merged, [comparison(grown)])])).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: `5 new testcases ran and passed in a trusted run (${NEW_TEST}: 4; ${EXISTING_TEST}: 1 beyond its baseline run (${ROUTER}#escalates)), 2 assertions`,
      },
    });
  });
});
