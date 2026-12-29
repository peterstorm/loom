/**
 * INV-1 parity matrix: one planner decides both stop checks.
 *
 * Every row is a TaskGraph, a Task and the Task's changed files. Each sibling
 * entry point consumes the same input, and each must act on exactly the
 * commands `planStopChecks` (the owner) forms, in order, acceptance first:
 * - the live Claude stop shell, `runStopChecks` with blocking ports;
 * - the Pi report-only stop, `reportImplementationStopChecks`, fed the
 *   attempt's epoch as a ledger observation;
 * - the `helper stop-check-plan` view, `stopChecksPlanView` and the
 *   `renderStopChecksPlan` lines it prints.
 * None of them may re-derive what is owed, which files run or how a command
 * is formed, so any drift shows up as a row where they disagree.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportImplementationStopChecks } from "../../../pi/subagent-stop";
import { planStopChecks } from "../../src/core/acceptance-contract/stop-check-planner";
import { renderStopChecksPlan, stopChecksPlanView } from "../../src/core/acceptance-contract/stop-check-plan";
import {
  AFFECTED_NOTE_TEXT,
  AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX,
  AFFECTED_UNREACHED_SUPPORT_PREFIX,
  MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  affectedRunnerFiles,
  selectedChangedFiles,
  type ChangedFiles,
} from "../../src/core/affected-stop-check-types";
import { changedFilesAtStop } from "../../src/core/changed-files";
import { freezeVerificationManifest, type FrozenVerificationManifest } from "../../src/core/verification-manifest";
import type { StopCheckShellPorts } from "../../src/handlers/subagent-stop/acceptance-stop-check";
import { UNKEPT_BLOCK_COUNTERS } from "../../src/handlers/subagent-stop/stop-block-counters";
import { runStopChecks } from "../../src/handlers/subagent-stop/stop-checks";
import type { Evidence } from "../../src/machine";
import type { TaskGraph } from "../../src/types";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { contract, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { ACCEPTANCE_RUNNER, AFFECTED_REPORT, AFFECTED_RUNNER, argvOf, HOLDS_THE_AGENT, recordingStopCheckPorts } from "../fixtures/stop-check-runners";
import { TASK_RECORD_CHECK_OFF } from "../../src/core/task-record";
import { NO_ATTEMPT_TREE, type AttemptTree } from "../../src/core/attempt-tree";
import { observeJavaTestSupportReach } from "../../src/handlers/subagent-stop/java-test-tree";

const SURFACE = surface("payload");
const OWED = "AS-001: one valid call wins";

const NODE_AFFECTED_RUNNER = {
  executable: "node",
  args: ["--test", "--test-reporter=junit", `--test-reporter-destination=${AFFECTED_REPORT}`, "{files}"],
  cwd: ".",
  timeoutMs: MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  report: { kind: "required-file", path: AFFECTED_REPORT },
};

type RunnerChoice = boolean | Readonly<Record<string, unknown>>;

function manifest(acceptance: RunnerChoice, affected: Readonly<Record<string, unknown>> | null, testFileSuffixes: readonly string[] | null = null): FrozenVerificationManifest {
  const frozen = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
    schemaVersion: 2,
    kind: "loom-verification-manifest",
    checks: [],
    ...(testFileSuffixes === null ? {} : { testFileSuffixes }),
    ...(acceptance === false ? {} : { acceptanceRunner: acceptance === true ? ACCEPTANCE_RUNNER : acceptance }),
    ...(affected === null ? {} : { affectedRunner: affected }),
  })));
  if (!frozen.ok) throw new Error(frozen.error.errors.join("; "));
  return frozen.value;
}

function graph(frozen: FrozenVerificationManifest): TaskGraph {
  return {
    current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: "plan.md", wave_gates: {},
    tasks: [
      task("T1", 1, [SURFACE.types, SURFACE.acceptance]),
      task("T2", 2, ["src/payload.ts", "src/payload.test.ts"], ["AS-001"]),
      task("T3", 2, ["src/ledger.ts", "src/ledger.test.js", "engine/ledger.ts"]),
    ],
    acceptance_contracts: [contract({
      id: "CT-1", surface: SURFACE, anchors: ["AS-001"],
      freeze: { state: "frozen", wave: 1, paths: frozenPaths(SURFACE, "a"), roster: [{ file: SURFACE.acceptance, name: OWED, anchors: ["AS-001"] }] as never },
    })],
    verification_manifest: frozen,
  };
}

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repositoryRoot(): CanonicalRepositoryRoot {
  const dir = canonicalTempDir("loom-planner-parity-");
  roots.push(dir);
  const parsed = parseCanonicalRepositoryRoot(dir);
  if (!parsed.ok) throw new Error("root fixture");
  return parsed.value;
}

/** As the recording ports answer: a row's declared tests all run. */
const EVERY_FILE_EXISTS: AttemptTree = { ...NO_ATTEMPT_TREE, exists: () => true };

type Command = Readonly<{ argv: readonly string[]; cwd: string; reportPath: string }>;

const PASSING_REPORT = new TextEncoder().encode(`<testsuites><testsuite name="s" tests="1"><testcase classname="${SURFACE.acceptance}" name="${OWED}"/></testsuite></testsuites>`);

/** Ports whose runner records each command and reports every check passing; `recorded` holds each block counted. */
function recordingPorts(root: CanonicalRepositoryRoot, reportOnly: boolean, testSupportReach?: StopCheckShellPorts["testSupportReach"]) {
  const recorded: string[] = [];
  const { ports, launches } = recordingStopCheckPorts({
    root,
    ...(testSupportReach === undefined ? {} : { testSupportReach }),
    report: () => PASSING_REPORT,
    blocks: {
      ...UNKEPT_BLOCK_COUNTERS,
      record: (check) => {
        if (reportOnly) throw new Error("report-only ports record no block");
        recorded.push(check);
      },
    },
  });
  return {
    ports,
    recorded: (): readonly string[] => recorded,
    launched: (): readonly Command[] => launches.map((command) => ({
      argv: argvOf(command),
      cwd: command.cwd,
      reportPath: command.reportPolicy.kind === "required-file" ? command.reportPolicy.path : "",
    })),
  };
}

/** The commands the owner's plan forms, in the order the shell must run them. */
function plannedCommands(g: TaskGraph, taskId: string, changed: ChangedFiles): readonly Command[] {
  const plan = planStopChecks(g, taskId, changed, EVERY_FILE_EXISTS);
  if (plan.kind === "unknown-task") return [];
  const on = [plan.acceptance, plan.affected].flatMap((arm) => arm.kind === "on" ? [arm] : []);
  return on.map(({ command, reportPath }) => ({ argv: argvOf(command), cwd: command.cwd, reportPath }));
}

/** The commands the view shows, in its order. */
function viewedCommands(g: TaskGraph, taskId: string, changed: ChangedFiles): readonly Command[] {
  const view = stopChecksPlanView(g, taskId, changed, EVERY_FILE_EXISTS);
  if (view.kind === "unknown-task") return [];
  return [view.acceptance, view.affected].flatMap((arm) => arm.kind === "on" ? [{ argv: arm.command.argv, cwd: arm.command.cwd, reportPath: arm.command.reportPath }] : []);
}

/** The argv lines the rendered plan prints, acceptance first. */
const renderedArgv = (g: TaskGraph, taskId: string, changed: ChangedFiles): readonly (readonly string[])[] => {
  const rendering = renderStopChecksPlan(g, taskId, changed, EVERY_FILE_EXISTS);
  return rendering.kind === "rendered"
    ? rendering.lines.flatMap((line) => line.trimStart().startsWith("argv: ") ? [JSON.parse(line.trimStart().slice("argv: ".length)) as string[]] : [])
    : [];
};

type Row = Readonly<{ label: string; acceptance: RunnerChoice; affected: Readonly<Record<string, unknown>> | null; taskId: string; files: readonly string[] }>;

const ROWS: readonly Row[] = [
  { label: "a claimant with both runners and changed files", acceptance: true, affected: AFFECTED_RUNNER, taskId: "T2", files: ["src/payload.ts", "src/payload.test.ts"] },
  { label: "a non-claimant with both runners and changed files", acceptance: true, affected: AFFECTED_RUNNER, taskId: "T3", files: ["src/ledger.ts"] },
  { label: "a claimant with only the acceptance runner", acceptance: true, affected: null, taskId: "T2", files: ["src/payload.ts"] },
  { label: "a claimant with no changed files", acceptance: true, affected: AFFECTED_RUNNER, taskId: "T2", files: [] },
  { label: "a non-claimant with only the affected runner", acceptance: false, affected: AFFECTED_RUNNER, taskId: "T3", files: ["src/ledger.ts", "src/ledger.test.js"] },
  { label: "changed files partly outside the affected runner cwd", acceptance: false, affected: { ...AFFECTED_RUNNER, cwd: "engine" }, taskId: "T3", files: ["src/ledger.ts", "engine/ledger.ts"] },
  { label: "changed files only outside the affected runner cwd", acceptance: false, affected: { ...AFFECTED_RUNNER, cwd: "engine" }, taskId: "T3", files: ["src/ledger.ts"] },
  { label: "an affected command the builder refuses", acceptance: true, affected: NODE_AFFECTED_RUNNER, taskId: "T3", files: ["src/ledger.test.js", "-e"] },
  { label: "an acceptance command the builder refuses", acceptance: { ...ACCEPTANCE_RUNNER, cwd: "engine" }, affected: AFFECTED_RUNNER, taskId: "T2", files: ["src/payload.ts"] },
  { label: "no runner frozen", acceptance: false, affected: null, taskId: "T3", files: ["src/ledger.ts"] },
  { label: "an unknown Task", acceptance: true, affected: AFFECTED_RUNNER, taskId: "T9", files: ["src/ledger.ts"] },
];

describe("INV-1: the live stop shells and the plan view act on the one plan", () => {
  it.each(ROWS)("AS-034: for $label, the Claude shell, the Pi report-only stop and the view show the owner's commands", async ({ acceptance, affected, taskId, files }) => {
    const root = repositoryRoot();
    const g = graph(manifest(acceptance, affected));
    const events = files.map((path): Evidence => ({ kind: "FileWrite", path: join(root, path), via: "tool" }));
    const changed = changedFilesAtStop(events, root, () => true);
    const planned = plannedCommands(g, taskId, changed);

    const claude = recordingPorts(root, false);
    await runStopChecks({
      loadGraph: () => g,
      stateFilePath: join(root, ".loom/active_task_graph.json"),
      taskId,
      attempt: null,
      agentKey: "session.agent",
      changedFiles: () => ({ kind: "observed", changed }),
      taskMutation: () => TASK_RECORD_CHECK_OFF,
      taskOwnerCheck: () => TASK_RECORD_CHECK_OFF,
      lint: () => ({ ok: true, value: { kind: "clean" } }),
      hookStartedAtMs: 0,
      undelivered: HOLDS_THE_AGENT,
    }, claude.ports);

    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const pi = recordingPorts(root, true);
    await reportImplementationStopChecks({ load: () => g, getPath: () => join(root, ".pi/active_task_graph.json") }, { taskId, attempt: null }, { kind: "read", events }, pi.ports);

    expect(claude.launched()).toEqual(planned);
    expect(pi.launched()).toEqual(planned);
    expect(viewedCommands(g, taskId, changed)).toEqual(planned);
    expect(renderedArgv(g, taskId, changed)).toEqual(planned.map(({ argv }) => argv));
  });

  it("covers every planner arm: each acceptance and affected kind appears in some row", () => {
    const kinds = new Set(ROWS.flatMap(({ acceptance, affected, taskId, files }) => {
      const root = "/repo";
      const changed = changedFilesAtStop(files.map((path): Evidence => ({ kind: "FileWrite", path: join(root, path), via: "tool" })), root, () => true);
      const plan = planStopChecks(graph(manifest(acceptance, affected)), taskId, changed, EVERY_FILE_EXISTS);
      return plan.kind === "unknown-task"
        ? ["unknown-task"]
        : [
            `acceptance:${plan.acceptance.kind === "on" ? "on" : plan.acceptance.reason.kind}`,
            `affected:${plan.affected.kind === "on" ? "on" : plan.affected.reason.kind}`,
          ];
    }));
    expect([...kinds].sort()).toEqual([
      "acceptance:command-refused",
      "acceptance:no-runner",
      "acceptance:nothing-owed",
      "acceptance:on",
      "affected:command-refused",
      "affected:no-changed-files",
      "affected:no-runner",
      "affected:on",
      "unknown-task",
    ]);
  });
});

describe("INV-1 over Test Support Files (loom#264, ADR-0111): every entry point plans over the one reach", () => {
  const JAVA_RUNNER = { ...AFFECTED_RUNNER, cwd: "." };
  const FIXTURES = "svc/src/test/java/dk/acme/testfixtures";
  const NOC_STUB = `${FIXTURES}/NocStub.java`;
  const ORPHAN = `${FIXTURES}/OrphanBuilder.java`;
  const HARNESS_TEST = "svc/src/test/java/dk/acme/HarnessTest.java";
  const LEDGER = "svc/src/main/java/dk/acme/Ledger.java";
  const SOURCES: Readonly<Record<string, string>> = {
    [NOC_STUB]: "package dk.acme.testfixtures;\npublic final class NocStub {}\n",
    [ORPHAN]: "package dk.acme.testfixtures;\npublic final class OrphanBuilder {}\n",
    [`${FIXTURES}/Harness.java`]: "package dk.acme.testfixtures;\npublic final class Harness { NocStub noc; }\n",
    [HARNESS_TEST]: "package dk.acme;\nimport dk.acme.testfixtures.Harness;\nclass HarnessTest { Harness harness; }\n",
    [LEDGER]: "package dk.acme;\npublic final class Ledger {}\n",
  };

  it.each([
    { label: "a changed fixture beside production code", files: [LEDGER, NOC_STUB], runs: [LEDGER, HARNESS_TEST] },
    { label: "only a fixture no test reaches", files: [ORPHAN], runs: null },
  ])("for $label, the Claude shell, the Pi stop and the view run the same files", async ({ files, runs }) => {
    const root = repositoryRoot();
    for (const [path, text] of Object.entries(SOURCES)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const g = graph(manifest(false, JAVA_RUNNER, ["Test.java", "IT.java"]));
    const events = files.map((path): Evidence => ({ kind: "FileWrite", path: join(root, path), via: "tool" }));
    const changed = changedFilesAtStop(events, root, () => true);
    const tree: AttemptTree = { ...EVERY_FILE_EXISTS, reach: observeJavaTestSupportReach(root, g.verification_manifest, changed) };
    const plan = planStopChecks(g, "T3", changed, tree);
    if (plan.kind !== "known") throw new Error("T3 is known");
    const planned = plan.affected.kind === "on" ? [{ argv: argvOf(plan.affected.command), cwd: ".", reportPath: AFFECTED_REPORT }] : [];

    const claude = recordingPorts(root, false, observeJavaTestSupportReach);
    const claudeOutcome = await runStopChecks({
      loadGraph: () => g,
      stateFilePath: join(root, ".loom/active_task_graph.json"),
      taskId: "T3",
      attempt: null,
      agentKey: "session.agent",
      changedFiles: () => ({ kind: "observed", changed }),
      taskMutation: () => TASK_RECORD_CHECK_OFF,
      taskOwnerCheck: () => TASK_RECORD_CHECK_OFF,
      lint: () => ({ ok: true, value: { kind: "clean" } }),
      hookStartedAtMs: 0,
      undelivered: HOLDS_THE_AGENT,
    }, claude.ports);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const pi = recordingPorts(root, true, observeJavaTestSupportReach);
    await reportImplementationStopChecks({ load: () => g, getPath: () => join(root, ".pi/active_task_graph.json") }, { taskId: "T3", attempt: null }, { kind: "read", events }, pi.ports);

    expect(claude.launched()).toEqual(planned);
    expect(pi.launched()).toEqual(planned);
    const view = stopChecksPlanView(g, "T3", changed, tree);
    expect(view.kind === "known" && view.affected.kind === "on" ? view.affected.command.argv : null)
      .toEqual(planned[0]?.argv ?? null);
    if (runs === null) {
      expect(plan.affected).toEqual({ kind: "off", reason: { kind: "only-unreached-test-support", files: [ORPHAN] } });
      // The live shell turns that off reason into its note, naming the fixture, and blocks nothing.
      expect(claudeOutcome).toEqual({
        kind: "note",
        message: `affected stop check for T3: ${AFFECTED_NOTE_TEXT["only-unreached-test-support"]} (${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${ORPHAN}); the stop proceeds`,
        unanswered: [],
      });
      expect(claude.recorded()).toEqual([]);
    } else {
      // The fixture is never a runner target; the test that reaches it is.
      if (plan.affected.kind !== "on") throw new Error("the fixture's reaching test runs");
      expect(affectedRunnerFiles(plan.affected.command.cwd, plan.affected.selections)).toEqual(runs);
      expect(selectedChangedFiles(plan.affected.selections)).toEqual([LEDGER]);
      expect(planned[0]?.argv).not.toContain(NOC_STUB);
    }
  });

  it("a fixture reached only by tests outside a narrower runner cwd: the shell notes its own reason, launches nothing, blocks nothing", async () => {
    const root = repositoryRoot();
    for (const [path, text] of Object.entries(SOURCES)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const g = graph(manifest(false, { ...AFFECTED_RUNNER, cwd: FIXTURES }, ["Test.java", "IT.java"]));
    const changed = changedFilesAtStop([{ kind: "FileWrite", path: join(root, NOC_STUB), via: "tool" }], root, () => true);
    const claude = recordingPorts(root, false, observeJavaTestSupportReach);
    const outcome = await runStopChecks({
      loadGraph: () => g,
      stateFilePath: join(root, ".loom/active_task_graph.json"),
      taskId: "T3",
      attempt: null,
      agentKey: "session.agent",
      changedFiles: () => ({ kind: "observed", changed }),
      taskMutation: () => TASK_RECORD_CHECK_OFF,
      taskOwnerCheck: () => TASK_RECORD_CHECK_OFF,
      lint: () => ({ ok: true, value: { kind: "clean" } }),
      hookStartedAtMs: 0,
      undelivered: HOLDS_THE_AGENT,
    }, claude.ports);
    const reason = `${AFFECTED_NOTE_TEXT["test-support-tests-outside-cwd"]} (${AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX}: ${NOC_STUB})`;
    expect(outcome).toEqual({ kind: "note", message: `affected stop check for T3: ${reason}; the stop proceeds`, unanswered: [reason] });
    expect(claude.launched()).toEqual([]);
    expect(claude.recorded()).toEqual([]);
  });
});
