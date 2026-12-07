/**
 * The anchor of an advisory decision (ADR-0090, ADR-0131): the narrowest
 * reviewed region that identifies a decided Finding, computed over a Task's
 * reviewed bytes when the decision is recorded and checked against them each
 * time a review is issued, so a deferred or dismissed Finding is not reissued
 * while that region holds. This module is the only mint of `AnchorDigest`.
 * Pure.
 */

import type { AdvisoryDisposition, AnchorDigest, DispositionAnchor } from "./advisory-disposition-shape";
import { sha256Bytes, sha256Hex } from "./digest";
import type { ReviewedArtifact } from "./reviewed-workspace";
import type { Finding } from "../types";

/** How many lines either side of a Finding's line its `lines` anchor covers. */
const ANCHOR_CONTEXT_LINES = 2;

/** The most lines a `lines` anchor covers: the Finding's line and its context either side. */
export const MAX_ANCHOR_LINES = 2 * ANCHOR_CONTEXT_LINES + 1;

/** A lower-case sha256 hex digest read back from a State File, or null. */
export const parseAnchorDigest = (raw: unknown): AnchorDigest | null =>
  typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? raw as AnchorDigest : null;

const freeze = Object.freeze;

const digestOf = (artifact: ReviewedArtifact): string =>
  artifact.contentBase64 === null ? "absent" : sha256Bytes(Buffer.from(artifact.contentBase64, "base64"));

const taskMaterial = (artifacts: readonly ReviewedArtifact[]): AnchorDigest =>
  sha256Hex(JSON.stringify(["task", artifacts.map((artifact) => [artifact.path, digestOf(artifact)])])) as AnchorDigest;

const fileMaterial = (artifact: ReviewedArtifact): AnchorDigest =>
  sha256Hex(JSON.stringify(["file", artifact.path, digestOf(artifact)])) as AnchorDigest;

const linesMaterial = (file: string, lines: readonly string[]): AnchorDigest =>
  sha256Hex(JSON.stringify(["lines", file, lines])) as AnchorDigest;

const textLines = (artifact: ReviewedArtifact): readonly string[] | null =>
  artifact.contentBase64 === null ? null : Buffer.from(artifact.contentBase64, "base64").toString("utf8").split("\n");

/**
 * The version 1 anchor (ADR-0090): one sha256 over the advisory's own file
 * when it is one of the Task's reviewed artifacts (absent counts as its own
 * state), otherwise over the Task's whole reviewed artifact set. A version 1
 * record holds while this equals its anchor; a current `file` or `task`
 * anchor is this same digest.
 */
export function anchorDigest(file: string | null, artifacts: readonly ReviewedArtifact[]): AnchorDigest {
  const own = file === null ? undefined : artifacts.find(({ path }) => path === file);
  return own === undefined ? taskMaterial(artifacts) : fileMaterial(own);
}

/** How many windows of `lineCount` lines of `file` hash to `digest`. */
function windowOccurrences(file: string, lines: readonly string[], lineCount: number, digest: AnchorDigest): number {
  let count = 0;
  for (let start = 0; start + lineCount <= lines.length; start += 1) {
    if (linesMaterial(file, lines.slice(start, start + lineCount)) === digest) count += 1;
  }
  return count;
}

/**
 * The anchor of a decision on `finding` over `artifacts` (ADR-0131): its line
 * and two lines either side when its file is reviewed, holds that line and
 * holds that window nowhere else; the whole file when it is reviewed but
 * names no line within it, or the window recurs elsewhere in it (blank or
 * punctuation-only lines that recur would keep holding after the region
 * itself changed); else the Task's reviewed set.
 */
export function dispositionAnchor(
  finding: Pick<Finding, "file" | "line">,
  artifacts: readonly ReviewedArtifact[],
): DispositionAnchor {
  const own = finding.file === null ? undefined : artifacts.find(({ path }) => path === finding.file);
  if (own === undefined) return freeze({ kind: "task" as const, digest: taskMaterial(artifacts) });
  const lines = textLines(own);
  const line = finding.line;
  const fileAnchor = freeze({ kind: "file" as const, file: own.path, digest: fileMaterial(own) });
  if (lines === null || line === null || line > lines.length) return fileAnchor;
  const window = lines.slice(Math.max(0, line - 1 - ANCHOR_CONTEXT_LINES), Math.min(lines.length, line + ANCHOR_CONTEXT_LINES));
  const digest = linesMaterial(own.path, window);
  return windowOccurrences(own.path, lines, window.length, digest) === 1
    ? freeze({ kind: "lines" as const, file: own.path, lineCount: window.length, digest })
    : fileAnchor;
}

/** Whether `anchor` still holds over `artifacts`: a `lines` anchor holds while its window appears anywhere in its file. */
export function anchorHolds(anchor: DispositionAnchor, artifacts: readonly ReviewedArtifact[]): boolean {
  if (anchor.kind === "task") return taskMaterial(artifacts) === anchor.digest;
  const own = artifacts.find(({ path }) => path === anchor.file);
  if (own === undefined) return false;
  if (anchor.kind === "file") return fileMaterial(own) === anchor.digest;
  const lines = textLines(own);
  return lines !== null && windowOccurrences(anchor.file, lines, anchor.lineCount, anchor.digest) > 0;
}

/**
 * Whether a decision's anchor still holds over `artifacts`, whatever its
 * version: a version 1 record holds while its digest equals the file (or
 * Task) digest of the advisory's `file` now (ADR-0090), a current one while
 * `anchorHolds`. A record with no anchor (`fixed`, or a spec-check HIGH
 * decision) never holds.
 */
export function decisionAnchorHolds(record: AdvisoryDisposition, file: string | null, artifacts: readonly ReviewedArtifact[]): boolean {
  if (record.anchor === null) return false;
  return record.schemaVersion === 1 ? record.anchor === anchorDigest(file, artifacts) : anchorHolds(record.anchor, artifacts);
}
