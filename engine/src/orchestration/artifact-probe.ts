/**
 * The real phase-artifact reads: the filesystem adapter of the `ArtifactProbe`
 * port (`core/validate-phase-order`). It lives here, not in a hook handler, so
 * every shell that reads a phase artifact (the phase-order gate, the plan
 * design acceptance) shares one adapter without importing another handler.
 *
 * Artifact absence only ever ADDS a block reason at the phase gate, so a false
 * "missing" cannot open it: plain `existsSync` is the correct probe for this
 * direction, unlike the protected-state read (`phaseOrderDepsAt`).
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { observeTaskGraphProjectBoundary } from "../config";
import { sha256Bytes } from "../core/digest";
import type { ArtifactProbe } from "../core/validate-phase-order";
import { findFile } from "../utils/find-file";

export const realArtifactProbe: ArtifactProbe = {
  exists: existsSync,
  readText: (path: string): string => readFileSync(path, "utf-8"),
  findFile,
  sha256: (path: string): string => sha256Bytes(readFileSync(path)),
};

/**
 * The same reads for the artifacts one graph records: a relative path is under
 * the project that owns `statePath`, not under the process's directory. The
 * project is observed only for a relative path, so an absolute one never asks Git.
 */
export function artifactProbeOf(statePath: string): ArtifactProbe {
  const located = (path: string): string =>
    isAbsolute(path) ? path : resolve(observeTaskGraphProjectBoundary(statePath).root, path);
  return {
    exists: (path) => realArtifactProbe.exists(located(path)),
    readText: (path) => realArtifactProbe.readText(located(path)),
    findFile: (directory, filename) => realArtifactProbe.findFile(located(directory), filename),
    sha256: (path) => realArtifactProbe.sha256(located(path)),
  };
}
