/**
 * The one stop-check planner (INV-1, AD-9): everything the TaskGraph, the
 * Task's changed files and its attempt's tree decide about both checks at one
 * Task's stop.
 * - The acceptance check: the runner from the frozen verification manifest,
 *   what is owed from `stopCheckExpectation`, and the command from
 *   `acceptanceRunnerCheck`.
 * - The affected check: the frozen `affectedRunner`, one selection per changed
 *   file beneath its cwd, each changed Test Support File carrying the reach the
 *   shell resolved for it (`testSupportFileOf`, ADR-0111), one per other test
 *   file the Task declares and the tree holds, and the command from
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
 * Total, with no I/O, clock or throw of its own: it reads the attempt's tree
 * only through the `AttemptTree` it is given.
 */

import {
  affectedRunnerFiles,
  beneathCwd,
  selectedTestSupport,
  type AcceptancePlan,
  type AffectedOffReason,
  type AffectedPlan,
  type AffectedSelection,
  type AffectedSelections,
  type ChangedFilePath,
  type ChangedFiles,
  type ChangedSelection,
  type OwnedReach,
  type PlanStopChecksFn,
  type StopChecksPlan,
} from "../affected-stop-check-types";
import type { AttemptTree } from "../attempt-tree";
import { concatNonEmpty, type NonEmpty } from "../orchestration-contract";
import { frozenRedThenGreenEra } from "../proof-obligations";
import { parseReviewPath } from "../review-path";
import { javaTestClassification, testSupportFileOf, type TestSupportReach } from "../test-support-reach";
import { ownerOf } from "../toolchains";
import { testFileClassOf, type FrozenTestFiles } from "../test-file-classification";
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
const selectionOf = (classification: FrozenTestFiles | null, reach: TestSupportReach) => (path: ChangedFilePath): ChangedSelection =>
  testSupportFileOf(classification, path) === null
    ? freeze({ kind: "changed", path })
    : freeze({ kind: "test-support", path, reach: reach(path) });

/** The test files `task` declares that exist beneath the cwd, in declared order,
 *  each once. A manifest that froze no classification cannot tell a test file,
 *  so it names none. */
function declaredTests(
  manifest: FrozenVerificationManifest,
  task: Task,
  cwd: string,
  exists: AttemptTree["exists"],
): readonly ChangedFilePath[] {
  const era = frozenRedThenGreenEra(manifest);
  if (era.kind === "not-owed") return [];
  const declared = (task.file_list ?? []).flatMap((raw) => {
    const path = parseReviewPath(raw);
    return path.ok ? [path.value] : [];
  });
  return [...new Set(declared)]
    .filter((path) => testFileClassOf(path, era.testFiles) === "test" && beneathCwd(cwd, path) && exists(path));
}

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

/** A selection with its reach among the tests the affected runner owns (ADR-0207):
 *  that runner is never handed another toolchain's test. */
function ownSelection(selection: ChangedSelection, isOwn: (path: ChangedFilePath) => boolean): ChangedSelection {
  if (selection.kind === "changed" || selection.reach.kind !== "reached") return selection;
  const own = nonEmpty(selection.reach.tests.filter(isOwn));
  const reach: OwnedReach = own === null ? { kind: "other-toolchain", tests: selection.reach.tests } : { kind: "reached", tests: own };
  return freeze({ ...selection, reach: freeze(reach) });
}

const reachingTests = (selections: readonly AffectedSelection[]): readonly ChangedFilePath[] =>
  selectedTestSupport(selections).flatMap(({ reach }) => reach.kind === "reached" ? reach.tests : []);

/** The off-reason precedence is the order the steps run in: no runner, then
 *  nothing to run (another toolchain's files when any changed or reach a
 *  changed Test Support File, else no changed files beneath the cwd, else what
 *  the Test Support Files lack), then the command refused. The declared tests run
 *  only beside changed files that already give the runner something; they never
 *  turn the check on. */
function affectedPlan(
  manifest: FrozenVerificationManifest | undefined,
  task: Task,
  changed: ChangedFiles,
  { reach, exists }: AttemptTree,
): AffectedPlan {
  const off = (reason: AffectedOffReason): AffectedPlan => freeze({ kind: "off", reason: freeze(reason) });
  const runner = manifest?.affectedRunner;
  if (manifest === undefined || runner === undefined) return off({ kind: "no-runner" });
  if (changed.kind === "none") return off({ kind: "no-changed-files", outsideCwd: null });
  const isOwn = (path: ChangedFilePath): boolean => ownerOf(manifest, path) === null;
  const elsewhere = changed.files.filter((path) => !isOwn(path));
  const offBeside = (others: readonly ChangedFilePath[], reason: AffectedOffReason): AffectedPlan => {
    const files = nonEmpty(others);
    return off(files === null ? reason : { kind: "other-toolchain", files });
  };
  const inCwd = nonEmpty(changed.files.filter((path) => isOwn(path) && beneathCwd(runner.cwd, path)));
  if (inCwd === null) return offBeside(elsewhere, { kind: "no-changed-files", outsideCwd: changed.files });
  const selected = mapNonEmpty(inCwd, selectionOf(javaTestClassification(manifest), reach));
  const otherToolchain = [...new Set([...elsewhere, ...reachingTests(selected).filter((path) => !isOwn(path))])];
  const ofChanged = mapNonEmpty(selected, (selection) => ownSelection(selection, isOwn));
  const forChanged = nonEmpty(affectedRunnerFiles(runner.cwd, ofChanged));
  if (forChanged === null) return offBeside(otherToolchain, nothingToRun(inCwd, ofChanged));
  const tests = declaredTests(manifest, task, runner.cwd, exists).filter((path) => isOwn(path) && !forChanged.includes(path));
  const [first, ...others] = ofChanged;
  const selections: AffectedSelections = [first, ...others, ...tests.map((path) => freeze({ kind: "declared-test" as const, path }))];
  const command = affectedRunnerCheck(runner, concatNonEmpty([], forChanged, tests));
  if (!command.ok) return off({ kind: "command-refused", errors: command.error.errors });
  return freeze({ kind: "on", selections: freeze(selections), otherToolchain: freeze(otherToolchain), command: command.value, reportPath: runner.report.path });
}

/** Both checks' plans for `taskId`'s stop, over the changed files and the attempt's tree the shell observed. */
export const planStopChecks: PlanStopChecksFn = (graph, taskId, changed, tree): StopChecksPlan => {
  const task = graph.tasks.find(({ id }) => id === taskId);
  if (task === undefined) return freeze({ kind: "unknown-task" });
  return freeze({
    kind: "known",
    wave: task.wave,
    acceptance: acceptancePlan(graph, task),
    affected: affectedPlan(graph.verification_manifest, task, changed, tree),
  });
};
