/**
 * Every spawn marker one Claude Code Agent call carries, expanded once: the
 * one composition every PreToolUse spawn hook judges through.
 *
 * A spawn's prompt may be an engine-issued marker that stands for text the
 * engine composes from protected state: a run-issued review request
 * (`LOOM_REVIEW_REQUEST: <id>`, `review-request-marker.ts`) or an owed
 * implementation (`LOOM_IMPLEMENTATION_BRIEF: T5`,
 * `implementation-brief-marker.ts`). The stages run in that order, the second
 * on the first's result, and the first refusal blocks. A role whose prompt the
 * parent writes itself, and whose answer the engine parses, then gets its
 * answer format appended (`withStatedFormat`, ADR-0214).
 *
 * Hooks on one matcher run in parallel on the ORIGINAL input, so each hook
 * expands once, here:
 * - `validate-task-execution` expands through `expandSpawnMarkers`, runs the
 *   duplicate-spawn check, every spawn veto and the reservation on the
 *   expanded call, and is the one hook that rewrites it (`updatedInput`);
 * - every sibling veto's hook route is `spawnVetoRoute(entry)`, built here
 *   from the veto's `SPAWN_VETOES` entry: it expands, refuses a marker that
 *   cannot expand (naming the veto), and hands the veto's handler the payload
 *   its entry declares it judges. A veto handler therefore never meets an
 *   unexpanded marker it must expand itself, and `validate-task-execution`
 *   hands the same handlers the payloads it already expanded, so nothing
 *   expands twice in one hook.
 */

import { IMPLEMENTATION_BRIEF_MARKER, parseImplementationBriefRequest, type RenderTaskBrief } from "../../core/implementation-brief";
import { parseReviewRequestMarker, REVIEW_REQUEST_MARKER } from "../../core/review-request-marker";
import { SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { blockResult, type HookHandler, type PreToolUseInput } from "../../types";
import { expandReviewRequest } from "../helpers/programs";
import { expandBriefMarker, renderActiveTaskBrief } from "./implementation-brief-marker";
import { parsePreToolUseInput } from "./pre-tool-use-input";
import { expandClaudeReviewRequest, type ExpandReviewRequest } from "./review-request-marker";
import type { SpawnVetoEntry, SpawnVetoPayloads } from "./spawn-veto-entry";
import { withPrompt, withStatedFormat } from "./state-answer-format";

/**
 * What becomes of a spawn's call: `unchanged` (no marker, and no answer format
 * to add), `rewritten`, or `refused` (a marker that cannot expand).
 */
export type SpawnMarkerExpansion =
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{
      kind: "rewritten";
      /** The call with a new prompt: a marker's engine-composed text, or the
       *  parent's own words with the role's answer format after them. The one
       *  value every gate judges (as its hook payload) and the child receives. */
      input: PreToolUseInput;
    }>
  | Readonly<{ kind: "refused"; message: string }>;

/** The two expansions, as ports: the review request's and the brief's renderer. */
export type SpawnMarkerExpanders = Readonly<{ reviewRequest: ExpandReviewRequest; brief: RenderTaskBrief }>;

/** Production, and the one place it is bound: the run-backed review request
 *  expansion and the active TaskGraph's brief. */
export const SPAWN_MARKER_EXPANDERS: SpawnMarkerExpanders = Object.freeze({
  reviewRequest: expandReviewRequest,
  brief: renderActiveTaskBrief,
});

const UNCHANGED: SpawnMarkerExpansion = Object.freeze({ kind: "unchanged" });

/** Expand every marker `input`'s prompt carries, the review request, then the brief, and state the role's answer format. */
export async function expandSpawnMarkers(
  input: PreToolUseInput,
  expanders: SpawnMarkerExpanders = SPAWN_MARKER_EXPANDERS,
): Promise<SpawnMarkerExpansion> {
  const review = await expandClaudeReviewRequest(input, expanders.reviewRequest);
  if (review.kind === "refused") return review;
  const reviewed = review.kind === "expanded" ? withPrompt(input, review.prompt) : input;
  const brief = expandBriefMarker(reviewed, expanders.brief);
  if (brief.kind === "refused") return brief;
  const told = withStatedFormat(brief.kind === "expanded" ? withPrompt(reviewed, brief.prompt) : reviewed);
  return told === input ? UNCHANGED : Object.freeze({ kind: "rewritten", input: told });
}

/**
 * Whether `prompt` is a spawn marker, read by each marker's own parser without
 * expanding anything. A veto that judges the spawn request uses it to tell
 * engine-composed text from the parent's; its route has already proved the
 * marker expands.
 */
export const isSpawnMarker = (prompt: string): boolean =>
  parseReviewRequestMarker(prompt).kind === "marker" || parseImplementationBriefRequest(prompt).kind === "request";

/** Whether a hook payload mentions a spawn marker anywhere, so that its parsers must look at it. */
export const mentionsSpawnMarker = (stdin: string): boolean =>
  [IMPLEMENTATION_BRIEF_MARKER, REVIEW_REQUEST_MARKER].some((marker) => stdin.includes(marker));

/** The hook payloads of a spawn whose request is `stdin`: as requested, and as
 *  `rewritten` (the request again when nothing changed it: no marker, and no
 *  answer format to add). */
export const spawnVetoPayloads = (stdin: string, rewritten: PreToolUseInput | null): SpawnVetoPayloads =>
  Object.freeze({ "spawn-request": stdin, "expanded-prompt": rewritten === null ? stdin : JSON.stringify(rewritten) });

/**
 * The hook route of one spawn veto: its spawn markers expanded once, a marker
 * that cannot expand blocked with the veto's name, and the veto's handler
 * handed the payload its entry judges. A payload that is not a spawn, or not
 * parseable, reaches the handler unchanged, which keeps its own fail-closed
 * parse.
 */
export function spawnVetoRoute(veto: SpawnVetoEntry, expanders: SpawnMarkerExpanders = SPAWN_MARKER_EXPANDERS): HookHandler {
  return async (stdin, args) => {
    const input = parsePreToolUseInput(stdin);
    if (input instanceof Error || !SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return veto.handler(stdin, args);
    const expansion = await expandSpawnMarkers(input, expanders);
    if (expansion.kind === "refused") return blockResult(`${veto.name}: ${expansion.message}`);
    return veto.handler(spawnVetoPayloads(stdin, expansion.kind === "rewritten" ? expansion.input : null)[veto.judges], args);
  };
}
