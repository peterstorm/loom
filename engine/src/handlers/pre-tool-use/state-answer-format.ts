/**
 * State the answer format of a Claude Code spawn's role, and enforce nothing
 * (ADR-0214).
 *
 * `withStatedFormat` is the rewrite itself: the spawned agent's own name
 * decides, never a mention of a role elsewhere in the call. `expandSpawnMarkers`
 * (`spawn-markers.ts`) applies it under a TaskGraph, inside the gate.
 *
 * The default export is the whole route for a spawn no TaskGraph governs,
 * which `validate-task-execution.sh` takes when the payload names a told role
 * and mentions no marker, and the `validate-task-execution` route takes when
 * its script could not rule a graph out (ADR-0220). No gate judges such a
 * spawn, so this route runs no veto and refuses nothing: the call proceeds as
 * sent or with text added.
 */

import { withAnswerFormat } from "../../core/answer-formats";
import { claudeAgentTypeRefusal } from "../../core/model-profiles";
import { SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { passthroughResult, preToolUseRewriteResult, type HookHandler, type PreToolUseInput } from "../../types";
import { parsePreToolUseInput } from "./pre-tool-use-input";

/** The call with its prompt replaced and every other field kept. */
export const withPrompt = (input: PreToolUseInput, prompt: string): PreToolUseInput =>
  Object.freeze({ ...input, tool_input: Object.freeze({ ...input.tool_input, prompt }) });

/**
 * The call with its role's answer format after the prompt the parent wrote;
 * the same call when there is none to add. A name Claude Code does not resolve
 * to Loom's agent (bare, or under another namespace) is another agent's.
 */
export function withStatedFormat(input: PreToolUseInput): PreToolUseInput {
  const { prompt, subagent_type: agent } = input.tool_input;
  if (typeof prompt !== "string" || claudeAgentTypeRefusal(agent) !== null) return input;
  const told = withAnswerFormat(agent, prompt);
  return told === prompt ? input : withPrompt(input, told);
}

const stateAnswerFormat: HookHandler = async (stdin) => {
  const input = parsePreToolUseInput(stdin);
  if (input instanceof Error) {
    return passthroughResult(`state-answer-format: the spawn could not be read, so no answer format was added: ${input.message}`);
  }
  if (!SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return { kind: "allow" };
  const told = withStatedFormat(input);
  return told === input ? { kind: "allow" } : preToolUseRewriteResult(told.tool_input);
};

export default stateAnswerFormat;
