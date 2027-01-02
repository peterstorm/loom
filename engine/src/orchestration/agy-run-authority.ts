/**
 * Which orchestration run an Antigravity CLI (`agy`) hook speaks for (ADR-0233).
 *
 * Thin harness specialization over `hook-run-authority.ts` for `"agy"`. The
 * façade publishes session run bindings keyed by
 * `ANTIGRAVITY_ROOT_CONVERSATION_ID`, and every `agy` hook carries
 * `rootConversationId` in its camelCase stdin payload.
 */

import { subagentDir } from "../config";
import type { RequestId } from "../core/orchestration-contract";
import type { TaskIdentity } from "../core/spawn-task-text";
import {
  hookDuplicateSpawnRefusal,
  hookRequestRunSources,
  hookRunContext,
  recordHookSpawnCorrelator,
  resolveHookMarkedRequest,
  resolveHookSpawnRun,
  resolveHookStopRun,
  type HookRequestRunSources,
  type HookRunAuthority,
  type HookRunContext,
  type HookRunHarnessSpec,
  type HookStopAuthority,
} from "./hook-run-authority";
import type { BindingResult, RunLocation } from "./session-run-bindings";

const AGY_SPEC: HookRunHarnessSpec = Object.freeze({
  harness: "agy",
  captureHarness: "agy",
  label: "Antigravity CLI",
  sessionField: "rootConversationId",
  stopEventName: "Stop",
  nativeIdField: "conversationId",
  childNoun: "child",
});

export type AgyRunAuthority = HookRunAuthority;
export type AgyStopAuthority = HookStopAuthority;
export type AgyRunContext = HookRunContext;
export type AgyRequestRunSources = HookRequestRunSources;

export function agyRunContext(
  rootConversationId: unknown,
  env: NodeJS.ProcessEnv = process.env,
  bindingDirectory: string = subagentDir(),
): AgyRunContext {
  return hookRunContext(rootConversationId, env, bindingDirectory);
}

export function agyRequestRunSources(context: AgyRunContext): AgyRequestRunSources {
  return hookRequestRunSources(AGY_SPEC, context);
}

export function resolveAgyMarkedRequest(
  context: AgyRunContext,
  requestId: RequestId,
): BindingResult<Readonly<{ run: RunLocation; identity: TaskIdentity }>> {
  return resolveHookMarkedRequest(AGY_SPEC, context, requestId);
}

export function resolveAgySpawnRun(
  context: AgyRunContext,
  identity: TaskIdentity,
): BindingResult<RunLocation> {
  return resolveHookSpawnRun(AGY_SPEC, context, identity);
}

export function agyDuplicateSpawnRefusal(
  context: AgyRunContext,
  prompt: string,
): BindingResult<string | null> {
  return hookDuplicateSpawnRefusal(AGY_SPEC, context, prompt);
}

export function resolveAgyStopRun(
  context: AgyRunContext,
  nativeId: string,
  spawnPrompt: () => BindingResult<string | null>,
): BindingResult<AgyStopAuthority> {
  return resolveHookStopRun(AGY_SPEC, context, nativeId, spawnPrompt);
}

export async function recordAgySpawnCorrelator(
  run: RunLocation,
  spawn: Readonly<{ identity: TaskIdentity; role: string; nativeId: string }>,
): Promise<BindingResult<null>> {
  return recordHookSpawnCorrelator(AGY_SPEC, run, spawn);
}
