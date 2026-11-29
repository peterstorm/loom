/**
 * Observe the bytes an Acceptance Freeze names. Shared by the Wave Gate's
 * completion suite (stamp and drift) and the operator Contract Revision, so
 * both judge the same digest of the same no-follow read.
 */

import { join } from "node:path";
import { sha256Bytes } from "../core/digest";
import { parseArtifactDigest } from "../core/orchestration-contract";
import {
  acceptanceSupportModules,
  frozenPathsToObserve,
  type AcceptanceContract,
  type FrozenPathObservation,
  type FrozenPathObservations,
} from "../core/acceptance-contract";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { readRunBytesNoFollow } from "../utils/no-follow-fs";

/** One path's current repository bytes as a digest, or why they could not be
 *  read without following a link (absent, a link, a directory, denied). */
function observePath(root: CanonicalRepositoryRoot, path: string): FrozenPathObservation {
  try {
    const bytes = readRunBytesNoFollow(join(root, path));
    const digest = parseArtifactDigest(sha256Bytes(bytes));
    return digest.ok
      ? Object.freeze({ kind: "digest", sha256: digest.value, text: Buffer.from(bytes).toString("utf8") })
      : Object.freeze({ kind: "unreadable", reason: "the bytes did not hash to a sha256 digest" });
  } catch (error) {
    return Object.freeze({ kind: "unreadable", reason: error instanceof Error ? error.message : String(error) });
  }
}

/** Each path's current repository bytes as a digest, or why they could not be read. */
export function observeFrozenDigests(
  root: CanonicalRepositoryRoot,
  paths: readonly string[],
): FrozenPathObservations {
  return new Map(paths.map((path): readonly [string, FrozenPathObservation] => [path, observePath(root, path)]));
}

/**
 * Every frozen path of `contracts`, then each acceptance file's readable
 * Acceptance Support Modules (ADR-0109) in discovery order, for the stamp and
 * the Contract Revision to check runtime seams against. The walk is the core's
 * `acceptanceSupportModules` over a no-follow reader, so the core finds the
 * same modules in what this returns. A candidate it could not read is left
 * out, as the walk did not take it.
 */
export function observeAcceptanceContracts(
  root: CanonicalRepositoryRoot,
  contracts: readonly Pick<AcceptanceContract, "types" | "acceptance">[],
): FrozenPathObservations {
  const frozen = observeFrozenDigests(root, frozenPathsToObserve(contracts));
  const read = new Map(frozen);
  const textOf = (path: string): string | null => {
    const observation = read.get(path) ?? observePath(root, path);
    read.set(path, observation);
    return observation.kind === "digest" ? observation.text : null;
  };
  const supportModules = new Set(contracts.flatMap(({ acceptance }) =>
    acceptance.flatMap(({ path }) => acceptanceSupportModules(path, textOf))));
  const beside = [...supportModules].flatMap((path): readonly (readonly [string, FrozenPathObservation])[] => {
    const observation = read.get(path);
    return frozen.has(path) || observation === undefined ? [] : [[path, observation]];
  });
  return new Map([...frozen, ...beside]);
}
