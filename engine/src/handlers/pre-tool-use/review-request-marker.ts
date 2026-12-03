/**
 * Claude Code expansion of the Review Request Marker (loom#258).
 *
 * Under an announced Claude Code parent the façade prints a run-issued review
 * request as `LOOM_REVIEW_REQUEST: <request-id>` instead of its text
 * (`projectReviewRequestMarkers`), so the orchestrator's Agent call is one
 * line. This is the Claude spawn boundary that turns the marker back into the
 * text the engine issued, recomposed from the run by the one harness-neutral
 * expansion (`expandReviewRequest`): it resolves the issuing run through the
 * explicit `LOOM_ORCHESTRATION_*` pair or this session's run bindings
 * (`claudeRequestRunSources`), and maps every refusal (malformed, unknown,
 * ambiguous, unresolvable, unsettled, duplicate, agent mismatch, unlicensed,
 * incoherent) to a block naming it (`describeReviewRequestRefusal`).
 *
 * It is the review-request stage of the one spawn-marker composition
 * (`spawn-markers.ts`), which runs it before the brief stage. Hooks on one
 * matcher see the ORIGINAL input, so every spawn veto expands through that
 * composition, and `validate-task-execution` rewrites the call to carry the
 * recomposed text (`updatedInput`), so the child receives exactly the bytes
 * every gate judged.
 */

import { match } from "ts-pattern";
import {
  describeReviewRequestRefusal,
  type ReviewRequestExpansion,
  type ReviewRequestExpansionInput,
} from "../helpers/programs";
import { claudeRequestRunSources, claudeRunContext } from "../../orchestration/claude-run-authority";
import type { PreToolUseInput } from "../../types";
import { expandedPrompt, NO_SPAWN_MARKER, refusedSpawn, type SpawnMarkerStage } from "./spawn-marker-stage";

/** The harness-neutral expansion, as a port. Production binds
 *  `expandReviewRequest` once, in `SPAWN_MARKER_EXPANDERS` (`spawn-markers.ts`). */
export type ExpandReviewRequest = (input: ReviewRequestExpansionInput) => Promise<ReviewRequestExpansion>;

/**
 * Expand `input`'s Review Request Marker, if its prompt is one, against the
 * run this Claude session (or the explicit run pair) names. An ordinary
 * prompt is `no-marker`, decided by the marker's one reader before any read.
 */
export async function expandClaudeReviewRequest(input: PreToolUseInput, expand: ExpandReviewRequest): Promise<SpawnMarkerStage> {
  const prompt = input.tool_input.prompt;
  if (typeof prompt !== "string") return NO_SPAWN_MARKER;
  const requested = input.tool_input.subagent_type;
  const expansion = await expand({
    task: prompt,
    agent: typeof requested === "string" ? requested : null,
    harness: "claude-code",
    ...claudeRequestRunSources(claudeRunContext(input.session_id)),
  });
  return match(expansion)
    .with({ kind: "none" }, () => NO_SPAWN_MARKER)
    .with({ kind: "refused" }, ({ refusal }) => refusedSpawn(`BLOCKED: ${describeReviewRequestRefusal(refusal)}`))
    .with({ kind: "expanded" }, ({ task }) => expandedPrompt(task))
    .exhaustive();
}
