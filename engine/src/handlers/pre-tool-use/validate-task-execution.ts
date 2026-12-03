/**
 * Validate wave order, dependencies, and review gates before task execution.
 *
 * Claude Code wrapper — delegates to core/. It is the one spawn gate that
 * writes state (the execution reservation), so it first runs every read-only
 * spawn veto and reserves only when all of them admit the spawn.
 *
 * It is also the one hook that expands an implementation brief marker
 * (`implementation-brief-marker.ts`): the vetoes and the reservation judge the
 * rendered brief, and the admitted call is rewritten to carry it, so the child
 * receives exactly the bytes every gate judged.
 *
 * Before any veto or reservation it refuses a duplicate spawn (loom#258): a
 * prompt naming an issued request that already has a live, captured or
 * rejected attempt, or whose issuing run or attempt cannot be read
 * (`claudeDuplicateSpawnRefusal`).
 */

import { preToolUseRewriteResult, type HookHandler, type HookResult } from "../../types";
import { failClosedGuard } from "./pre-tool-use-input";
import { validateTaskExecution } from "../task-execution";
import { claudeAgentTypeRefusal } from "../../core/model-profiles";
import { CLAUDE_SPAWN_TOOLS, SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { firstSpawnVeto, SPAWN_VETOES, type SpawnVetoEntry } from "./spawn-vetoes";
import type { RenderTaskBrief } from "../../core/implementation-brief";
import { expandBriefMarker, renderActiveTaskBrief } from "./implementation-brief-marker";
import { claudeDuplicateSpawnRefusal, claudeRunContext } from "../../orchestration/claude-run-authority";

const promptOf = (toolInput: Readonly<Record<string, unknown>>): string =>
  (toolInput.prompt as string) ?? (toolInput.task as string) ?? "";

/** An admitted marker spawn proceeds with the brief as its prompt; every other result stands. */
function rewrittenToBrief(result: HookResult, toolInput: Readonly<Record<string, unknown>>): HookResult {
  return result.kind === "allow" || result.kind === "passthrough"
    ? preToolUseRewriteResult(toolInput, result.systemMessage)
    : result;
}

export function createValidateTaskExecutionHandler(
  vetoes: readonly SpawnVetoEntry[] = SPAWN_VETOES,
  render: RenderTaskBrief = renderActiveTaskBrief,
): HookHandler {
  // Malformed hook input on a spawn-gate route: fail CLOSED. An uncaught
  // parse crash exits 1 (NON-blocking for PreToolUse), waving the Task
  // spawn past wave-order/dependency/review-gate enforcement.
  return failClosedGuard("validate-task-execution", async (input, stdin) => {
    if (!SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return { kind: "allow" };
    // Before anything reserves: Claude Code rejects a Loom Agent named other
    // than `loom:<agent>` only after admission, which would strand the reservation.
    const unresolvable = CLAUDE_SPAWN_TOOLS.has(input.tool_name) ? claudeAgentTypeRefusal(input.tool_input.subagent_type) : null;
    if (unresolvable !== null) return { kind: "block", message: `validate-task-execution: BLOCKED: ${unresolvable}` };

    const expansion = expandBriefMarker(input, render);
    if (expansion.kind === "refused") return { kind: "block", message: `validate-task-execution: ${expansion.message}` };
    const expanded = expansion.kind === "expanded" ? expansion : null;
    const toolInput = expanded?.toolInput ?? input.tool_input;

    // A refusal and an unanswerable question block alike: either way the spawn
    // may be a second child of an attempt that already has one.
    const duplicate = claudeDuplicateSpawnRefusal(claudeRunContext(input.session_id), promptOf(toolInput));
    const refusal = duplicate.ok ? duplicate.value : duplicate.message;
    if (refusal !== null) return { kind: "block", message: `validate-task-execution: BLOCKED: ${refusal}` };

    const veto = await firstSpawnVeto({ "spawn-request": stdin, "expanded-brief": expanded?.stdin ?? stdin }, vetoes);
    if (veto !== null) return veto;

    const result = await validateTaskExecution({
      agentType: (toolInput.subagent_type as string) ?? (toolInput.agent as string) ?? "",
      prompt: promptOf(toolInput),
      description: (toolInput.description as string) ?? "",
    });
    return expanded === null ? result : rewrittenToBrief(result, expanded.toolInput);
  });
}

export default createValidateTaskExecutionHandler();
