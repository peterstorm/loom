/**
 * Stop-Check Plan: what both stop checks would do at one Task's stop,
 * projected from a parsed TaskGraph and the Task's changed files, and rendered
 * as lines.
 *
 * Every step reads `planStopChecks`, the one plan the live stop shell
 * consumes (INV-1), so the view and the checks cannot disagree on anything the
 * TaskGraph, the changed files and the attempt's tree decide.
 * - CT-1: `stopCheckPlanView` and `renderStopCheckPlan` project and print the
 *   acceptance arm in the frozen CT-1 grammar.
 * - CT-2: `stopChecksPlanView` and `renderStopChecksPlan` add the affected
 *   arm. They print the unchanged CT-1 lines, then an `affected tests:`
 *   section (AD-11, FR-028).
 *
 * All four are total: no I/O, no clock, no throw.
 */

import { match } from "ts-pattern";
import {
  AFFECTED_DECLARED_TESTS_HEADING,
  AFFECTED_OFF_REASON_TEXT,
  AFFECTED_OUTSIDE_CWD_PREFIX,
  AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX,
  AFFECTED_SECTION_HEADING,
  AFFECTED_STOP_CHECK_OFF,
  AFFECTED_TEST_SUPPORT_HEADING,
  AFFECTED_UNREACHED_SUPPORT_PREFIX,
  renderOtherToolchainFile,
  renderTestSupportSelection,
  selectedChangedFiles,
  selectedDeclaredTests,
  selectedTestSupport,
  type AcceptancePlan,
  type AffectedOffReason,
  type AffectedPlan,
  type AffectedStopCheckView,
  type RenderStopChecksPlanFn,
  type StopCheckCommand,
  type StopChecksPlanView,
  type StopChecksPlanViewFn,
} from "../affected-stop-check-types";
import {
  STOP_CHECK_OFF,
  STOP_CHECK_OFF_REASON_TEXT,
  STOP_CHECK_ON,
  UNKNOWN_TASK_PREFIX,
  type RenderStopCheckPlanFn,
  type StopCheckPlanRendering,
  type StopCheckPlanView,
  type StopCheckPlanViewFn,
  type StopCheckRunnerCommand,
} from "../stop-check-plan-types";
import { NO_CHANGED_FILES } from "../changed-files";
import { NO_ATTEMPT_TREE } from "../attempt-tree";
import { freeze } from "./kernel";
import { planStopChecks } from "./stop-check-planner";

type KnownAcceptanceView = Exclude<StopCheckPlanView, { kind: "unknown-task" }>;

const runnerCommand = (command: StopCheckCommand, reportPath: string): StopCheckRunnerCommand => freeze({
  argv: freeze([command.executable, ...command.args] as const),
  cwd: command.cwd,
  reportPath,
});

const acceptanceView = (taskId: string, wave: number, plan: AcceptancePlan): KnownAcceptanceView =>
  match(plan)
    .returnType<KnownAcceptanceView>()
    .with({ kind: "off" }, ({ reason }) => freeze({ kind: "off", taskId, wave, reason }))
    .with({ kind: "on" }, ({ check, command, reportPath }) => freeze({
      kind: "on",
      taskId,
      wave,
      owed: check.owed,
      files: check.files,
      command: runnerCommand(command, reportPath),
    }))
    .exhaustive();

const affectedView = (plan: AffectedPlan): AffectedStopCheckView =>
  match(plan)
    .returnType<AffectedStopCheckView>()
    .with({ kind: "off" }, ({ reason }) => freeze({ kind: "off", reason }))
    .with({ kind: "on" }, ({ selections, otherToolchain, command, reportPath }) =>
      freeze({ kind: "on", selections, otherToolchain, command: runnerCommand(command, reportPath) }))
    .exhaustive();

/** The CT-1 view asks only about the acceptance arm, which no changed file affects. */
export const stopCheckPlanView: StopCheckPlanViewFn = (graph, taskId) => {
  const plan = planStopChecks(graph, taskId, NO_CHANGED_FILES, NO_ATTEMPT_TREE);
  return plan.kind === "unknown-task"
    ? freeze({ kind: "unknown-task", taskId })
    : acceptanceView(taskId, plan.task.wave, plan.acceptance);
};

export const stopChecksPlanView: StopChecksPlanViewFn = (graph, taskId, changed, tree) => {
  const plan = planStopChecks(graph, taskId, changed, tree);
  return plan.kind === "unknown-task"
    ? freeze<StopChecksPlanView>({ kind: "unknown-task", taskId })
    : freeze({ kind: "known", acceptance: acceptanceView(taskId, plan.task.wave, plan.acceptance), affected: affectedView(plan.affected) });
};

const header = (taskId: string, wave: number): string => `${taskId} (Wave ${wave}): `;

/** The CT-1 lines of a known Task's acceptance view. */
const acceptanceLines = (view: KnownAcceptanceView): readonly [string, ...string[]] =>
  match(view)
    .returnType<readonly [string, ...string[]]>()
    .with({ kind: "off" }, ({ taskId, wave, reason }) => [
      `${header(taskId, wave)}${STOP_CHECK_OFF} — ${STOP_CHECK_OFF_REASON_TEXT[reason.kind]}`,
      ...(reason.kind === "command-refused" ? reason.errors.map((error) => `  ${error}`) : []),
    ])
    .with({ kind: "on" }, ({ taskId, wave, owed, files, command }) => [
      `${header(taskId, wave)}${STOP_CHECK_ON}`,
      ...owed.flatMap(({ contractId, testcases }) => [contractId, ...testcases.map(({ file, name }) => `  ${file} › ${name}`)]),
      "files:",
      ...files.map((file) => `  ${file}`),
      `cwd: ${command.cwd}`,
      `argv: ${JSON.stringify(command.argv)}`,
      `report: ${command.reportPath}`,
    ])
    .exhaustive();

/** The detail lines under an off affected check: what lies outside the runner
 *  cwd, the Test Support Files no test reaches, or why the builder refused the command. */
const affectedOffDetail = (reason: AffectedOffReason): readonly string[] =>
  match(reason)
    .returnType<readonly string[]>()
    .with({ kind: "no-runner" }, () => [])
    .with({ kind: "no-changed-files" }, ({ outsideCwd }) => (outsideCwd ?? []).map((file) => `    ${AFFECTED_OUTSIDE_CWD_PREFIX}: ${file}`))
    .with({ kind: "other-toolchain" }, ({ files }) => files.map((file) => `    ${renderOtherToolchainFile(file)}`))
    .with({ kind: "only-unreached-test-support" }, ({ files }) => files.map((file) => `    ${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${file}`))
    .with({ kind: "test-support-tests-outside-cwd" }, ({ files, unreached }) => [
      ...files.map((file) => `    ${AFFECTED_OUTSIDE_CWD_SUPPORT_PREFIX}: ${file}`),
      ...unreached.map((file) => `    ${AFFECTED_UNREACHED_SUPPORT_PREFIX}: ${file}`),
    ])
    .with({ kind: "command-refused" }, ({ errors }) => errors.map((error) => `    ${error}`))
    .exhaustive();

/** A headed list of an `on` section, or nothing when the list is empty. */
const section = (heading: string, lines: readonly string[]): readonly string[] =>
  lines.length === 0 ? [] : [heading, ...lines.map((line) => `    ${line}`)];

/** The affected section, in the grammar `RenderStopChecksPlanFn` documents. */
const affectedLines = (view: AffectedStopCheckView): readonly string[] => [
  AFFECTED_SECTION_HEADING,
  ...match(view)
    .returnType<readonly string[]>()
    .with({ kind: "off" }, ({ reason }) => [
      `  ${AFFECTED_STOP_CHECK_OFF} — ${AFFECTED_OFF_REASON_TEXT[reason.kind]}`,
      ...affectedOffDetail(reason),
    ])
    .with({ kind: "on" }, ({ selections, otherToolchain, command }) => [
      ...section("  changed files:", selectedChangedFiles(selections)),
      ...section(`  ${AFFECTED_TEST_SUPPORT_HEADING}`, selectedTestSupport(selections).map(renderTestSupportSelection)),
      ...section(`  ${AFFECTED_DECLARED_TESTS_HEADING}`, selectedDeclaredTests(selections)),
      `  cwd: ${command.cwd}`,
      `  argv: ${JSON.stringify(command.argv)}`,
      `  report: ${command.reportPath}`,
      ...otherToolchain.map((file) => `  ${renderOtherToolchainFile(file)}`),
    ])
    .exhaustive(),
];

const unknownTask = (taskId: string): StopCheckPlanRendering =>
  freeze({ kind: "unknown-task", taskId, message: `${UNKNOWN_TASK_PREFIX} ${taskId} in the TaskGraph` });

export const renderStopCheckPlan: RenderStopCheckPlanFn = (graph, taskId) => {
  const view = stopCheckPlanView(graph, taskId);
  return view.kind === "unknown-task" ? unknownTask(taskId) : freeze({ kind: "rendered", lines: freeze(acceptanceLines(view)) });
};

export const renderStopChecksPlan: RenderStopChecksPlanFn = (graph, taskId, changed, tree) => {
  const view = stopChecksPlanView(graph, taskId, changed, tree);
  return view.kind === "unknown-task"
    ? unknownTask(taskId)
    : freeze({ kind: "rendered", lines: freeze([...acceptanceLines(view.acceptance), ...affectedLines(view.affected)] as const) });
};
