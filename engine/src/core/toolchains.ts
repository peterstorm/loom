/**
 * Which toolchain owns a file (ADR-0207). A repository may hold more than one
 * toolchain: each of the manifest's `toolchains` owns one directory, and the
 * `affectedRunner` owns every file outside them. The directories never
 * overlap (the manifest parser refuses it), so every file has exactly one
 * owner (`ToolchainOwner`), and no other module decides it. Callers compare
 * owners, never runners: a copied runner is still its owner's.
 *
 * Ownership is asked of source files too: a changed script is run by the
 * toolchain whose directory holds it. Whether a file is a test is the
 * Test-File Classification's question (`testFileClassOf`).
 *
 * Pure.
 */

import { nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { holdsPath, type SupportRootPrefix } from "./test-file-classification";
import type { AffectedRunner, FrozenVerificationManifest } from "./verification-manifest";

/** The runners a frozen manifest declares. */
export type DeclaredRunners = Pick<FrozenVerificationManifest, "affectedRunner" | "toolchainRunners">;

/** The declared runners of a manifest that can run tests at all. */
export type RunnableRunners = Readonly<{
  affectedRunner: AffectedRunner;
  toolchainRunners?: FrozenVerificationManifest["toolchainRunners"];
}>;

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
 * the tests that runner owns. A `primary` file, the `affectedRunner`'s, first
 * meets the tests that are run alone (ADR-0208); a `toolchain` file has nobody
 * else to ask.
 */
export type MutationAskers = Readonly<{ kind: "primary" | "toolchain"; runner: AffectedRunner; tests: readonly string[] }>;

/**
 * Whether the `affectedRunner` owns `path`. What runs one test alone works from
 * where that runner does, so it may run only such a test, about only such a file.
 */
export const isPrimary = (runners: RunnableRunners, path: string): boolean => ownerOf(runners, path) === null;

/** Who may be asked about the mutants of `path`, given the change's `tests`. */
export const mutationAskers = (runners: RunnableRunners, tests: readonly string[], path: string): MutationAskers => Object.freeze({
  kind: isPrimary(runners, path) ? "primary" : "toolchain",
  runner: owningRunner(runners, path),
  tests: ownedBy(runners, ownerOf(runners, path), tests),
});

/** `files` as one run per owner of any of them, in the order each owner first appears. */
export function toolchainRuns(runners: RunnableRunners, files: NonEmpty<string>): NonEmpty<ToolchainRun> {
  const runFrom = (path: string): ToolchainRun => {
    const owner = ownerOf(runners, path);
    const [, ...others] = ownedBy(runners, owner, files);
    return Object.freeze({ owner, runner: owningRunner(runners, path), files: nonEmptyOf(path, ...others) });
  };
  const owners = files.map((path) => ownerOf(runners, path));
  const [, ...laterOwners] = files.filter((path, index) => owners.indexOf(ownerOf(runners, path)) === index);
  return nonEmptyOf(runFrom(files[0]), ...laterOwners.map(runFrom));
}
