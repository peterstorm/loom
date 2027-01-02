/**
 * The tests of a mutated file that the change did not touch (ADR-0208): which
 * they are, and in which order they are asked about a mutant before the whole
 * affected run is.
 *
 * - `foundTestsOf` reads the affected-tests step's own report: the test files
 *   the runner found by itself, and how long each took. It may have found one
 *   through another changed file. That the whole affected run of the mutated
 *   file alone holds it too rests on an assumption: the runner follows at least
 *   the imports `filesLoadedBy` follows.
 * - `directTestFinder` keeps those that import the mutated file, straight or
 *   through re-exports (the reach rule of ADR-0035), and orders them. A time
 *   only orders them.
 * - `fileTurn` and `mayStart` share the stage's time between the files.
 * - `mutationEvidenceText` is how the gate names what they said.
 *
 * Only TypeScript and JavaScript tests are found: Java names a class of its own
 * package without an import, so its imports do not say what a test loads.
 *
 * Pure and total: files arrive through a read port, and nothing throws. A test
 * that cannot be read or resolved is not found, which leaves its mutants to the
 * whole affected run, and the refusal is returned beside the tests.
 */

import { beneathCwd } from "./affected-stop-check-types";
import { parseJsoncText } from "./jsonc-text";
import { filesLoadedBy } from "./owner-verification/coverage";
import { moduleEdges, type ModuleEdges } from "./owner-verification/import-graph";
import { ownerLanguageOf } from "./owner-verification/language";
import { directoryOf, within } from "./owner-verification/repo-path";
import { importAliasesIn } from "./owner-verification/tsconfig-paths";
import type { MatrixTestRun, PathAliases, ReadModule } from "./owner-verification/types";
import { remembered } from "./remembered";
import { repositoryRelative } from "./report-file-attribution";
import { reportedFileTimes } from "./structured-test-report";
import { namesakesFirst } from "./task-mutation-check";
import { testFileClassOf, type FrozenTestFiles } from "./test-file-classification";
import { ownerOf, type RunnableRunners } from "./toolchains";

/** A test file the affected run found by itself, and how long its cases took there; null when the report does not say. */
export type FoundTest = Readonly<{ path: string; tookMs: number | null }>;

const isTypescript = (path: string): boolean => {
  const source = ownerLanguageOf(path);
  return source.kind === "supported" && source.language === "typescript";
};

/**
 * The TypeScript and JavaScript test files `run` found, without the `named`
 * ones it was handed. A report names a file by its absolute path, or from the
 * runner's `cwd`.
 */
export function foundTestsOf(run: MatrixTestRun, named: readonly string[], cwd: string): readonly FoundTest[] {
  if (run.kind !== "exited" || run.report.kind !== "produced") return [];
  const { bytes, runRoot } = run.report;
  const handed = new Set(named);
  return reportedFileTimes(bytes).flatMap(({ file, tookMs }) => {
    const path = file.startsWith("/") ? repositoryRelative(file, runRoot) : within(cwd, file);
    return path === null || handed.has(path) || !isTypescript(path) ? [] : [{ path, tookMs }];
  });
}

/** What a test loads: the modules it imports itself, and those it reaches through their re-exports as well. */
type Loads = Readonly<{ straight: ReadonlySet<string>; all: ReadonlySet<string> }>;

/** Reads what a test loads. Each file is read and parsed once. What could not be read on the way is in `unread`. */
function importReader(read: ReadModule): Readonly<{ loadsOf: (test: string) => Loads; unread: () => readonly string[] }> {
  const unread: string[] = [];
  /** A module's edges, none for a file of another kind, undefined for one that is not there or cannot be read. */
  const edgesOf = remembered((path): ModuleEdges | undefined => {
    const file = read(path);
    if (file.kind === "unreadable") unread.push(`${path} cannot be read: ${file.failure.detail}`);
    if (file.kind !== "text") return undefined;
    return isTypescript(path) ? moduleEdges(path, file.text) : [];
  });
  const aliasesIn = remembered((directory): PathAliases => {
    const resolved = importAliasesIn(directory, read, parseJsoncText);
    if (resolved.ok) return resolved.value;
    const { error } = resolved;
    unread.push(`import aliases in ${directory === "" ? "." : directory} are unknown: ${error.kind === "unreadable" ? error.failure.detail : error.reason}`);
    return [];
  });
  const loadsOf = remembered((test): Loads => {
    const aliases = aliasesIn(directoryOf(test));
    const leafUnlessTest = (path: string): ModuleEdges | undefined => path === test ? edgesOf(path) : edgesOf(path) && [];
    return { straight: filesLoadedBy(test, leafUnlessTest, aliases), all: filesLoadedBy(test, edgesOf, aliases) };
  });
  return { loadsOf, unread: () => [...unread] };
}

const knownFastestFirst = (tests: readonly FoundTest[]): readonly FoundTest[] =>
  tests.toSorted((left, right) => (left.tookMs ?? Number.MAX_VALUE) - (right.tookMs ?? Number.MAX_VALUE));

/** The tests that lead to a file, in the order they are asked, and each file or config that could not be read while looking: it may hide another. */
export type LeadingTests = Readonly<{ tests: readonly string[]; unread: readonly string[] }>;

/**
 * Which of the `found` tests lead to a file: those named after it, then those
 * that import it, then those that reach it through re-exports; the fastest
 * known first within each. No file is read before the first question.
 */
export function directTestFinder(found: readonly FoundTest[], read: ReadModule): (mutated: string) => LeadingTests {
  const { loadsOf, unread } = importReader(read);
  const ordered = knownFastestFirst(found);
  return (mutated) => {
    const straight = ordered.filter(({ path }) => loadsOf(path).straight.has(mutated));
    const through = ordered.filter(({ path }) => !loadsOf(path).straight.has(mutated) && loadsOf(path).all.has(mutated));
    return { tests: namesakesFirst(mutated, [...straight, ...through]).map(({ path }) => path), unread: unread() };
  };
}

/**
 * Repository TypeScript/JavaScript test files eligible for direct-import
 * discovery when no prior affected-tests report exists (Task Mutation Check
 * and Affected-Test Stop Check, loom#620): test files owned by `affectedRunner`
 * beneath its `cwd`, excluding `excluded` (tests already scheduled first).
 * `tookMs` is `null` because no prior run timed them; `directTestFinder` still
 * orders namesakes first, then straight importers, then re-export importers.
 */
export function repositoryCandidateTests(
  tree: readonly string[],
  runners: RunnableRunners,
  testFiles: FrozenTestFiles,
  excluded: readonly string[] = [],
): readonly FoundTest[] {
  const seen = new Set(excluded);
  const { cwd } = runners.affectedRunner;
  const out: FoundTest[] = [];
  for (const path of tree) {
    if (seen.has(path)) continue;
    if (ownerOf(runners, path) !== null || !beneathCwd(cwd, path)) continue;
    if (!isTypescript(path) || testFileClassOf(path, testFiles) !== "test") continue;
    seen.add(path);
    out.push(Object.freeze({ path, tookMs: null }));
  }
  return Object.freeze(out);
}

/**
 * Split the affected stop check's selected paths into the Task's own test files
 * and its changed TypeScript/JavaScript implementation files (loom#620).
 */
export function directStopCheckTargets(
  selected: readonly string[],
  testFiles: FrozenTestFiles,
): Readonly<{ ownTests: readonly string[]; changedTsSources: readonly string[] }> {
  const ownTests = selected.filter((path) => testFileClassOf(path, testFiles) === "test");
  const changedTsSources = selected.filter((path) => testFileClassOf(path, testFiles) === "implementation" && isTypescript(path));
  return Object.freeze({ ownTests: Object.freeze(ownTests), changedTsSources: Object.freeze(changedTsSources) });
}

/**
 * Pure selection policy for the affected stop check's fast-fail direct-test
 * pre-stage (loom#620): combines the Task's own test files with direct
 * importers of changed TS/JS source files up to `cap`, surfacing any unreadable
 * files or tsconfig errors in `unread`.
 */
export function selectDirectStopCheckTests(
  ownTests: readonly string[],
  changedTsSources: readonly string[],
  tree: readonly string[],
  runners: RunnableRunners,
  testFiles: FrozenTestFiles,
  read: ReadModule,
  cap: number,
): LeadingTests {
  if (changedTsSources.length === 0 || cap <= 0) {
    return Object.freeze({ tests: Object.freeze([]), unread: Object.freeze([]) });
  }
  const keptOwn = ownTests.slice(0, cap);
  const remaining = cap - keptOwn.length;
  if (remaining <= 0) {
    return Object.freeze({ tests: Object.freeze(keptOwn), unread: Object.freeze([]) });
  }
  const candidates = repositoryCandidateTests(tree, runners, testFiles, keptOwn);
  const direct = directTestsForFiles(changedTsSources, candidates, read, remaining);
  return Object.freeze({ tests: Object.freeze([...keptOwn, ...direct.tests]), unread: direct.unread });
}

/**
 * Up to `cap` direct-importing test files for a set of changed source files,
 * deduplicated round-robin across `sourceFiles` so one hub file cannot crowd
 * out the direct test of another changed file in the same Task (loom#620).
 */
export function directTestsForFiles(
  sourceFiles: readonly string[],
  found: readonly FoundTest[],
  read: ReadModule,
  cap: number,
): LeadingTests {
  if (sourceFiles.length === 0 || found.length === 0 || cap <= 0) {
    return Object.freeze({ tests: Object.freeze([]), unread: Object.freeze([]) });
  }
  const finder = directTestFinder(found, read);
  const perSource = sourceFiles.map((file) => finder(file));
  const tests: string[] = [];
  const seen = new Set<string>();
  const maxLength = perSource.reduce((longest, entry) => Math.max(longest, entry.tests.length), 0);
  for (let index = 0; index < maxLength && tests.length < cap; index++) {
    for (const entry of perSource) {
      const candidate = entry.tests[index];
      if (candidate === undefined || seen.has(candidate)) continue;
      seen.add(candidate);
      tests.push(candidate);
      if (tests.length >= cap) break;
    }
  }
  const unread = [...new Set(perSource.flatMap((entry) => entry.unread))];
  return Object.freeze({ tests: Object.freeze(tests), unread: Object.freeze(unread) });
}

/** When one file's turn ends, and when the whole stage does. */
export type FileTurn = Readonly<{ endsMs: number; stageEndsMs: number }>;

/** A file's turn from `nowMs`: an even share of the time left, between it and the `filesToCome`. */
export const fileTurn = (nowMs: number, stageEndsMs: number, filesToCome: number): FileTurn =>
  Object.freeze({ endsMs: nowMs + (stageEndsMs - nowMs) / (filesToCome + 1), stageEndsMs });

/**
 * Whether a run may start. The stage must hold its whole limit. The turn only
 * says when a file stops starting runs: a share shorter than one limit still
 * starts one, so no file is refused for the size of its share. An `owed` run,
 * the first mutant of a test that just passed its trial, starts after the turn
 * too, or a trial as long as the turn would be spent for nothing.
 */
export const mayStart = ({ endsMs, stageEndsMs }: FileTurn, { nowMs, limitMs, owed }: Readonly<{ nowMs: number; limitMs: number; owed: boolean }>): boolean =>
  stageEndsMs - nowMs >= limitMs && (owed || nowMs < endsMs);

/** Where a mutant is. */
type MutantPlace = Readonly<{ path: string; line: number; column: number }>;

/** What test files run alone said of a change's mutants: each kill with the test that made it, and every reason a direct test was not asked, or its answer not counted. */
export type MutationEvidence = Readonly<{
  kills: readonly Readonly<{ by: string; mutant: MutantPlace }>[];
  notAsked: readonly string[];
}>;

export const NO_MUTATION_EVIDENCE: MutationEvidence = Object.freeze({ kills: [], notAsked: [] });

/** The evidence as the clauses a verdict ends with; none when there is none. */
export function mutationEvidenceText({ kills, notAsked }: MutationEvidence): readonly string[] {
  const killedBy = [...new Set(kills.map(({ by }) => by))].map((test) =>
    `${test} (${kills.filter(({ by }) => by === test).map(({ mutant: { path, line, column } }) => `${path}:${line}:${column}`).join(", ")})`);
  return [
    ...(killedBy.length === 0 ? [] : [`killed by one test file run alone: ${killedBy.join(", ")}`]),
    ...(notAsked.length === 0 ? [] : [`what the tests that import a mutated file could not say alone: ${notAsked.join(", ")}`]),
  ];
}
