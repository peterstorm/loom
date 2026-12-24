import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { classifyBaseline, classifyMutantRun, describeStoppedRun, verifiedMutationOf } from "../../src/core/owner-verification/outcome";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { mochaXunit, RUN_ROOT } from "../fixtures/mocha-report";

/** The matrix test as the plan declares it: repository-relative. */
const MATRIX = "engine/tests/core/rules.matrix.test.ts";
/** The same file as Vitest names it: relative to the runner's cwd (`engine/`). */
const REPORTED = "tests/core/rules.matrix.test.ts";

type Case = Readonly<{ classname: string; name: string; failure?: "AssertionError" | "Error"; skipped?: true }>;

function junit(cases: readonly Case[]): Uint8Array {
  const failures = cases.filter((testcase) => testcase.failure !== undefined).length;
  const skipped = cases.filter((testcase) => testcase.skipped).length;
  const body = cases.map((testcase) => `<testcase classname="${testcase.classname}" name="${testcase.name}">` +
    (testcase.failure === undefined ? "" : `<failure message="failed" type="${testcase.failure}">failed</failure>`) +
    (testcase.skipped ? "<skipped/>" : "") + "</testcase>");
  return new TextEncoder().encode([
    '<?xml version="1.0" encoding="UTF-8" ?>',
    `<testsuites name="vitest tests" tests="${cases.length}" failures="${failures}" errors="0">`,
    `<testsuite name="suite" tests="${cases.length}" failures="${failures}" errors="0" skipped="${skipped}">`,
    ...body,
    "</testsuite>",
    "</testsuites>",
  ].join("\n"));
}

const pass = (name: string, classname = REPORTED): Case => ({ classname, name: `matrix > ${name}` });
const fail = (name: string, classname = REPORTED): Case => ({ classname, name: `matrix > ${name}`, failure: "AssertionError" });
const COLLECTION: Case = { classname: REPORTED, name: REPORTED, failure: "Error" };

const exited = (cases: readonly Case[], exitCode: number | null = cases.some((testcase) => testcase.failure) ? 1 : 0, signal: string | null = null): MatrixTestRun =>
  ({ kind: "exited", exitCode, signal, report: { kind: "produced", bytes: junit(cases), runRoot: RUN_ROOT } });

const infrastructure = (kind: string) => ({ kind: "infrastructure", failure: { kind, detail: expect.any(String) } });

describe("describeStoppedRun", () => {
  it("says which limit ended the run", () => {
    expect(describeStoppedRun({ kind: "timed-out", elapsedMs: 61_000 })).toBe("exceeded its time limit after 61000 ms");
    expect(describeStoppedRun({ kind: "timed-out", elapsedMs: 61_000, cutByDeadline: true }))
      .toBe("exceeded its time limit after 61000 ms: the check's own deadline left it no more, so a longer runner timeout would not help");
    expect(describeStoppedRun({ kind: "out-of-memory", heldBytes: 23 * 1024 ** 3 })).toBe("was stopped, holding 23.0 GB while the machine ran out of memory");
  });
});

describe("classifyMutantRun", () => {
  it("AS-010: a failing non-collection testcase of the matrix test kills the mutant", () => {
    expect(classifyMutantRun(exited([pass("a"), fail("b")]), MATRIX)).toEqual({ kind: "killed" });
    expect(classifyMutantRun(exited([COLLECTION, fail("b")]), MATRIX)).toEqual({ kind: "killed" });
    // The report decides, not the exit code: a failing testcase kills even beside a signal.
    expect(classifyMutantRun(exited([fail("b")], null, "SIGTERM"), MATRIX)).toEqual({ kind: "killed" });
  });

  it("AS-011: a mutant against which every attributed testcase passes, exit 0, survives", () => {
    expect(classifyMutantRun(exited([pass("a"), pass("b")]), MATRIX)).toEqual({ kind: "survived" });
  });

  it("AS-012: only collection or import errors make the mutant invalid, naming them", () => {
    expect(classifyMutantRun(exited([COLLECTION]), MATRIX)).toEqual({ kind: "invalid", collectionErrors: [REPORTED] });
  });

  it("AS-013: a mutant whose run timed out is killed by timeout", () => {
    expect(classifyMutantRun({ kind: "timed-out", elapsedMs: 61_000 }, MATRIX)).toEqual({ kind: "timed-out" });
  });

  it("FR-013: testcases of other files are not attributed: they neither kill nor survive", () => {
    const other = "tests/other.test.ts";
    expect(classifyMutantRun(exited([fail("x", other), pass("a")], 0), MATRIX)).toEqual({ kind: "survived" });
    expect(classifyMutantRun(exited([fail("x", other)]), MATRIX)).toEqual(infrastructure("matrix-test-not-collected"));
  });

  it("FR-016: an absolute classname outside any known root is not attributed", () => {
    expect(classifyMutantRun(exited([pass("a", `/elsewhere/${REPORTED}`)]), MATRIX)).toEqual(infrastructure("matrix-test-not-collected"));
  });

  it("FR-016: a matrix test whose every testcase was skipped never survives", () => {
    const skipped: Case = { classname: REPORTED, name: "matrix > a", skipped: true };
    expect(classifyMutantRun(exited([skipped]), MATRIX)).toEqual(infrastructure("matrix-test-not-collected"));
    expect(classifyBaseline(exited([skipped]), MATRIX)).toEqual(infrastructure("matrix-test-not-collected"));
  });

  it("attributes a Bun report by each testcase's file attribute, whatever its describe-chain classname", () => {
    // Bun writes `classname` as the describe chain (empty at top level) and the
    // test file as `file`: attribution by classname would find no matrix testcase.
    const bun = (body: string, failures: number): MatrixTestRun => ({
      kind: "exited",
      exitCode: failures > 0 ? 1 : 0,
      signal: null,
      report: {
        kind: "produced",
        bytes: new TextEncoder().encode(
          `<testsuites name="bun test" tests="2" failures="${failures}">` +
          `<testsuite name="${REPORTED}" file="${REPORTED}" tests="2" failures="${failures}">${body}</testsuite></testsuites>`,
        ),
        runRoot: RUN_ROOT,
      },
    });
    const passing = `<testcase name="a" classname="matrix" file="${REPORTED}"/><testcase name="b" classname="" file="${REPORTED}"/>`;
    const killing = `<testcase name="a" classname="matrix" file="${REPORTED}"/>` +
      `<testcase name="b" classname="" file="${REPORTED}"><failure type="AssertionError"/></testcase>`;
    expect(classifyMutantRun(bun(passing, 0), MATRIX)).toEqual({ kind: "survived" });
    expect(classifyMutantRun(bun(killing, 1), MATRIX)).toEqual({ kind: "killed" });
  });

  it("attributes a Mocha report's absolute file attribute inside the run root, and only there", () => {
    // Mocha's xunit reporter writes `file` as an absolute path beneath the cwd it ran in.
    const mocha = (file: string, failure: boolean): MatrixTestRun => ({
      kind: "exited",
      exitCode: failure ? 1 : 0,
      signal: null,
      report: {
        kind: "produced",
        bytes: mochaXunit([{ file, name: "a", ...(failure ? { failure: "unimplemented: rule" } : {}) }]),
        runRoot: RUN_ROOT,
      },
    });
    expect(classifyMutantRun(mocha(`${RUN_ROOT}/${MATRIX}`, false), MATRIX)).toEqual({ kind: "survived" });
    expect(classifyMutantRun(mocha(`${RUN_ROOT}/${MATRIX}`, true), MATRIX)).toEqual({ kind: "killed" });
    expect(classifyBaseline(mocha(`${RUN_ROOT}/${MATRIX}`, false), MATRIX)).toEqual({ kind: "green" });
    // The same file beneath another root, or the run root's sibling, is never this run's matrix test.
    expect(classifyMutantRun(mocha(`/somewhere/else/${MATRIX}`, false), MATRIX)).toEqual(infrastructure("matrix-test-not-collected"));
    expect(classifyMutantRun(mocha(`${RUN_ROOT}-other/${MATRIX}`, false), MATRIX)).toEqual(infrastructure("matrix-test-not-collected"));
  });

  it("loom#280: a Java matrix test whose class failed outside its tests ran none of them: infrastructure naming the class and exception", () => {
    const java = "svc/src/test/java/com/acme/RulesMatrixTest.java";
    const surefire = (body: string, tests: number, errors: number): MatrixTestRun => ({
      kind: "exited",
      exitCode: 1,
      signal: null,
      report: {
        kind: "produced",
        bytes: new TextEncoder().encode(`<testsuite name="com.acme.RulesMatrixTest" tests="${tests}" errors="${errors}" failures="0">${body}</testsuite>`),
        runRoot: RUN_ROOT,
      },
    });
    const setup = '<testcase name="" classname="com.acme.RulesMatrixTest">' +
      '<error type="org.testcontainers.containers.ContainerLaunchException" message="Container startup failed for image postgres:16"/></testcase>';
    const notCollected = {
      kind: "infrastructure",
      failure: {
        kind: "matrix-test-not-collected",
        detail: "com.acme.RulesMatrixTest failed outside any one test (a class-level error): " +
          "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image postgres:16",
      },
    };
    expect(classifyMutantRun(surefire(setup, 1, 1), java)).toEqual(notCollected);
    expect(classifyBaseline(surefire(setup, 1, 1), java)).toEqual(notCollected);
    // A class-level error beside tests that did run (a failing @AfterAll) is the collection error it is: the tests decide.
    const teardown = `<testcase name="rule holds" classname="com.acme.RulesMatrixTest"><failure type="org.opentest4j.AssertionFailedError"/></testcase>${setup}`;
    expect(classifyMutantRun(surefire(teardown, 2, 2), java)).toEqual({ kind: "killed" });
    expect(classifyBaseline(surefire(teardown, 2, 2), java)).toEqual({
      kind: "red",
      failures: ["rule holds", expect.stringContaining("com.acme.RulesMatrixTest failed outside any one test (a class-level error)")],
    });
  });

  it("loom#264: a zero-test entry of the matrix test's own class is no executed testcase: alone it never survives", () => {
    const java = "svc/src/test/java/com/acme/RulesMatrixTest.java";
    const surefire = (body: string, tests: number): MatrixTestRun => ({
      kind: "exited",
      exitCode: 0,
      signal: null,
      report: {
        kind: "produced",
        bytes: new TextEncoder().encode(`<testsuite name="com.acme.RulesMatrixTest" tests="${tests}" errors="0" failures="0">${body}</testsuite>`),
        runRoot: RUN_ROOT,
      },
    });
    const zeroTest = '<testcase name="com.acme.RulesMatrixTest" classname="com.acme.RulesMatrixTest"/>';
    expect(classifyMutantRun(surefire(zeroTest, 1), java)).toEqual(infrastructure("matrix-test-not-collected"));
    expect(classifyBaseline(surefire(zeroTest, 1), java)).toEqual(infrastructure("matrix-test-not-collected"));
    // Beside one real passing test, the run is decided by that test alone.
    const withTest = `${zeroTest}<testcase name="rule holds" classname="com.acme.RulesMatrixTest"/>`;
    expect(classifyMutantRun(surefire(withTest, 2), java)).toEqual({ kind: "survived" });
    expect(classifyBaseline(surefire(withTest, 2), java)).toEqual({ kind: "green" });
  });

  it("FR-016: the spawn failure's message rides in the detail", () => {
    expect(classifyMutantRun({ kind: "spawn-failed", message: "ENOENT: bun" }, MATRIX))
      .toEqual({ kind: "infrastructure", failure: { kind: "spawn-failed", detail: expect.stringContaining("ENOENT: bun") } });
  });
});

describe("AD-7 table: every row, mutant and baseline", () => {
  const ROWS: readonly (readonly [string, MatrixTestRun, unknown, unknown])[] = [
    ["process timed out", { kind: "timed-out", elapsedMs: 60_000 }, { kind: "timed-out" }, infrastructure("baseline-timed-out")],
    ["process took the machine's memory", { kind: "out-of-memory", heldBytes: 23 * 1024 ** 3 }, { kind: "timed-out" }, infrastructure("baseline-timed-out")],
    ["spawn failed", { kind: "spawn-failed", message: "EACCES" }, infrastructure("spawn-failed"), infrastructure("spawn-failed")],
    ["report missing", { kind: "exited", exitCode: 0, signal: null, report: { kind: "missing" } }, infrastructure("report-missing"), infrastructure("report-missing")],
    ["report unreadable", { kind: "exited", exitCode: 0, signal: null, report: { kind: "unreadable", reason: "EISDIR" } }, infrastructure("report-unreadable"), infrastructure("report-unreadable")],
    ["report unparseable", { kind: "exited", exitCode: 1, signal: null, report: { kind: "produced", bytes: new TextEncoder().encode("{}"), runRoot: RUN_ROOT } }, infrastructure("report-unreadable"), infrastructure("report-unreadable")],
    ["failing non-collection testcase", exited([pass("a"), fail("b")]), { kind: "killed" }, { kind: "red", failures: ["matrix > b"] }],
    ["only collection errors", exited([COLLECTION]), { kind: "invalid", collectionErrors: [REPORTED] }, { kind: "red", failures: [REPORTED] }],
    ["zero attributed testcases", exited([pass("a", "tests/other.test.ts")]), infrastructure("matrix-test-not-collected"), infrastructure("matrix-test-not-collected")],
    ["all pass, exit 0", exited([pass("a"), pass("b")]), { kind: "survived" }, { kind: "green" }],
    ["all pass, non-zero exit", exited([pass("a")], 2), infrastructure("exit-unexplained-by-report"), infrastructure("exit-unexplained-by-report")],
    ["all pass, signal", exited([pass("a")], null, "SIGKILL"), infrastructure("exit-unexplained-by-report"), infrastructure("exit-unexplained-by-report")],
  ];

  it.each(ROWS)("FR-013: FR-016: %s", (_row, run, mutant, baseline) => {
    expect(classifyMutantRun(run, MATRIX)).toEqual(mutant);
    expect(classifyBaseline(run, MATRIX)).toEqual(baseline);
  });

  it("FR-008: a red baseline names every failing testcase, collection errors included", () => {
    expect(classifyBaseline(exited([COLLECTION, fail("b"), pass("c")]), MATRIX)).toEqual({ kind: "red", failures: [REPORTED, "matrix > b"] });
  });
});

describe("verifiedMutationOf", () => {
  const SURVIVOR = { mutantId: "d".repeat(64), operator: "boolean-literal-flip", line: 3, column: 12, original: "true", replacement: "false" } as const;

  it("AS-013: derives generated from killed, timed out, invalid and survivors", () => {
    expect(verifiedMutationOf({ killed: 2, timedOut: 1, invalid: 3, survivors: [SURVIVOR], unmutated: 4, ownerChangedInWave: true }))
      .toEqual({ ok: true, value: { kind: "verified", generated: 7, killed: 2, timedOut: 1, invalid: 3, survivors: [SURVIVOR], unmutated: 4, ownerChangedInWave: true } });
  });

  it("AS-014: an owner changed in the Wave with no mutable construct verifies with zero mutants", () => {
    expect(verifiedMutationOf({ killed: 0, timedOut: 0, invalid: 0, survivors: [], unmutated: 0, ownerChangedInWave: true }))
      .toEqual({ ok: true, value: { kind: "verified", generated: 0, killed: 0, timedOut: 0, invalid: 0, survivors: [], unmutated: 0, ownerChangedInWave: true } });
  });

  it("AS-014: an unchanged owner refuses any generated or unmutated mutant", () => {
    expect(verifiedMutationOf({ killed: 0, timedOut: 1, invalid: 0, survivors: [], unmutated: 0, ownerChangedInWave: false }))
      .toEqual({ ok: false, error: { kind: "mutants-without-owner-change", generated: 1, unmutated: 0 } });
    expect(verifiedMutationOf({ killed: 0, timedOut: 0, invalid: 0, survivors: [], unmutated: 5, ownerChangedInWave: false }))
      .toEqual({ ok: false, error: { kind: "mutants-without-owner-change", generated: 0, unmutated: 5 } });
  });

  it("FR-016: refuses generated mutants that are all invalid: such a run carries no mutation evidence", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 40 }), (invalid, unmutated) => {
      expect(verifiedMutationOf({ killed: 0, timedOut: 0, invalid, survivors: [], unmutated, ownerChangedInWave: true }))
        .toEqual({ ok: false, error: { kind: "no-valid-mutants", generated: invalid } });
    }), { numRuns: 50 });
    expect(verifiedMutationOf({ killed: 0, timedOut: 1, invalid: 3, survivors: [], unmutated: 0, ownerChangedInWave: true }).ok).toBe(true);
    expect(verifiedMutationOf({ killed: 0, timedOut: 0, invalid: 3, survivors: [SURVIVOR], unmutated: 0, ownerChangedInWave: true }).ok).toBe(true);
  });

  it("FR-012: refuses the first count that is not a non-negative integer, in field order", () => {
    expect(verifiedMutationOf({ killed: -1, timedOut: 0.5, invalid: 0, survivors: [], unmutated: 0, ownerChangedInWave: true }))
      .toEqual({ ok: false, error: { kind: "count-not-a-count", field: "killed", value: -1 } });
    expect(verifiedMutationOf({ killed: 0, timedOut: 0, invalid: 0, survivors: [], unmutated: Number.POSITIVE_INFINITY, ownerChangedInWave: true }))
      .toEqual({ ok: false, error: { kind: "count-not-a-count", field: "unmutated", value: Number.POSITIVE_INFINITY } });
  });
});
