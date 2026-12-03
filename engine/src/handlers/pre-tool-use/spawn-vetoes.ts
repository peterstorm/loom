/**
 * The read-only Claude Code spawn vetoes, evaluated before an execution
 * reservation is written.
 *
 * Claude Code runs a matcher's PreToolUse hooks independently, so the
 * reservation `validate-task-execution` commits could land even when a sibling
 * gate blocked the same spawn. The reservation then sat `pending` with no agent
 * until the reclamation grace expired (the G1 live pilot lost ten minutes to
 * it). The reservation-taking hook therefore runs every sibling veto itself,
 * in-process and in this order, and reserves only when all of them admit the
 * spawn. The sibling hooks stay wired: each still refuses on its own, so a
 * crash in this composition cannot let a spawn skip them.
 *
 * Each entry holds the veto's own handler and declares which payload it
 * judges. Most judge the expanded prompt: the bytes the child receives, with
 * any spawn marker (a review request or an implementation brief) expanded.
 * `validate-template-substitution` judges the spawn request as the parent
 * wrote it, because engine-composed text has no parent-filled template
 * variables. No handler here expands a marker: `validate-task-execution`
 * expands once and hands each the payload it judges, and each wired sibling
 * hook is the same entry behind `spawnVetoRoute` (`spawn-markers.ts`), which
 * expands once and refuses a marker that cannot expand.
 */

import type { HookResult } from "../../types";
import type { SpawnVetoEntry, SpawnVetoPayloads } from "./spawn-veto-entry";
import { PHASE_ORDER_VETO } from "./validate-phase-order";
import { TEMPLATE_SUBSTITUTION_VETO } from "./validate-template-substitution";
import { AGENT_MODEL_VETO } from "./validate-agent-model";
import { AGENT_SKILL_VETO } from "./validate-agent-skill";

/** The vetoes in evaluation order, each named as its own hook route. */
export const SPAWN_VETOES: readonly SpawnVetoEntry[] = Object.freeze([
  PHASE_ORDER_VETO,
  TEMPLATE_SUBSTITUTION_VETO,
  AGENT_MODEL_VETO,
  AGENT_SKILL_VETO,
]);

/** A veto's refusal. */
export type SpawnVeto = Extract<HookResult, { kind: "block" | "error" }>;

/** The first veto's refusal, or null when every veto admits the spawn. An
 *  admitting veto's operator message is not repeated here: its own wired hook
 *  already surfaces it. */
export async function firstSpawnVeto(
  payloads: SpawnVetoPayloads,
  vetoes: readonly SpawnVetoEntry[] = SPAWN_VETOES,
): Promise<SpawnVeto | null> {
  for (const { judges, handler } of vetoes) {
    const result = await handler(payloads[judges], []);
    if (result.kind === "block" || result.kind === "error") return result;
  }
  return null;
}
