import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { parseArtifactDigest, type DomainResult } from "../core/orchestration-contract";
import type { TaskGraphProjectBoundary } from "../config";
import type { SpecIndexAvailability, WaveSpecCheckObservation } from "../core/wave-review-authority";
import { projectSpecBytes } from "./spec-index-observation";
import type { WaveSpecCheckDocumentAuthority } from "../types";
import { readRunBytesNoFollow } from "../utils/no-follow-fs";

export type { WaveSpecCheckObservation } from "../core/wave-review-authority";

type ObservedDocument =
  | Readonly<{
      kind: "absent";
      authority: Readonly<{ path: null; contentDigest: null }>;
    }>
  | Readonly<{
      kind: "observed";
      authority: Extract<WaveSpecCheckDocumentAuthority, Readonly<{ path: string }>>;
      bytes: Buffer;
    }>;

/**
 * Gate-time read policy: a recorded document that cannot be read is a refusal,
 * not a degradation. Gate evidence must name exact bytes, so there is no
 * `unreadable` outcome on this path — the observation throws instead.
 */
function documentPathWithinProject(path: string, projectBoundary: TaskGraphProjectBoundary): string {
  const root = resolve(projectBoundary.root);
  const absolute = resolve(root, path);
  const fromRoot = relative(root, absolute);
  if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith("../") ||
      fromRoot.startsWith("..\\") || isAbsolute(fromRoot)) {
    throw new Error(`Wave spec-check document ${path} is outside TaskGraph Project Boundary ${root}`);
  }
  return absolute;
}

function observeDocument(path: string | null, projectBoundary: TaskGraphProjectBoundary): ObservedDocument {
  if (path === null) {
    return Object.freeze({
      kind: "absent",
      authority: Object.freeze({ path: null, contentDigest: null }),
    });
  }
  let bytes: Buffer;
  try {
    bytes = readRunBytesNoFollow(documentPathWithinProject(path, projectBoundary));
  } catch (error) {
    throw new Error(
      `cannot read Wave spec-check document ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const digest = parseArtifactDigest(createHash("sha256").update(bytes).digest("hex"));
  if (!digest.ok) throw new Error(digest.error.message);
  return Object.freeze({
    kind: "observed",
    authority: Object.freeze({ path, contentDigest: digest.value }),
    bytes,
  });
}

/**
 * The Wave's plan as it stands now, or why it cannot be read: what a carry is
 * planned against, before the run's own batch observes its documents. Only the
 * plan, so an unreadable spec stays the batch's refusal.
 */
export function observeWavePlan(
  planFile: string | null,
  projectBoundary: TaskGraphProjectBoundary,
): DomainResult<WaveSpecCheckDocumentAuthority, string> {
  try {
    return { ok: true, value: observeDocument(planFile, projectBoundary).authority };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Project the observed spec bytes, never a second read of the same path. */
function indexOf(spec: ObservedDocument): SpecIndexAvailability {
  return spec.kind === "absent"
    ? Object.freeze({ kind: "unavailable", reason: Object.freeze({ kind: "no-spec-file" }) })
    : projectSpecBytes(spec.authority.path, spec.bytes);
}

export type WaveSpecCheckDocumentObservationRequest = Readonly<{
  specFile: string | null;
  planFile: string | null;
  projectBoundary: TaskGraphProjectBoundary;
}>;

/** Imperative-shell byte observation. Call before entering any TaskGraph lock.
 * One request binds both document names to one required Project Boundary. */
export function observeWaveSpecCheckDocuments(
  request: WaveSpecCheckDocumentObservationRequest,
): WaveSpecCheckObservation {
  const spec = observeDocument(request.specFile, request.projectBoundary);
  const plan = observeDocument(request.planFile, request.projectBoundary);
  return Object.freeze({
    authority: Object.freeze({ spec: spec.authority, plan: plan.authority }),
    specIndex: indexOf(spec),
  });
}
