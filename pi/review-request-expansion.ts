/**
 * Pi expansion of review request markers (loom#258).
 *
 * Under a Pi parent the façade prints a run-issued review request as
 * `LOOM_REVIEW_REQUEST: <request-id>` instead of its text, and the
 * orchestrator spawns the request's role with that one line. Before any spawn
 * gate reads the batch, this expansion replaces each marker with the text the
 * engine issued for that request, recomposed from the run by the engine's one
 * expansion (`expandReviewRequest`). The gates (skill, phase, template,
 * issued-request authentication, correlator and dispatch proof) then judge
 * exactly the bytes the child receives, and the request's text never passes
 * through the model's tool call.
 *
 * Every item of the mode Pi dispatches is expanded (`selectPiSpawnMode`, the
 * mode the admission parses). A marker in a top-level task Pi does not
 * dispatch is refused rather than left in the payload, so no marker survives
 * the expansion anywhere in the input.
 *
 * Pure over its port: the expansion reads the batch and returns the rewrites
 * as data; it never touches the payload it was given. The shell applies them
 * to Pi's live argument object (see `prepareSpawnBatch`).
 *
 * All-or-nothing: a batch with one refused marker, or two items naming one
 * request, is refused whole and yields no rewrite. Each refusal carries the
 * engine's own words for its kind (`describeReviewRequestRefusal`).
 */

import { parseReviewRequestMarker } from "../engine/src/core/review-request-marker";
import { selectPiSpawnMode } from "../engine/src/core/pi-spawn-input";
import { isRecord } from "../engine/src/core/plain-record";
import type { RequestId } from "../engine/src/core/orchestration-contract";
import { describeReviewRequestRefusal, type ReviewRequestExpansion } from "../engine/src/handlers/helpers/programs";

/** Port: expand one spawn item's task, spawned as `agent`, from the run that issued it. */
export type ExpandReviewRequest = (task: string, agent: string) => Promise<ReviewRequestExpansion>;

/** One marker's replacement: the batch slot whose `task` becomes the issued
 *  text. `slot` addresses the same entry `spawnEntryAt` does. */
export type ReviewRequestRewrite = Readonly<{ slot: number; requestId: RequestId; task: string }>;

export type ReviewRequestMarkerExpansion =
  | Readonly<{ ok: true; rewrites: readonly ReviewRequestRewrite[] }>
  | Readonly<{ ok: false; reason: string }>;

const refused = (reason: string): ReviewRequestMarkerExpansion => Object.freeze({ ok: false, reason });

export async function expandReviewRequestMarkers(raw: unknown, expand: ExpandReviewRequest): Promise<ReviewRequestMarkerExpansion> {
  // No dispatchable mode: the admission's parse refuses the batch.
  const mode = selectPiSpawnMode(raw);
  if (mode === null || !isRecord(raw)) return Object.freeze({ ok: true, rewrites: Object.freeze([]) });
  if (mode.kind !== "single" && typeof raw.task === "string" && parseReviewRequestMarker(raw.task).kind !== "none") {
    return refused(
      `BLOCKED: the spawn's top-level task claims the review request marker, but this ${mode.kind} batch dispatches only its items; ` +
        "put the marker in the item that spawns the request",
    );
  }
  const rewrites: ReviewRequestRewrite[] = [];
  for (const [slot, entry] of mode.entries.entries()) {
    if (!isRecord(entry) || typeof entry.task !== "string") continue;
    const agent = typeof entry.agent === "string" ? entry.agent : "";
    const expansion = await expand(entry.task, agent);
    if (expansion.kind === "none") continue;
    if (expansion.kind === "refused") {
      return refused(`BLOCKED: spawn item ${slot + 1} (${agent}): ${describeReviewRequestRefusal(expansion.refusal)}`);
    }
    const { requestId } = expansion.authority;
    const earlier = rewrites.find((rewrite) => rewrite.requestId === requestId);
    if (earlier !== undefined) {
      return refused(
        `BLOCKED: spawn items ${earlier.slot + 1} and ${slot + 1} both name review request ${requestId}; ` +
          "a request is spawned once, so spawn it in one item",
      );
    }
    rewrites.push(Object.freeze({ slot, requestId, task: expansion.task }));
  }
  return Object.freeze({ ok: true, rewrites: Object.freeze(rewrites) });
}
