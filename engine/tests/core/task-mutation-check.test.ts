/**
 * The Task mutation check's pure core (ADR-0071), one decision at a time:
 * - `taskMutationDuty`: which Tasks owe the check, each off reason, and that
 *   only the Task's own TypeScript or JavaScript implementation files beneath
 *   the runner's cwd are ever mutated;
 * - `taskMutationDigest`: order-independent, and moved by every change to the
 *   base, the paths, a file's presence or a byte;
 * - `classifyTaskBaseline` and `classifyTaskMutantRun`: a red baseline is
 *   never a survivor, a timeout is a kill, a mutant that only breaks
 *   collection, runs no test or crashes the runner is no evidence;
 * - `taskMutationResult`, the one constructor of a result: its kind follows
 *   from the tallies alone, so a run whose every mutant was invalid is
 *   `inconclusive` and never clean;
 * - the record: parse after serialize is the identity, and every malformed
 *   document, including one whose kind its counts contradict, is refused;
 * - `taskRecordStanding`, `taskMutationStopVerdict` and the renderers.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { emptyAcceptanceExpectation, graphAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { DECISION_RECORD_AGENT } from "../../src/core/model-profiles";
import { nonEmpty } from "../../src/core/orchestration-contract/identity";
import { TASK_MUTATION_OPERATORS, type TaskMutant } from "../../src/core/owner-verification/mutation-plan";
import type { RunnerExit } from "../../src/core/owner-verification/outcome";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import {
  classifyTaskBaseline,
  classifyTaskMutantRun,
  refusalAlone,
  isMutableSource,
  KILLING_TEST,
  mutantsByFile,
  namesakesFirst,
  NO_EVIDENCE_TEXT,
  parseTaskMutationRecord,
  recordedTaskMutation,
  renderTaskMutationBlock,
  renderTaskMutationReport,
  TASK_MUTATION_OFF_TEXT,
  taskMutationDigest,
  taskMutationDuty,
  taskMutationMutants,
  taskMutationRecordJson,
  taskMutationResult,
  taskMutationResultOf,
  taskMutationStopped,
  taskMutationStopVerdict,
  taskMutationUnavailable,
  type TaskMutantRun,
  type TaskMutationOffReason,
  type TaskMutationResult,
  type TaskMutationStanding,
  type TaskMutationTally,
  type TaskSurvivor,
} from "../../src/core/task-mutation-check";
import type { Task, TaskGraph } from "../../src/types";
import { contract, surface, task } from "../fixtures/contract-status-fixtures";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { distillTaskFixture, taskFixture } from "../fixtures/task-lifecycle";
import { junitReport, mutationManifest, START_SHA, talliedResult, type JunitCase } from "../fixtures/task-mutation";
import { BUN, MAVEN, mixedManifest, SCRIPTS } from "../fixtures/second-toolchain";
import { mochaXunit, RUN_ROOT } from "../fixtures/mocha-report";
import { taskRecordBlockTail } from "../fixtures/task-record-block";
import {
  TASK_RECORD_CHECK_BASH_TIMEOUT_MS,
  TASK_RECORD_CHECK_DEADLINE_MS,
  TASK_RECORD_CHECK_OFF,
  TASK_RECORD_NOT_RUN,
  taskRecordStanding,
  type TaskFileBytes,
} from "../../src/core/task-record";

type Graph = Pick<TaskGraph, "tasks" | "verification_manifest" | "acceptance_contracts">;

const IMPL = "src/ledger.ts";
const TEST = "src/ledger.test.ts";
const OWING = taskFixture({ ...task("T2", 2, [IMPL, TEST, "docs/ledger.md", "src/ledger.d.ts"]), start_sha: START_SHA });
const graphOf = (tasks: readonly Task[], overrides: Partial<Graph> = {}): Graph =>
  ({ tasks: [...tasks], verification_manifest: mutationManifest(), acceptance_contracts: [], ...overrides });

describe("taskMutationDuty", () => {
  it("owes the check for an implementation Task: its mutable files, and every declared file for the digest", () => {
    expect(taskMutationDuty(graphOf([OWING]), "T2")).toMatchObject({
      kind: "owed",
      taskId: "T2",
      wave: 2,
      startSha: START_SHA,
      mutable: [IMPL],
      declared: [IMPL, TEST, "docs/ledger.md", "src/ledger.d.ts"],
    });
  });

  it("loom#379, ADR-0152: never mutates a Test Support File and never hands it to the runner as a test", () => {
    const FIXTURE = "src/fixtures/ledger-rows.ts";
    const manifest = mutationManifest({ testSupportRoots: ["src/fixtures"] });
    expect(taskMutationDuty(graphOf([task("T2", 2, [IMPL, FIXTURE, TEST])], { verification_manifest: manifest }), "T2")).toMatchObject({
      kind: "owed",
      mutable: [IMPL],
      declared: [IMPL, FIXTURE, TEST],
      tests: [TEST],
    });
    expect(taskMutationDuty(graphOf([task("T2", 2, [FIXTURE, TEST])], { verification_manifest: manifest }), "T2"))
      .toEqual({ kind: "off", reason: "no-mutable-files" });
  });

  it("carries a null base for a Task that records no start_sha", () => {
    expect(taskMutationDuty(graphOf([task("T2", 2, [IMPL])]), "T2")).toMatchObject({ kind: "owed", startSha: null });
  });

  // A manifest frozen before the Test-File Classification existed carries no `testFiles`.
  const { testFiles: _classification, ...PRE_CLASSIFICATION_MANIFEST } = mutationManifest();
  const SURFACE = surface("payload");
  const CONTRACT_GRAPH = graphOf([task("T1", 1, [SURFACE.types, SURFACE.acceptance, "src/stub.ts"])], {
    acceptance_contracts: [contract({ id: "CT-1", surface: SURFACE, anchors: ["AS-001"], freeze: { state: "awaiting-red" } })],
  });

  it.each<[TaskMutationOffReason, Graph, string]>([
    ["unknown-task", graphOf([OWING]), "T9"],
    ["switched-off", graphOf([OWING], { verification_manifest: mutationManifest({ taskMutationCheck: "off" }) }), "T2"],
    ["no-affected-runner", graphOf([OWING], { verification_manifest: mutationManifest({ affectedRunner: undefined }) }), "T2"],
    ["no-affected-runner", graphOf([OWING], { verification_manifest: undefined }), "T2"],
    ["no-frozen-classification", graphOf([OWING], { verification_manifest: PRE_CLASSIFICATION_MANIFEST }), "T2"],
    ["exempt-role", graphOf([distillTaskFixture({ id: "T7", wave: 2, scope: [IMPL] })]), "T7"],
    ["decision-record-task", graphOf([taskFixture({ ...task("T5", 2, ["src/decision.ts"]), agent: DECISION_RECORD_AGENT })]), "T5"],
    ["contract-task", CONTRACT_GRAPH, "T1"],
    ["no-mutable-files", graphOf([task("T4", 2, [TEST, "docs/ledger.md", "src/ledger.d.ts", "src/Ledger.java"])]), "T4"],
    ["no-mutable-files", graphOf([task("T4", 2, [])]), "T4"],
    ["no-mutable-files", graphOf([task("T4", 2, ["pi/ledger.ts"])], { verification_manifest: mutationManifest({ cwd: "engine" }) }), "T4"],
  ])("is off as %s, with a line that says why", (reason, graph, taskId) => {
    expect(taskMutationDuty(graph, taskId)).toEqual({ kind: "off", reason });
    expect(TASK_MUTATION_OFF_TEXT[reason]).not.toBe("");
  });

  it("mutates only files beneath the runner's cwd, and still digests the others", () => {
    const duty = taskMutationDuty(
      graphOf([task("T2", 2, ["engine/src/a.ts", "pi/b.ts", "engineering/c.ts"])], { verification_manifest: mutationManifest({ cwd: "engine" }) }),
      "T2",
    );
    expect(duty).toMatchObject({ kind: "owed", mutable: ["engine/src/a.ts"], declared: ["engine/src/a.ts", "pi/b.ts", "engineering/c.ts"] });
  });

  it.each([
    ["src/a.ts", true], ["src/a.tsx", true], ["src/a.mts", true], ["src/a.cjs", true], ["src/a.jsx", true],
    ["src/a.d.ts", false], ["src/a.d.mts", false], ["src/A.java", false], ["src/a.rs", false], ["README.md", false], ["src/a.json", false],
    // Java (issue #254): implementation source under a main source root, never a test or a file outside one.
    ["src/main/java/p/C.java", true], ["billing/src/main/java/p/C.java", true],
    ["src/test/java/p/C.java", false], ["src/main/java/p/C.kt", false],
  ])("reads %s as mutable source: %s", (path, mutable) => {
    expect(isMutableSource(path)).toBe(mutable);
  });

  it("owes the check over a Java implementation file beneath the runner's cwd", () => {
    const duty = taskMutationDuty(
      graphOf([task("T2", 2, ["billing/src/main/java/p/C.java", "billing/src/test/java/p/CTest.java"])], { verification_manifest: mutationManifest({ cwd: "billing" }) }),
      "T2",
    );
    expect(duty).toMatchObject({ kind: "owed", mutable: ["billing/src/main/java/p/C.java"] });
  });

  it("loom#322: owes the check over every toolchain's files, each beneath the cwd of the runner that owns it", () => {
    const manifest = mixedManifest({
      affectedRunner: { ...MAVEN, cwd: "app" },
      toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, cwd: "scripts" } }],
    });
    const files = ["app/src/main/java/a/A.java", "app/src/test/java/a/ATest.java", "lib/src/main/java/a/B.java", "lib/src/test/java/a/BTest.java", "scripts/f.ts", "scripts/f.test.ts"];
    expect(taskMutationDuty(graphOf([task("T2", 2, files)], { verification_manifest: manifest }), "T2")).toMatchObject({
      kind: "owed",
      mutable: ["app/src/main/java/a/A.java", "scripts/f.ts"],
      tests: ["app/src/test/java/a/ATest.java", "scripts/f.test.ts"],
      declared: files,
      runners: { affectedRunner: { executable: "mvn" }, toolchainRunners: [{ directory: "scripts", runner: { executable: "bun" } }] },
    });
  });

  it("property: a Task's mutable files are always its own declared TS/JS files that are not tests, in file_list order", () => {
    const path = fc.constantFrom("src/a.ts", "src/a.test.ts", "src/b.js", "src/b.test.ts", "src/c.d.ts", "docs/c.md", "src/d.tsx", "src/E.java");
    fc.assert(fc.property(fc.uniqueArray(path, { maxLength: 8 }), fc.uniqueArray(path, { maxLength: 8 }), (own, siblings) => {
      const duty = taskMutationDuty(graphOf([task("T2", 2, own), task("T3", 2, siblings)]), "T2");
      const expected = own.filter((file) => isMutableSource(file) && !file.endsWith(".test.ts"));
      if (duty.kind === "off") {
        expect(duty.reason).toBe("no-mutable-files");
        expect(expected).toEqual([]);
        return;
      }
      expect(duty.mutable).toEqual(expected);
      expect(duty.declared).toEqual(own);
    }));
  });
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const fileArb: fc.Arbitrary<TaskFileBytes> = fc.record({
  path: fc.constantFrom("src/a.ts", "src/b.ts", "src/c.test.ts", "docs/d.md", "src/e.ts"),
  bytes: fc.option(fc.uint8Array({ maxLength: 24 }), { nil: null }),
});
const filesArb = fc.uniqueArray(fileArb, { selector: ({ path }) => path, minLength: 1, maxLength: 5 });
const shaArb = fc.option(fc.constantFrom(START_SHA, "b".repeat(40)), { nil: null });

describe("taskMutationDigest", () => {
  it("is a sha256 hex digest that names the base and each file's presence and bytes", () => {
    const digest = taskMutationDigest(START_SHA, [{ path: IMPL, bytes: encode("a") }, { path: TEST, bytes: null }]);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(taskMutationDigest(START_SHA, [{ path: IMPL, bytes: encode("a") }, { path: TEST, bytes: null }])).toBe(digest);
  });

  it("property: the digest does not depend on the order the files are given in", () => {
    fc.assert(fc.property(shaArb, filesArb, (sha, files) => {
      expect(taskMutationDigest(sha, [...files].reverse())).toBe(taskMutationDigest(sha, files));
    }));
  });

  it("property: one changed byte, a file gone or back, another path or another base each move the digest", () => {
    fc.assert(fc.property(shaArb, filesArb, fc.nat(), (sha, files, pick) => {
      const digest = taskMutationDigest(sha, files);
      const index = pick % files.length;
      const chosen = files[index]!;
      const replaced = (file: TaskFileBytes): readonly TaskFileBytes[] => files.map((entry, at) => at === index ? file : entry);
      const flipped = chosen.bytes === null ? encode("") : chosen.bytes.length === 0 ? null : Uint8Array.from(chosen.bytes, (byte, at) => at === 0 ? byte ^ 1 : byte);
      expect(taskMutationDigest(sha, replaced({ path: chosen.path, bytes: flipped }))).not.toBe(digest);
      expect(taskMutationDigest(sha, replaced({ path: `${chosen.path}.moved`, bytes: chosen.bytes }))).not.toBe(digest);
      expect(taskMutationDigest(sha, [...files, { path: "src/added.ts", bytes: null }])).not.toBe(digest);
      expect(taskMutationDigest(sha === null ? START_SHA : null, files)).not.toBe(digest);
    }));
  });
});

const CLEAN: RunnerExit = { exitCode: 0, signal: null };
const CRASHED: RunnerExit = { exitCode: 1, signal: null };
const exited = (bytes: Uint8Array | null, exit: RunnerExit = CLEAN): MatrixTestRun =>
  ({ kind: "exited", ...exit, report: bytes === null ? { kind: "missing" } : { kind: "produced", bytes, runRoot: RUN_ROOT } });
const passed = (name: string): JunitCase => ({ file: TEST, name, outcome: "passed" });
const failed = (name: string): JunitCase => ({ file: TEST, name, outcome: "failed" });
/** Vitest's synthetic testcase for a file that failed to load. */
const uncollected: JunitCase = { file: TEST, name: TEST, outcome: "failed" };
const NO_CONTRACTS = emptyAcceptanceExpectation(2);

describe("classifyTaskBaseline", () => {
  it("is green when every testcase passes, and untested when the report holds none", () => {
    expect(classifyTaskBaseline(exited(junitReport([passed("debits")])), NO_CONTRACTS)).toEqual({ kind: "green" });
    expect(classifyTaskBaseline(exited(junitReport([])), NO_CONTRACTS)).toEqual({ kind: "untested", exit: null });
  });

  it("is red, naming each failure, when a testcase fails or a file fails to collect: never a survivor", () => {
    expect(classifyTaskBaseline(exited(junitReport([passed("debits"), failed("credits")])), NO_CONTRACTS))
      .toEqual({ kind: "red", failures: [`'credits' (${TEST}) — failed: the report names no exception`] });
    expect(classifyTaskBaseline(exited(junitReport([uncollected])), NO_CONTRACTS)).toMatchObject({ kind: "red" });
  });

  it.each<[string, MatrixTestRun, RegExp]>([
    ["a runner that could not start", { kind: "spawn-failed", message: "spawn vitest ENOENT" }, /could not start: spawn vitest ENOENT/],
    ["a timeout", { kind: "timed-out", elapsedMs: 60_000 }, /exceeded its time limit after 60000 ms/],
    ["a run that took the machine's memory", { kind: "out-of-memory", heldBytes: 23 * 1024 ** 3 }, /unmutated run was stopped, holding 23.0 GB while the machine ran out of memory/],
    ["a missing report", exited(null), /without writing its report/],
    ["an unreadable report", { kind: "exited", exitCode: 0, signal: null, report: { kind: "unreadable", reason: "EACCES" } }, /could not be read: EACCES/],
    ["a report that is no JUnit", exited(encode("not xml")), /.+/],
  ])("is unobservable for %s", (_label, run, reason) => {
    const baseline = classifyTaskBaseline(run, NO_CONTRACTS);
    expect(baseline.kind).toBe("unobservable");
    if (baseline.kind === "unobservable") expect(baseline.reason).toMatch(reason);
  });

  it("is green when the only failures are acceptance testcases the Wave Gate still expects RED", () => {
    const SURFACE = surface("payload");
    const awaiting = contract({ id: "CT-1", surface: SURFACE, anchors: ["AS-001"], freeze: { state: "awaiting-red" } });
    const expectation = graphAcceptanceExpectation({ acceptance_contracts: [awaiting], tasks: [task("T1", 1, [SURFACE.types, SURFACE.acceptance])] }, 1);
    const report = junitReport([{ file: SURFACE.acceptance, name: "AS-001: one valid call wins", outcome: "failed" }, passed("debits")]);
    expect(classifyTaskBaseline(exited(report), expectation)).toEqual({ kind: "green" });

    // loom#250: one that passes there blocks the stop, but nothing failed in this run and no mutant died of it.
    const early = (cases: readonly JunitCase[]) => exited(junitReport([{ file: SURFACE.acceptance, name: "AS-001: one valid call wins", outcome: "passed" }, ...cases]));
    expect(classifyTaskBaseline(early([passed("debits")]), expectation)).toEqual({ kind: "green" });
    expect(classifyTaskBaseline(early([failed("credits")]), expectation)).toEqual({ kind: "red", failures: [`'credits' (${TEST}) — failed: the report names no exception`] });
    expect(classifyTaskMutantRun(early([passed("debits")]), expectation)).toEqual({ kind: "survived" });
    expect(classifyTaskMutantRun(early([uncollected]), expectation)).toEqual({ kind: "invalid", why: "collection-broke" });
    expect(classifyTaskMutantRun(early([failed("credits")]), expectation)).toEqual({ kind: "killed" });

    // A name that anchors nothing is refused whatever its outcome, but only a failing one failed.
    const unanchored = (outcome: JunitCase["outcome"]) => exited(junitReport([{ file: SURFACE.acceptance, name: "names no anchor", outcome }]));
    expect(classifyTaskBaseline(unanchored("passed"), expectation)).toEqual({ kind: "green" });
    expect(classifyTaskMutantRun(unanchored("passed"), expectation)).toEqual({ kind: "survived" });
    expect(classifyTaskBaseline(unanchored("failed"), expectation)).toMatchObject({ kind: "red" });
    expect(classifyTaskMutantRun(unanchored("failed"), expectation)).toEqual({ kind: "killed" });

    // loom#469: an excused failure explains a failed exit. A testcase the gate refuses for passing explains none, unless one beside it failed.
    const [won, lost] = (["passed", "failed"] as const).map((outcome): JunitCase => ({ file: SURFACE.acceptance, name: "AS-001: one valid call wins", outcome }));
    for (const [cases, baseline, mutant] of [
      [[lost, passed("debits")], "green", "survived"],
      [[won, passed("debits")], "unobservable", "invalid"],
      [[{ ...won, name: "names no anchor" }, lost], "green", "survived"],
    ] as const) {
      const crashed = exited(junitReport(cases), CRASHED);
      expect([classifyTaskBaseline(crashed, expectation).kind, classifyTaskMutantRun(crashed, expectation).kind]).toEqual([baseline, mutant]);
    }
  });

  it("property: a baseline is red exactly when some testcase failed, whatever else passed", () => {
    const caseArb = fc.record({ name: fc.constantFrom("a", "b", "c", "d"), outcome: fc.constantFrom<JunitCase["outcome"]>("passed", "failed") });
    fc.assert(fc.property(fc.uniqueArray(caseArb, { selector: ({ name }) => name, minLength: 1, maxLength: 4 }), (cases) => {
      const baseline = classifyTaskBaseline(exited(junitReport(cases.map(({ name, outcome }) => ({ file: TEST, name, outcome })))), NO_CONTRACTS);
      expect(baseline.kind).toBe(cases.some(({ outcome }) => outcome === "failed") ? "red" : "green");
    }));
  });
});

describe("a runner that exits as failed (loom#469)", () => {
  const exits: readonly RunnerExit[] = [CRASHED, { exitCode: 134, signal: null }, { exitCode: null, signal: "SIGSEGV" }, { exitCode: 0, signal: "SIGKILL" }];

  it.each(exits)("decides nothing when no reported test failed: %o", (exit) => {
    const run = exited(junitReport([passed("debits")]), exit);
    const how = `the runner exited with code ${exit.exitCode} and signal ${exit.signal}`;
    expect(classifyTaskBaseline(run, NO_CONTRACTS))
      .toEqual({ kind: "unobservable", reason: `no reported test failed, but ${how}, so one may be missing from the report` });
    expect(classifyTaskMutantRun(run, NO_CONTRACTS)).toEqual({ kind: "invalid", why: "exit-unexplained", exit: how });
  });

  it("is judged by its report when no test ran: the file still counts as untested, and says how the runner exited", () => {
    for (const report of [junitReport([]), encode('<testsuite name="com.acme.EmptyTest" tests="0"/>')]) {
      expect(classifyTaskBaseline(exited(report, CRASHED), NO_CONTRACTS)).toEqual({ kind: "untested", exit: "the runner exited with code 1 and signal null" });
      expect(classifyTaskMutantRun(exited(report, CRASHED), NO_CONTRACTS)).toEqual({ kind: "invalid", why: "ran-no-test" });
    }
  });

  it("property: the exit changes what a run is judged as only when tests ran and none failed", () => {
    const outcomes = fc.array(fc.constantFrom<JunitCase["outcome"]>("passed", "failed"), { maxLength: 4 });
    fc.assert(fc.property(outcomes, fc.constantFrom(...exits), (cases, exit) => {
      const report = junitReport(cases.map((outcome, index) => ({ file: TEST, name: `case ${index}`, outcome })));
      const [clean, crashed] = [exited(report), exited(report, exit)];
      const matters = cases.length > 0 && !cases.includes("failed");
      const read = (run: MatrixTestRun) => [classifyTaskBaseline(run, NO_CONTRACTS).kind, classifyTaskMutantRun(run, NO_CONTRACTS)];
      if (matters) expect(read(crashed)).toMatchObject(["unobservable", { kind: "invalid", why: "exit-unexplained" }]);
      else expect(read(crashed)).toEqual(read(clean));
    }));
  });
});

describe("a Mocha report, whose file attribute is absolute beneath the run root", () => {
  const mocha = (file: string, failing: boolean): MatrixTestRun => ({
    kind: "exited",
    exitCode: failing ? 1 : 0,
    signal: null,
    report: {
      kind: "produced",
      bytes: mochaXunit([{ file, name: "debits", ...(failing ? { failure: "AssertionError: expected 1" } : {}) }]),
      runRoot: RUN_ROOT,
    },
  });

  it("is judged like a relative one: green, then a kill", () => {
    expect(classifyTaskBaseline(mocha(`${RUN_ROOT}/${TEST}`, false), NO_CONTRACTS)).toEqual({ kind: "green" });
    expect(classifyTaskMutantRun(mocha(`${RUN_ROOT}/${TEST}`, true), NO_CONTRACTS)).toEqual({ kind: "killed" });
  });
});

describe("refusalAlone", () => {
  it.each<[string, MatrixTestRun, unknown]>([
    ["passes", exited(junitReport([passed("debits")])), null],
    ["fails", exited(junitReport([failed("debits")])), "fails alone"],
    ["runs nothing", exited(junitReport([])), "runs no test alone"],
    ["leaves no report", exited(null), expect.stringContaining("without writing its report")],
    ["passes, though its runner exits as failed,", exited(junitReport([passed("debits")]), CRASHED), expect.stringContaining("exited with code 1")],
    ["is still running", { kind: "timed-out", elapsedMs: 7 }, "still running alone after 500 ms"],
  ])("says why a test that %s alone may not be asked, or nothing", (_how, run, refusal) => {
    expect(refusalAlone(run, 500, NO_CONTRACTS)).toEqual(refusal);
  });
});

describe("namesakesFirst", () => {
  const paths = (mutated: string, tests: readonly string[]): readonly string[] => namesakesFirst(mutated, tests.map((path) => ({ path }))).map(({ path }) => path);

  it.each<[string, string, readonly string[], readonly string[]]>([
    ["the file's own test and its variants, in the given order", "src/core/ledger.ts", ["t/a.test.ts", "t/ledger-debits.test.ts", "t/b.test.ts", "t/ledger.test.ts"],
      ["t/ledger-debits.test.ts", "t/ledger.test.ts", "t/a.test.ts", "t/b.test.ts"]],
    ["a test named in another convention", "src/main/java/Ledger.java", ["A.java", "src/test/java/LedgerTest.java"], ["src/test/java/LedgerTest.java", "A.java"]],
    ["nothing for a directory of that name", "src/ledger.ts", ["t/a.test.ts", "ledger/b.test.ts"], ["t/a.test.ts", "ledger/b.test.ts"]],
  ])("puts first %s", (_label, mutated, tests, expected) => {
    expect(paths(mutated, tests)).toEqual(expected);
  });

  it("property: only the order changes, and asking twice changes nothing more", () => {
    fc.assert(fc.property(fc.constantFrom("a", "b", "ab"), fc.array(fc.constantFrom("t/a.test.ts", "t/b.test.ts", "t/ab.test.ts", "t/c.test.ts")), (stem, tests) => {
      const ordered = paths(`src/${stem}.ts`, tests);
      expect([...ordered].sort()).toEqual([...tests].sort());
      expect(paths(`src/${stem}.ts`, ordered)).toEqual(ordered);
    }));
  });
});

describe("classifyTaskMutantRun", () => {
  it.each<[string, MatrixTestRun, string]>([
    ["a failing testcase kills", exited(junitReport([passed("debits"), failed("credits")])), "killed"],
    ["a timeout kills", { kind: "timed-out", elapsedMs: 60_000 }, "killed"],
    ["taking the machine's memory kills", { kind: "out-of-memory", heldBytes: 23 * 1024 ** 3 }, "killed"],
    ["an all-passing run is a survivor", exited(junitReport([passed("debits")])), "survived"],
    ["a run of no testcase is invalid", exited(junitReport([])), "invalid"],
    ["a run whose only failure is a collection error is invalid", exited(junitReport([uncollected])), "invalid"],
    ["a collection error beside a real failure kills", exited(junitReport([uncollected, failed("credits")])), "killed"],
    ["a missing report is unobservable", exited(null), "unobservable"],
    ["a runner that could not start is unobservable", { kind: "spawn-failed", message: "ENOENT" }, "unobservable"],
  ])("%s", (_label, run, kind) => {
    expect(classifyTaskMutantRun(run, NO_CONTRACTS).kind).toBe(kind);
  });

  it("loom#280: a run whose only failure is a class-level error is invalid; beside a real failure it kills", () => {
    expect(classifyTaskMutantRun(exited(surefire([CLASS_LEVEL_ERROR])), NO_CONTRACTS)).toEqual({ kind: "invalid", why: "collection-broke" });
    expect(classifyTaskMutantRun(exited(junitReport([])), NO_CONTRACTS)).toEqual({ kind: "invalid", why: "ran-no-test" });
    expect(classifyTaskMutantRun(exited(surefire([CLASS_LEVEL_ERROR, NAMED_FAILURE])), NO_CONTRACTS)).toEqual({ kind: "killed" });
  });
});

/** A Surefire report of `testcases`, each a `<testcase>` element as Surefire writes it. */
const surefire = (testcases: readonly string[]): Uint8Array => encode(
  `<?xml version="1.0"?><testsuite name="com.acme.ReaderIT" tests="${testcases.length}" errors="${testcases.length}">${testcases.join("")}</testsuite>`);
/** Surefire's entry for a class that failed outside any one test: no name, an `<error>`. */
const CLASS_LEVEL_ERROR = '<testcase name="" classname="com.acme.ReaderIT">' +
  '<error type="org.testcontainers.containers.ContainerLaunchException" message="Container startup failed"/></testcase>';
const NAMED_FAILURE = '<testcase name="reads" classname="com.acme.ReaderIT"><failure type="AssertionError" message="expected 1"/></testcase>';

describe("classifyTaskBaseline over a class-level error", () => {
  it("loom#280: is red, naming the class and its exception in the one class-level sentence", () => {
    expect(classifyTaskBaseline(exited(surefire([CLASS_LEVEL_ERROR])), NO_CONTRACTS)).toEqual({
      kind: "red",
      failures: ["com.acme.ReaderIT failed outside any one test (a class-level error): org.testcontainers.containers.ContainerLaunchException: Container startup failed"],
    });
  });
});

const mutant = (path: string, line: number, operator: TaskMutant["operator"] = "guard-removal"): TaskMutant => ({
  id: `${path}:${line}:${operator}`, path, line, column: 3, start: line * 10, end: line * 10 + 4, operator,
  original: "if (amount <= 0) throw new Error();", replacement: ";",
});

const survivorArb: fc.Arbitrary<TaskSurvivor> = fc.record({
  path: fc.constantFrom(IMPL, "src/audit.ts"),
  line: fc.integer({ min: 1, max: 900 }),
  column: fc.integer({ min: 1, max: 120 }),
  operator: fc.constantFrom(...TASK_MUTATION_OPERATORS),
  original: fc.string({ maxLength: 30 }),
  replacement: fc.string({ maxLength: 30 }),
  coverage: fc.constantFrom<TaskSurvivor["coverage"]>("tested", "untested"),
});

const SEGFAULT = "the runner exited with code null and signal SIGSEGV";
const EXIT_7 = "the runner exited with code 7 and signal null";
const FIND_THE_CRASH = "find why the runner exits as failed though no test fails: it crashed, lost a test, or failed a check of its own";
const CHECK_THE_IMPORT = "check that your tests import the changed file and run";
const crashesArb = fc.uniqueArray(fc.record({ exit: fc.constantFrom(SEGFAULT, EXIT_7, "another exit"), mutants: fc.integer({ min: 1, max: 3 }) }), { selector: ({ exit }) => exit });

/** A tally the constructor admits: candidates are 0 when no mutant was selected, and at least the mutants otherwise. */
const tallyArb: fc.Arbitrary<TaskMutationTally> = fc.record({
  killed: fc.nat({ max: 6 }),
  otherwiseInvalid: fc.nat({ max: 6 }),
  crashed: crashesArb,
  survivors: fc.array(survivorArb, { maxLength: 4 }),
  extra: fc.nat({ max: 20 }),
}).map(({ killed, otherwiseInvalid, crashed, survivors, extra }) => {
  const invalid = otherwiseInvalid + crashed.reduce((sum, { mutants }) => sum + mutants, 0);
  const mutants = killed + invalid + survivors.length;
  const crashes = nonEmpty(crashed);
  return { killed, invalid, ...(crashes === null ? {} : { crashes }), survivors, candidates: mutants === 0 ? 0 : mutants + extra };
});

const resultArb: fc.Arbitrary<TaskMutationResult> = fc.oneof(
  fc.string({ minLength: 1, maxLength: 40 }).map(taskMutationUnavailable),
  tallyArb.map(talliedResult),
);

describe("taskMutationResult", () => {
  it("property: the kind follows from the tallies alone, and the result counts every mutant it was given", () => {
    fc.assert(fc.property(tallyArb, (tally) => {
      const result = taskMutationResult(tally);
      if (!result.ok) throw new Error(result.error);
      const mutants = tally.killed + tally.invalid + tally.survivors.length;
      const expected = tally.survivors.length > 0 ? "survivors" : mutants === 0 ? "no-mutants" : tally.killed === 0 ? "inconclusive" : "clean";
      expect(result.value.kind).toBe(expected);
      expect(taskMutationMutants(result.value)).toBe(mutants);
    }));
  });

  it("property: a clean result always names a kill, so a run that judged nothing is never clean", () => {
    fc.assert(fc.property(tallyArb, (tally) => {
      const result = taskMutationResult(tally);
      if (result.ok && result.value.kind === "clean") expect(result.value.killed).toBeGreaterThan(0);
      if (tally.killed === 0 && tally.survivors.length === 0) expect(result.ok && result.value.kind).not.toBe("clean");
    }));
  });

  it("is inconclusive, never clean, when every selected mutant was invalid", () => {
    expect(taskMutationResult({ candidates: 5, killed: 0, invalid: 3, survivors: [] }))
      .toEqual({ ok: true, value: { kind: "inconclusive", invalid: 3, candidates: 5 } });
  });

  it("is clean when the tests killed one mutant and the rest were invalid, and counts both", () => {
    expect(taskMutationResult({ candidates: 5, killed: 1, invalid: 2, survivors: [] }))
      .toEqual({ ok: true, value: { kind: "clean", killed: 1, invalid: 2, candidates: 5 } });
  });

  it.each<[string, TaskMutationTally, RegExp]>([
    ["more mutants than candidate sites", { candidates: 2, killed: 2, invalid: 1, survivors: [] }, /more than the 2 candidate site/],
    ["candidate sites from which no mutant was selected", { candidates: 4, killed: 0, invalid: 0, survivors: [] }, /no mutant was selected from 4/],
    ["a negative count", { candidates: 4, killed: -1, invalid: 0, survivors: [] }, /non-negative integers/],
    ["a fractional count", { candidates: 4, killed: 0.5, invalid: 0, survivors: [] }, /non-negative integers/],
    ["more crashed mutants than invalid ones", { candidates: 4, killed: 1, invalid: 1, crashes: [{ exit: EXIT_7, mutants: 2 }], survivors: [] }, /2 mutant\(s\) crashed the runner, more than the 1 invalid/],
    ["a crash of no mutant", { candidates: 4, killed: 1, invalid: 1, crashes: [{ exit: EXIT_7, mutants: 0 }], survivors: [] }, /at least one mutant/],
    ["one exit named twice", { candidates: 4, killed: 1, invalid: 2, crashes: [{ exit: EXIT_7, mutants: 1 }, { exit: EXIT_7, mutants: 1 }], survivors: [] }, /names an exit twice/],
  ])("refuses %s", (_label, tally, reason) => {
    const result = taskMutationResult(tally);
    expect(result.ok ? "" : result.error).toMatch(reason);
  });
});

describe("taskMutationResultOf", () => {
  it("is clean when the tests killed a mutant and none survived, and counts the invalid ones apart", () => {
    const runs: TaskMutantRun[] = [{ mutant: mutant(IMPL, 2), outcome: "killed", by: null }, { mutant: mutant(IMPL, 5), outcome: "invalid", exit: null }];
    expect(taskMutationResultOf(runs, 11)).toEqual({ kind: "clean", killed: 1, invalid: 1, candidates: 11 });
    expect(taskMutationResultOf([], 0)).toEqual({ kind: "no-mutants" });
  });

  it("is inconclusive when every mutant was no evidence either way: never clean", () => {
    const runs: TaskMutantRun[] = [{ mutant: mutant(IMPL, 2), outcome: "invalid", exit: null }, { mutant: mutant(IMPL, 5), outcome: "invalid", exit: null }];
    expect(taskMutationResultOf(runs, 4)).toEqual({ kind: "inconclusive", invalid: 2, candidates: 4 });
  });

  it("loom#469: keeps each distinct exit of the mutants that crashed the runner, with how many did", () => {
    const crashed = [SEGFAULT, null, EXIT_7, SEGFAULT].map((exit, at): TaskMutantRun => ({ mutant: mutant(IMPL, at + 1), outcome: "invalid", exit }));
    const crashes = [{ exit: SEGFAULT, mutants: 2 }, { exit: EXIT_7, mutants: 1 }];
    expect(taskMutationResultOf(crashed, 4)).toEqual({ kind: "inconclusive", invalid: 4, crashes, candidates: 4 });
    expect(taskMutationResultOf([...crashed, { mutant: mutant(IMPL, 8), outcome: "killed", by: null }], 5)).toMatchObject({ kind: "clean", crashes });
    expect(taskMutationResultOf([...crashed, { mutant: mutant(IMPL, 8), outcome: "survived" }], 5)).toMatchObject({ kind: "survivors", crashes });
  });

  it("property: a run with no kill and no survivor is never clean", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 8 }), fc.nat({ max: 10 }), (invalid, extra) => {
      const runs = Array.from({ length: invalid }, (_, at): TaskMutantRun => ({ mutant: mutant(IMPL, at + 1), outcome: "invalid", exit: at % 2 === 0 ? null : EXIT_7 }));
      expect(taskMutationResultOf(runs, invalid + extra).kind).toBe("inconclusive");
    }));
  });

  it("is unavailable, naming why, when its tally cannot be a result", () => {
    const result = taskMutationResultOf([{ mutant: mutant(IMPL, 2), outcome: "killed", by: null }], 0);
    expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("the run's tally is inconsistent") });
  });

  it("names every survivor, and marks the ones no test ran for", () => {
    const runs: TaskMutantRun[] = [
      { mutant: mutant(IMPL, 2), outcome: "survived" },
      { mutant: mutant(IMPL, 5), outcome: "killed", by: null },
      { mutant: mutant("src/audit.ts", 9, "comparison-flip"), outcome: "untested" },
    ];
    const result = taskMutationResultOf(runs, 3);
    expect(result).toMatchObject({ kind: "survivors", killed: 1, invalid: 0, candidates: 3 });
    if (result.kind !== "survivors") return;
    expect(result.survivors.map(({ path, line, operator, coverage }) => [path, line, operator, coverage])).toEqual([
      [IMPL, 2, "guard-removal", "tested"],
      ["src/audit.ts", 9, "comparison-flip", "untested"],
    ]);
  });

  it("groups mutants by the file they rewrite, in first-mutant order", () => {
    const grouped = mutantsByFile([mutant("src/b.ts", 1), mutant("src/a.ts", 2), mutant("src/b.ts", 3)]);
    expect(grouped.map(({ path, mutants }) => [path, mutants.map(({ line }) => line)])).toEqual([["src/b.ts", [1, 3]], ["src/a.ts", [2]]]);
    expect(mutantsByFile([])).toEqual([]);
  });
});

describe("taskMutationStopped", () => {
  it("decides nothing, and names each mutant already judged by what became of it, survivors first", () => {
    const judged: TaskMutantRun[] = [
      { mutant: mutant(IMPL, 2), outcome: "killed", by: "src/ledger.test.ts" },
      { mutant: mutant(IMPL, 5), outcome: "survived" },
      { mutant: mutant(IMPL, 7, "comparison-flip"), outcome: "killed", by: null },
      { mutant: mutant("src/audit.ts", 9), outcome: "untested" },
      { mutant: mutant("src/audit.ts", 11), outcome: "invalid", exit: null },
      { mutant: mutant("src/audit.ts", 12), outcome: "invalid", exit: EXIT_7 },
    ];
    const letLive = [mutant("src/audit.ts", 13)];
    expect(taskMutationStopped({ reason: "no time left", judged, letLive }, 16)).toEqual({ kind: "unavailable", reason: [
      "no time left",
      "judged 6 of 16 mutant(s)",
      "let live by the changed tests asked first, so left to the wider run: src/audit.ts:13:3 guard-removal",
      `survived: ${IMPL}:5:3 guard-removal`,
      "survived with no test run: src/audit.ts:9:3 guard-removal",
      `killed: ${IMPL}:2:3 guard-removal, ${IMPL}:7:3 comparison-flip`,
      "no evidence: src/audit.ts:11:3 guard-removal, src/audit.ts:12:3 guard-removal",
      `in 1 of them ${EXIT_7}`,
      FIND_THE_CRASH,
    ].join("; ") });
  });

  it("says so when it judged none", () => {
    expect(taskMutationStopped({ reason: "no time left", judged: [], letLive: [] }, 3)).toEqual({ kind: "unavailable", reason: "no time left; judged 0 of 3 mutant(s)" });
  });
});

const DIGEST = taskMutationDigest(START_SHA, [{ path: IMPL, bytes: encode("a") }]);
const OTHER_DIGEST = taskMutationDigest(START_SHA, [{ path: IMPL, bytes: encode("b") }]);
const wire = (record: ReturnType<typeof recordedTaskMutation>): Record<string, unknown> => {
  const document: unknown = JSON.parse(taskMutationRecordJson(record));
  if (typeof document !== "object" || document === null) throw new Error("a record serializes to an object");
  return { ...document };
};

describe("the Task mutation record", () => {
  it("property: parse after serialize is the identity, and equal records serialize to equal bytes", () => {
    fc.assert(fc.property(fc.constantFrom("T1", "T22"), resultArb, (taskId, result) => {
      const record = recordedTaskMutation(taskId, DIGEST, result);
      const parsed = parseTaskMutationRecord(wire(record));
      expect(parsed).toEqual({ ok: true, value: record });
      if (parsed.ok) expect(taskMutationRecordJson(parsed.value)).toBe(taskMutationRecordJson(record));
    }));
  });

  const CLEAN = wire(recordedTaskMutation("T2", DIGEST, talliedResult({ killed: 2, candidates: 5 })));
  const SURVIVOR = { path: IMPL, line: 2, column: 3, operator: "guard-removal", original: "if (x) return;", replacement: ";", coverage: "tested" };
  const clean = (overrides: Record<string, unknown>): Record<string, unknown> =>
    ({ ...CLEAN, result: { kind: "clean", killed: 2, invalid: 0, candidates: 5, ...overrides } });
  const survivors = (overrides: Record<string, unknown>): Record<string, unknown> =>
    ({ ...CLEAN, result: { kind: "survivors", killed: 1, invalid: 0, candidates: 5, survivors: [SURVIVOR], ...overrides } });

  it.each<[string, unknown, RegExp]>([
    ["a non-object", "record", /must be an object/],
    ["an unknown key", { ...CLEAN, proof: true }, /unknown key\(s\) proof/],
    ["a missing key", { schemaVersion: 1, kind: CLEAN.kind, taskId: "T2", digest: DIGEST }, /lacks result/],
    ["another schema version", { ...CLEAN, schemaVersion: 2 }, /schemaVersion must be 1/],
    ["another kind", { ...CLEAN, kind: "loom-receipt" }, /kind must be/],
    ["an empty Task id", { ...CLEAN, taskId: "" }, /taskId must be a non-empty string/],
    ["a digest that is no sha256", { ...CLEAN, digest: "abc" }, /digest must be a sha256 hex digest/],
    ["an unknown result kind", { ...CLEAN, result: { kind: "passed" } }, /result\.kind must be one of "no-mutants", "clean", "survivors", "inconclusive", "unavailable"$/],
    ["more mutants than candidates", clean({ killed: 6 }), /more than the 5 candidate site/],
    ["a negative count", clean({ killed: -1 }), /result\.killed must be a non-negative integer/],
    ["a clean result with no kill: every mutant invalid", clean({ killed: 0, invalid: 3 }), /names a clean result, but its counts make it inconclusive/],
    ["a clean result over nothing selected", clean({ killed: 0, invalid: 0, candidates: 0 }), /names a clean result, but its counts make it no-mutants/],
    ["an inconclusive result that names a kill", { ...CLEAN, result: { kind: "inconclusive", invalid: 0, candidates: 0 } }, /counts make it no-mutants/],
    ["a clean result missing its invalid count", { ...CLEAN, result: { kind: "clean", killed: 2, candidates: 5 } }, /lacks invalid/],
    ["the retired mutants count", { ...CLEAN, result: { kind: "clean", mutants: 2, candidates: 5 } }, /unknown key\(s\) mutants/],
    ["an unavailable result with no reason", { ...CLEAN, result: { kind: "unavailable", reason: "" } }, /reason must be a non-empty string/],
    ["a clean result carrying survivors", clean({ survivors: [] }), /unknown key\(s\) survivors/],
    ["a survivors result naming none", survivors({ survivors: [] }), /at least one survivor/],
    ["more survivors than candidates", survivors({ candidates: 1 }), /more than the 1 candidate site/],
    ["a survivor with an unknown operator", survivors({ survivors: [{ ...SURVIVOR, operator: "delete-file" }] }), /operator must be one of/],
    ["a survivor at an absolute path", survivors({ survivors: [{ ...SURVIVOR, path: "/etc/passwd" }] }), /repository-relative path/],
    ["a survivor at line 0", survivors({ survivors: [{ ...SURVIVOR, line: 0 }] }), /positive integers/],
    ["a survivor with unknown coverage", survivors({ survivors: [{ ...SURVIVOR, coverage: "partial" }] }), /coverage must be/],
    ["crashes that are no list", clean({ invalid: 1, crashes: EXIT_7 }), /result\.crashes must be an array/],
    ["an empty list of crashes", clean({ invalid: 1, crashes: [] }), /result\.crashes must name at least one crash/],
    ["a crash that names no exit", clean({ invalid: 1, crashes: [{ exit: "", mutants: 1 }] }), /crashes\[0\]\.exit must be a non-empty string/],
    ["a crash of no mutant", clean({ invalid: 1, crashes: [{ exit: EXIT_7, mutants: 0 }] }), /crashes\[0\]\.mutants must be a positive integer/],
    ["a crash with an unknown key", clean({ invalid: 1, crashes: [{ exit: EXIT_7, mutants: 1, code: 7 }] }), /unknown key\(s\) code/],
    ["more crashed mutants than invalid ones", clean({ invalid: 1, crashes: [{ exit: EXIT_7, mutants: 2 }] }), /more than the 1 invalid/],
    ["crashes where no mutant was selected", { ...CLEAN, result: { kind: "no-mutants", crashes: [{ exit: EXIT_7, mutants: 1 }] } }, /unknown key\(s\) crashes/],
  ])("refuses %s", (_label, document, reason) => {
    const parsed = parseTaskMutationRecord(document);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(reason);
  });

  it("loom#469: holds the key an older engine refuses only when a mutant crashed the runner", () => {
    const written = (tally: Partial<TaskMutationTally>) => wire(recordedTaskMutation("T2", DIGEST, talliedResult({ invalid: 2, candidates: 5, ...tally }))).result;
    expect(written({ killed: 1 })).toEqual({ kind: "clean", killed: 1, invalid: 2, candidates: 5 });
    expect(Object.keys(Object(written({})))).toEqual(["kind", "invalid", "candidates"]);
    expect(written({ crashes: [{ exit: EXIT_7, mutants: 1 }] })).toEqual({ kind: "inconclusive", invalid: 2, crashes: [{ exit: EXIT_7, mutants: 1 }], candidates: 5 });
  });
});

const CLEAN_RESULT = talliedResult({ killed: 3, candidates: 3 });
const INCONCLUSIVE_RESULT = talliedResult({ invalid: 2, candidates: 4 });
/** Every mutant crashed the runner, in two ways. */
const CRASHED_RESULT = talliedResult({ invalid: 3, crashes: [{ exit: SEGFAULT, mutants: 2 }, { exit: EXIT_7, mutants: 1 }], candidates: 4 });
const CRASHED_TEXT = `in 2 of them ${SEGFAULT}; in 1 of them ${EXIT_7}; ${FIND_THE_CRASH}`;
const SURVIVORS_RESULT =taskMutationResultOf([{ mutant: mutant(IMPL, 2), outcome: "survived" }, { mutant: mutant(IMPL, 7, "comparison-flip"), outcome: "untested" }], 9);
const COMMAND = loomCommandsAt("/opt/loom").mutationCheck("T2");

describe("taskRecordStanding and taskMutationStopVerdict", () => {
  it("reads a record of these bytes as current, of other bytes or another Task as stale, and none as not-run", () => {
    const record = recordedTaskMutation("T2", DIGEST, CLEAN_RESULT);
    expect(taskRecordStanding(record, "T2", DIGEST)).toEqual({ kind: "current", result: CLEAN_RESULT });
    expect(taskRecordStanding(record, "T2", OTHER_DIGEST)).toEqual({ kind: "stale" });
    expect(taskRecordStanding(record, "T3", DIGEST)).toEqual({ kind: "stale" });
    expect(taskRecordStanding(TASK_RECORD_NOT_RUN, "T2", DIGEST)).toEqual({ kind: "not-run" });
  });

  const observedAs = (standing: TaskMutationStanding) => ({ kind: "observed" as const, standing, command: COMMAND });

  it("is idle for a Task that owes nothing and passes a clean current record, or one with nothing to mutate", () => {
    expect(taskMutationStopVerdict("T2", TASK_RECORD_CHECK_OFF)).toEqual({ kind: "idle" });
    expect(taskMutationStopVerdict("T2", observedAs({ kind: "current", result: CLEAN_RESULT }))).toEqual({ kind: "passed" });
    expect(taskMutationStopVerdict("T2", observedAs({ kind: "current", result: talliedResult({ candidates: 0 }) }))).toEqual({ kind: "passed" });
  });

  it("never passes an inconclusive record: it is a note naming why the run judged nothing", () => {
    expect(taskMutationStopVerdict("T2", observedAs({ kind: "current", result: INCONCLUSIVE_RESULT }))).toEqual({
      kind: "note",
      reason: `its last run was inconclusive: none of its 2 mutant(s) could be judged, because each only ${NO_EVIDENCE_TEXT}; ${CHECK_THE_IMPORT}`,
      note: "Task mutation check for T2 did not decide (its last run was inconclusive: none of its 2 mutant(s) could be judged, " +
        `because each only ${NO_EVIDENCE_TEXT}; ${CHECK_THE_IMPORT}); the stop proceeds`,
    });
    expect(taskMutationStopVerdict("T2", observedAs({ kind: "current", result: CRASHED_RESULT })))
      .toMatchObject({ kind: "note", note: expect.stringContaining(`${NO_EVIDENCE_TEXT}; ${CRASHED_TEXT}); the stop proceeds`) });
  });

  it("fails for a check that never ran, ran over other bytes, or left survivors, carrying the command", () => {
    expect(taskMutationStopVerdict("T2", observedAs({ kind: "not-run" }))).toEqual({ kind: "failing", cause: { kind: "not-run" }, command: COMMAND });
    expect(taskMutationStopVerdict("T2", observedAs({ kind: "stale" }))).toEqual({ kind: "failing", cause: { kind: "stale" }, command: COMMAND });
    const verdict = taskMutationStopVerdict("T2", observedAs({ kind: "current", result: SURVIVORS_RESULT }));
    expect(verdict).toMatchObject({ kind: "failing", cause: { kind: "survivors" }, command: COMMAND });
  });

  it("fails open: an unavailable run and an unobservable record are notes that name the cause, never a block", () => {
    const unavailable = taskMutationStopVerdict("T2", observedAs({ kind: "current", result: taskMutationUnavailable("the unmutated tests fail") }));
    expect(unavailable).toEqual({ kind: "note", reason: "its last run was unavailable: the unmutated tests fail", note: "Task mutation check for T2 did not decide (its last run was unavailable: the unmutated tests fail); the stop proceeds" });
    expect(taskMutationStopVerdict("T2", { kind: "unavailable", reason: "its record is unreadable: EACCES" }))
      .toEqual({ kind: "note", reason: "its record is unreadable: EACCES", note: "Task mutation check for T2 did not decide (its record is unreadable: EACCES); the stop proceeds" });
  });

  it("property: a stop is held only by a record that is missing, stale or names survivors, and passes only a clean or empty one", () => {
    const standing = fc.oneof(
      fc.constant({ kind: "not-run" as const }),
      fc.constant({ kind: "stale" as const }),
      resultArb.map((result) => ({ kind: "current" as const, result })),
    );
    fc.assert(fc.property(standing, (observed) => {
      const verdict = taskMutationStopVerdict("T2", observedAs(observed));
      const holds = observed.kind !== "current" || observed.result.kind === "survivors";
      const passes = observed.kind === "current" && (observed.result.kind === "clean" || observed.result.kind === "no-mutants");
      expect(verdict.kind === "failing").toBe(holds);
      expect(verdict.kind === "passed").toBe(passes);
    }));
  });
});

describe("what the implementer reads", () => {
  it("gives every operator a killing test", () => {
    expect(Object.keys(KILLING_TEST).sort()).toEqual([...TASK_MUTATION_OPERATORS].sort());
  });

  it("reports a clean run, a run with nothing to mutate, and an unavailable run in one line each", () => {
    expect(renderTaskMutationReport("T2", CLEAN_RESULT))
      .toBe("Task mutation check for T2: clean — your tests killed all 3 mutant(s) they could judge (of 3 site(s) on changed lines).");
    expect(renderTaskMutationReport("T2", talliedResult({ candidates: 0 })))
      .toBe("Task mutation check for T2: clean — no mutants (no mutation site on a line this Task changed).");
    expect(renderTaskMutationReport("T2", taskMutationUnavailable("the unmutated tests fail")))
      .toBe("Task mutation check for T2: unavailable — the unmutated tests fail. It did not decide and will not block your stop.");
  });

  it("names the invalid mutants of a clean run apart from the ones its tests killed", () => {
    expect(renderTaskMutationReport("T2", talliedResult({ killed: 1, invalid: 2, candidates: 6 })).split("\n")).toEqual([
      "Task mutation check for T2: clean — your tests killed all 1 mutant(s) they could judge (of 6 site(s) on changed lines).",
      "2 more mutant(s) only broke test collection, ran no test, or made the runner exit as failed with no test failing, so they are no evidence either way.",
    ]);
  });

  it("reports a run whose every mutant was invalid as inconclusive, never as clean or killed", () => {
    const report = renderTaskMutationReport("T2", INCONCLUSIVE_RESULT);
    expect(report).toBe(
      "Task mutation check for T2: inconclusive — none of its 2 mutant(s) could be judged, because each only broke test collection, " +
      "ran no test, or made the runner exit as failed with no test failing; check that your tests import the changed file and run (of 4 site(s) on changed lines). " +
      "It did not decide and will not block your stop.");
    expect(report).not.toContain("clean");
    expect(report).not.toContain("killed");
  });

  it("loom#469: names how the runner exited, and gives only the advice that fits what the mutants did", () => {
    const crashed = renderTaskMutationReport("T2", CRASHED_RESULT);
    expect(crashed).toContain(`${NO_EVIDENCE_TEXT}; ${CRASHED_TEXT} (of 4 site(s)`);
    expect(crashed).not.toContain(CHECK_THE_IMPORT);
    const both = renderTaskMutationReport("T2", talliedResult({ invalid: 2, crashes: [{ exit: EXIT_7, mutants: 1 }], candidates: 4 }));
    expect(both).toContain(`; in 1 of them ${EXIT_7}; ${FIND_THE_CRASH}; ${CHECK_THE_IMPORT} (of`);
  });

  it("loom#469: names the exit beside the invalid count of a decided run, whose tests do import the file", () => {
    const line = `2 more mutant(s) only ${NO_EVIDENCE_TEXT}, so they are no evidence either way; in 1 of them ${EXIT_7}; ${FIND_THE_CRASH}.`;
    const crashes = [{ exit: EXIT_7, mutants: 1 }] as const;
    const survived = SURVIVORS_RESULT.kind === "survivors" ? SURVIVORS_RESULT.survivors : [];
    for (const decided of [{ killed: 1 }, { survivors: survived }]) {
      expect(renderTaskMutationReport("T2", talliedResult({ ...decided, invalid: 2, crashes, candidates: 6 })).split("\n")).toContain(line);
    }
  });

  it("property: no report claims a kill the result does not count", () => {
    fc.assert(fc.property(resultArb, (result) => {
      const report = renderTaskMutationReport("T2", result);
      const killed = result.kind === "clean" || result.kind === "survivors" ? result.killed : 0;
      if (killed === 0) expect(report).not.toMatch(/killed all/);
    }));
  });

  it("names each survivor with its place, operator, change and killing test, and how to answer an equivalent mutant", () => {
    const report = renderTaskMutationReport("T2", SURVIVORS_RESULT);
    expect(report.split("\n")[0]).toBe("Task mutation check for T2: 2 of 2 mutant(s) survived (of 9 site(s) on changed lines).");
    expect(report).toContain(`- ${IMPL}:2:3 guard-removal: \`if (amount <= 0) throw new Error();\` → \`;\`\n  killed by: ${KILLING_TEST["guard-removal"]}`);
    expect(report).toContain(`- ${IMPL}:7:3 comparison-flip:`);
    expect(report).toContain("(no test ran for this file)");
    expect(report).toContain("an equivalent mutant");
  });

  it("cuts a long original to one bounded line", () => {
    const long = taskMutationResultOf([{ mutant: { ...mutant(IMPL, 2), original: `if (x) {\n${"  return 1;\n".repeat(40)}}` }, outcome: "survived" }], 1);
    const [, survivorLine] = renderTaskMutationReport("T2", long).split("\n");
    expect(survivorLine).toContain("…");
    expect(survivorLine!.length).toBeLessThan(220);
  });

  it.each([
    [{ kind: "not-run" as const }, "The check has not run for this Task."],
    [{ kind: "stale" as const }, "Your files changed after the check last ran"],
  ])("a block for %j says why, gives the command, and counts the blocks left", (cause, why) => {
    const block = renderTaskMutationBlock(cause, COMMAND, 1);
    expect(block).toContain(why);
    const tail = taskRecordBlockTail(COMMAND, 1);
    expect(block.slice(-tail.length)).toBe(tail);
  });

  it("a block for survivors lists them as the helper does", () => {
    if (SURVIVORS_RESULT.kind !== "survivors") throw new Error("fixture");
    const block = renderTaskMutationBlock({ kind: "survivors", survivors: SURVIVORS_RESULT.survivors }, COMMAND, 0);
    expect(block).toContain(`- ${IMPL}:2:3 guard-removal:`);
    expect(block).toContain("at most 0 more time(s)");
  });

  it("leaves the tool call room beyond the run's own deadline", () => {
    expect(TASK_RECORD_CHECK_DEADLINE_MS).toBe(480_000);
    expect(TASK_RECORD_CHECK_BASH_TIMEOUT_MS).toBeGreaterThan(TASK_RECORD_CHECK_DEADLINE_MS);
  });
});

describe("taskMutationDuty over Declared Deletions (loom#340, ADR-0134)", () => {
  const LEGACY = "src/legacy.ts";
  const OLD_TEST = "src/legacy.test.ts";
  const deleting = taskFixture({ ...task("T2", 2, [IMPL, LEGACY, TEST, OLD_TEST]), deleted_files: [LEGACY, OLD_TEST] });

  it("mutates no deleted file and runs no deleted test, yet digests every declared file", () => {
    expect(taskMutationDuty(graphOf([deleting]), "T2")).toMatchObject({
      kind: "owed", mutable: [IMPL], tests: [TEST], declared: [IMPL, LEGACY, TEST, OLD_TEST],
    });
  });

  it("is off when the only mutable file is deleted", () => {
    const onlyDeletions = taskFixture({ ...task("T2", 2, [LEGACY, TEST]), deleted_files: [LEGACY] });
    expect(taskMutationDuty(graphOf([onlyDeletions]), "T2")).toEqual({ kind: "off", reason: "no-mutable-files" });
  });
});
