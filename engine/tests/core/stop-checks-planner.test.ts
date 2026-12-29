/**
 * Unit and property tests for the one stop-check planner (INV-1, AD-9) and
 * the combined plan view (AD-11).
 *
 * `planStopChecks(graph, taskId, changed, tree)` decides both checks. Most
 * tests below pass NO_ATTEMPT_TREE; the Test Support Files block passes real
 * reach, and the declared tests block files that exist. Its acceptance arm must stay the slice-1 acceptance decision, whatever the
 * changed files, and its affected arm forms the runner command only
 * through `affectedRunnerCheck`, over the changed files beneath the runner's
 * cwd. `renderStopChecksPlan` prints the CT-1 acceptance lines unchanged and
 * then the affected section, or exactly one off-reason (FR-028, AS-032,
 * AS-033). A manifest without the new keys freezes no affected runner, so I7
 * is off with the stated reason (FR-017, AS-017).
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import {
  AFFECTED_OFF_REASON_TEXT,
  AFFECTED_OTHER_TOOLCHAIN_PREFIX,
  AFFECTED_OUTSIDE_CWD_PREFIX,
  AFFECTED_SECTION_HEADING,
  AFFECTED_STOP_CHECK_OFF,
  AFFECTED_TEST_SUPPORT_HEADING,
  AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX,
  AFFECTED_UNREACHED_SUPPORT_PREFIX,
  MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  affectedRunnerFiles,
  selectedChangedFiles,
  selectedDeclaredTests,
  selectedTestSupport,
  type ChangedFilePath,
  type ChangedFiles,
  type StopChecksPlan,
} from "../../src/core/affected-stop-check-types";
import { NO_ATTEMPT_TREE, type AttemptTree } from "../../src/core/attempt-tree";
import { stopCheckExpectation } from "../../src/core/acceptance-contract/stop-check";
import {
  renderStopCheckPlan,
  renderStopChecksPlan,
  stopCheckPlanView,
  stopChecksPlanView,
} from "../../src/core/acceptance-contract/stop-check-plan";
import { planStopChecks } from "../../src/core/acceptance-contract/stop-check-planner";
import { changedFilesAtStop } from "../../src/core/changed-files";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { UNKNOWN_TASK_PREFIX } from "../../src/core/stop-check-plan-types";
import {
  acceptanceRunnerCheck,
  affectedRunnerCheck,
  freezeVerificationManifest,
  type FrozenVerificationManifest,
} from "../../src/core/verification-manifest";
import type { Task, TaskGraph } from "../../src/types";
import { task } from "../fixtures/contract-status-fixtures";
import { acceptancePlanLines, affectedOffSection, frozenContract } from "../fixtures/stop-check-plan-fixtures";
import { ACCEPTANCE_REPORT, ACCEPTANCE_RUNNER, AFFECTED_REPORT, AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { parseReviewPath } from "../../src/core/review-packet";
import { value } from "../fixtures/parse-result";
import { mixedManifest } from "../fixtures/second-toolchain";
import { graphFixture } from "../fixtures/task-lifecycle";
import { NO_TEST_SUPPORT_REACH, type SupportFileReach } from "../../src/core/test-support-reach";

const TYPES = "src/payload-types.ts";
const ACCEPTANCE_FILE = "tests/payload.acceptance.test.ts";
const OWED = "AS-001: one valid call wins";

const NODE_RUNNER = Object.freeze({
  executable: "node",
  args: ["--test", "--test-reporter=junit", `--test-reporter-destination=${AFFECTED_REPORT}`, "{files}"],
  cwd: ".",
  timeoutMs: MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  report: { kind: "required-file", path: AFFECTED_REPORT },
});

function frozen(document: Readonly<Record<string, unknown>>): FrozenVerificationManifest {
  const result = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({ kind: "loom-verification-manifest", checks: [], ...document })));
  if (!result.ok) throw new Error(`fixture manifest refused: ${result.error.errors.join("; ")}`);
  return result.value;
}

const bothRunners = (affected: Readonly<Record<string, unknown>> = AFFECTED_RUNNER): FrozenVerificationManifest =>
  frozen({ schemaVersion: 2, acceptanceRunner: ACCEPTANCE_RUNNER, affectedRunner: affected });

const TASKS: readonly Task[] = [
  task("T1", 1, [TYPES, ACCEPTANCE_FILE]),
  task("T2", 2, ["src/payload.ts"], ["AS-001"]),
  task("T3", 2, ["src/ledger.ts"]),
];

const CONTRACT: AcceptanceContract = frozenContract({
  id: "CT-1",
  types: TYPES,
  files: [{ path: ACCEPTANCE_FILE, anchors: ["AS-001"] }],
  roster: [{ file: ACCEPTANCE_FILE, name: OWED, anchors: ["AS-001"] }],
});

const graphOf = (manifest?: FrozenVerificationManifest, tasks: readonly Task[] = TASKS): TaskGraph => ({
  ...graphFixture(tasks),
  acceptance_contracts: [CONTRACT],
  ...(manifest === undefined ? {} : { verification_manifest: manifest }),
});

/** Changed files as the shell hands them over: always through the INV-7 owner. */
const changed = (...files: string[]): ChangedFiles =>
  changedFilesAtStop(files.map((path) => ({ kind: "FileWrite", path, via: "tool" })), "/work/repo", () => true);
const NONE: ChangedFiles = changed();

/** A tree that resolves no Test Support File and holds the files `exists` says. */
const treeWhere = (exists: AttemptTree["exists"]): AttemptTree => ({ ...NO_ATTEMPT_TREE, exists });

const nonEmptyOf = <T,>(values: readonly T[]): NonEmpty<T> => values as unknown as NonEmpty<T>;

/** A plan's affected arm with an `on` arm's selections projected through the
 *  one derivation each reader uses: the runner's files, the changed files that
 *  go as themselves, and the Test Support Files. */
function affectedOf(plan: StopChecksPlan) {
  if (plan.kind !== "known") throw new Error("the fixture Task is known");
  const { affected } = plan;
  if (affected.kind === "off") return affected;
  const { selections, command, reportPath } = affected;
  return {
    kind: "on" as const,
    files: affectedRunnerFiles(command.cwd, selections),
    changed: selectedChangedFiles(selections),
    support: selectedTestSupport(selections),
    command,
    reportPath,
  };
}

function renderedLines(graph: TaskGraph, taskId: string, files: ChangedFiles): readonly string[] {
  const rendering = renderStopChecksPlan(graph, taskId, files, NO_ATTEMPT_TREE);
  if (rendering.kind !== "rendered") throw new Error(`${taskId} is not in the fixture graph`);
  return rendering.lines;
}

describe("planStopChecks", () => {
  it("is unknown-task for an id absent from the TaskGraph", () => {
    expect(planStopChecks(graphOf(bothRunners()), "T9", changed("src/a.ts"), NO_ATTEMPT_TREE)).toEqual({ kind: "unknown-task" });
  });

  it("decides the acceptance arm exactly as before, whatever the changed files", () => {
    const graph = graphOf(bothRunners());
    const task2 = graph.tasks.find(({ id }) => id === "T2")!;
    const check = stopCheckExpectation(graph.acceptance_contracts!, graph.tasks, task2);
    if (check.kind !== "owed") throw new Error("T2 owes AS-001");
    const command = acceptanceRunnerCheck(graph.verification_manifest!.acceptanceRunner!, check.files);
    if (!command.ok) throw new Error("the acceptance runner forms a command");

    for (const files of [NONE, changed("src/payload.ts")]) {
      const plan = planStopChecks(graph, "T2", files, NO_ATTEMPT_TREE);
      expect(plan).toMatchObject({ kind: "known", task: { id: "T2", wave: 2 } });
      if (plan.kind !== "known") continue;
      expect(plan.acceptance).toEqual({ kind: "on", check, command: command.value, reportPath: ACCEPTANCE_REPORT });
      const t3 = planStopChecks(graph, "T3", files, NO_ATTEMPT_TREE);
      expect(t3.kind === "known" && t3.acceptance).toEqual({ kind: "off", reason: { kind: "nothing-owed" } });
    }
  });

  it.each<[string, FrozenVerificationManifest | undefined]>([
    ["a schema-1 manifest", frozen({ schemaVersion: 1 })],
    ["a schema-2 manifest without the new keys", frozen({ schemaVersion: 2, acceptanceRunner: ACCEPTANCE_RUNNER })],
    ["no verification manifest", undefined],
  ])("AS-017: FR-017: %s plans the affected check off with no-runner, before any changed-files reason", (_label, manifest) => {
    const graph = graphOf(manifest);
    for (const files of [NONE, changed("src/ledger.ts")]) {
      expect(planStopChecks(graph, "T3", files, NO_ATTEMPT_TREE)).toMatchObject({ kind: "known", affected: { kind: "off", reason: { kind: "no-runner" } } });
    }
  });

  it("plans the affected check off with no-changed-files and no outside detail when the attempt changed nothing", () => {
    expect(planStopChecks(graphOf(bothRunners()), "T3", NONE, NO_ATTEMPT_TREE))
      .toMatchObject({ kind: "known", affected: { kind: "off", reason: { kind: "no-changed-files", outsideCwd: null } } });
  });

  it("forms the affected command over the changed files through affectedRunnerCheck", () => {
    const graph = graphOf(bothRunners());
    const files = nonEmptyOf<ChangedFilePath>(["src/ledger.ts", "src/ledger.test.ts"] as ChangedFilePath[]);
    const command = affectedRunnerCheck(graph.verification_manifest!.affectedRunner!, files);
    if (!command.ok) throw new Error("the affected runner forms a command");

    expect(affectedOf(planStopChecks(graph, "T3", changed(...files), NO_ATTEMPT_TREE)))
      .toMatchObject({ kind: "on", files, command: command.value, reportPath: AFFECTED_REPORT });
  });

  it("filters the changed files to those beneath the runner cwd, and names the rest when none remain", () => {
    const graph = graphOf(bothRunners({ ...AFFECTED_RUNNER, cwd: "engine" }));

    const on = planStopChecks(graph, "T3", changed("src/ledger.ts", "engine/src/a.ts", "engineering/b.ts", "engine/tests/a.test.ts"), NO_ATTEMPT_TREE);
    expect(affectedOf(on)).toMatchObject({ kind: "on", files: ["engine/src/a.ts", "engine/tests/a.test.ts"] });
    if (on.kind === "known" && on.affected.kind === "on") {
      expect(on.affected.command.cwd).toBe("engine");
      expect(on.affected.command.args.slice(-2)).toEqual(["src/a.ts", "tests/a.test.ts"]);
    }

    expect(planStopChecks(graph, "T3", changed("src/ledger.ts", "engineering/b.ts"), NO_ATTEMPT_TREE)).toMatchObject({
      kind: "known",
      affected: { kind: "off", reason: { kind: "no-changed-files", outsideCwd: ["src/ledger.ts", "engineering/b.ts"] } },
    });
  });

  describe("in a repository of two toolchains (loom#322)", () => {
    const [JAVA, JAVA_TEST] = ["src/main/java/a/A.java", "src/test/java/a/ATest.java"];
    const [SCRIPT, SCRIPT_TEST] = ["scripts/f.ts", "scripts/f.test.ts"];
    const graph = {
      ...graphFixture([task("T1", 1, [JAVA, JAVA_TEST, SCRIPT, SCRIPT_TEST])]),
      acceptance_contracts: [],
      verification_manifest: mixedManifest(),
    };
    const everything: AttemptTree = { reach: NO_TEST_SUPPORT_REACH, exists: () => true };

    it("hands the affected runner only the files it owns, and names the others", () => {
      const plan = planStopChecks(graph, "T1", changed(JAVA, SCRIPT), everything);
      expect(affectedOf(plan)).toMatchObject({ kind: "on", files: [JAVA, JAVA_TEST] });
      expect(plan).toMatchObject({ affected: { otherToolchain: [SCRIPT] } });
      expect(renderedLines(graph, "T1", changed(JAVA, SCRIPT)).at(-1)).toBe(`  ${AFFECTED_OTHER_TOOLCHAIN_PREFIX}: ${SCRIPT}`);
      expect(planStopChecks(graph, "T1", changed(JAVA), everything)).toMatchObject({ affected: { otherToolchain: [] } });
    });

    it("is off for another toolchain's file, not silently done, beside test support that gives the runner nothing", () => {
      const unreached: AttemptTree = { reach: () => ({ kind: "unreached" }), exists: () => true };
      expect(affectedOf(planStopChecks(graph, "T1", changed("src/test/java/a/Rows.java", SCRIPT), unreached)))
        .toEqual({ kind: "off", reason: { kind: "other-toolchain", files: [SCRIPT] } });
    });

    it("is off, naming the files, when every changed file belongs to another toolchain", () => {
      expect(affectedOf(planStopChecks(graph, "T1", changed(SCRIPT, SCRIPT_TEST), everything)))
        .toEqual({ kind: "off", reason: { kind: "other-toolchain", files: [SCRIPT, SCRIPT_TEST] } });
      expect(renderedLines(graph, "T1", changed(SCRIPT)).slice(-3)).toEqual([
        ...affectedOffSection("other-toolchain"),
        `    ${AFFECTED_OTHER_TOOLCHAIN_PREFIX}: ${SCRIPT}`,
      ]);
    });

    it("never hands it another toolchain's test that reaches a changed test support file", () => {
      const support = "src/test/java/a/Rows.java";
      const reachedBy = (...tests: readonly string[]): AttemptTree => ({
        reach: () => ({ kind: "reached", tests: nonEmptyOf(tests.map((path) => value(parseReviewPath(path, "test")))) }),
        exists: () => false,
      });
      const mixed = planStopChecks(graph, "T1", changed(support), reachedBy(SCRIPT_TEST, JAVA_TEST));
      expect(affectedOf(mixed)).toMatchObject({ kind: "on", files: [JAVA_TEST] });
      expect(mixed).toMatchObject({ affected: { otherToolchain: [SCRIPT_TEST] } });
    });

    it("gives the runner nothing for a test support file only another toolchain's tests reach", () => {
      const support = "src/test/java/a/Rows.java";
      const reached: AttemptTree = { reach: () => ({ kind: "reached", tests: nonEmptyOf([value(parseReviewPath(SCRIPT_TEST, "test"))]) }), exists: () => false };
      expect(affectedOf(planStopChecks(graph, "T1", changed(support), reached)))
        .toEqual({ kind: "off", reason: { kind: "other-toolchain", files: [SCRIPT_TEST] } });
      const beside = planStopChecks(graph, "T1", changed(JAVA, support), reached);
      expect(affectedOf(beside)).toMatchObject({
        kind: "on", files: [JAVA], changed: [JAVA], support: [{ path: support, reach: { kind: "other-toolchain", tests: [SCRIPT_TEST] } }],
      });
      expect(beside).toMatchObject({ affected: { otherToolchain: [SCRIPT_TEST] } });
      const rendered = renderStopChecksPlan(graph, "T1", changed(JAVA, support), reached);
      expect(JSON.stringify(rendered)).toContain(`${support} — only another toolchain's tests reach it: not run`);
    });
  });

  it("plans command-refused with the builder's errors when the runner refuses the files", () => {
    const graph = graphOf(frozen({ schemaVersion: 2, affectedRunner: NODE_RUNNER }));
    const refused = affectedRunnerCheck(graph.verification_manifest!.affectedRunner!, nonEmptyOf(["src/ledger.test.js", "-e"]));
    if (refused.ok) throw new Error("node refuses an inline-evaluation option");

    expect(planStopChecks(graph, "T3", changed("src/ledger.test.js", "-e"), NO_ATTEMPT_TREE)).toMatchObject({
      kind: "known",
      affected: { kind: "off", reason: { kind: "command-refused", errors: refused.error.errors } },
    });
  });

  it("is total and the affected arm agrees with affectedRunnerCheck over the files beneath the cwd", () => {
    const file = fc.array(fc.constantFrom("src", "engine", "tests", "a.ts", "b.test.ts", "-e"), { minLength: 1, maxLength: 3 })
      .map((parts) => parts.join("/"));
    const cwd = fc.constantFrom(".", "engine", "src");
    const runner = fc.constantFrom<Readonly<Record<string, unknown>>>(AFFECTED_RUNNER, NODE_RUNNER);
    fc.assert(fc.property(fc.array(file, { maxLength: 6 }), cwd, runner, fc.constantFrom("T1", "T2", "T3"), (files, at, base, taskId) => {
      const graph = graphOf(bothRunners({ ...base, cwd: at }));
      const files$ = changed(...files);
      const plan = planStopChecks(graph, taskId, files$, NO_ATTEMPT_TREE);
      if (plan.kind !== "known") throw new Error("every fixture Task is known");
      const all: readonly string[] = files$.kind === "none" ? [] : files$.files;
      const beneath = all.filter((path) => at === "." || path.startsWith(`${at}/`));
      const command = beneath.length === 0 ? null : affectedRunnerCheck(graph.verification_manifest!.affectedRunner!, nonEmptyOf(beneath));
      const expected = all.length === 0
        ? { kind: "off", reason: { kind: "no-changed-files", outsideCwd: null } }
        : command === null
          ? { kind: "off", reason: { kind: "no-changed-files", outsideCwd: all } }
          : command.ok
            ? { kind: "on", files: beneath, changed: beneath, support: [], command: command.value, reportPath: AFFECTED_REPORT }
            : { kind: "off", reason: { kind: "command-refused", errors: command.error.errors } };
      expect(affectedOf(plan)).toEqual(expected);
    }));
  });
});

describe("renderStopChecksPlan", () => {
  it("refuses an unknown id exactly as the acceptance view does", () => {
    const graph = graphOf(bothRunners());
    expect(renderStopChecksPlan(graph, "T9", changed("src/a.ts"), NO_ATTEMPT_TREE)).toEqual(renderStopCheckPlan(graph, "T9"));
    expect(renderStopChecksPlan(graph, "T9", NONE, NO_ATTEMPT_TREE)).toEqual({ kind: "unknown-task", taskId: "T9", message: `${UNKNOWN_TASK_PREFIX} T9 in the TaskGraph` });
    expect(stopChecksPlanView(graph, "T9", NONE, NO_ATTEMPT_TREE)).toEqual({ kind: "unknown-task", taskId: "T9" });
  });

  it("AS-032: FR-028: renders the unchanged acceptance lines, then the changed files, cwd, expanded argv and report path", () => {
    const graph = graphOf(bothRunners());

    expect(renderedLines(graph, "T2", changed("src/payload.ts", "src/payload.test.ts"))).toEqual([
      ...acceptancePlanLines(graph, "T2"),
      AFFECTED_SECTION_HEADING,
      "  changed files:",
      "    src/payload.ts",
      "    src/payload.test.ts",
      "  cwd: .",
      `  argv: ${JSON.stringify(["vitest", "related", "--run", "--reporter=junit", `--outputFile=${AFFECTED_REPORT}`, "src/payload.ts", "src/payload.test.ts"])}`,
      `  report: ${AFFECTED_REPORT}`,
    ]);
  });

  it("AS-032: FR-028: shows the files beneath the cwd by repository path and the argv relative to the cwd", () => {
    const graph = graphOf(bothRunners({ ...AFFECTED_RUNNER, cwd: "engine" }));

    expect(renderedLines(graph, "T3", changed("src/ledger.ts", "engine/src/a.ts")).slice(acceptancePlanLines(graph, "T3").length)).toEqual([
      AFFECTED_SECTION_HEADING,
      "  changed files:",
      "    engine/src/a.ts",
      "  cwd: engine",
      `  argv: ${JSON.stringify(["vitest", "related", "--run", "--reporter=junit", `--outputFile=${AFFECTED_REPORT}`, "src/a.ts"])}`,
      `  report: ${AFFECTED_REPORT}`,
    ]);
  });

  it("AS-017: FR-017: AS-033: with no affected runner frozen, the affected section is off for no-runner alone", () => {
    for (const manifest of [frozen({ schemaVersion: 1 }), frozen({ schemaVersion: 2, acceptanceRunner: ACCEPTANCE_RUNNER })]) {
      const graph = graphOf(manifest);
      expect(renderedLines(graph, "T3", changed("src/ledger.ts"))).toEqual([...acceptancePlanLines(graph, "T3"), ...affectedOffSection("no-runner")]);
    }
  });

  it("AS-033: FR-028: with no changed files the affected section is off for that one reason", () => {
    const graph = graphOf(bothRunners());
    expect(renderedLines(graph, "T2", NONE)).toEqual([...acceptancePlanLines(graph, "T2"), ...affectedOffSection("no-changed-files")]);
  });

  it("AS-033: FR-028: names each changed file outside the runner cwd under the no-changed-files reason", () => {
    const graph = graphOf(bothRunners({ ...AFFECTED_RUNNER, cwd: "engine" }));

    expect(renderedLines(graph, "T3", changed("src/ledger.ts", "pi/x.ts"))).toEqual([
      ...acceptancePlanLines(graph, "T3"),
      ...affectedOffSection("no-changed-files"),
      `    ${AFFECTED_OUTSIDE_CWD_PREFIX}: src/ledger.ts`,
      `    ${AFFECTED_OUTSIDE_CWD_PREFIX}: pi/x.ts`,
    ]);
  });

  it("AS-033: FR-028: shows each refusal error under the command-refused reason", () => {
    const graph = graphOf(frozen({ schemaVersion: 2, affectedRunner: NODE_RUNNER }));
    const refused = affectedRunnerCheck(graph.verification_manifest!.affectedRunner!, nonEmptyOf(["src/ledger.test.js", "-e"]));
    if (refused.ok) throw new Error("node refuses an inline-evaluation option");

    expect(renderedLines(graph, "T3", changed("src/ledger.test.js", "-e"))).toEqual([
      ...acceptancePlanLines(graph, "T3"),
      ...affectedOffSection("command-refused"),
      ...refused.error.errors.map((error) => `    ${error}`),
    ]);
  });

  it("projects the CT-1 acceptance view unchanged inside the combined view", () => {
    const graph = graphOf(bothRunners());
    for (const taskId of ["T1", "T2", "T3"]) {
      const view = stopChecksPlanView(graph, taskId, changed("src/ledger.ts"), NO_ATTEMPT_TREE);
      expect(view).toMatchObject({ kind: "known", acceptance: stopCheckPlanView(graph, taskId) });
    }
    expect(stopChecksPlanView(graph, "T3", changed("src/ledger.ts"), NO_ATTEMPT_TREE)).toMatchObject({
      kind: "known",
      affected: {
        kind: "on",
        selections: [{ kind: "changed", path: "src/ledger.ts" }],
        command: {
          argv: ["vitest", "related", "--run", "--reporter=junit", `--outputFile=${AFFECTED_REPORT}`, "src/ledger.ts"],
          cwd: ".",
          reportPath: AFFECTED_REPORT,
        },
      },
    });
  });

  it("always begins with the CT-1 lines and renders exactly one affected section", () => {
    const file = fc.array(fc.constantFrom("src", "engine", "a.ts", "b.test.ts", "-e"), { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));
    const manifest = fc.constantFrom<FrozenVerificationManifest | undefined>(
      undefined,
      frozen({ schemaVersion: 1 }),
      bothRunners(),
      bothRunners({ ...AFFECTED_RUNNER, cwd: "engine" }),
      frozen({ schemaVersion: 2, affectedRunner: NODE_RUNNER }),
    );
    fc.assert(fc.property(manifest, fc.array(file, { maxLength: 5 }), fc.constantFrom("T1", "T2", "T3"), (m, files, taskId) => {
      const graph = graphOf(m);
      const lines = renderedLines(graph, taskId, changed(...files));
      const head = acceptancePlanLines(graph, taskId);
      expect(lines.slice(0, head.length)).toEqual(head);
      expect(lines.filter((line) => line === AFFECTED_SECTION_HEADING)).toHaveLength(1);
      expect(lines[head.length]).toBe(AFFECTED_SECTION_HEADING);
      const offLines = lines.filter((line) => line.startsWith(`  ${AFFECTED_STOP_CHECK_OFF} — `));
      const on = lines.includes("  changed files:");
      expect(Number(on) + offLines.length).toBe(1);
      expect(lines.some((line) => line.includes("{files}"))).toBe(false);
    }));
  });
});

describe("the Task's declared tests (loom#435)", () => {
  const SOURCE = "src/ledger.ts";
  const TEST = "src/ledger.test.ts";
  const OTHER = "tests/ledger.property.test.ts";
  const graph = (manifest = bothRunners()): TaskGraph =>
    graphOf(manifest, [task("T3", 2, [SOURCE, TEST, OTHER, TEST])]);
  const plan = (files: ChangedFiles, present: readonly string[], from = graph()) =>
    affectedOf(planStopChecks(from, "T3", files, treeWhere((path) => present.includes(path))));

  it("runs beside a changed source file, each once and in declared order", () => {
    const planned = plan(changed(SOURCE), [SOURCE, TEST, OTHER]);
    expect(planned).toMatchObject({ kind: "on", files: [SOURCE, TEST, OTHER], changed: [SOURCE] });
    if (planned.kind === "on") expect(planned.command.args.slice(-3)).toEqual([SOURCE, TEST, OTHER]);
  });

  it("names a changed test only as changed", () => {
    const planned = planStopChecks(graph(), "T3", changed(SOURCE, TEST), treeWhere(() => true));
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("the check is on");
    expect(selectedDeclaredTests(planned.affected.selections)).toEqual([OTHER]);
    expect(planned.affected.command.args.filter((arg) => arg === TEST)).toHaveLength(1);
  });

  it("leaves out a test that does not exist yet, or lies outside the runner cwd", () => {
    expect(plan(changed(SOURCE), [SOURCE, TEST])).toMatchObject({ kind: "on", files: [SOURCE, TEST] });
    expect(plan(changed(SOURCE), [SOURCE, TEST, OTHER], graph(bothRunners({ ...AFFECTED_RUNNER, cwd: "src" })))).toMatchObject({ kind: "on", files: [SOURCE, TEST] });
  });

  it("does not turn the check on for an attempt that changed nothing", () => {
    expect(plan(NONE, [TEST, OTHER])).toMatchObject({ kind: "off", reason: { kind: "no-changed-files" } });
  });

  it("names none under a manifest that froze no classification", () => {
    const { testFiles: _, ...unclassified } = bothRunners();
    expect(plan(changed(SOURCE), [TEST, OTHER], graph(unclassified as FrozenVerificationManifest))).toMatchObject({ kind: "on", files: [SOURCE] });
  });

  it("is listed under its own heading in the plan view", () => {
    const rendering = renderStopChecksPlan(graph(), "T3", changed(SOURCE), treeWhere(() => true));
    if (rendering.kind !== "rendered") throw new Error("T3 is known");
    const lines = rendering.lines.slice(rendering.lines.indexOf(AFFECTED_SECTION_HEADING));
    expect(lines.slice(0, 7)).toEqual([
      AFFECTED_SECTION_HEADING, "  changed files:", `    ${SOURCE}`, "  declared tests:", `    ${TEST}`, `    ${OTHER}`, "  cwd: .",
    ]);
  });
});

describe("Test Support Files (loom#264, ADR-0111): the affected arm runs the tests that reach a changed fixture", () => {
  const javaRunners = (): FrozenVerificationManifest =>
    frozen({ schemaVersion: 2, acceptanceRunner: ACCEPTANCE_RUNNER, affectedRunner: AFFECTED_RUNNER, testFileSuffixes: ["Test.java", "IT.java"] });
  const NOC_STUB = "svc/src/test/java/dk/acme/fixtures/NocStub.java";
  const ORPHAN = "svc/src/test/java/dk/acme/fixtures/OrphanBuilder.java";
  const LEDGER = "svc/src/main/java/dk/acme/Ledger.java";
  const HARNESS_TEST = "svc/src/test/java/dk/acme/HarnessTest.java";
  const ROUTING_IT = "svc/src/test/java/dk/acme/RoutingIT.java";
  const asPath = (raw: string): ChangedFilePath => raw as ChangedFilePath;
  const reach = (entries: Readonly<Record<string, SupportFileReach>>, exists = NO_ATTEMPT_TREE.exists): AttemptTree =>
    ({ reach: (path) => entries[path] ?? NO_TEST_SUPPORT_REACH(path), exists });
  const REACHED: SupportFileReach = { kind: "reached", tests: [asPath(HARNESS_TEST), asPath(ROUTING_IT)] };
  const affectedLines = (graph: TaskGraph, files: ChangedFiles, support: AttemptTree): readonly string[] => {
    const rendering = renderStopChecksPlan(graph, "T3", files, support);
    if (rendering.kind !== "rendered") throw new Error("T3 is known");
    return rendering.lines.slice(rendering.lines.indexOf(AFFECTED_SECTION_HEADING));
  };
  const argv = (...files: string[]) => JSON.stringify(["vitest", "related", "--run", "--reporter=junit", `--outputFile=${AFFECTED_REPORT}`, ...files]);

  it("replaces a reached fixture by the tests that reach it, keeping every other changed file, each once", () => {
    const plan = planStopChecks(graphOf(javaRunners()), "T3", changed(LEDGER, NOC_STUB, HARNESS_TEST), reach({ [NOC_STUB]: REACHED }));
    expect(affectedOf(plan)).toMatchObject({
      kind: "on",
      files: [LEDGER, HARNESS_TEST, ROUTING_IT],
      changed: [LEDGER, HARNESS_TEST],
      support: [{ path: NOC_STUB, reach: REACHED }],
    });
    // The plan holds one selection per changed file, in first-write order: the single source of all three.
    expect(plan).toMatchObject({
      affected: {
        selections: [
          { kind: "changed", path: LEDGER },
          { kind: "test-support", path: NOC_STUB, reach: REACHED },
          { kind: "changed", path: HARNESS_TEST },
        ],
      },
    });
    expect(affectedLines(graphOf(javaRunners()), changed(LEDGER, NOC_STUB), reach({ [NOC_STUB]: REACHED }))).toEqual([
      AFFECTED_SECTION_HEADING,
      "  changed files:",
      `    ${LEDGER}`,
      `  ${AFFECTED_TEST_SUPPORT_HEADING}`,
      `    ${NOC_STUB} — run through the tests that reach it: ${HARNESS_TEST}, ${ROUTING_IT}`,
      "  cwd: .",
      `  argv: ${argv(LEDGER, HARNESS_TEST, ROUTING_IT)}`,
      `  report: ${AFFECTED_REPORT}`,
    ]);
  });

  it("is off when every changed file is a fixture no test reaches, naming each", () => {
    const graph = graphOf(javaRunners());
    const support = reach({ [ORPHAN]: { kind: "unreached" } });
    expect(planStopChecks(graph, "T3", changed(ORPHAN), support))
      .toMatchObject({ affected: { kind: "off", reason: { kind: "only-unreached-test-support", files: [ORPHAN] } } });
    expect(affectedLines(graph, changed(ORPHAN), support)).toEqual([
      AFFECTED_SECTION_HEADING,
      `  ${AFFECTED_STOP_CHECK_OFF} — ${AFFECTED_OFF_REASON_TEXT["only-unreached-test-support"]}`,
      `    ${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${ORPHAN}`,
    ]);
    // Beside another changed file, an unreached fixture is simply not run.
    expect(affectedOf(planStopChecks(graph, "T3", changed(LEDGER, ORPHAN), support))).toMatchObject({ kind: "on", files: [LEDGER] });
  });

  it("runs a fixture whose reach is unresolved, or was never resolved, as itself", () => {
    const graph = graphOf(javaRunners());
    const unresolved: SupportFileReach = { kind: "unresolved", reason: "svc/src/test/java holds more than 5000 Java files" };
    expect(affectedOf(planStopChecks(graph, "T3", changed(NOC_STUB), reach({ [NOC_STUB]: unresolved }))))
      .toMatchObject({ kind: "on", files: [NOC_STUB], changed: [NOC_STUB], support: [{ path: NOC_STUB, reach: unresolved }] });
    expect(affectedOf(planStopChecks(graph, "T3", changed(NOC_STUB), NO_ATTEMPT_TREE)))
      .toMatchObject({ kind: "on", files: [NOC_STUB], support: [{ path: NOC_STUB, reach: { kind: "unresolved" } }] });
    expect(affectedLines(graph, changed(NOC_STUB), reach({ [NOC_STUB]: unresolved })))
      .toContain(`    ${NOC_STUB} — its reach could not be resolved (svc/src/test/java holds more than 5000 Java files): run as itself`);
  });

  it("is off with its own reason when the tests reaching a fixture all lie outside a narrower runner cwd, naming each file", () => {
    // The runner collects only beneath the fixtures package; the tests that reach NocStub sit above it.
    const graph = graphOf(frozen({
      schemaVersion: 2,
      affectedRunner: { ...AFFECTED_RUNNER, cwd: "svc/src/test/java/dk/acme/fixtures" },
      testFileSuffixes: ["Test.java", "IT.java"],
    }));
    const support = reach({ [NOC_STUB]: REACHED, [ORPHAN]: { kind: "unreached" } });
    expect(planStopChecks(graph, "T3", changed(NOC_STUB, ORPHAN), support)).toMatchObject({
      affected: { kind: "off", reason: { kind: "test-support-tests-outside-cwd", files: [NOC_STUB], unreached: [ORPHAN] } },
    });
    expect(affectedLines(graph, changed(NOC_STUB, ORPHAN), support)).toEqual([
      AFFECTED_SECTION_HEADING,
      `  ${AFFECTED_STOP_CHECK_OFF} — ${AFFECTED_OFF_REASON_TEXT["test-support-tests-outside-cwd"]}`,
      `    ${AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX}: ${NOC_STUB}`,
      `    ${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${ORPHAN}`,
    ]);
  });

  it("a declared test a changed fixture already reaches runs once, and is not named as declared", () => {
    const graph = graphOf(javaRunners(), [task("T3", 2, [NOC_STUB, HARNESS_TEST])]);
    const plan = planStopChecks(graph, "T3", changed(NOC_STUB), reach({ [NOC_STUB]: REACHED }, () => true));
    if (plan.kind !== "known" || plan.affected.kind !== "on") throw new Error("the check is on");
    expect(plan.affected.command.args.slice(-2)).toEqual([HARNESS_TEST, ROUTING_IT]);
    expect(selectedDeclaredTests(plan.affected.selections)).toEqual([]);
  });

  it("a declared test does not turn the check on beside a fixture that gives the runner nothing", () => {
    const graph = graphOf(javaRunners(), [task("T3", 2, [ORPHAN, HARNESS_TEST])]);
    expect(planStopChecks(graph, "T3", changed(ORPHAN), reach({ [ORPHAN]: { kind: "unreached" } }, () => true)))
      .toMatchObject({ affected: { kind: "off", reason: { kind: "only-unreached-test-support", files: [ORPHAN] } } });
  });

  it("names no Test Support File under a classification that cannot call a .java file a test", () => {
    const plan = planStopChecks(graphOf(bothRunners()), "T3", changed(NOC_STUB), reach({ [NOC_STUB]: { kind: "unreached" } }));
    expect(affectedOf(plan)).toMatchObject({ kind: "on", files: [NOC_STUB], changed: [NOC_STUB], support: [] });
  });
});
