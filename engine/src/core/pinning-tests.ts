/**
 * Pinning tests: a declared file travels with the tests that pin it (loom#300).
 *
 * A test pins a file when it references it (`referencesFile`): it reads
 * the file's exact content, or imports it. A Task that declares such a file
 * but not one of its pinning tests cannot change the file without breaking a
 * test it may not edit, so it leaves the declared artifact unchanged and the
 * proof fails `declared-artifact-not-changed` after an attempt is spent (T43:
 * scripts/verify.sh declared, scripts/__tests__/verify-shell.test.ts not).
 *
 * So population refuses a roster where, for a declared non-test file with
 * pinning tests, none of them is in the same Task's `file_list` or in an
 * earlier Wave's Task. The only other answer is a typed per-pair waiver,
 * `{path, test, reason}`, saying the test stays green through the change; a
 * waiver must name a file that exists and a test that really pins it.
 *
 * The pins come from the repository (`pinningQuestion`): the shell observes the
 * module configs, the test files the frozen suffixes name and which declared
 * files exist, and this module finds the pins in them and decides.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { isModuleConfig, referenceCorpus, referencesFile, scanFile, type UnreadImport } from "./file-reference";
import { isTestFile, type TestFileRule } from "./test-file-classification";
import { isRecord, isTrimmedText, surplusKeyOf } from "./plain-record";
import { NOTHING_NEEDED, type RepositoryQuestion } from "./repository-view";
import { parseReviewPath } from "./review-path";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";

/** One typed waiver: `test` pins `path`, and stays green through this Task's change for `reason`. */
export type PinningWaiver = Readonly<{ path: string; test: string; reason: string }>;

export type PinningWaiverParse =
  | Readonly<{ ok: true; value: readonly PinningWaiver[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

const WAIVER_KEYS = ["path", "test", "reason"] as const;

/**
 * Parse a Task's `pinning_waivers`: required (an omission is refused, never
 * read as none), each entry exactly `{path, test, reason}` with `path` one of
 * the Task's own declared files, `test` a test file, the reason a sentence,
 * and no pair twice. Every error names the Task through `label`.
 */
export function parsePinningWaivers(
  raw: unknown,
  label: string,
  fileList: readonly string[],
  testFiles: TestFileRule,
): PinningWaiverParse {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf(`${label}: missing required 'pinning_waivers' (use [] when the Task waives no pinning test)`) };
  }
  if (!Array.isArray(raw)) return { ok: false, errors: nonEmptyOf(`${label}: 'pinning_waivers' must be an array of {path, test, reason}`) };
  const errors: string[] = [];
  const waivers: PinningWaiver[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const at = `${label}: pinning_waivers[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object {path, test, reason}, got ${JSON.stringify(entry)}`);
      continue;
    }
    const surplus = surplusKeyOf(entry, WAIVER_KEYS);
    if (surplus !== undefined) {
      errors.push(`${at} carries exactly path, test and reason; found '${surplus}'`);
      continue;
    }
    const path = parseReviewPath(entry.path, `${at}.path`);
    const test = parseReviewPath(entry.test, `${at}.test`);
    const entryErrors = [
      ...(path.ok ? [] : nonEmpty(path.errors) ?? [`${at}.path is not a repository path`]),
      ...(test.ok ? [] : nonEmpty(test.errors) ?? [`${at}.test is not a repository path`]),
      ...(path.ok && !fileList.includes(path.value)
        ? [`${at}.path '${path.value}' is not in this Task's file_list; a waiver answers only a file the Task declares`]
        : []),
      ...(test.ok && !isTestFile(test.value, testFiles) ? [`${at}.test '${test.value}' is not a test file`] : []),
      ...(isTrimmedText(entry.reason) ? [] : [`${at}.reason must be a non-empty trimmed sentence saying why the test stays green`]),
    ];
    if (entryErrors.length > 0 || !path.ok || !test.ok || !isTrimmedText(entry.reason)) {
      errors.push(...entryErrors);
      continue;
    }
    if (waivers.some((waiver) => waiver.path === path.value && waiver.test === test.value)) {
      errors.push(`${label}: pinning_waivers repeats the pair '${path.value}' / '${test.value}'`);
      continue;
    }
    waivers.push(Object.freeze({ path: path.value, test: test.value, reason: entry.reason }));
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: Object.freeze(waivers) } : { ok: false, errors: defects };
}

/** What the rule reads of one decompose Task. */
export type PinningTaskView = Readonly<{
  id: string;
  wave: number;
  fileList: readonly string[];
  waivers: readonly PinningWaiver[];
}>;

/** What the repository says of a roster's pins: each declared non-test file's pinning tests, and which declared files exist. */
export type PinningObservation = Readonly<{
  /** Declared non-test path → the repository's test files that reference it, sorted. Absent or empty: no pin. */
  pinningTests: ReadonlyMap<string, readonly string[]>;
  /** The declared paths that exist in the repository. */
  presentPaths: ReadonlySet<string>;
  /**
   * The imports of the test files that a config Loom could not read may resolve: a pin among them was not found.
   * A chosen limit: every test file's are here, not only those of tests that could pin a declared file, because
   * which file such an import names is what nobody can tell.
   */
  unread: readonly UnreadImport[];
}>;

export type PinningProblem =
  | Readonly<{ kind: "unpinned"; taskId: string; path: string; tests: readonly [string, ...string[]] }>
  | Readonly<{ kind: "waiver-path-absent"; taskId: string; path: string; test: string }>
  | Readonly<{ kind: "waiver-not-pinning"; taskId: string; path: string; test: string }>
  | Readonly<{ kind: "waiver-moot"; taskId: string; path: string; test: string }>;

/**
 * Which tests pin each of `declared`, and which of `declared` exist. It needs
 * the module configs and the test files, and nothing when no file is declared.
 * Each test's imports resolve against every listed file and those configs; a
 * test with no text (binary, or gone since the listing) pins nothing.
 */
export function pinningQuestion(declared: readonly string[], testFiles: TestFileRule): RepositoryQuestion<PinningObservation> {
  const isTest = (path: string): boolean => isTestFile(path, testFiles);
  return {
    need: declared.length === 0 ? NOTHING_NEEDED : { kind: "files", reads: (path) => isModuleConfig(path) || isTest(path), presence: declared },
    answer: ({ files, texts, present }) => {
      const corpus = referenceCorpus(files, texts);
      const tests = [...texts].filter(([path]) => isTest(path)).map(([path, text]) => scanFile(corpus, path, text));
      return Object.freeze({
        pinningTests: new Map(declared.map((path) => [path, tests.filter((test) => referencesFile(test, path)).map((test) => test.path).sort()])),
        presentPaths: present,
        unread: tests.flatMap(({ unread }) => unread),
      });
    },
  };
}

/** The distinct declared files whose pins are looked for: every declared path that is not a test, in roster order. */
export function declaredNonTestPaths(roster: readonly Pick<PinningTaskView, "fileList">[], testFiles: TestFileRule): readonly string[] {
  return Object.freeze([...new Set(roster.flatMap(({ fileList }) => fileList))]
    .filter((path) => !isTestFile(path, testFiles)));
}

/**
 * Every pinning problem of a roster, in roster order, then file order, then
 * waiver order. Empty means every declared file that exists and that a test
 * pins travels with one of its pinning tests, or each of its pinning pairs is
 * waived. A declared file the repository does not hold yet is pinned by nothing.
 */
export function pinningTestProblems(roster: readonly PinningTaskView[], observation: PinningObservation): readonly PinningProblem[] {
  return Object.freeze(roster.flatMap((holder) => {
    const inScope = (test: string): boolean =>
      holder.fileList.includes(test) || roster.some((other) => other.wave < holder.wave && other.fileList.includes(test));
    const pinsOf = (path: string): readonly string[] => observation.pinningTests.get(path) ?? [];
    const scoped = (path: string): boolean => pinsOf(path).some(inScope);
    const waived = (path: string, test: string): boolean =>
      holder.waivers.some((waiver) => waiver.path === path && waiver.test === test);
    // Only an existing file can be pinned: a test naming a path the repository does not hold yet pins nothing the Task could break.
    const unpinned = holder.fileList.flatMap((path): PinningProblem[] => {
      if (!observation.presentPaths.has(path) || scoped(path)) return [];
      const [first, ...rest] = pinsOf(path).filter((test) => !waived(path, test));
      return first === undefined ? [] : [{ kind: "unpinned", taskId: holder.id, path, tests: [first, ...rest] }];
    });
    const waivers = holder.waivers.flatMap(({ path, test }): PinningProblem[] => {
      if (!observation.presentPaths.has(path)) return [{ kind: "waiver-path-absent", taskId: holder.id, path, test }];
      if (!pinsOf(path).includes(test)) return [{ kind: "waiver-not-pinning", taskId: holder.id, path, test }];
      return scoped(path) ? [{ kind: "waiver-moot", taskId: holder.id, path, test }] : [];
    });
    return [...unpinned, ...waivers];
  }));
}

/** One problem in the operator's and decompose agent's words, naming the remedy. */
export function renderPinningProblem(problem: PinningProblem): string {
  return match(problem)
    .with({ kind: "unpinned" }, ({ taskId, path, tests }) =>
      `Task ${taskId} declares '${path}', which ${tests.join(", ")} ${tests.length === 1 ? "references" : "reference"}, ` +
      `but no such test is in ${taskId}'s file_list or in an earlier Wave's Task: the Task could not change the file ` +
      `without breaking a test it may not edit. Add a pinning test to ${taskId}'s file_list (or to a Task of an earlier ` +
      `Wave), or waive each pair in ${taskId}'s pinning_waivers as ` +
      `{"path":"${path}","test":"<test>","reason":"<why the test stays green>"}`)
    .with({ kind: "waiver-path-absent" }, ({ taskId, path, test }) =>
      `Task ${taskId} waives '${test}' for '${path}', but '${path}' does not exist; a waiver answers a test that pins ` +
      "an existing file, so remove it")
    .with({ kind: "waiver-not-pinning" }, ({ taskId, path, test }) =>
      `Task ${taskId} waives '${test}' for '${path}', but that test does not reference the file (or does not exist); remove the waiver`)
    .with({ kind: "waiver-moot" }, ({ taskId, path, test }) =>
      `Task ${taskId} waives '${test}' for '${path}', but a pinning test of '${path}' is already in scope; remove the waiver`)
    .exhaustive();
}
