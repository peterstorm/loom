/**
 * The tests of a mutated file that the change did not touch (ADR-0208): which
 * they are, and in which order they are asked about a mutant before the whole
 * affected run is.
 *
 * - `foundTestsOf` reads the affected-tests step's own report: the test files
 *   the runner found by itself, and how long each took. A test it found only
 *   by what the test imports is found again when just the mutated file is
 *   handed to it, so what such a test kills the whole affected run kills too.
 * - `directTestFinder` keeps those that import the mutated file, straight or
 *   through re-exports (the reach rule of ADR-0035), and orders them. A time
 *   only orders them.
 * - `mutationEvidenceText` is how the gate names what they said.
 *
 * Only TypeScript and JavaScript tests are found: Java names a class of its own
 * package without an import, so its imports do not say what a test loads.
 *
 * Pure and total: files arrive through a read port, and nothing throws. A test
 * that cannot be read or resolved is not found, which leaves its mutants to the
 * whole affected run.
 */

import { parseJsoncText } from "./jsonc-text";
import { filesLoadedBy } from "./owner-verification/coverage";
import { moduleEdges, type ModuleEdges } from "./owner-verification/import-graph";
import { ownerLanguageOf } from "./owner-verification/language";
import { directoryOf, within } from "./owner-verification/repo-path";
import { pathAliasesOf } from "./owner-verification/tsconfig-paths";
import type { MatrixTestRun, PathAliases, ReadModule } from "./owner-verification/types";
import { repositoryRelative } from "./report-file-attribution";
import { reportedFileTimes } from "./structured-test-report";
import { namesakesFirst } from "./task-mutation-check";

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

/** `derive`, asked once per key. */
function remembered<T>(derive: (key: string) => T): (key: string) => T {
  const known = new Map<string, Readonly<{ value: T }>>();
  return (key) => {
    const seen = known.get(key) ?? { value: derive(key) };
    known.set(key, seen);
    return seen.value;
  };
}

/** What a test loads: the modules it imports itself, and those it reaches through their re-exports as well. */
type Loads = Readonly<{ straight: ReadonlySet<string>; all: ReadonlySet<string> }>;

/** Reads what a test loads. Each file is read and parsed once. */
function importReader(read: ReadModule): (test: string) => Loads {
  /** A module's edges, none for a file of another kind, undefined for one that is not there. */
  const edgesOf = remembered((path): ModuleEdges | undefined => {
    const file = read(path);
    if (file.kind !== "text") return undefined;
    return isTypescript(path) ? moduleEdges(path, file.text) : [];
  });
  const aliasesIn = remembered((directory): PathAliases => {
    const resolved = pathAliasesOf(`${directory}/test.ts`, read, parseJsoncText);
    return resolved.ok ? resolved.value : [];
  });
  return remembered((test) => {
    const aliases = aliasesIn(directoryOf(test));
    const leafUnlessTest = (path: string): ModuleEdges | undefined => path === test ? edgesOf(path) : edgesOf(path) && [];
    return { straight: filesLoadedBy(test, leafUnlessTest, aliases), all: filesLoadedBy(test, edgesOf, aliases) };
  });
}

const knownFastestFirst = (tests: readonly FoundTest[]): readonly FoundTest[] =>
  tests.toSorted((left, right) => (left.tookMs ?? Number.MAX_VALUE) - (right.tookMs ?? Number.MAX_VALUE));

/**
 * Which of the `found` tests lead to a file, in the order they are asked: those
 * named after it, then those that import it, then those that reach it through
 * re-exports; the fastest known first within each. No file is read before the
 * first question.
 */
export function directTestFinder(found: readonly FoundTest[], read: ReadModule): (mutated: string) => readonly string[] {
  const loadsOf = importReader(read);
  const ordered = knownFastestFirst(found);
  return (mutated) => {
    const straight = ordered.filter(({ path }) => loadsOf(path).straight.has(mutated));
    const through = ordered.filter(({ path }) => !loadsOf(path).straight.has(mutated) && loadsOf(path).all.has(mutated));
    return namesakesFirst(mutated, [...straight, ...through]).map(({ path }) => path);
  };
}

/** Where a mutant is. */
type MutantPlace = Readonly<{ path: string; line: number; column: number }>;

/** What test files run alone said of a change's mutants: each kill with the test that made it, and each direct test that could not be asked, with why. */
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
    ...(notAsked.length === 0 ? [] : [`unchanged tests of a mutated file not asked alone: ${notAsked.join(", ")}`]),
  ];
}
