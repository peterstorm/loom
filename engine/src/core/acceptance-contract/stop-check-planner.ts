/**
 * The one stop-check planner (INV-1, AD-9): everything the TaskGraph and the
 * Task's changed files decide about both checks at one Task's stop.
 * - The acceptance check: the runner from the frozen verification manifest,
 *   what is owed from `stopCheckExpectation`, and the command from
 *   `acceptanceRunnerCheck`.
 * - The affected check: the frozen `affectedRunner`, the changed files beneath
 *   its cwd, each changed Test Support File replaced by the tests the shell
 *   found reaching it (`testSupportFileOf`, ADR-0111), and the command from
 *   `affectedRunnerCheck`.
 *
 * The live stop shell and `helper stop-check-plan`'s view both consume this
 * one plan, so they cannot disagree on any of it. The shell adds only per-stop
 * state: the block counters and caps, the repository root, the runner lock
 * and the hook budget. The changed files are a parsed input, derived only by
 * `changedFilesAtStop` (INV-7); this module never reads the ledger.
 *
 * Callers import this module directly. The `acceptance-contract` barrel does
 * not re-export it, because `verification-manifest` reaches back into the
 * barrel through other core modules, and a re-export would close an import
 * cycle.
 *
 * Pure and total: no I/O, no clock, no throw.
 */

import { match } from "ts-pattern";
import type {
  AcceptancePlan,
  AffectedOffReason,
  AffectedPlan,
  ChangedFilePath,
  ChangedFiles,
  PlanStopChecksFn,
  StopChecksPlan,
  TestSupportSelection,
} from "../affected-stop-check-types";
import { javaTestClassification, testSupportFileOf, type SupportFileReach, type TestSupportReach } from "../test-support-reach";
import type { StopCheckOffReason } from "../stop-check-plan-types";
import { acceptanceRunnerCheck, affectedRunnerCheck, type FrozenVerificationManifest } from "../verification-manifest";
import type { Task, TaskGraph } from "../../types";
import { freeze, nonEmpty } from "./kernel";
import { stopCheckExpectation } from "./stop-check";

/** The off-reason precedence is the order the steps run in: no runner, then
 *  nothing owed, then the command refused. */
function acceptancePlan(graph: TaskGraph, task: Task): AcceptancePlan {
  const off = (reason: StopCheckOffReason): AcceptancePlan => freeze({ kind: "off", reason: freeze(reason) });
  const runner = graph.verification_manifest?.acceptanceRunner;
  if (runner === undefined) return off({ kind: "no-runner" });
  const check = stopCheckExpectation(graph.acceptance_contracts ?? [], graph.tasks, task);
  if (check.kind === "none") return off({ kind: "nothing-owed" });
  const command = acceptanceRunnerCheck(runner, check.files);
  if (!command.ok) return off({ kind: "command-refused", errors: command.error.errors });
  return freeze({ kind: "on", check, command: command.value, reportPath: runner.report.path });
}

/** Whether a repository-relative path lies beneath the runner's cwd. */
const beneath = (cwd: string, path: string): boolean => cwd === "." || path.startsWith(`${cwd}/`);

/** A Test Support File the shell resolved nothing for goes to the runner as itself. */
const UNRESOLVED: SupportFileReach = freeze({ kind: "unresolved", reason: "the stop resolved no reach for it" });

/** What the runner gets for one changed file beneath the cwd: the file itself,
 *  or, for a resolved Test Support File, the tests that reach it (ADR-0111). */
const runnerFilesOf = (path: ChangedFilePath, selection: TestSupportSelection | undefined): readonly ChangedFilePath[] =>
  selection === undefined
    ? [path]
    : match(selection.reach)
      .returnType<readonly ChangedFilePath[]>()
      .with({ kind: "reached" }, ({ tests }) => tests)
      .with({ kind: "unreached" }, () => [])
      .with({ kind: "unresolved" }, () => [path])
      .exhaustive();

/** The off-reason precedence is the order the steps run in: no runner, then
 *  no changed files beneath the runner cwd, then only Test Support Files no
 *  test reaches, then the command refused. */
function affectedPlan(manifest: FrozenVerificationManifest | undefined, changed: ChangedFiles, reach: TestSupportReach): AffectedPlan {
  const off = (reason: AffectedOffReason): AffectedPlan => freeze({ kind: "off", reason: freeze(reason) });
  const runner = manifest?.affectedRunner;
  if (runner === undefined) return off({ kind: "no-runner" });
  if (changed.kind === "none") return off({ kind: "no-changed-files", outsideCwd: null });
  const inCwd = nonEmpty(changed.files.filter((path) => beneath(runner.cwd, path)));
  if (inCwd === null) return off({ kind: "no-changed-files", outsideCwd: changed.files });
  const classification = javaTestClassification(manifest);
  const support = inCwd.flatMap((path): TestSupportSelection[] =>
    testSupportFileOf(classification, path) === null ? [] : [freeze({ path, reach: reach.get(path) ?? UNRESOLVED })]);
  const runs = inCwd.map((path) => ({ path, files: runnerFilesOf(path, support.find((selection) => selection.path === path)) }));
  const direct = runs.filter(({ path, files }) => files.includes(path)).map(({ path }) => path);
  const files = nonEmpty([...new Set(runs.flatMap((run) => run.files.filter((file) => beneath(runner.cwd, file))))]);
  if (files === null) return off({ kind: "only-unreached-test-support", files: inCwd });
  const command = affectedRunnerCheck(runner, files);
  if (!command.ok) return off({ kind: "command-refused", errors: command.error.errors });
  return freeze({ kind: "on", files, changed: freeze(direct), support: freeze(support), command: command.value, reportPath: runner.report.path });
}

/** Both checks' plans for `taskId`'s stop, over the changed files the shell derived and their Test Support reach. */
export const planStopChecks: PlanStopChecksFn = (graph, taskId, changed, support): StopChecksPlan => {
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return freeze({ kind: "unknown-task" });
  return freeze({
    kind: "known",
    wave: task.wave,
    acceptance: acceptancePlan(graph, task),
    affected: affectedPlan(graph.verification_manifest, changed, support),
  });
};
