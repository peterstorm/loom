/**
 * The one stop-check planner (INV-1, AD-9): everything the TaskGraph and the
 * Task's changed files decide about both checks at one Task's stop.
 * - The acceptance check: the runner from the frozen verification manifest,
 *   what is owed from `stopCheckExpectation`, and the command from
 *   `acceptanceRunnerCheck`.
 * - The affected check: the frozen `affectedRunner`, one selection per changed
 *   file beneath its cwd, each changed Test Support File carrying the reach the
 *   shell resolved for it (`testSupportFileOf`, ADR-0111), and the command from
 *   `affectedRunnerCheck` over the files those selections give the runner.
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

import {
  affectedRunnerFiles,
  beneathCwd,
  selectedTestSupport,
  type AcceptancePlan,
  type AffectedOffReason,
  type AffectedPlan,
  type AffectedSelection,
  type ChangedFilePath,
  type ChangedFiles,
  type PlanStopChecksFn,
  type StopChecksPlan,
} from "../affected-stop-check-types";
import type { NonEmpty } from "../orchestration-contract";
import { javaTestClassification, testSupportFileOf, type TestSupportReach } from "../test-support-reach";
import type { FrozenTestFiles } from "../test-file-classification";
import type { StopCheckOffReason } from "../stop-check-plan-types";
import { acceptanceRunnerCheck, affectedRunnerCheck, type FrozenVerificationManifest } from "../verification-manifest";
import type { Task, TaskGraph } from "../../types";
import { freeze, mapNonEmpty, nonEmpty } from "./kernel";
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

/** One changed file beneath the cwd as a selection: a Test Support File with
 *  the reach the shell resolved for it (ADR-0111), or an ordinary changed file. */
const selectionOf = (classification: FrozenTestFiles | null, reach: TestSupportReach) => (path: ChangedFilePath): AffectedSelection =>
  testSupportFileOf(classification, path) === null
    ? freeze({ kind: "changed", path })
    : freeze({ kind: "test-support", path, reach: reach(path) });

/** Why there is nothing to run when every selection is a Test Support File the
 *  runner gets nothing for: none is reached, or those reached are reached only
 *  by tests outside the cwd. */
function nothingToRun(inCwd: NonEmpty<ChangedFilePath>, selections: readonly AffectedSelection[]): AffectedOffReason {
  const support = selectedTestSupport(selections);
  const reached = nonEmpty(support.flatMap(({ path, reach }) => reach.kind === "reached" ? [path] : []));
  return reached === null
    ? { kind: "only-unreached-test-support", files: inCwd }
    : {
        kind: "test-support-tests-outside-cwd",
        files: reached,
        unreached: freeze(support.flatMap(({ path, reach }) => reach.kind === "unreached" ? [path] : [])),
      };
}

/** The off-reason precedence is the order the steps run in: no runner, then
 *  no changed files beneath the runner cwd, then nothing to run for the Test
 *  Support Files, then the command refused. */
function affectedPlan(manifest: FrozenVerificationManifest | undefined, changed: ChangedFiles, reach: TestSupportReach): AffectedPlan {
  const off = (reason: AffectedOffReason): AffectedPlan => freeze({ kind: "off", reason: freeze(reason) });
  const runner = manifest?.affectedRunner;
  if (runner === undefined) return off({ kind: "no-runner" });
  if (changed.kind === "none") return off({ kind: "no-changed-files", outsideCwd: null });
  const inCwd = nonEmpty(changed.files.filter((path) => beneathCwd(runner.cwd, path)));
  if (inCwd === null) return off({ kind: "no-changed-files", outsideCwd: changed.files });
  const selections = mapNonEmpty(inCwd, selectionOf(javaTestClassification(manifest), reach));
  const files = nonEmpty(affectedRunnerFiles(runner.cwd, selections));
  if (files === null) return off(nothingToRun(inCwd, selections));
  const command = affectedRunnerCheck(runner, files);
  if (!command.ok) return off({ kind: "command-refused", errors: command.error.errors });
  return freeze({ kind: "on", selections: freeze(selections), command: command.value, reportPath: runner.report.path });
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
