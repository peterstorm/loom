/**
 * How the files of a change too large for one review are cut into parts, each
 * within the read-coverage budget (loom#295, ADR-0217). A defect in how one
 * file uses another shows only to a reviewer who has both.
 *
 * The cut starts from path order, filled part by part, and then takes the one
 * move or trade of files that most lowers the weight of the imports crossing
 * between parts, until none does or `CUT_STEP_LIMIT` is reached. So it never
 * crosses more weight than path order does, nor makes more parts, wherever it
 * stops. Among equal changes the first in path order is taken: the same
 * change is always cut the same way.
 *
 * Pure: the shell measures the files, and `change-imports.ts` reads the imports.
 */
import type { FileImport } from "./change-imports";
import type { NonEmpty } from "./orchestration-contract/identity";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS } from "./standalone-read-coverage";
import { DEFAULT_TEST_FILE_SUFFIXES, JAVA_TEST_SOURCE_ROOT, testFileClassOf, type FrozenTestFiles } from "./test-file-classification";

/** A file and what it adds to the reading of a review, in UTF-16 units: at most the budget, or no part could hold it. */
export type SizedFile = Readonly<{ path: string; units: number }>;

/** The most moves and trades one cut makes. Each compares every pair of files, so a very large change needs an end. */
export const CUT_STEP_LIMIT = 200;

/** What an import between two sources weighs against one that a test is an end of: a test names what it tests anyway. */
const SOURCE_IMPORT_WEIGHT = 10;

const TESTS: FrozenTestFiles = Object.freeze({ source: "engine-default", suffixes: DEFAULT_TEST_FILE_SUFFIXES, supportRoots: [JAVA_TEST_SOURCE_ROOT] as const });
const isSource = (path: string): boolean => testFileClassOf(path, TESTS) === "implementation";

/** Files are their place in the list, and parts theirs: the part each file is in, and the units each part holds. */
type Cut = Readonly<{ partOf: readonly number[]; load: readonly number[] }>;
/** Files that change parts together, and the weight that no longer crosses once they have. */
type Change = Readonly<{ gain: number; moves: readonly Readonly<{ file: number; to: number }>[] }>;
/** For each file, the weight that ties it to each other one. */
type Ties = readonly ReadonlyMap<number, number>[];

const NO_CHANGE: Change = Object.freeze({ gain: 0, moves: [] });

/** `files` in order, a new part begun wherever the next one would not fit. */
function inPathOrder(files: readonly SizedFile[]): Cut {
  const partOf: number[] = [];
  const load: number[] = [];
  for (const { units } of files) {
    const last = load.at(-1);
    if (last !== undefined && last + units <= READ_COVERAGE_SCOPE_BUDGET_UNITS) load[load.length - 1] = last + units;
    else load.push(units);
    partOf.push(load.length - 1);
  }
  return { partOf, load };
}

function tiesOf(files: readonly SizedFile[], imports: readonly FileImport[]): Ties {
  const at = new Map(files.map(({ path }, index) => [path, index]));
  const ties = files.map(() => new Map<number, number>());
  const tie = (one: number, other: number, weight: number): void => { ties[one].set(other, (ties[one].get(other) ?? 0) + weight); };
  for (const { from, to } of imports) {
    const [importer, imported] = [at.get(from), at.get(to)];
    if (importer === undefined || imported === undefined) continue;
    const weight = isSource(from) && isSource(to) ? SOURCE_IMPORT_WEIGHT : 1;
    tie(importer, imported, weight);
    tie(imported, importer, weight);
  }
  return ties;
}

/** The move or trade that lowers the crossing weight most and leaves both parts within the budget. */
function bestChange(files: readonly SizedFile[], ties: Ties, { partOf, load }: Cut): Change {
  const pulls = ties.map((tied) => {
    const pull = load.map(() => 0);
    for (const [other, weight] of tied) pull[partOf[other]] += weight;
    return pull;
  });
  const gainOf = (file: number, to: number): number => pulls[file][to] - pulls[file][partOf[file]];
  const fits = (part: number, added: number): boolean => load[part] + added <= READ_COVERAGE_SCOPE_BUDGET_UNITS;
  let best = NO_CHANGE;
  for (const [file, { units }] of files.entries()) {
    for (const to of load.keys()) {
      const gain = gainOf(file, to);
      if (gain > best.gain && fits(to, units)) best = { gain, moves: [{ file, to }] };
    }
    for (let other = file + 1; other < files.length; other += 1) {
      const [here, there] = [partOf[file], partOf[other]];
      // Trading places leaves the two as far apart as they were, so their own tie is no gain.
      const gain = gainOf(file, there) + gainOf(other, here) - 2 * (ties[file].get(other) ?? 0);
      const grown = files[other].units - units;
      if (gain > best.gain && fits(here, grown) && fits(there, -grown)) best = { gain, moves: [{ file, to: there }, { file: other, to: here }] };
    }
  }
  return best;
}

function changed(files: readonly SizedFile[], cut: Cut, { moves }: Change): Cut {
  const partOf = [...cut.partOf];
  const load = [...cut.load];
  for (const { file, to } of moves) {
    load[partOf[file]] -= files[file].units;
    load[to] += files[file].units;
    partOf[file] = to;
  }
  return { partOf, load };
}

/** The files of each part that holds any, in the files' order, as are the parts by the first file of each. */
function partsOf(files: readonly SizedFile[], { partOf }: Cut): readonly NonEmpty<string>[] {
  const parts = new Map<number, NonEmpty<string>>();
  for (const [index, { path }] of files.entries()) {
    const held = parts.get(partOf[index]);
    parts.set(partOf[index], held === undefined ? [path] : [...held, path]);
  }
  return [...parts.values()];
}

/** The parts to read `files` in; without `imports`, path order's own. */
export function reviewParts(files: readonly SizedFile[], imports: readonly FileImport[], stepLimit = CUT_STEP_LIMIT): readonly NonEmpty<string>[] {
  const ties = tiesOf(files, imports);
  let cut = inPathOrder(files);
  for (let step = 0; step < stepLimit; step += 1) {
    const change = bestChange(files, ties, cut);
    if (change.gain === 0) break;
    cut = changed(files, cut, change);
  }
  return partsOf(files, cut);
}
