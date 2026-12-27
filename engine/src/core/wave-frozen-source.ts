/**
 * The Wave frozen-source codec: the versioned, self-proving encoding of one
 * reviewed-workspace snapshot that a Wave reviewer's Context Packet carries.
 */
import { frozenSourceFile, parseFrozenFiles, parseFrozenSourceFile, type FrozenSourceFile } from "./frozen-source-file";
import type { DomainResult } from "./orchestration-contract";
import { hasExactPlainKeys } from "./plain-record";
import {
  parseReviewedArtifacts,
  reviewedWorkspaceHeadSha,
  type ObservedArtifact,
  type ReviewedWorkspaceObservation,
} from "./reviewed-workspace";

export const WAVE_FROZEN_SOURCE_SECTION = "wave-frozen-source";
export const WAVE_FROZEN_SOURCE_SCHEMA_VERSION = 1;

export type WaveFrozenSource = Readonly<{
  schemaVersion: typeof WAVE_FROZEN_SOURCE_SCHEMA_VERSION;
  taskId: string;
  workspaceHeadSha: string;
  files: readonly FrozenSourceFile[];
}>;

const failed = <T>(error: string): DomainResult<T, string> => ({ ok: false, error });

export function waveFrozenSource(snapshot: ReviewedWorkspaceObservation): WaveFrozenSource {
  const files = snapshot.artifacts.map(({ path, contentBase64 }) =>
    frozenSourceFile(path, contentBase64 === null ? null : Buffer.from(contentBase64, "base64")));
  return Object.freeze({
    schemaVersion: WAVE_FROZEN_SOURCE_SCHEMA_VERSION,
    taskId: snapshot.taskId,
    workspaceHeadSha: snapshot.headSha,
    files: Object.freeze(files),
  });
}

/** Decode and re-prove every byte/digest/head join before reader projection.
 *  Every record admits its exact key set through the strict `hasExactPlainKeys`
 *  (plain prototype, no symbol keys); the diagnostics are the codec's own. */
export function parseWaveFrozenSource(raw: unknown): DomainResult<WaveFrozenSource, string> {
  if (!hasExactPlainKeys(raw, ["schemaVersion", "taskId", "workspaceHeadSha", "files"]) ||
      raw.schemaVersion !== WAVE_FROZEN_SOURCE_SCHEMA_VERSION || typeof raw.taskId !== "string" || raw.taskId.trim() === "" ||
      typeof raw.workspaceHeadSha !== "string" || !/^[0-9a-f]{64}$/.test(raw.workspaceHeadSha) || !Array.isArray(raw.files)) {
    return failed("wave frozen source has an invalid schema");
  }
  const proved = parseFrozenFiles(raw.files, "wave frozen source", (entry, index) => parseFrozenSourceFile(entry, index, "wave frozen source"));
  if (!proved.ok) return proved;
  const files = proved.value.map(({ file }) => file);
  const artifacts = proved.value.map(({ file: { path }, bytes }): ObservedArtifact => Object.freeze({ path, bytes }));
  const scope = files.map(({ path }) => path);
  const canonical = [...scope].sort();
  if (scope.some((path, index) => path !== canonical[index])) return failed("wave frozen source files must be sorted by path");
  const parsedArtifacts = parseReviewedArtifacts(scope, artifacts);
  if (!parsedArtifacts.ok || reviewedWorkspaceHeadSha(parsedArtifacts.value.artifacts) !== raw.workspaceHeadSha) {
    return failed("wave frozen source bytes disagree with workspaceHeadSha");
  }
  return { ok: true, value: Object.freeze({
    schemaVersion: WAVE_FROZEN_SOURCE_SCHEMA_VERSION,
    taskId: raw.taskId,
    workspaceHeadSha: raw.workspaceHeadSha,
    files: Object.freeze(files),
  }) };
}
