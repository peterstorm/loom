/**
 * Every spawn marker one Claude Code Agent call carries, expanded once: the
 * one composition every PreToolUse spawn hook judges through.
 *
 * A spawn's prompt may be an engine-issued marker that stands for text the
 * engine composes from protected state: a run-issued review request
 * (`LOOM_REVIEW_REQUEST: <id>`, `review-request-marker.ts`) or an owed
 * implementation (`LOOM_IMPLEMENTATION_BRIEF: T5`,
 * `implementation-brief-marker.ts`). The stages run in that order, the second
 * on the first's result; the triages are disjoint, so a prompt meets at most
 * one, and the first refusal blocks.
 *
 * Hooks on one matcher run in parallel on the ORIGINAL input. So:
 * - `validate-task-execution` expands through `expandSpawnMarkers`, runs every
 *   spawn veto, the duplicate-spawn check and the reservation on the expanded
 *   bytes, and is the one hook that rewrites the call (`updatedInput`);
 * - every sibling spawn veto is wrapped in `withSpawnMarkersExpanded`, so it
 *   judges the expanded text and refuses a marker it cannot expand. A test
 *   drives every `SPAWN_VETOES` entry with each marker, so a new veto that
 *   forgets the wrap fails the suite. `validate-template-substitution` expands
 *   only to refuse a marker that cannot expand; engine-composed text has no
 *   parent-filled template variables to judge.
 */

import { match } from "ts-pattern";
import type { RenderTaskBrief } from "../../core/implementation-brief";
import { SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { blockResult, type HookHandler, type PreToolUseInput } from "../../types";
import { expandBriefMarker, renderActiveTaskBrief } from "./implementation-brief-marker";
import { parsePreToolUseInput } from "./pre-tool-use-input";
import { expandClaudeReviewRequest, type ExpandReviewRequest } from "./review-request-marker";
import { expandReviewRequest } from "../helpers/programs";

/** What a spawn's prompt asks for: nothing, its expanded text, or a refusal. */
export type SpawnMarkerExpansion =
  | Readonly<{ kind: "no-marker" }>
  | Readonly<{
      kind: "expanded";
      /** The call's input with `prompt` replaced by the expanded text. */
      toolInput: Readonly<Record<string, unknown>>;
      /** The hook payload the gates judge: the original with `toolInput`. */
      stdin: string;
    }>
  | Readonly<{ kind: "refused"; message: string }>;

/** The two expansions, as ports: the review request's and the brief's renderer. */
export type SpawnMarkerExpanders = Readonly<{ reviewRequest: ExpandReviewRequest; brief: RenderTaskBrief }>;

/** Production: the run-backed review request expansion and the active TaskGraph's brief. */
export const SPAWN_MARKER_EXPANDERS: SpawnMarkerExpanders = Object.freeze({
  reviewRequest: expandReviewRequest,
  brief: renderActiveTaskBrief,
});

const NO_MARKER: SpawnMarkerExpansion = Object.freeze({ kind: "no-marker" });

const withPrompt = (input: PreToolUseInput, prompt: string): PreToolUseInput =>
  ({ ...input, tool_input: Object.freeze({ ...input.tool_input, prompt }) });

/** Expand every marker `input`'s prompt carries: the review request, then the brief. */
export async function expandSpawnMarkers(
  input: PreToolUseInput,
  expanders: SpawnMarkerExpanders = SPAWN_MARKER_EXPANDERS,
): Promise<SpawnMarkerExpansion> {
  const review = await expandClaudeReviewRequest(input, expanders.reviewRequest);
  if (review.kind === "refused") return review;
  const reviewed = review.kind === "expanded" ? withPrompt(input, review.prompt) : input;
  const brief = expandBriefMarker(reviewed, expanders.brief);
  if (brief.kind === "refused") return brief;
  if (review.kind === "no-marker" && brief.kind === "no-marker") return NO_MARKER;
  const expanded = brief.kind === "expanded" ? withPrompt(reviewed, brief.prompt) : reviewed;
  return Object.freeze({ kind: "expanded", toolInput: expanded.tool_input, stdin: JSON.stringify(expanded) });
}

/**
 * `handler` judging the expanded text instead of any marker. A payload that is
 * not a spawn, or not parseable, reaches `handler` unchanged, which keeps its
 * own fail-closed parse; a marker that cannot expand blocks, naming `gate`.
 */
export function withSpawnMarkersExpanded(
  gate: string,
  handler: HookHandler,
  expanders: SpawnMarkerExpanders = SPAWN_MARKER_EXPANDERS,
): HookHandler {
  return async (stdin, args) => {
    const input = parsePreToolUseInput(stdin);
    if (input instanceof Error || !SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return handler(stdin, args);
    return match(await expandSpawnMarkers(input, expanders))
      .with({ kind: "no-marker" }, () => handler(stdin, args))
      .with({ kind: "refused" }, ({ message }) => blockResult(`${gate}: ${message}`))
      .with({ kind: "expanded" }, (expanded) => handler(expanded.stdin, args))
      .exhaustive();
  };
}
