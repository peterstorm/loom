/**
 * Pi expansion of review request markers (loom#258): the review request
 * `MarkerExpander` of the spawn marker-expansion stage
 * (`pi/spawn-marker-expansion.ts`).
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
 * Every entry of the batch's selected mode (the mode Pi dispatches and the
 * admission parses) is expanded. A marker in a top-level task Pi does not
 * dispatch is refused rather than left in the payload, so no marker survives
 * the expansion anywhere in the input.
 *
 * Pure over its port: the expansion reads the selected mode and returns the
 * rewrites as data, each addressed by the entry address the selection minted.
 *
 * All-or-nothing: a batch with one refused marker, or two items naming one
 * request, is refused whole and yields no rewrite. Each refusal carries the
 * engine's own words for its kind (`describeReviewRequestRefusal`).
 */
import { parseReviewRequestMarker } from "../engine/src/core/review-request-marker";
import type { PiSpawnMode } from "../engine/src/core/pi-spawn-input";
import { isRecord } from "../engine/src/core/plain-record";
import type { RequestId } from "../engine/src/core/orchestration-contract";
import { describeReviewRequestRefusal, type ReviewRequestExpansion } from "../engine/src/handlers/helpers/programs";
import type { MarkerExpansion, MarkerRewrite } from "./spawn-marker-expansion";

/** Port: expand one spawn item's task, spawned as `agent` (null when the item
 *  names none), from the run that issued it. */
export type ExpandReviewRequest = (task: string, agent: string | null) => Promise<ReviewRequestExpansion>;

const refused = (reason: string): MarkerExpansion => Object.freeze({ ok: false, reason });

export async function expandReviewRequestMarkers(mode: PiSpawnMode, expand: ExpandReviewRequest): Promise<MarkerExpansion> {
  const { task: topLevelTask } = mode.input;
  if (mode.kind !== "single" && typeof topLevelTask === "string" && parseReviewRequestMarker(topLevelTask).kind !== "none") {
    return refused(
      `BLOCKED: the spawn's top-level task claims the review request marker, but this ${mode.kind} batch dispatches only its items; ` +
        "put the marker in the item that spawns the request",
    );
  }
  const expanded: Readonly<{ requestId: RequestId; rewrite: MarkerRewrite }>[] = [];
  for (const { address, value: entry } of mode.entries) {
    if (!isRecord(entry) || typeof entry.task !== "string") continue;
    const agent = typeof entry.agent === "string" ? entry.agent : null;
    const expansion = await expand(entry.task, agent);
    if (expansion.kind === "none") continue;
    if (expansion.kind === "refused") {
      return refused(`BLOCKED: spawn item ${address.index + 1} (${agent ?? "no agent"}): ${describeReviewRequestRefusal(expansion.refusal)}`);
    }
    const { requestId } = expansion.authority;
    const earlier = expanded.find((named) => named.requestId === requestId);
    if (earlier !== undefined) {
      return refused(
        `BLOCKED: spawn items ${earlier.rewrite.address.index + 1} and ${address.index + 1} both name review request ${requestId}; ` +
          "a request is spawned once, so spawn it in one item",
      );
    }
    expanded.push({ requestId, rewrite: Object.freeze({ address, task: expansion.task }) });
  }
  return Object.freeze({ ok: true, rewrites: Object.freeze(expanded.map(({ rewrite }) => rewrite)) });
}
