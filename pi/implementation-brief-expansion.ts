/**
 * Pi expansion of implementation brief markers: the implementation brief
 * `MarkerExpander` of the spawn marker-expansion stage
 * (`pi/spawn-marker-expansion.ts`).
 *
 * An orchestrator dispatches an owed implementation by spawning the Task's
 * agent with the one-line task `LOOM_IMPLEMENTATION_BRIEF: T5`. Before any
 * spawn gate reads the batch, this expansion replaces each marker with the
 * engine-rendered brief, so the template, inlined rules, Requirement text and
 * retry/attestation appendix never pass through the model's tool call. The
 * gates (template substitution, Task binding, skill, attempt authority, write
 * grant) then judge exactly the bytes the child receives.
 *
 * Pure: the expansion reads the batch's selected mode and returns the
 * rewrites as data, each addressed by the entry address the selection
 * minted; the shell writes them into Pi's live argument object.
 *
 * All-or-nothing: a batch whose marker cannot be rendered, or whose spawned
 * agent is not the Task's agent, is refused whole and yields no rewrite.
 */

import { triageBriefMarker, type RenderTaskBrief } from "../engine/src/core/implementation-brief";
import type { PiSpawnMode } from "../engine/src/core/pi-spawn-input";
import { isRecord } from "../engine/src/core/plain-record";
import type { MarkerExpansion, MarkerRewrite } from "./spawn-marker-expansion";

const refused = (reason: string): MarkerExpansion => Object.freeze({ ok: false, reason });

export function expandImplementationBriefMarkers(mode: PiSpawnMode, render: RenderTaskBrief): MarkerExpansion {
  const rewrites: MarkerRewrite[] = [];
  for (const { address, value: entry } of mode.entries) {
    if (!isRecord(entry) || typeof entry.task !== "string") continue;
    const item = address.index + 1;
    const triage = triageBriefMarker(entry.task, render);
    if (triage.kind === "none") continue;
    if (triage.kind === "malformed") {
      return refused(`BLOCKED: spawn item ${item} has a malformed implementation brief marker: ${triage.reason}`);
    }
    if (triage.kind === "unrenderable") {
      return refused(`BLOCKED: spawn item ${item} cannot expand its implementation brief: ${triage.error}`);
    }
    const { brief, request: { taskId } } = triage;
    if (entry.agent !== brief.agent) {
      return refused(`BLOCKED: spawn item ${item} names agent ${String(entry.agent)} but ${taskId} is assigned to ${brief.agent}`);
    }
    rewrites.push(Object.freeze({ address, task: brief.prompt }));
  }
  return Object.freeze({ ok: true, rewrites: Object.freeze(rewrites) });
}
