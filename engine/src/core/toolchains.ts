/**
 * Which toolchain owns a file (ADR-0207). A repository may hold more than one
 * toolchain: each of the manifest's `toolchains` owns one directory, and the
 * `affectedRunner` owns every file outside them. The directories never
 * overlap (the manifest parser refuses it), so every file has exactly one
 * owner (`ToolchainOwner`). Which runner a file goes to is decided only here;
 * the Test-File Classification applies the same `holdsPath` rule to its own
 * list of directories to pick the suffixes (`isTestFile`). Callers compare
 * owners, never runners: a copied runner is still its owner's.
 *
 * Ownership is asked of source files too: a changed script is run by the
 * toolchain whose directory holds it. Whether a file is a test is the
 * Test-File Classification's question (`testFileClassOf`).
 *
 * Pure.
 */

import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { holdsPath, type SupportRootPrefix } from "./test-file-classification";
import type { AcceptanceRunner, AffectedRunner, FileRunner, FrozenRunnerKeys } from "./verification-manifest";

/** The runners a frozen manifest declares: a toolchain's never without an `affectedRunner`. */
export type DeclaredRunners = FrozenRunnerKeys;

/** The declared runners of a manifest that can run tests at all. */
export type RunnableRunners = Readonly<{
  affectedRunner: AffectedRunner;
  toolchainRunners?: FrozenRunnerKeys["toolchainRunners"];
}>;

/**
 * What runs one or more specific test files directly: `acceptanceRunner` when
 * it shares `affected`'s `cwd` (running exact files without scanning related
 * modules), else `affected` itself.
 */
export function fileRunnerOf(affected: AffectedRunner, acceptance: AcceptanceRunner | undefined): FileRunner {
  const { cwd: _cwd, ...runner } = acceptance?.cwd === affected.cwd ? acceptance : affected;
  return runner;
}

/** The runners of a manifest that can run tests, or null when it declares no `affectedRunner`. */
export const runnableRunners = ({ affectedRunner, toolchainRunners }: DeclaredRunners): RunnableRunners | null =>
  affectedRunner === undefined ? null : Object.freeze({ affectedRunner, ...(toolchainRunners === undefined ? {} : { toolchainRunners }) });

/** What owns a file: the directory of its toolchain, or null for the `affectedRunner`. */
export type ToolchainOwner = SupportRootPrefix | null;

/** The runner of one owner, as every operator message names it. */
export const describeOwner = (owner: ToolchainOwner): string =>
  owner === null ? "the affectedRunner" : `the runner of the toolchain \`${owner}\``;

/** One owner's runner with the files it owns, in the order they were asked about. */
export type ToolchainRun = Readonly<{ owner: ToolchainOwner; runner: AffectedRunner; files: NonEmpty<string> }>;

const toolchainOf = (runners: DeclaredRunners | undefined, path: string) =>
  runners?.toolchainRunners?.find(({ directory }) => holdsPath(directory, path));

/** The one owner of `path`. */
export const ownerOf = (runners: DeclaredRunners | undefined, path: string): ToolchainOwner =>
  toolchainOf(runners, path)?.directory ?? null;

/** The files among `files` that `owner` owns, in their given order. */
export const ownedBy = <Path extends string>(runners: DeclaredRunners | undefined, owner: ToolchainOwner, files: readonly Path[]): readonly Path[] =>
  files.filter((path) => ownerOf(runners, path) === owner);

/** The runner that owns `path`; undefined only when the manifest declares no `affectedRunner`. */
export const runnerOf = (runners: DeclaredRunners | undefined, path: string): AffectedRunner | undefined =>
  toolchainOf(runners, path)?.runner ?? runners?.affectedRunner;

/** `runnerOf` for runners that can run tests: every path then has one. */
export const owningRunner = (runners: RunnableRunners, path: string): AffectedRunner => toolchainOf(runners, path)?.runner ?? runners.affectedRunner;

/**
 * Who may be asked about the mutants of one file: always its own runner, over
 * the tests that runner owns. A `primary` file, the `affectedRunner`'s in a step
 * that runs tests alone, first meets those (`alone`, ADR-0208). An `owner-only`
 * file has nobody else to ask: a toolchain's always, and every file when the
 * step runs no test alone.
 */
export type MutationAskers<Alone> =
  | Readonly<{ kind: "primary"; runner: AffectedRunner; tests: readonly string[]; alone: Alone }>
  | Readonly<{ kind: "owner-only"; runner: AffectedRunner; tests: readonly string[] }>;

/** Who may be asked about the mutants of `path`, given the change's `tests` and what the step runs alone, if anything. */
export function mutationAskers<Alone>(runners: RunnableRunners, tests: readonly string[], alone: Alone | null, path: string): MutationAskers<Alone> {
  const owner = ownerOf(runners, path);
  const asked = { runner: owningRunner(runners, path), tests: ownedBy(runners, owner, tests) };
  return owner === null && alone !== null
    ? Object.freeze({ kind: "primary", ...asked, alone })
    : Object.freeze({ kind: "owner-only", ...asked });
}

/** Tests one step might run alone: those the change holds, and those the affected run `found` by itself. */
export type StepTests<Found> = Readonly<{ changed: readonly string[]; found: readonly Found[] }>;

/**
 * The tests that may be run alone. What runs one works from where the
 * `affectedRunner` does, so it may run only a test that runner owns.
 */
export const testsRunAlone = <Found extends Readonly<{ path: string }>>(runners: RunnableRunners, { changed, found }: StepTests<Found>): StepTests<Found> => Object.freeze({
  changed: ownedBy(runners, null, changed),
  found: found.filter(({ path }) => ownerOf(runners, path) === null),
});

/** `files` as one run per owner of any of them, in the order each owner first appears. */
export function toolchainRuns(runners: RunnableRunners, files: NonEmpty<string>): NonEmpty<ToolchainRun> {
  const [first] = files;
  const owner = ownerOf(runners, first);
  const [, ...others] = ownedBy(runners, owner, files);
  const run: ToolchainRun = Object.freeze({ owner, runner: owningRunner(runners, first), files: nonEmptyOf(first, ...others) });
  const elsewhere = nonEmpty(files.filter((path) => ownerOf(runners, path) !== owner));
  return nonEmptyOf(run, ...(elsewhere === null ? [] : toolchainRuns(runners, elsewhere)));
}
