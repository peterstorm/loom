/**
 * Claude Code expansion of implementation brief markers (G4 pilot F5).
 *
 * An orchestrator dispatches an owed implementation by spawning the Task's
 * agent with the one-line prompt `LOOM_IMPLEMENTATION_BRIEF: T5`, exactly as on
 * Pi, so the roughly 51 KB engine-rendered brief never passes through the
 * parent model's tool call or its context. Claude Code has no extension seam,
 * but a PreToolUse hook can replace the call's input (`updatedInput`; probed on
 * 2.1.286: the subagent receives the replacement, the parent transcript keeps
 * the marker).
 *
 * This module is the brief stage of the one spawn-marker composition
 * (`spawn-markers.ts`) every spawn hook expands through, so the vetoes, the
 * reservation and the rewrite judge the brief rather than the marker. A marker
 * whose brief cannot render, or whose spawn names another agent than the
 * Task's, is refused, so it never reaches the child as a bare marker.
 */

import { match } from "ts-pattern";
import { triageBriefMarker, type RenderTaskBrief } from "../../core/implementation-brief";
import { taskGraphPath } from "../../config";
import { renderTaskImplementationBrief } from "../../orchestration/implementation-brief";
import type { PreToolUseInput } from "../../types";
import { LOOM_PACKAGE_ROOT } from "../../utils/loom-package-root";
import { stripNamespace } from "../../utils/strip-namespace";
import { expandedPrompt, NO_SPAWN_MARKER, refusedSpawn, type SpawnMarkerStage } from "./spawn-marker-stage";

/** Expand `input`'s brief marker and its operator notes, if its prompt is one. Pure over `render`. */
export function expandBriefMarker(input: PreToolUseInput, render: RenderTaskBrief): SpawnMarkerStage {
  const prompt = input.tool_input.prompt;
  if (typeof prompt !== "string") return NO_SPAWN_MARKER;
  const requested = input.tool_input.subagent_type;
  return match(triageBriefMarker(prompt, render))
    .with({ kind: "none" }, () => NO_SPAWN_MARKER)
    .with({ kind: "malformed" }, ({ reason }) => refusedSpawn(`BLOCKED: the implementation brief marker is malformed: ${reason}`))
    .with({ kind: "unrenderable" }, ({ taskId, error }) =>
      refusedSpawn(`BLOCKED: the implementation brief marker for ${taskId} cannot expand: ${error}`))
    .with({ kind: "expanded" }, ({ brief, request }) => {
      const agent = typeof requested === "string" ? stripNamespace(requested) : "";
      return agent === brief.agent
        ? expandedPrompt(brief.prompt)
        : refusedSpawn(`BLOCKED: the brief marker spawns ${JSON.stringify(requested ?? null)} but ${request.taskId} is assigned to ${brief.agent}`);
    })
    .exhaustive();
}

/** The production renderer: the active TaskGraph and this Loom package's rules. */
export const renderActiveTaskBrief: RenderTaskBrief = (request) =>
  renderTaskImplementationBrief(taskGraphPath(), LOOM_PACKAGE_ROOT, request);
