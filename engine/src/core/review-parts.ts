/**
 * How the files of a change too large for one review are cut into parts, each
 * within the read-coverage budget (loom#295, ADR-0217). A defect in how one
 * file uses another shows only to a reviewer who has both.
 *
 * The cut starts from the order the files are given in, filled part by part
 * (the branch plan gives the changed files, then the others it owes). It then
 * takes the one move or trade of files that most lowers the weight of the
 * imports crossing between parts, until none does or `CUT_STEP_LIMIT` is
 * reached, and says which. So it never crosses more weight than the given
 * order does, nor makes more parts, wherever it stops. Among equal changes the
 * first in that order is taken: the same files in the same order are always
 * cut the same way.
 *
 * Pure: the shell measures the files, and `change-imports.ts` reads the imports.
 */
import type { FileImport } from "./change-imports";
import type { NonEmpty } from "./orchestration-contract/identity";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS } from "./standalone-read-coverage";
import { ENGINE_DEFAULT_TEST_FILES, JAVA_TEST_SOURCE_ROOT, testFileClassOf, type FrozenTestFiles } from "./test-file-classification";

/** A file and what it adds to the reading of a review, in UTF-16 units: no more than the budget, so some part can hold it. */
export type SizedFile = Readonly<{ path: string; units: number }> & Readonly<{ __brand: "SizedFile" }>;

/** The file as one a part can hold, or null when it is over the budget by itself. */
export const sizedFile = (path: string, units: number): SizedFile | null =>
  units <= READ_COVERAGE_SCOPE_BUDGET_UNITS ? ({ path, units } as SizedFile) : null;

/**
 * The parts of a change, and how the cut ended: `settled` when no move or trade
 * was left that brings more imports together, `step-limit` when one was.
 */
export type ReviewParts = Readonly<{ parts: readonly NonEmpty<string>[]; ended: "settled" | "step-limit" }>;

/** The most moves and trades one cut makes. Each compares every pair of files, so a very large change needs an end. */
export const CUT_STEP_LIMIT = 200;

/** What an import between two sources weighs against one that a test is an end of: a test names what it tests anyway. */
const SOURCE_IMPORT_WEIGHT = 10;

/** The tests of every language the cut reads imports of. A suffix only a project's own manifest declares is not among them. */
const TESTS: FrozenTestFiles = Object.freeze({
  ...ENGINE_DEFAULT_TEST_FILES,
  suffixes: [...ENGINE_DEFAULT_TEST_FILES.suffixes, ...["mts", "cts", "js", "jsx", "mjs", "cjs"].flatMap((extension) => [`.test.${extension}`, `.spec.${extension}`])] as const,
  supportRoots: [JAVA_TEST_SOURCE_ROOT] as const,
});
const isSource = (path: string): boolean => testFileClassOf(path, TESTS) === "implementation";

/** Whether neither end of the import is a test. */
export const joinsSources = ({ from, to }: FileImport): boolean => isSource(from) && isSource(to);

/** The part each file is in. Files are their place in the list, and parts are numbered from 0. */
type Cut = readonly number[];
/** Files that change parts together, and the weight that no longer crosses once they have. */
type Change = Readonly<{ gain: number; moves: readonly Readonly<{ file: number; to: number }>[] }>;
/** For each file, the weight that ties it to each other one. */
type Ties = readonly ReadonlyMap<number, number>[];

const NO_CHANGE: Change = Object.freeze({ gain: 0, moves: [] });

/** `files` in order, a new part begun wherever the next one would not fit. */
function inGivenOrder(files: readonly SizedFile[]): Cut {
  let part = 0;
  let load = 0;
  return files.map(({ units }) => {
    if (load + units > READ_COVERAGE_SCOPE_BUDGET_UNITS) {
      part += 1;
      load = 0;
    }
    load += units;
    return part;
  });
}

function tiesOf(files: readonly SizedFile[], imports: readonly FileImport[]): Ties {
  const at = new Map(files.map(({ path }, index) => [path, index]));
  const ties = files.map(() => new Map<number, number>());
  const tie = (one: number, other: number, weight: number): void => { ties[one].set(other, (ties[one].get(other) ?? 0) + weight); };
  for (const crossed of imports) {
    const [importer, imported] = [at.get(crossed.from), at.get(crossed.to)];
    if (importer === undefined || imported === undefined) continue;
    const weight = joinsSources(crossed) ? SOURCE_IMPORT_WEIGHT : 1;
    tie(importer, imported, weight);
    tie(imported, importer, weight);
  }
  return ties;
}

/** The units each part of the cut holds. */
function loadsOf(files: readonly SizedFile[], cut: Cut): readonly number[] {
  const loads = Array.from({ length: Math.max(-1, ...cut) + 1 }, () => 0);
  for (const [file, { units }] of files.entries()) loads[cut[file]] += units;
  return loads;
}

/** The move or trade that lowers the crossing weight most and leaves both parts within the budget. */
function bestChange(files: readonly SizedFile[], ties: Ties, cut: Cut): Change {
  const loads = loadsOf(files, cut);
  const pulls = ties.map((tied) => {
    const pull = loads.map(() => 0);
    for (const [other, weight] of tied) pull[cut[other]] += weight;
    return pull;
  });
  const gainOf = (file: number, to: number): number => pulls[file][to] - pulls[file][cut[file]];
  const fits = (part: number, added: number): boolean => loads[part] + added <= READ_COVERAGE_SCOPE_BUDGET_UNITS;
  let best = NO_CHANGE;
  for (const [file, { units }] of files.entries()) {
    for (const to of loads.keys()) {
      const gain = gainOf(file, to);
      if (gain > best.gain && fits(to, units)) best = { gain, moves: [{ file, to }] };
    }
    for (let other = file + 1; other < files.length; other += 1) {
      const [here, there] = [cut[file], cut[other]];
      // Trading places leaves the two as far apart as they were, so their own tie is no gain.
      const gain = gainOf(file, there) + gainOf(other, here) - 2 * (ties[file].get(other) ?? 0);
      const grown = files[other].units - units;
      if (gain > best.gain && fits(here, grown) && fits(there, -grown)) best = { gain, moves: [{ file, to: there }, { file: other, to: here }] };
    }
  }
  return best;
}

const changed = (cut: Cut, { moves }: Change): Cut => moves.reduce((parts, { file, to }) => parts.with(file, to), cut);

/** The files of each part that holds any, in the files' order, as are the parts by the first file of each. */
function partsOf(files: readonly SizedFile[], cut: Cut): readonly NonEmpty<string>[] {
  const parts = new Map<number, NonEmpty<string>>();
  for (const [index, { path }] of files.entries()) {
    const held = parts.get(cut[index]);
    parts.set(cut[index], held === undefined ? [path] : [...held, path]);
  }
  return [...parts.values()];
}

/** The parts to read `files` in; without `imports`, those of the order they are given in. */
export function reviewParts(files: readonly SizedFile[], imports: readonly FileImport[], stepLimit = CUT_STEP_LIMIT): ReviewParts {
  const ties = tiesOf(files, imports);
  let cut = inGivenOrder(files);
  for (let step = 0; ; step += 1) {
    const change = bestChange(files, ties, cut);
    if (change.gain === 0) return { parts: partsOf(files, cut), ended: "settled" };
    if (step === stepLimit) return { parts: partsOf(files, cut), ended: "step-limit" };
    cut = changed(cut, change);
  }
}
