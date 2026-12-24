/**
 * Whether the project's `affectedRunner` collects the test files a Task
 * declares (ADR-0175, loom#367). In a TaskGraph that froze an affected runner
 * only engine runs prove anything, so a test file that runner never collects
 * can never be shown red or green, whatever its Task does.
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
 * `judgeCollection` then reads the roster. An uncollected file is refused when
 * its Task must run it, unless a Task changes the runner's configuration in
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
import { frozenRedThenGreenEra } from "./proof-obligations";
import type { TestFileClassification } from "./red-then-green-types";
import { attributeReportedFile } from "./report-file-attribution";
import { readTestReport, reportedTestFiles } from "./structured-test-report";
import { engineRunnable } from "./test-evidence-authority";
import { classifyDeclaredTaskFiles, type FrozenTestFiles } from "./test-file-classification";
import type { AffectedRunner, FrozenVerificationManifest } from "./verification-manifest";
import { requiresNewTests, requiresRegression, taskVerificationPolicy, type TaskVerificationPolicySource } from "./verification-policy";
import type { TaskGraph } from "../types";

/**
 * What every asked file holds in the isolated copy. It parses as JavaScript
 * and TypeScript but throws when it loads: `vitest related` parses each named
 * file to find what imports it, and one that does not parse ends the whole run
 * with an empty report. In another language it does not load either.
 */
export const UNLOADABLE_TEST = 'throw new Error("loom collection probe: this file cannot be loaded");\n';

/** How many existing test files are asked about when no declared one is collected, to show that the runner works. */
export const MAX_CONTROL_FILES = 20;

/** The runner whose runs alone prove a Task, and the classification that says which files are tests. */
export type CollectingRunner = Readonly<{ runner: AffectedRunner; testFiles: FrozenTestFiles }>;

/** A manifest's collecting runner, or null when it declares none: agents' own test commands then count, and no one runner decides. */
export function collectingRunnerOf(manifest: FrozenVerificationManifest | undefined): CollectingRunner | null {
  const runnable = engineRunnable(manifest);
  const era = frozenRedThenGreenEra(manifest);
  return runnable.ok && era.kind === "owed-if-new-tests" ? Object.freeze({ runner: runnable.value.runner, testFiles: era.testFiles }) : null;
}

/** The parts of a Task the question reads: an authored decompose Task, or a stored one. */
export type CollectingTask = TaskVerificationPolicySource & Readonly<{
  id: string;
  wave: number;
  file_list?: readonly string[];
  deleted_files?: readonly string[];
  /** Absent on an authored Task, which has not run. */
  status?: string;
}>;

/** One test file a Task declares and does not delete; `mustRun` when the Task cannot settle unless a run shows it. */
export type DeclaredTest = Readonly<{ taskId: string; wave: number; file: string; mustRun: boolean }>;

/**
 * Whether the Task's Proof needs a run of each test file it declares. Its new
 * tests do: the I6 green attributes every one (FR-012). A Task that declares
 * nothing but test files owes no I6 (ADR-0144); its passing-tests proof runs
 * each of them only under a regression waiver (ADR-0106), and otherwise any
 * regression pass settles it.
 */
const mustRunEachTest = (task: CollectingTask, { implementationFiles }: TestFileClassification): boolean => {
  const policy = taskVerificationPolicy(task);
  return implementationFiles.length === 0 ? !requiresRegression(policy) : requiresNewTests(policy);
};

/**
 * Every test file the Tasks declare, under the frozen classification: no
 * Declared Deletion, and no entry that is not a repository path (ADR-0142).
 */
export const declaredTests = (tasks: readonly CollectingTask[], testFiles: FrozenTestFiles): readonly DeclaredTest[] =>
  tasks.flatMap((task) => {
    const classification = classifyDeclaredTaskFiles(task, testFiles);
    const mustRun = mustRunEachTest(task, classification);
    return classification.testFiles
      .filter((file) => parseFileListEntry(file).ok)
      .map((file) => ({ taskId: task.id, wave: task.wave, file, mustRun }));
  });

/** The test files an edit declares that the graph before it did not: an edit never answers for what was already there. */
export function newlyDeclaredTests(
  before: readonly CollectingTask[],
  after: readonly CollectingTask[],
  testFiles: FrozenTestFiles,
): readonly DeclaredTest[] {
  const had = new Set(declaredTests(before, testFiles).map(({ taskId, file }) => `${taskId}\0${file}`));
  return declaredTests(after, testFiles).filter(({ taskId, file }) => !had.has(`${taskId}\0${file}`));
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
    .with({ kind: "exited", report: { kind: "missing" } }, () => unread("the runner wrote no report"))
    .with({ kind: "exited", report: { kind: "unreadable" } }, ({ report }) => unread(`the runner's report cannot be read: ${report.reason}`))
    .with({ kind: "exited", report: { kind: "produced" } }, ({ report }) => {
      const testFiles = reportedTestFiles(readTestReport(report.bytes));
      if (testFiles === null) return unread("the runner's report does not say which test files it ran");
      const reported = testFiles.map((file) => attributeReportedFile(files, file, report.runRoot));
      const named = [...new Set(reported.filter((file) => file !== null))];
      return Object.freeze({ kind: "read" as const, named, unmatched: reported.filter((file) => file === null).length });
    })
    .exhaustive();
}

/** What the probe learned of the asked files. */
export type CollectionObservation =
  | Readonly<{ kind: "observed"; asked: readonly string[]; uncollected: readonly string[] }>
  | Readonly<{ kind: "undetermined"; asked: readonly string[]; reason: string }>;

/** One run of the affected runner over `files`, each unloadable in the isolated copy. */
export type RunUnloadable = (files: NonEmpty<string>) => Promise<CollectionRun>;

/** Ask the runner about `asked`, with `controls` (existing test files) to show it works when it collects none of them. */
export async function observeCollection(
  asked: readonly string[],
  controls: readonly string[],
  run: RunUnloadable,
): Promise<CollectionObservation> {
  const undetermined = (reason: string): CollectionObservation => Object.freeze({ kind: "undetermined", asked, reason });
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

const CONFIGURATION_NAME = /(?:config|workspace|setup|conftest)/i;
const CONFIGURATION_FORMAT = /(?:^|\/)\.[^/]+$|\.(?:json|jsonc|toml|ini|cfg|xml|ya?ml|gradle|kts)$/i;

const directoryOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const holds = (directory: string, path: string): boolean => directory === "" || path.startsWith(`${directory}/`);

/**
 * Whether a change of `file` could change what the runner collects of `test`:
 * a file named for configuration anywhere, or one in a configuration format
 * in a directory above the test. Read wide on purpose: a file read as
 * configuration defers a refusal, never causes one.
 */
export function mayConfigureCollection(file: string, test: string): boolean {
  const path = normalizePlanPath(file);
  const name = path.slice(path.lastIndexOf("/") + 1);
  return CONFIGURATION_NAME.test(name) || (CONFIGURATION_FORMAT.test(path) && holds(directoryOf(path), normalizePlanPath(test)));
}

/** What the roster makes of an observation: files to refuse, and what to tell the operator. */
export type CollectionJudgement = Readonly<{ refusals: readonly string[]; notices: readonly string[] }>;

type Configurer = Readonly<{ taskId: string; wave: number; file: string }>;

const hasRun = ({ status }: CollectingTask): boolean => status === "implemented" || status === "completed";

/** The first file, by Wave, a Task that has not run yet declares that may configure the collection of `test`. */
function firstConfigurer(tasks: readonly CollectingTask[], test: string, isDue: (wave: number) => boolean): Configurer | null {
  const configurers = tasks.filter((task) => !hasRun(task) && isDue(task.wave)).flatMap(({ id, wave, file_list = [] }) =>
    file_list.filter((file) => mayConfigureCollection(file, test)).map((file) => ({ taskId: id, wave, file })));
  return configurers.reduce<Configurer | null>((first, next) => (first === null || next.wave < first.wave ? next : first), null);
}

const quoted = (paths: readonly string[]): string => paths.map((path) => `\`${path}\``).join(", ");

const refusalOf = (refusal: string): CollectionJudgement => ({ refusals: [refusal], notices: [] });
const noticeOf = (notice: string): CollectionJudgement => ({ refusals: [], notices: [notice] });

function judgeUncollected({ taskId, wave, file, mustRun }: DeclaredTest, tasks: readonly CollectingTask[]): CollectionJudgement {
  const inTime = firstConfigurer(tasks, file, (due) => due <= wave);
  if (inTime !== null) {
    return noticeOf(`the affectedRunner does not collect \`${file}\` (Task ${taskId}, Wave ${wave}) today. Task ${inTime.taskId} changes ` +
      `\`${inTime.file}\` in Wave ${inTime.wave}, so make sure that change has the runner collect it`);
  }
  if (!mustRun) {
    return noticeOf(`the affectedRunner does not collect \`${file}\` (Task ${taskId}, Wave ${wave}). The Task can settle without it, ` +
      "so no engine run will show whether it passes");
  }
  const late = firstConfigurer(tasks, file, (due) => due > wave);
  const remedy = late === null
    ? `Declare the test where the runner collects it, or have a Task of Wave ${wave} or earlier declare and change the runner's configuration`
    : `Task ${late.taskId} changes \`${late.file}\` only in Wave ${late.wave}: move that change to Wave ${wave} or earlier, or declare the test where the runner collects it now`;
  return refusalOf(`Task ${taskId} (Wave ${wave}) declares the test file \`${file}\`, which the project's affectedRunner does not collect, ` +
    `so no engine run could ever prove the Task. ${remedy}`);
}

/** The observation of an empty question: nothing was asked, so nothing is uncollected. */
export const NOTHING_ASKED: CollectionObservation = Object.freeze({ kind: "observed", asked: Object.freeze([]), uncollected: Object.freeze([]) });

/**
 * What a plan edit from `before` to `after` asks of the graph's collecting
 * runner; null when it declares no new test file, or when the graph does not
 * hold its Tasks to engine runs.
 */
export function planEditCollectionQuestion(
  before: TaskGraph,
  after: TaskGraph,
): Readonly<{ collecting: CollectingRunner; tests: NonEmpty<DeclaredTest> }> | null {
  const collecting = after.test_evidence === undefined ? null : collectingRunnerOf(after.verification_manifest);
  if (collecting === null) return null;
  const tests = nonEmpty(newlyDeclaredTests(before.tasks, after.tasks, collecting.testFiles));
  return tests === null ? null : { collecting, tests };
}

const NOTHING_TO_SAY: CollectionJudgement = Object.freeze({ refusals: Object.freeze([]), notices: Object.freeze([]) });

/** Judge a plan edit by an observation made for its preview: what the locked edit asks must have been asked. */
export function judgePlanEditCollection(before: TaskGraph, after: TaskGraph, observation: CollectionObservation): CollectionJudgement {
  const question = planEditCollectionQuestion(before, after);
  return question === null ? NOTHING_TO_SAY : judgeCollection(question.tests, after.tasks, observation);
}

/** Judge `tests` against what was observed. A test the probe did not ask about is refused: the roster changed meanwhile. */
export function judgeCollection(
  tests: readonly DeclaredTest[],
  tasks: readonly CollectingTask[],
  observation: CollectionObservation,
): CollectionJudgement {
  const unasked = tests.filter(({ file }) => !observation.asked.includes(file)).map(({ file }) => file);
  if (unasked.length > 0) {
    return refusalOf(`the TaskGraph changed while the affectedRunner was asked about its test files, so ${quoted(unasked)} went unasked. Run the command again`);
  }
  return match(observation)
    .returnType<CollectionJudgement>()
    .with({ kind: "undetermined" }, ({ reason }) => ({
      refusals: [],
      notices: tests.length === 0 ? [] : [`Loom could not tell whether the affectedRunner collects ${quoted(tests.map(({ file }) => file))}: ${reason}`],
    }))
    .with({ kind: "observed" }, ({ uncollected }) => {
      const judged = tests.filter(({ file }) => uncollected.includes(file)).map((test) => judgeUncollected(test, tasks));
      return { refusals: judged.flatMap(({ refusals }) => refusals), notices: judged.flatMap(({ notices }) => notices) };
    })
    .exhaustive();
}
