/**
 * Validate that subagent-spawn prompts have no unfilled Loom template variables.
 *
 * Claude Code wrapper — delegates to core/. It judges the spawn request as the
 * parent wrote it (`judges: "spawn-request"`, `spawn-vetoes.ts`). A spawn
 * marker (a review request or an implementation brief) reaches it only once
 * its route has proved the marker expands (`spawnVetoRoute`); the text it
 * expands to is engine-composed, so it is not re-judged for template
 * variables.
 */

import { failClosedGuard } from "./pre-tool-use-input";
import {
  ENGINE_RENDERED_BRIEF,
  parentAssembled,
  validateTemplateSubstitution,
} from "../../core/validate-template-substitution";
import { SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { pathExistsFailClosed, taskGraphPath } from "../../config";
import { isSpawnMarker, spawnVetoRoute } from "./spawn-markers";
import type { SpawnVetoEntry } from "./spawn-veto-entry";

const GATE = "validate-template-substitution";

// Malformed hook input on a spawn-gate route: fail CLOSED. An uncaught parse
// crash exits 1 (NON-blocking for PreToolUse), letting a Task with
// unsubstituted template variables spawn.
const handler = failClosedGuard(GATE, (input) => {
  if (!SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return { kind: "allow" };
  const prompt = (input.tool_input?.prompt as string) ?? (input.tool_input?.task as string) ?? "";
  return validateTemplateSubstitution(
    typeof prompt === "string" && isSpawnMarker(prompt) ? ENGINE_RENDERED_BRIEF : parentAssembled(prompt),
    pathExistsFailClosed(taskGraphPath()),
  );
});

/** The template veto, as `SPAWN_VETOES` composes it. */
export const TEMPLATE_SUBSTITUTION_VETO: SpawnVetoEntry = Object.freeze({ name: GATE, judges: "spawn-request", handler });

export default spawnVetoRoute(TEMPLATE_SUBSTITUTION_VETO);
