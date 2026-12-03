/**
 * Validate that subagent-spawn prompts have no unfilled Loom template variables.
 *
 * Claude Code wrapper — delegates to core/. It judges the spawn request as the
 * parent wrote it. A spawn marker (a review request or an implementation
 * brief) is expanded only to prove it expands (a marker that cannot is
 * refused, as by every sibling veto); the text it expands to is
 * engine-composed, so it is not re-judged for template variables. The veto
 * composition in `validate-task-execution` therefore hands this gate the
 * request, not the expanded prompt (`spawn-vetoes.ts`).
 */

import { match } from "ts-pattern";
import { failClosedGuard } from "./pre-tool-use-input";
import {
  ENGINE_RENDERED_BRIEF,
  parentAssembled,
  validateTemplateSubstitution,
  type SpawnPrompt,
} from "../../core/validate-template-substitution";
import { SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { pathExistsFailClosed, taskGraphPath } from "../../config";
import { blockResult, type HookHandler } from "../../types";
import { expandSpawnMarkers, SPAWN_MARKER_EXPANDERS, type SpawnMarkerExpanders } from "./spawn-markers";

const GATE = "validate-template-substitution";

export function createValidateTemplateSubstitutionHandler(expanders: SpawnMarkerExpanders = SPAWN_MARKER_EXPANDERS): HookHandler {
  // Malformed hook input on a spawn-gate route: fail CLOSED. An uncaught
  // parse crash exits 1 (NON-blocking for PreToolUse), letting a Task with
  // unsubstituted template variables spawn.
  return failClosedGuard(GATE, async (input) => {
    if (!SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return { kind: "allow" };

    const judge = (prompt: SpawnPrompt) => validateTemplateSubstitution(prompt, pathExistsFailClosed(taskGraphPath()));
    return match(await expandSpawnMarkers(input, expanders))
      .with({ kind: "refused" }, ({ message }) => blockResult(`${GATE}: ${message}`))
      .with({ kind: "expanded" }, () => judge(ENGINE_RENDERED_BRIEF))
      .with({ kind: "no-marker" }, () =>
        judge(parentAssembled((input.tool_input?.prompt as string) ?? (input.tool_input?.task as string) ?? "")))
      .exhaustive();
  });
}

export default createValidateTemplateSubstitutionHandler();
