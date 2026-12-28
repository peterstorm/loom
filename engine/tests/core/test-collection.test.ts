/**
 * Whether the affected runner collects a Task's declared test files
 * (ADR-0175): reading one run, deciding from several, and what the roster
 * makes of the answer. The runs here are plain functions; the real runner is
 * driven in tests/orchestration/test-collection-probe.test.ts.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  collectingRunnerOf,
  controlFiles,
  declaredTests,
  joinObservations,
  judgeCollection,
  judgePlanEditCollection,
  MAX_CONTROL_FILES,
  mayConfigureCollection,
  newlyDeclaredTests,
  NOTHING_ASKED,
  observeCollection,
  planEditCollectionQuestion,
  readCollectionRun,
  renderCollectionNotice,
  type CollectingRunner,
  type CollectingTask,
  type CollectionObservation,
  type CollectionRun,
  type RunUnloadable,
} from "../../src/core/test-collection";
import { nonEmpty } from "../../src/core/orchestration-contract/identity";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { parseRunRoot } from "../../src/core/report-run-root";
import { ownerOf } from "../../src/core/toolchains";
import { agentCommandGraph, i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { present, value } from "../fixtures/parse-result";
import { mixedManifest } from "../fixtures/second-toolchain";
import { junitReport, mutationManifest } from "../fixtures/task-mutation";
import { engineRunGraph, VITEST_COLLECTED_NOTHING } from "../fixtures/test-collection";

const RUN_ROOT = value(parseRunRoot("/copy"));

const REQUIRED = { kind: "required" } as const;
const POLICIES = {
  newTests: { regression: REQUIRED, new_tests: REQUIRED },
  regressionOnly: { regression: REQUIRED, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } },
  regressionWaived: { regression: { kind: "waived", reason: "generated-artifact" }, new_tests: REQUIRED },
  bothWaived: { regression: { kind: "waived", reason: "generated-artifact" }, new_tests: { kind: "waived", reason: "generated-artifact" } },
} as const;

const task = (id: string, wave: number, file_list: readonly string[], extra: Partial<CollectingTask> = {}): CollectingTask =>
  ({ id, wave, file_list, verification_policy: POLICIES.newTests, ...extra });
/** The fixture manifest's runner in a graph whose `writers` each write an Acceptance Contract. */
function collecting(...writers: readonly string[]): CollectingRunner {
  const runner = collectingRunnerOf(i6RunnerManifest(), writers.map((contractTask) => ({ id: "CT-1", contractTask })));
  if (runner === null) throw new Error("the fixture manifest declares an affected runner");
  return runner;
}
const declared = (tasks: readonly CollectingTask[]) => declaredTests(tasks, collecting());

const read = (named: readonly string[], unmatched = 0): CollectionRun => ({ kind: "read", named, unmatched });
const UNREAD: CollectionRun = { kind: "unread", reason: "the runner wrote no report" };
const observed = (asked: readonly string[], uncollected: readonly string[]): CollectionObservation => ({ kind: "observed", asked, uncollected });
/** What could not be told of `untold`: every asked file unless it says otherwise. */
const undetermined = (asked: readonly string[], reason: string, uncollected: readonly string[] = [], untold = asked): CollectionObservation =>
  ({ kind: "undetermined", asked, uncollected, untold, reason });

describe("readCollectionRun", () => {
  const exited = (bytes: Uint8Array, exitCode = 1): MatrixTestRun =>
    ({ kind: "exited", exitCode, signal: null, report: { kind: "produced", bytes, runRoot: RUN_ROOT } });
  const text = (report: string): Uint8Array => new TextEncoder().encode(report);

  it("names each asked file the report attributes a testcase to, once", () => {
    const report = junitReport([
      { file: "src/a.test.ts", name: "a", outcome: "failed" },
      { file: "src/a.test.ts", name: "b", outcome: "failed" },
    ]);
    expect(readCollectionRun(exited(report), ["src/a.test.ts", "src/b.test.ts"])).toEqual(read(["src/a.test.ts"]));
  });

  it("counts what a report names beside the asked files", () => {
    const report = junitReport([{ file: "src/other.test.ts", name: "a", outcome: "failed" }]);
    expect(readCollectionRun(exited(report), ["src/a.test.ts"])).toEqual(read([], 1));
  });

  it("reads the report Vitest writes when it collects no file as naming nothing, whatever the exit", () => {
    const empty = text(VITEST_COLLECTED_NOTHING);
    expect(readCollectionRun(exited(empty, 1), ["src/a.test.ts"])).toEqual(read([]));
    expect(readCollectionRun(exited(empty, 0), ["src/a.test.ts"])).toEqual(read([]));
  });

  it.each([
    ["ran a testcase that names no file", '<testsuites><testsuite name="s" tests="1"><testcase name="a"/></testsuite></testsuites>'],
    ["claims tests it does not list", '<testsuites tests="2"></testsuites>'],
    ["is no report", "not a report"],
  ])("reads a report that %s as unread, never as an empty one", (_, report) => {
    expect(readCollectionRun(exited(text(report)), ["src/a.test.ts"]))
      .toEqual({ kind: "unread", reason: "the runner's report does not say which test files it ran" });
  });

  it.each<[string, MatrixTestRun, string]>([
    ["a runner that could not start", { kind: "spawn-failed", message: "ENOENT" }, "the runner could not run: ENOENT"],
    ["a timeout", { kind: "timed-out", elapsedMs: 5 }, "the runner did not finish in time"],
    ["a memory stop", { kind: "out-of-memory", heldBytes: 5 }, "the runner was stopped for its memory use"],
    ["no report", { kind: "exited", exitCode: 1, signal: null, report: { kind: "missing" } }, "the runner wrote no report (exit 1)"],
    ["no report from a killed runner", { kind: "exited", exitCode: null, signal: "SIGKILL", report: { kind: "missing" } }, "the runner wrote no report (SIGKILL)"],
    ["an unreadable report file", { kind: "exited", exitCode: 1, signal: null, report: { kind: "unreadable", reason: "EACCES" } }, "the runner's report cannot be read: EACCES"],
  ])("reads %s as unread, saying why", (_, run, reason) => {
    expect(readCollectionRun(run, ["src/a.test.ts"])).toEqual({ kind: "unread", reason });
  });
});

/** A runner that collects exactly `collects`, stopping after `bail` failures when given one. */
const runner = (collects: readonly string[], bail = Number.POSITIVE_INFINITY) => {
  const asked: string[][] = [];
  const run: RunUnloadable = async (files) => {
    asked.push([...files]);
    return read(files.filter((file) => collects.includes(file)).slice(0, bail));
  };
  return { run, asked };
};

describe("observeCollection", () => {
  it("asks once when the runner collects every file", async () => {
    const { run, asked } = runner(["a", "b"]);
    expect(await observeCollection(["a", "b"], ["c"], run)).toEqual(observed(["a", "b"], []));
    expect(asked).toEqual([["a", "b"]]);
  });

  it("runs nothing when nothing is asked", async () => {
    const { run, asked } = runner([]);
    expect(await observeCollection([], ["c"], run)).toEqual(observed([], []));
    expect(asked).toEqual([]);
  });

  it("calls a file uncollected only after a run over the unnamed files alone, needing no control once one was collected", async () => {
    const { run, asked } = runner(["a"]);
    expect(await observeCollection(["a", "b"], ["c"], run)).toEqual(observed(["a", "b"], ["b"]));
    expect(asked).toEqual([["a", "b"], ["b"]]);
  });

  it("asks a control when it collects none of the files, and believes it only when the control is collected", async () => {
    const works = runner(["c"]);
    expect(await observeCollection(["a"], ["c"], works.run)).toEqual(observed(["a"], ["a"]));
    expect(works.asked).toEqual([["a"], ["c"]]);

    const broken = await observeCollection(["a"], ["c"], runner([]).run);
    expect(broken).toMatchObject({ kind: "undetermined", asked: ["a"], untold: ["a"], reason: expect.stringContaining("the runner itself may be failing") });
  });

  it("is undetermined with no control to ask", async () => {
    expect(await observeCollection(["a"], [], runner([]).run))
      .toMatchObject({ kind: "undetermined", reason: expect.stringContaining("holds no other test file") });
  });

  it("is undetermined when a run, or the control's run, cannot be read", async () => {
    expect(await observeCollection(["a"], ["c"], async () => UNREAD)).toEqual(undetermined(["a"], "the runner wrote no report"));
    const controlUnread: RunUnloadable = async ([first]) => (first === "a" ? read([]) : UNREAD);
    expect(await observeCollection(["a"], ["c"], controlUnread)).toEqual(undetermined(["a"], "the runner wrote no report"));
  });

  it("is undetermined when a report names only files it cannot match", async () => {
    expect(await observeCollection(["a"], ["c"], async () => read([], 1)))
      .toMatchObject({ kind: "undetermined", reason: expect.stringContaining("match none of the declared ones") });
  });

  it("finds exactly the uncollected files of any working runner, wherever it stops", async () => {
    const files = fc.uniqueArray(fc.constantFrom("a", "b", "c", "d", "e", "f"), { maxLength: 6 });
    await fc.assert(fc.asyncProperty(files, files, fc.integer({ min: 1, max: 6 }), async (asked, collects, bail) => {
      const seen = await observeCollection(asked, ["control"], runner([...collects, "control"], bail).run);
      expect(seen).toEqual(observed(asked, asked.filter((file) => !collects.includes(file))));
    }));
  });
});

describe("controlFiles", () => {
  it("offers at most the maximum, none of the asked files, and some whenever another test exists", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 5 }), (count, askedCount) => {
      const tests = Array.from({ length: count }, (_, index) => `t${index}.test.ts`);
      const asked = tests.slice(0, askedCount);
      const controls = controlFiles(tests, asked);
      expect(controls.length).toBeLessThanOrEqual(MAX_CONTROL_FILES);
      expect(controls.every((file) => tests.includes(file) && !asked.includes(file))).toBe(true);
      expect(controls.length > 0).toBe(count > askedCount);
    }));
  });

  it("takes all the other test files while they fit", () => {
    const tests = Array.from({ length: MAX_CONTROL_FILES + 1 }, (_, index) => `t${index}.test.ts`);
    expect(controlFiles(tests, ["t0.test.ts"])).toEqual(tests.slice(1));
  });
});

describe("mayConfigureCollection", () => {
  it.each([
    ["vitest.config.ts", "apps/x/a.test.ts"],
    ["tools/vitest.workspace.mts", "apps/x/a.test.ts"],
    ["vitest.shared.ts", "apps/x/a.test.ts"],
    ["test/karma.conf.js", "apps/x/a.test.ts"],
    ["tests/conftest.py", "apps/x/test_a.py"],
    ["package.json", "apps/x/a.test.ts"],
    ["apps/x/package.json", "apps/x/a.test.ts"],
    ["./apps/x/pom.xml", "apps/x/a.test.ts"],
    ["build.gradle.kts", "apps/x/a.test.ts"],
    [".mocharc", "apps/x/a.test.ts"],
  ])("%s may configure how %s is collected", (file, test) => {
    expect(mayConfigureCollection(file, test)).toBe(true);
  });

  it.each([
    ["src/serve.ts", "src/serve.test.ts"],
    ["apps/y/package.json", "apps/x/a.test.ts"],
    ["apps/xy/package.json", "apps/x/a.test.ts"],
    ["docs/config-guide/readme.md", "docs/a.test.ts"],
    ["src/config.ts", "src/config.test.ts"],
    ["src/server-config.ts", "src/server.test.ts"],
    ["src/workspace.ts", "src/workspace.test.ts"],
    ["test/setup.ts", "apps/x/a.test.ts"],
    ["src/jester.ts", "src/jester.test.ts"],
  ])("%s does not configure how %s is collected", (file, test) => {
    expect(mayConfigureCollection(file, test)).toBe(false);
  });
});

describe("declaredTests", () => {
  it("lists each kept test file with its Task and Wave, and no deleted file or non-path entry", () => {
    expect(declared([
      task("T1", 1, ["src/a.ts", "src/a.test.ts", "src/gone.test.ts", "../out.test.ts"], { deleted_files: ["src/gone.test.ts"] }),
      { id: "T2", wave: 2, verification_policy: POLICIES.newTests },
    ])).toEqual([{ taskId: "T1", wave: 1, file: "src/a.test.ts", owner: null, mustRun: true, configurer: null }]);
  });

  it("does not expect the affected runner to run an Acceptance Contract writer's tests", () => {
    const writer = task("T1", 1, ["src/contract.ts", "src/contract.test.ts"]);
    expect(declaredTests([writer], collecting("T1")).map(({ mustRun }) => mustRun)).toEqual([false]);
    expect(declaredTests([writer], collecting("T2")).map(({ mustRun }) => mustRun)).toEqual([true]);
  });

  it.each<[string, readonly string[], keyof typeof POLICIES, boolean]>([
    ["a Task that owes new tests", ["src/a.ts", "src/a.test.ts"], "newTests", true],
    ["a Task that owes new tests under a regression waiver", ["src/a.ts", "src/a.test.ts"], "regressionWaived", true],
    ["a Task any regression pass settles", ["src/a.ts", "src/a.test.ts"], "regressionOnly", false],
    ["a Task that owes no run", ["src/a.ts", "src/a.test.ts"], "bothWaived", false],
    ["a Test-File Task any regression pass settles", ["src/a.test.ts"], "newTests", false],
    ["a Test-File Task whose own files are its proof", ["src/a.test.ts"], "regressionWaived", true],
  ])("says whether %s must run its test files", (_, files, policy, mustRun) => {
    expect(declared([task("T1", 1, files, { verification_policy: POLICIES[policy] })]).map((test) => test.mustRun)).toEqual([mustRun]);
  });

  it("holds an edit only to the test files it adds, per Task", () => {
    const before = [task("T1", 1, ["src/a.ts", "src/a.test.ts"]), task("T2", 1, ["src/b.ts"])];
    const after = [task("T1", 1, ["src/a.ts", "src/a.test.ts", "src/c.test.ts"]), task("T2", 1, ["src/b.ts", "src/a.test.ts"])];
    expect(newlyDeclaredTests(before, after, collecting()).map(({ taskId, file }) => [taskId, file]))
      .toEqual([["T1", "src/c.test.ts"], ["T2", "src/a.test.ts"]]);
    expect(newlyDeclaredTests(after, after, collecting())).toEqual([]);
  });

  it.each<[string, readonly CollectingTask[], readonly CollectingTask[]]>([
    ["gives a Test-File Task its first implementation file", [task("T1", 1, ["src/a.test.ts"])], [task("T1", 1, ["src/a.test.ts", "src/a.ts"])]],
    [
      "takes away the configuration change the test waited for",
      [task("T0", 1, ["src/x.ts", "vitest.config.ts"]), task("T1", 1, ["src/a.ts", "src/a.test.ts"])],
      [task("T0", 1, ["src/x.ts"]), task("T1", 1, ["src/a.ts", "src/a.test.ts"])],
    ],
  ])("holds an edit to a test it was declared with when the edit %s, and not the edit that undoes it", (_, settles, fatal) => {
    expect(newlyDeclaredTests(settles, fatal, collecting()).map(({ taskId, file }) => [taskId, file])).toEqual([["T1", "src/a.test.ts"]]);
    expect(newlyDeclaredTests(fatal, settles, collecting())).toEqual([]);
  });
});

describe("judgeCollection", () => {
  const TEST = "apps/x/a.test.ts";
  const T4 = task("T4", 2, ["apps/x/a.ts", TEST]);
  const judge = (tasks: readonly CollectingTask[], observation: CollectionObservation = observed([TEST], [TEST])) => {
    const [first, ...rest] = declared(tasks);
    if (first === undefined) throw new Error("the Tasks under test declare a test file");
    return judgeCollection([first, ...rest], observation);
  };

  it("says nothing of a collected file", () => {
    expect(judge([T4], observed([TEST], []))).toEqual({ refusals: [], notices: [] });
  });

  it("refuses a file its Task must run, naming the Task, the Wave, the file and what to do", () => {
    expect(judge([T4])).toEqual({
      refusals: [`Task T4 (Wave 2) declares the test file \`${TEST}\`, which the project's affectedRunner does not collect, so no engine run could ` +
        "ever prove the Task. Declare the test where the runner collects it, or have a Task of Wave 2 or earlier declare and change the runner's configuration"],
      notices: [],
    });
  });

  it.each([
    ["the test itself", ["lib/a.ts", "lib/config.test.ts"]],
    ["the test itself, named after a runner", ["lib/a.ts", "lib/vitest.config.test.ts"]],
    ["the source beside it", ["lib/config.ts", "lib/config.test.ts"]],
    ["another test", ["lib/a.ts", "lib/a.test.ts", "lib/jest.config.spec.ts"]],
  ])("never takes %s for a configuration change", (_, files) => {
    const tests = files.filter((file) => file !== "lib/a.ts" && file !== "lib/config.ts");
    const { refusals, notices } = judge([task("T1", 1, files)], observed(tests, tests));
    expect(refusals).toHaveLength(tests.length);
    expect(notices).toEqual([]);
  });

  it("names the Task that changes the configuration too late", () => {
    const { refusals, notices } = judge([T4, task("T20", 6, ["vitest.config.ts"]), task("T19", 5, ["vitest.config.ts"])]);
    expect(notices).toEqual([]);
    expect(refusals).toEqual([expect.stringContaining("Task T19 changes `vitest.config.ts` only in Wave 5: move that change to Wave 2 or earlier")]);
  });

  it.each([1, 2])("only notes the file when a Task of Wave %i changes the configuration in time", (wave) => {
    const { refusals, notices } = judge([T4, task("T1", wave, ["vitest.config.ts"])]);
    expect(refusals).toEqual([]);
    expect(notices).toEqual([expect.stringContaining(`Task T1 changes \`vitest.config.ts\` in Wave ${wave}, so make sure`)]);
  });

  it("still waits for the configuration change of a failed Task, which is attempted again", () => {
    expect(judge([T4, task("T1", 1, ["vitest.config.ts"], { status: "failed" })]).refusals).toEqual([]);
  });

  it.each(["implemented", "completed"] as const)("expects nothing more of a configuration Task that is %s: the runner was asked after it", (status) => {
    expect(judge([T4, task("T1", 1, ["vitest.config.ts"], { status })]).refusals).toHaveLength(1);
  });

  it("only notes a file its Task can settle without", () => {
    const { refusals, notices } = judge([task("T4", 2, ["apps/x/a.ts", TEST], { verification_policy: POLICIES.regressionOnly })]);
    expect(refusals).toEqual([]);
    expect(notices).toEqual([expect.stringContaining("The Task can settle without it")]);
  });

  it("refuses nothing it could not determine, and says why", () => {
    expect(judge([T4], undetermined([TEST], "the runner wrote no report"))).toEqual({
      refusals: [],
      notices: [`Loom could not tell whether the affectedRunner collects \`${TEST}\`: the runner wrote no report`],
    });
  });

  it("refuses a file known to be uncollected though the others could not be told", () => {
    const tasks = [task("T1", 1, ["src/a.ts", "src/a.test.ts", "lib/b.test.ts"])];
    expect(judge(tasks, undetermined(["src/a.test.ts", "lib/b.test.ts"], "x", ["lib/b.test.ts"], ["src/a.test.ts"]))).toEqual({
      refusals: [expect.stringContaining("declares the test file `lib/b.test.ts`")],
      notices: ["Loom could not tell whether the affectedRunner collects `src/a.test.ts`: x"],
    });
  });

  it("names only the files that could not be told, and says nothing when no declared test is among them", () => {
    const tasks = [task("T1", 1, ["src/a.ts", "src/a.test.ts", "lib/b.test.ts"])];
    const asked = ["src/a.test.ts", "lib/b.test.ts", "lib/c.test.ts"];
    expect(judge(tasks, undetermined(asked, "x", [], ["lib/b.test.ts"])))
      .toEqual({ refusals: [], notices: ["Loom could not tell whether the affectedRunner collects `lib/b.test.ts`: x"] });
    expect(judge(tasks, undetermined(asked, "x", [], ["lib/c.test.ts"]))).toEqual({ refusals: [], notices: [] });
  });

  it("prints a notice as one labelled sentence", () => {
    expect(renderCollectionNotice("look here")).toBe("Test collection: look here.");
  });

  it("judges a file two Tasks declare for each of them, and names it once in a notice", () => {
    const later = task("T9", 3, ["apps/x/b.ts", TEST]);
    expect(judge([T4, later]).refusals).toEqual([expect.stringContaining("Task T4 (Wave 2)"), expect.stringContaining("Task T9 (Wave 3)")]);
    expect(judge([T4, later], undetermined([TEST], "x")).notices)
      .toEqual([`Loom could not tell whether the affectedRunner collects \`${TEST}\`: x`]);
  });

  it("refuses a file nobody asked about, whatever was observed", () => {
    for (const observation of [NOTHING_ASKED, undetermined([], "x")]) {
      expect(judge([T4], observation)).toEqual({ refusals: [expect.stringContaining(`\`${TEST}\` went unasked. Run the command again`)], notices: [] });
    }
  });
});

describe("several toolchains (ADR-0207): each sentence names the runner that owns the file", () => {
  const JAVA = "src/test/java/a/AlertTest.java";
  const SCRIPT = "scripts/a.test.ts";
  const collectors = present("the runners of the mixed manifest", collectingRunnerOf(mixedManifest(), []) ?? undefined);
  const judge = (tasks: readonly CollectingTask[], observation: CollectionObservation) =>
    judgeCollection(present("a declared test", nonEmpty(declaredTests(tasks, collectors)) ?? undefined), observation);
  const scripts = task("T1", 1, ["scripts/a.ts", SCRIPT]);
  const both = task("T2", 1, ["scripts/a.ts", SCRIPT, "src/main/java/a/Alert.java", JAVA]);

  it("knows the owner of each declared test", () => {
    expect(declaredTests([both], collectors).map(({ file, owner }) => [file, owner])).toEqual([[SCRIPT, "scripts"], [JAVA, null]]);
  });

  it("refuses and notes an uncollected file by its own runner", () => {
    const uncollected = observed([SCRIPT], [SCRIPT]);
    expect(judge([scripts], uncollected).refusals)
      .toEqual([expect.stringContaining(`declares the test file \`${SCRIPT}\`, which the runner of the toolchain \`scripts\` does not collect`)]);
    expect(judge([scripts, task("T0", 1, ["bunfig.toml"])], uncollected).notices)
      .toEqual([expect.stringMatching(/^the runner of the toolchain `scripts` does not collect .* today\. Task T0 changes/)]);
    expect(judge([task("T1", 1, ["scripts/a.ts", SCRIPT], { verification_policy: POLICIES.regressionOnly })], uncollected).notices)
      .toEqual([expect.stringMatching(/^the runner of the toolchain `scripts` does not collect .*The Task can settle without it/)]);
  });

  it("says whose runner could not tell of a file, and whose went unasked", () => {
    expect(judge([both], undetermined([SCRIPT, JAVA], "x", [], [SCRIPT])).notices)
      .toEqual([`Loom could not tell whether the runner of the toolchain \`scripts\` collects \`${SCRIPT}\`: x`]);
    expect(judge([both], undetermined([SCRIPT, JAVA], "x")).notices)
      .toEqual([`Loom could not tell whether the runner of the toolchain \`scripts\` and the affectedRunner collect \`${SCRIPT}\`, \`${JAVA}\`: x`]);
    expect(judge([both], observed([JAVA], [])).refusals).toEqual([expect.stringContaining("changed while the runner of the toolchain `scripts` was asked")]);
    expect(judge([both], NOTHING_ASKED).refusals).toEqual([expect.stringContaining("and the affectedRunner were asked")]);
  });

  it("joins what each runner told, naming a runner only beside another", () => {
    const owner = ownerOf(collectors.runners, SCRIPT);
    const unread = { owner, observation: undetermined([SCRIPT], "no report") };
    expect(joinObservations([SCRIPT], [unread])).toEqual(undetermined([SCRIPT], "no report"));
    expect(joinObservations([SCRIPT, JAVA], [unread, { owner: null, observation: observed([JAVA], [JAVA]) }]))
      .toEqual(undetermined([SCRIPT, JAVA], "the runner of the toolchain `scripts`: no report", [JAVA], [SCRIPT]));
    expect(joinObservations([SCRIPT, JAVA], [{ owner, observation: observed([SCRIPT], []) }, { owner: null, observation: observed([JAVA], [JAVA]) }]))
      .toEqual(observed([SCRIPT, JAVA], [JAVA]));
  });
});

describe("plan edits", () => {
  const before = engineRunGraph(["src/other.ts"]);
  const after = engineRunGraph(["src/other.ts", "src/other.test.ts"]);

  it("asks the graph's runner about the test files the edit adds", () => {
    const question = planEditCollectionQuestion(before, after);
    expect(question?.tests.map(({ file }) => file)).toEqual(["src/other.test.ts"]);
    expect(question?.collecting).toEqual(collecting());
  });

  it("asks nothing when the edit adds no test file, or the graph admits agents' own commands", () => {
    expect(planEditCollectionQuestion(after, after)).toBeNull();
    expect(planEditCollectionQuestion(before, agentCommandGraph(after))).toBeNull();
    expect(judgePlanEditCollection(after, after, NOTHING_ASKED)).toEqual({ refusals: [], notices: [] });
  });

  it("judges the written edit by the preview's answer, and refuses one that outgrew it", () => {
    expect(judgePlanEditCollection(before, after, observed(["src/other.test.ts"], [])).refusals).toEqual([]);
    expect(judgePlanEditCollection(before, after, NOTHING_ASKED).refusals).toEqual([expect.stringContaining("went unasked")]);
  });

  it("has no collecting runner without an affected runner", () => {
    expect(collectingRunnerOf(undefined, [])).toBeNull();
    expect(collectingRunnerOf(mutationManifest({ affectedRunner: undefined, taskMutationCheck: "off" }), [])).toBeNull();
  });
});
