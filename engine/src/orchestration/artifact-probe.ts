/**
 * The real phase-artifact reads: the filesystem adapter of the `ArtifactProbe`
 * port (`core/validate-phase-order`). It lives here, not in a hook handler, so
 * every shell that reads a phase artifact (the phase-order gate, the plan
 * design acceptance) shares one adapter without importing another handler.
 *
 * A graph records its artifacts relative to its project, so the only probe
 * exported is bound to one graph: the gate and the acceptance cannot read the
 * same recorded path in two places, and neither reads it in the process's
 * directory (loom#484).
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256Bytes } from "../core/digest";
import type { ArtifactProbe } from "../core/validate-phase-order";
import { findFile } from "../utils/find-file";
import type { GitSpawn } from "../utils/git-execution-policy";
import { locateInProject, observeGraphProject, type GraphProjectObservation } from "./graph-project";

/** The reads of one graph's artifacts, and the project they are read in. */
export type GraphArtifactProbe = ArtifactProbe & Readonly<{
  /** The project a relative artifact is under, or why it cannot be known. */
  project: () => GraphProjectObservation;
}>;

/**
 * The artifact reads of the graph at `statePath`. An absolute path is read as
 * named. A relative one is under the graph's project, and when that project
 * cannot be known every read of it throws, `exists` and `findFile` included:
 * an artifact nobody could look for is never reported missing or found.
 *
 * The project is observed once, at the first relative path, and that answer
 * stands for the probe's life: one decision judges every artifact in one place.
 *
 * Artifact absence only ever ADDS a block reason at the phase gate, so a false
 * "missing" cannot open it: plain `existsSync` is the correct probe for this
 * direction, unlike the protected-state read (`phaseOrderDepsAt`).
 */
export function artifactProbeOf(statePath: string, git?: GitSpawn): GraphArtifactProbe {
  let observed: GraphProjectObservation | undefined;
  const project = () => observed ??= observeGraphProject(statePath, git);
  const located = (path: string): string => {
    if (isAbsolute(path)) return path;
    const known = project();
    if (!known.ok) throw new Error(known.error);
    return locateInProject(known.value, path);
  };
  return {
    project,
    exists: (path) => existsSync(located(path)),
    readText: (path) => readFileSync(located(path), "utf-8"),
    findFile: (directory, filename) => findFile(located(directory), filename),
    sha256: (path) => sha256Bytes(readFileSync(located(path))),
  };
}
