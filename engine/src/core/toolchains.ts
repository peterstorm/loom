/**
 * Which runner owns a file (ADR-0207). A repository may hold more than one
 * toolchain: each of the manifest's `toolchains` owns one directory, and the
 * `affectedRunner` owns every file outside them. The directories never
 * overlap (the manifest parser refuses it), so every file has exactly one
 * runner, and no other module decides it.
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

/** One runner with the files it owns, in the order they were asked about. */
export type ToolchainRun = Readonly<{ runner: AffectedRunner; files: NonEmpty<string> }>;

const ownerOf = (runners: DeclaredRunners | undefined, path: string) =>
  runners?.toolchainRunners?.find(({ directory }) => holdsPath(directory, path));

/** The directory of the toolchain that owns `path`, or null when the `affectedRunner` does. */
export const owningDirectory = (runners: DeclaredRunners | undefined, path: string): SupportRootPrefix | null =>
  ownerOf(runners, path)?.directory ?? null;

/** The runner that owns `path`; undefined only when the manifest declares no `affectedRunner`. */
export const runnerOf = (runners: DeclaredRunners | undefined, path: string): AffectedRunner | undefined =>
  ownerOf(runners, path)?.runner ?? runners?.affectedRunner;

/** `runnerOf` for runners that can run tests: every path then has one. */
export const owningRunner = (runners: RunnableRunners, path: string): AffectedRunner => ownerOf(runners, path)?.runner ?? runners.affectedRunner;

/** `files` as one run per runner that owns any of them, in the order each runner is first needed. */
export function toolchainRuns(runners: RunnableRunners, files: NonEmpty<string>): NonEmpty<ToolchainRun> {
  const ownerRunner = (path: string): AffectedRunner => owningRunner(runners, path);
  const [first, ...rest] = files;
  const runOf = (path: string): ToolchainRun => {
    const runner = ownerRunner(path);
    return Object.freeze({ runner, files: nonEmptyOf(path, ...files.filter((file) => file !== path && ownerRunner(file) === runner)) });
  };
  const lead = runOf(first);
  const others = rest.filter((path, index) =>
    ownerRunner(path) !== lead.runner && rest.findIndex((other) => ownerRunner(other) === ownerRunner(path)) === index);
  return nonEmptyOf(lead, ...others.map(runOf));
}
