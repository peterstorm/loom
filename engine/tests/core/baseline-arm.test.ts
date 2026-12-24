/**
 * The baseline arm (ADR-0118), the helper's side: how a reported name becomes
 * a bounded testcase identity, how an arm's report becomes the file's
 * identities, which files a green `helper run-tests` run pays a baseline arm
 * for, and how that arm's run is read.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  armObservationOf,
  armsTheRunPassed,
  baselineArmObservation,
  baselineArmOf,
  baselineArmPlan,
  testcaseIdentity,
} from "../../src/core/baseline-arm";
import { MAX_RECORDED_TESTCASES } from "../../src/core/testcase-comparison";
import { readTestReportText, testRunSummary } from "../../src/core/structured-test-report";
import { parseRunRoot } from "../../src/core/report-run-root";
import type { Task } from "../../src/types";
import { executingGraphFixture, graphFixture, taskFixture, type TaskFixtureInput } from "../fixtures/task-lifecycle";
import { gitSha } from "../fixtures/git-sha";

const ROOT = "/work/alert-bridge";
const ROUTER_TEST = "src/test/java/dk/acme/alert/AlertRouterTest.java";
const WINDOW_TS = "src/window.test.ts";

const vitestJson = (testResults: unknown): string => JSON.stringify({
  numTotalTests: 2, numPassedTests: 1, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0, testResults,
});

const junit = (...cases: readonly string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?><testsuite name="s" tests="${cases.length}">${cases.join("")}</testsuite>`;
const testcase = (classname: string, name: string, body = ""): string => `<testcase classname="${classname}" name="${name}">${body}</testcase>`;

describe("testcaseIdentity: a reported name as the ledger records it", () => {
  it("refuses a blank name", () => {
    expect(testcaseIdentity("")).toBeNull();
    expect(testcaseIdentity("   ")).toBeNull();
  });

  it("keeps a name of at most 200 characters exactly", () => {
    fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 200 }).filter((name) => name.trim() !== ""), (name) => {
      expect(testcaseIdentity(name)).toBe(name);
    }));
  });

  it("bounds a longer name, keeping it deterministic and telling apart names that share a prefix", () => {
    fc.assert(fc.property(fc.string({ minLength: 201, maxLength: 600 }), fc.string({ minLength: 1, maxLength: 20 }), (name, suffix) => {
      const identity = testcaseIdentity(name);
      expect(identity).not.toBeNull();
      expect((identity as string).length).toBeLessThanOrEqual(200);
      expect(testcaseIdentity(name)).toBe(identity);
      expect(testcaseIdentity(`${name}${suffix}`)).not.toBe(identity);
    }));
  });
});

describe("armObservationOf: one arm's report as the file's testcase identities", () => {
  it("names a JUnit testcase by its classname and name, keeping its outcome, and only the file's own", () => {
    const read = readTestReportText(junit(
      testcase("dk.acme.alert.AlertRouterTest", "routesByTenant"),
      testcase("dk.acme.alert.AlertRouterTest", "retries()[1]", "<skipped/>"),
      testcase("dk.acme.alert.AlertWindowTest", "late"),
    ));
    expect(armObservationOf(read, ROUTER_TEST, ROOT)).toEqual({
      kind: "observed",
      testcases: [
        { identity: "dk.acme.alert.AlertRouterTest#routesByTenant", outcome: "passed" },
        { identity: "dk.acme.alert.AlertRouterTest#retries()[1]", outcome: "skipped" },
      ],
    });
  });

  it("reads an absolute classname against the arm's own root, so two arms in two roots agree", () => {
    const at = (root: string) =>
      armObservationOf(readTestReportText(junit(testcase(`${root}/${WINDOW_TS}`, "window &gt; late"))), WINDOW_TS, root);
    expect(at(ROOT)).toEqual({ kind: "observed", testcases: [{ identity: `${WINDOW_TS}#window > late`, outcome: "passed" }] });
    expect(at("/tmp/loom-isolated-worktree")).toEqual(at(ROOT));
  });

  it("names a Vitest JSON assertion by its fullName", () => {
    const read = readTestReportText(vitestJson([{
      name: `${ROOT}/${WINDOW_TS}`,
      status: "passed",
      assertionResults: [
        { status: "passed", title: "late", fullName: "window late", ancestorTitles: ["window"], failureMessages: [] },
        { status: "skipped", title: "edge", fullName: "window edge", ancestorTitles: ["window"], failureMessages: [] },
      ],
    }]));
    expect(armObservationOf(read, WINDOW_TS, ROOT)).toEqual({
      kind: "observed",
      testcases: [{ identity: "window late", outcome: "passed" }, { identity: "window edge", outcome: "skipped" }],
    });
  });

  it("is identities-unreported for a Vitest assertion without a fullName, and for a report that is none", () => {
    const read = readTestReportText(vitestJson([{
      name: `${ROOT}/${WINDOW_TS}`,
      status: "passed",
      assertionResults: [{ status: "passed", title: "late", ancestorTitles: [], failureMessages: [] }],
    }]));
    expect(armObservationOf(read, WINDOW_TS, ROOT)).toEqual({ kind: "unobserved", reason: "identities-unreported" });
    expect(armObservationOf(readTestReportText("not a report"), WINDOW_TS, ROOT)).toEqual({ kind: "unobserved", reason: "identities-unreported" });
  });

  it("is not-attributed when the report names the file in no form attribution maps, as pytest's class-qualified classname", () => {
    const read = readTestReportText(junit(testcase("tests.test_window.TestWindow", "test_late")));
    expect(armObservationOf(read, "tests/test_window.py", ROOT)).toEqual({ kind: "unobserved", reason: "not-attributed" });
  });

  it("is not-collected when the file failed to load or its class failed to set up", () => {
    const collection = readTestReportText(junit(testcase(WINDOW_TS, WINDOW_TS, "<failure/>"), testcase(WINDOW_TS, "late")));
    expect(armObservationOf(collection, WINDOW_TS, ROOT)).toEqual({ kind: "unobserved", reason: "not-collected" });
    const classLevel = readTestReportText(junit(testcase("dk.acme.alert.AlertRouterTest", "", "<error/>")));
    expect(armObservationOf(classLevel, ROUTER_TEST, ROOT)).toEqual({ kind: "unobserved", reason: "not-collected" });
  });

  it("observes a file whose only entry is a zero-test one with no testcases", () => {
    const read = readTestReportText(junit(testcase(WINDOW_TS, WINDOW_TS)));
    expect(armObservationOf(read, WINDOW_TS, ROOT)).toEqual({ kind: "observed", testcases: [] });
  });

  it("is over-budget past the recorded bound, naming none", () => {
    const many = Array.from({ length: MAX_RECORDED_TESTCASES + 1 }, (_, index) => testcase(WINDOW_TS, `case ${index}`));
    expect(armObservationOf(readTestReportText(junit(...many)), WINDOW_TS, ROOT)).toEqual({ kind: "unobserved", reason: "over-budget" });
  });
});

describe("baselineArmPlan: which named files get a baseline arm", () => {
  const START = "3".repeat(40);
  const IMPL = "src/window.ts";
  const declaring = (id: string, overrides: Partial<TaskFixtureInput> = {}): Task => taskFixture({
    id,
    description: id,
    agent: "code-implementer-agent",
    wave: 1,
    depends_on: [],
    file_list: [IMPL, WINDOW_TS],
    spec_anchors: [],
    new_tests_required: true,
    start_sha: START,
    ...overrides,
  });
  /** The Tasks as the State File holds them, each under its own implementation attempt. */
  const executing = (...tasks: readonly Task[]): readonly Task[] =>
    executingGraphFixture(graphFixture(tasks), tasks.map(({ id }) => id)).tasks;

  it("names a file the one executing Task owing new tests declares, at that Task's start_sha", () => {
    expect(baselineArmPlan(executing(declaring("T1")), [WINDOW_TS, "./src/other.test.ts"])).toEqual([{ file: WINDOW_TS, revision: START }]);
  });

  it("names it through files_modified too, and through a ./ spelling", () => {
    const tasks = executing(declaring("T1", { file_list: [IMPL], files_modified: [WINDOW_TS] }));
    expect(baselineArmPlan(tasks, [`./${WINDOW_TS}`])).toEqual([{ file: `./${WINDOW_TS}`, revision: START }]);
  });

  it.each<[string, readonly Task[]]>([
    ["no executing Task declares it", graphFixture([declaring("T1")]).tasks],
    ["two executing Tasks declare it", executing(declaring("T1"), declaring("T2"))],
    ["its Task owes no new tests", executing(declaring("T1", { new_tests_required: false }))],
    ["its Task records no start_sha", executing(declaring("T1", { start_sha: undefined }))],
    ["its Task's start_sha is no exact Git object id", executing(declaring("T1", { start_sha: "HEAD" }))],
  ])("names nothing when %s", (_label, tasks) => {
    expect(baselineArmPlan(tasks, [WINDOW_TS])).toEqual([]);
  });
});

describe("armsTheRunPassed: a red run pays for no baseline arm", () => {
  const plan = [{ file: WINDOW_TS, revision: gitSha("3".repeat(40)) }];
  const summary = (xml: string) => testRunSummary(readTestReportText(xml), "junit-xml");

  it("keeps a planned file the run collected, ran and passed with exit 0", () => {
    expect(armsTheRunPassed(plan, { exit: 0, report: summary(junit(testcase(WINDOW_TS, "late"))) }, ROOT)).toEqual(plan);
  });

  it.each<[string, number, string]>([
    ["a failing testcase", 1, junit(testcase(WINDOW_TS, "late", "<failure/>"))],
    ["a non-zero exit", 2, junit(testcase(WINDOW_TS, "late"))],
    ["only skipped testcases", 0, junit(testcase(WINDOW_TS, "late", "<skipped/>"))],
    ["another file only", 0, junit(testcase("src/other.test.ts", "late"))],
  ])("drops it after %s", (_label, exit, xml) => {
    expect(armsTheRunPassed(plan, { exit, report: summary(xml) }, ROOT)).toEqual([]);
  });

  it("drops it after a run with no report: a zero exit alone passes no file", () => {
    expect(armsTheRunPassed(plan, { exit: 0, report: null }, ROOT)).toEqual([]);
  });
});

describe("baselineArmObservation: what a baseline arm's run observed, and why it did not finish", () => {
  const worktree = parseRunRoot("/tmp/loom-isolated-worktree");
  if (!worktree.ok) throw new Error(worktree.error);
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("reads a finished run's report against its own root, whatever its exit", () => {
    const report = bytes(junit(testcase(`${worktree.value}/${WINDOW_TS}`, "late", "<failure/>")));
    const result = baselineArmObservation({ kind: "exited", exitCode: 1, signal: null, report: { kind: "produced", bytes: report, runRoot: worktree.value } }, WINDOW_TS);
    const observed = { kind: "observed", testcases: [{ identity: `${WINDOW_TS}#late`, outcome: "failed" }] };
    expect(result).toEqual({ kind: "finished", arm: observed });
    expect(baselineArmOf(result)).toEqual(observed);
  });

  it.each([
    ["could not start", { kind: "spawn-failed", message: "worktree-failed: no space left" }, "it could not run: worktree-failed: no space left"],
    ["timed out", { kind: "timed-out", elapsedMs: 240_000 }, "it exceeded its time limit after 240000 ms"],
    ["took the machine's memory", { kind: "out-of-memory", heldBytes: 23 * 1024 ** 3 }, "it was stopped, holding 23.0 GB while the machine ran out of memory"],
    ["was killed", { kind: "exited", exitCode: null, signal: "SIGKILL", report: { kind: "missing" } }, "it was killed by SIGKILL"],
    ["wrote no report", { kind: "exited", exitCode: 0, signal: null, report: { kind: "missing" } }, "it wrote no report"],
    ["left an unreadable report", { kind: "exited", exitCode: 1, signal: null, report: { kind: "unreadable", reason: "EACCES" } }, "its report could not be read: EACCES"],
  ] as const)("is run-failed, naming why, when the run %s", (_label, run, cause) => {
    const result = baselineArmObservation(run, WINDOW_TS);
    expect(result).toEqual({ kind: "run-failed", cause });
    expect(baselineArmOf(result)).toEqual({ kind: "unobserved", reason: "run-failed" });
  });
});
