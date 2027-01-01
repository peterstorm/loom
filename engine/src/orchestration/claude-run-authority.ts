/**
 * Which orchestration run a Claude Code hook speaks for.
 *
 * Thin harness specialization over `hook-run-authority.ts` for `"claude-code"`,
 * preserving the public types, function signatures, and fail-closed error
 * contracts for Claude's PreToolUse duplicate-spawn pre-check, PostToolUse
 * spawn correlator, and SubagentStop capture/dispatch boundaries.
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

const CLAUDE_SPEC: HookRunHarnessSpec = Object.freeze({
  harness: "claude-code",
  captureHarness: "claude",
  label: "Claude",
  sessionField: "session_id",
  stopEventName: "SubagentStop",
  nativeIdField: "agent_id",
  childNoun: "agent",
});

export type ClaudeRunAuthority = HookRunAuthority;
export type ClaudeStopAuthority = HookStopAuthority;
export type ClaudeRunContext = HookRunContext;
export type ClaudeRequestRunSources = HookRequestRunSources;

export function claudeRunContext(
  sessionId: unknown,
  env: NodeJS.ProcessEnv = process.env,
  bindingDirectory: string = subagentDir(),
): ClaudeRunContext {
  return hookRunContext(sessionId, env, bindingDirectory);
}

export function claudeRequestRunSources(context: ClaudeRunContext): ClaudeRequestRunSources {
  return hookRequestRunSources(CLAUDE_SPEC, context);
}

export function resolveClaudeMarkedRequest(
  context: ClaudeRunContext,
  requestId: RequestId,
): BindingResult<Readonly<{ run: RunLocation; identity: TaskIdentity }>> {
  return resolveHookMarkedRequest(CLAUDE_SPEC, context, requestId);
}

export function resolveClaudeSpawnRun(
  context: ClaudeRunContext,
  identity: TaskIdentity,
): BindingResult<RunLocation> {
  return resolveHookSpawnRun(CLAUDE_SPEC, context, identity);
}

export function claudeDuplicateSpawnRefusal(
  context: ClaudeRunContext,
  prompt: string,
): BindingResult<string | null> {
  return hookDuplicateSpawnRefusal(CLAUDE_SPEC, context, prompt);
}

export function resolveClaudeStopRun(
  context: ClaudeRunContext,
  nativeId: string,
  spawnPrompt: () => BindingResult<string | null>,
): BindingResult<ClaudeStopAuthority> {
  return resolveHookStopRun(CLAUDE_SPEC, context, nativeId, spawnPrompt);
}

export async function recordClaudeSpawnCorrelator(
  run: RunLocation,
  spawn: Readonly<{ identity: TaskIdentity; role: string; nativeId: string }>,
): Promise<BindingResult<null>> {
  return recordHookSpawnCorrelator(CLAUDE_SPEC, run, spawn);
}
