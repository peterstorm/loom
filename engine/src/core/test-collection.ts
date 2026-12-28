/**
 * Whether the runner that owns each test file a Task declares collects it
 * (ADR-0175, loom#367): the project's `affectedRunner`, or its toolchain's
 * (ADR-0207). In a TaskGraph that froze an affected runner only engine runs
 * prove anything, so a test file its runner never collects can never be shown
 * red or green, whatever its Task does.
 *
 * That is fatal only to a Task whose Proof needs each of its test files to
 * run (`mustRunEachTest`). Another Task may declare such a file with reason,
 * as one that keeps an end-to-end spec the unit runner leaves out.
 *
 * The question is asked in an isolated copy in which every asked file holds
 * `UNLOADABLE_TEST`. A runner that collects such a file reports that it could
 * not load it, and no test runs. `observeCollection` decides from those
 * reports, over an injected run:
 *
 * - a file a report attributes anything to is collected;
 * - a file is uncollected only when a run over the uncollected files alone
 *   wrote a readable report that names no file at all, and the same runner
 *   did collect some other file. Alone, because a runner that stops at its
 *   first failure (Vitest can be told to) leaves later files out of a mixed report.
 *   Some other file, because a runner whose own setup fails writes the same
 *   empty report (measured with Vitest's `globalSetup`);
 * - everything else is undetermined, which refuses nothing.
 *
 * `declaredTests` reads from the roster what each test file owes: whether its
 * Task must run it, and which Task may change the runner's configuration
 * first. `judgeCollection` puts the two together. An uncollected file is
 * refused when its Task must run it, unless that configuration change comes in
 * time: what is collected then is not known yet. Every other uncollected file
 * is a notice.
 *
 * Pure: the shell (`orchestration/test-collection-probe.ts`) makes the copy
 * and runs the runner.
 */

import { match } from "ts-pattern";
import { parseFileListEntry } from "./file-list-entry";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { MatrixTestRun } from "./owner-verification/types";
import { normalizePlanPath } from "./plan-path-match";
import { frozenRedThenGreenEra, redThenGreenOwing, redThenGreenScope, type RedThenGreenScope } from "./proof-obligations";
import { attributeReportedFile } from "./report-file-attribution";
import { readTestReport, reportedTestFiles } from "./structured-test-report";
import { declaredTaskFiles, type DeclaredTaskFilesSource } from "./task-artifact-expectation";
import type { ScopeAuthority } from "./task-scope-rules";
import { engineRunnable } from "./test-evidence-authority";
import { classifyDeclaredTaskFiles, isTestFile, testFileRuleOf, type FrozenTestFiles, type TestFileRule } from "./test-file-classification";
import { describeOwner, ownerOf, type RunnableRunners, type ToolchainOwner } from "./toolchains";
import type { FrozenVerificationManifest } from "./verification-manifest";
import { requiresRegression, taskVerificationPolicy, type TaskVerificationPolicySource } from "./verification-policy";
import type { TaskGraph, TaskStatus } from "../types";

/**
 * What every asked file holds in the isolated copy. It parses as JavaScript
 * and TypeScript but throws when it loads: `vitest related` parses each named
 * file to find what imports it, and one that does not parse ends the whole run
 * with an empty report. In another language it does not load either.
 */
export const UNLOADABLE_TEST = 'throw new Error("loom collection probe: this file cannot be loaded");\n';

/** How many existing test files are asked about when no declared one is collected, to show that the runner works. */
export const MAX_CONTROL_FILES = 20;

/**
 * The runners whose runs alone prove a Task (one for each toolchain, each
 * asked only about the files it owns), the classification that says which
 * files are tests, and the scope that says who owes I6.
 */
export type CollectingRunner = Readonly<{ runners: RunnableRunners; testFiles: FrozenTestFiles; scope: RedThenGreenScope }>;

/** A manifest's collecting runners, or null when it declares none: agents' own test commands then count, and no runner decides. */
export function collectingRunnerOf(manifest: FrozenVerificationManifest | undefined, contracts: ScopeAuthority["contracts"]): CollectingRunner | null {
  const runnable = engineRunnable(manifest);
  const era = frozenRedThenGreenEra(manifest);
  return runnable.ok && era.kind === "owed-if-new-tests"
    ? Object.freeze({ runners: runnable.value.runners, testFiles: era.testFiles, scope: redThenGreenScope(manifest, contracts) })
    : null;
}

/** The parts of a Task the question reads: an authored decompose Task, or a stored one. */
export type CollectingTask = TaskVerificationPolicySource & DeclaredTaskFilesSource & Readonly<{
  wave: number;
  /** Absent on an authored Task, which has not run. */
  status?: TaskStatus;
}>;

/** A file a Task declares that may configure the runner. */
type Configurer = Readonly<{ taskId: string; wave: number; file: string }>;

/**
 * One test file a Task declares and does not delete: the owner whose runner is
 * asked about it, `mustRun` when the Task cannot settle unless a run shows it,
 * and the first Task by Wave that may change what the runner collects of it.
 */
export type DeclaredTest = Readonly<{
  taskId: string;
  wave: number;
  file: string;
  owner: ToolchainOwner;
  mustRun: boolean;
  configurer: Configurer | null;
}>;

/**
 * Whether the Task's Proof needs a run of each test file it declares, by the
 * one I6 duty rule (`redThenGreenOwing`). A Task that owes I6 does: its green
 * attributes every one (FR-012). A Test-File Task does only under a regression
 * waiver (ADR-0144, ADR-0106); otherwise any regression pass settles it. No
 * other Task does, an Acceptance Contract's writer included: its tests must
 * stay red, and the Wave Gate runs them with the acceptance runner.
 */
const mustRunEachTest = (task: CollectingTask, scope: RedThenGreenScope): boolean => {
  const policy = taskVerificationPolicy(task);
  const owing = redThenGreenOwing(scope, declaredTaskFiles(task), policy);
  return owing.kind === "owed" || (owing.exemption.kind === "test-file-task" && !requiresRegression(policy));
};

const CONFIGURATION_NAME = /^(?:vite|vitest|jest|mocha|ava|karma|playwright|cypress|bunfig|conftest)[.-]|\.(?:config|conf|workspace)\./i;
const CONFIGURATION_FORMAT = /(?:^|\/)\.[^/]+$|\.(?:json|jsonc|toml|ini|cfg|xml|ya?ml|gradle|kts)$/i;

const directoryOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const holds = (directory: string, path: string): boolean => directory === "" || path.startsWith(`${directory}/`);

/**
 * Whether a change of `file` could change what the runner collects of `test`:
 * a file named as a runner's configuration anywhere, or one in a configuration
 * format in a directory above the test. Any other file is not seen, one a
 * configuration imports under a name of its own included.
 */
export function mayConfigureCollection(file: string, test: string): boolean {
  const path = normalizePlanPath(file);
  const name = path.slice(path.lastIndexOf("/") + 1);
  return CONFIGURATION_NAME.test(name) || (CONFIGURATION_FORMAT.test(path) && holds(directoryOf(path), normalizePlanPath(test)));
}

/** The runner was asked after these Tasks' changes. A failed Task is attempted again, so its change may still come. */
const changesAreIn = ({ status }: CollectingTask): boolean => status === "implemented" || status === "completed";

/** The first file, by Wave, that a Task whose changes are not in yet declares and that may configure the collection of `test`. A test file configures nothing. */
function firstConfigurer(tasks: readonly CollectingTask[], test: string, testFiles: TestFileRule): Configurer | null {
  const configurers = tasks.filter((task) => !changesAreIn(task)).flatMap(({ id, wave, file_list = [] }) =>
    file_list
      .filter((file) => !isTestFile(file, testFiles) && mayConfigureCollection(file, test))
      .map((file) => ({ taskId: id, wave, file })));
  return configurers.reduce<Configurer | null>((first, next) => (first === null || next.wave < first.wave ? next : first), null);
}

/**
 * Every test file the Tasks declare, under the frozen classification: no
 * Declared Deletion, and no entry that is not a repository path (ADR-0142).
 */
export function declaredTests(tasks: readonly CollectingTask[], { runners, testFiles, scope }: CollectingRunner): readonly DeclaredTest[] {
  const rule = testFileRuleOf(testFiles);
  return tasks.flatMap((task) => {
    const mustRun = mustRunEachTest(task, scope);
    return classifyDeclaredTaskFiles(task, testFiles).testFiles
      .filter((file) => parseFileListEntry(file).ok)
      .map((file) => ({
        taskId: task.id, wave: task.wave, file, owner: ownerOf(runners, file), mustRun, configurer: firstConfigurer(tasks, file, rule),
      }));
  });
}

/** The configuration change that comes by the test's own Wave, or null. */
const configuredInTime = ({ wave, configurer }: DeclaredTest): Configurer | null =>
  configurer !== null && configurer.wave <= wave ? configurer : null;

/** Whether the plan is refused when the runner does not collect the test today. */
const mustBeCollected = (test: DeclaredTest): boolean => test.mustRun && configuredInTime(test) === null;

/**
 * The tests an edit answers for: each one it declares, and each one it makes
 * fatal when uncollected, by giving its Task an implementation file or by
 * taking away the configuration change it waited for. An edit never answers
 * for what was already so.
 */
export function newlyDeclaredTests(
  before: readonly CollectingTask[],
  after: readonly CollectingTask[],
  collecting: CollectingRunner,
): readonly DeclaredTest[] {
  const keyOf = ({ taskId, file }: DeclaredTest): string => `${taskId}\0${file}`;
  const had = new Map(declaredTests(before, collecting).map((test) => [keyOf(test), test]));
  return declaredTests(after, collecting).filter((test) => {
    const earlier = had.get(keyOf(test));
    return earlier === undefined || (mustBeCollected(test) && !mustBeCollected(earlier));
  });
}

/** What one run over unloadable files showed: the asked files it names, and how many entries match none of them. */
export type CollectionRun =
  | Readonly<{ kind: "read"; named: readonly string[]; unmatched: number }>
  | Readonly<{ kind: "unread"; reason: string }>;

const unread = (reason: string): CollectionRun => Object.freeze({ kind: "unread", reason });

/** One runner execution over `files` as a collection run. */
export function readCollectionRun(run: MatrixTestRun, files: readonly string[]): CollectionRun {
  return match(run)
    .with({ kind: "spawn-failed" }, ({ message }) => unread(`the runner could not run: ${message}`))
    .with({ kind: "timed-out" }, () => unread("the runner did not finish in time"))
    .with({ kind: "out-of-memory" }, () => unread("the runner was stopped for its memory use"))
    .with({ kind: "exited", report: { kind: "missing" } }, ({ exitCode, signal }) =>
      unread(`the runner wrote no report (${signal ?? `exit ${exitCode}`})`))
    .with({ kind: "exited", report: { kind: "unreadable" } }, ({ report }) => unread(`the runner's report cannot be read: ${report.reason}`))
    .with({ kind: "exited", report: { kind: "produced" } }, ({ report }) => {
      const ran = reportedTestFiles(readTestReport(report.bytes));
      if (ran === null) return unread("the runner's report does not say which test files it ran");
      const reported = ran.map((file) => attributeReportedFile(files, file, report.runRoot));
      const named = [...new Set(reported.filter((file) => file !== null))];
      return Object.freeze({ kind: "read" as const, named, unmatched: reported.filter((file) => file === null).length });
    })
    .exhaustive();
}

/**
 * What the probe learned of the asked files: which are uncollected for
 * certain, and either that every other one is collected, or which of them the
 * runner could not be told of (`untold`) and why.
 */
export type CollectionObservation =
  | Readonly<{ kind: "observed"; asked: readonly string[]; uncollected: readonly string[] }>
  | Readonly<{ kind: "undetermined"; asked: readonly string[]; uncollected: readonly string[]; untold: readonly string[]; reason: string }>;

const untoldFiles = (observation: CollectionObservation): readonly string[] =>
  observation.kind === "observed" ? [] : observation.untold;

/** What one owner's runner told of the asked files it owns. */
export type OwnerObservation = Readonly<{ owner: ToolchainOwner; observation: CollectionObservation }>;

/** The observations of every runner asked, as one about all of `asked`. Beside another runner's, a reason says whose it is. */
export function joinObservations(asked: readonly string[], parts: readonly OwnerObservation[]): CollectionObservation {
  const uncollected = parts.flatMap(({ observation }) => observation.uncollected);
  const reasons = parts.flatMap(({ owner, observation }) => {
    if (observation.kind === "observed") return [];
    return parts.length === 1 ? [observation.reason] : [`${describeOwner(owner)}: ${observation.reason}`];
  });
  if (reasons.length === 0) return Object.freeze({ kind: "observed", asked, uncollected });
  const untold = parts.flatMap(({ observation }) => untoldFiles(observation));
  return Object.freeze({ kind: "undetermined", asked, uncollected, untold, reason: reasons.join("; ") });
}

/** One run of one runner over `files`, each unloadable in the isolated copy. */
export type RunUnloadable = (files: NonEmpty<string>) => Promise<CollectionRun>;

/** Ask the runner about `asked`, with `controls` (existing test files) to show it works when it collects none of them. */
export async function observeCollection(
  asked: readonly string[],
  controls: readonly string[],
  run: RunUnloadable,
): Promise<CollectionObservation> {
  const undetermined = (reason: string): CollectionObservation => Object.freeze({ kind: "undetermined", asked, uncollected: [], untold: asked, reason });
  let left = nonEmpty(asked);
  let collectedOne = false;
  while (left !== null) {
    const seen = await run(left);
    if (seen.kind === "unread") return undetermined(seen.reason);
    if (seen.named.length === 0) {
      if (seen.unmatched > 0) return undetermined("the runner's report names test files that match none of the declared ones");
      const uncollected = left;
      const works = collectedOne ? null : await controlFailure(controls, run);
      return works === null ? Object.freeze({ kind: "observed", asked, uncollected }) : undetermined(works);
    }
    collectedOne = true;
    left = nonEmpty(left.filter((file) => !seen.named.includes(file)));
  }
  return Object.freeze({ kind: "observed", asked, uncollected: [] });
}

/** Why nothing shows that the runner can collect a file at all, or null when it collects a control. */
async function controlFailure(controls: readonly string[], run: RunUnloadable): Promise<string | null> {
  const files = nonEmpty(controls);
  if (files === null) return "it collects none of them, and the repository holds no other test file to show that the runner works";
  const seen = await run(files);
  if (seen.kind === "unread") return seen.reason;
  return seen.named.length > 0 ? null : "it collects none of them, and none of the repository's own test files either, so the runner itself may be failing";
}

/** At most `MAX_CONTROL_FILES` of the repository's test files outside `asked`, spread evenly over them. */
export function controlFiles(repositoryTests: readonly string[], asked: readonly string[]): readonly string[] {
  const others = repositoryTests.filter((file) => !asked.includes(file));
  const stride = Math.max(1, Math.ceil(others.length / MAX_CONTROL_FILES));
  return others.filter((_, index) => index % stride === 0);
}

/** What the roster makes of an observation: files to refuse, and what to tell the operator. */
export type CollectionJudgement = Readonly<{ refusals: readonly string[]; notices: readonly string[] }>;

const quoted = (paths: readonly string[]): string => [...new Set(paths)].map((path) => `\`${path}\``).join(", ");

const refusalOf = (refusal: string): CollectionJudgement => ({ refusals: [refusal], notices: [] });
const noticeOf = (notice: string): CollectionJudgement => ({ refusals: [], notices: [notice] });

/** The distinct owners of `tests` as one subject, with the verb that agrees with it. */
function ownersAnd(tests: readonly DeclaredTest[], one: string, several: string): string {
  const owners = [...new Set(tests.map(({ owner }) => describeOwner(owner)))];
  return `${owners.join(" and ")} ${owners.length === 1 ? one : several}`;
}

function judgeUncollected(test: DeclaredTest): CollectionJudgement {
  const { taskId, wave, file, owner, mustRun, configurer: late } = test;
  const inTime = configuredInTime(test);
  if (inTime !== null) {
    return noticeOf(`${describeOwner(owner)} does not collect \`${file}\` (Task ${taskId}, Wave ${wave}) today. Task ${inTime.taskId} changes ` +
      `\`${inTime.file}\` in Wave ${inTime.wave}, so make sure that change has the runner collect it`);
  }
  if (!mustRun) {
    return noticeOf(`${describeOwner(owner)} does not collect \`${file}\` (Task ${taskId}, Wave ${wave}). The Task can settle without it, ` +
      "so no engine run will show whether it passes");
  }
  const remedy = late === null
    ? `Declare the test where the runner collects it, or have a Task of Wave ${wave} or earlier declare and change the runner's configuration`
    : `Task ${late.taskId} changes \`${late.file}\` only in Wave ${late.wave}: move that change to Wave ${wave} or earlier, or declare the test where the runner collects it now`;
  const runner = owner === null ? "the project's affectedRunner" : describeOwner(owner);
  return refusalOf(`Task ${taskId} (Wave ${wave}) declares the test file \`${file}\`, which ${runner} does not collect, ` +
    `so no engine run could ever prove the Task. ${remedy}`);
}

/** The observation of an empty question: nothing was asked, so nothing is uncollected. */
export const NOTHING_ASKED: CollectionObservation = Object.freeze({ kind: "observed", asked: Object.freeze([]), uncollected: Object.freeze([]) });

/**
 * What a plan edit from `before` to `after` asks of the graph's collecting
 * runner; null when it answers for no test file (`newlyDeclaredTests`), or when
 * the graph does not hold its Tasks to engine runs.
 */
export function planEditCollectionQuestion(
  before: TaskGraph,
  after: TaskGraph,
): Readonly<{ collecting: CollectingRunner; tests: NonEmpty<DeclaredTest> }> | null {
  const collecting = after.test_evidence === undefined ? null : collectingRunnerOf(after.verification_manifest, after.acceptance_contracts ?? []);
  if (collecting === null) return null;
  const tests = nonEmpty(newlyDeclaredTests(before.tasks, after.tasks, collecting));
  return tests === null ? null : { collecting, tests };
}

const NOTHING_TO_SAY: CollectionJudgement = Object.freeze({ refusals: Object.freeze([]), notices: Object.freeze([]) });

/** Judge a plan edit by an observation made for its preview: what the locked edit asks must have been asked. */
export function judgePlanEditCollection(before: TaskGraph, after: TaskGraph, observation: CollectionObservation): CollectionJudgement {
  const question = planEditCollectionQuestion(before, after);
  return question === null ? NOTHING_TO_SAY : judgeCollection(question.tests, observation);
}

/** Judge `tests` against what was observed. A test the probe did not ask about is refused: the roster changed meanwhile. */
export function judgeCollection(tests: NonEmpty<DeclaredTest>, observation: CollectionObservation): CollectionJudgement {
  const { asked, uncollected } = observation;
  const filesOf = (named: readonly DeclaredTest[]): string => quoted(named.map(({ file }) => file));
  const unasked = tests.filter(({ file }) => !asked.includes(file));
  if (unasked.length > 0) {
    return refusalOf(`the TaskGraph changed while ${ownersAnd(unasked, "was", "were")} asked about its test files, so ${filesOf(unasked)} went unasked. Run the command again`);
  }
  const judged = tests.filter(({ file }) => uncollected.includes(file)).map(judgeUncollected);
  const untoldOf = untoldFiles(observation);
  const untold = tests.filter(({ file }) => untoldOf.includes(file));
  return {
    refusals: judged.flatMap(({ refusals }) => refusals),
    notices: [
      ...judged.flatMap(({ notices }) => notices),
      ...(observation.kind === "undetermined" && untold.length > 0
        ? [`Loom could not tell whether ${ownersAnd(untold, "collects", "collect")} ${filesOf(untold)}: ${observation.reason}`]
        : []),
    ],
  };
}

/** One notice as every helper prints it. */
export const renderCollectionNotice = (notice: string): string => `Test collection: ${notice}.`;
