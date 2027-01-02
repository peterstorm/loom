/**
 * Antigravity CLI (`agy`) child-subagent hook handlers (ADR-0233):
 * SessionStart, PreInvocation, PreToolUse, PostToolUse, and Stop delegation.
 *
 * Fail-closed discipline:
 *  - Every child (including non-Loom subagents) is held to `blockDirectEdits`,
 *    `guardStateFile`, and `guardSubagentAuthority` during active orchestration.
 *  - Unreadable sidecars always fail closed; absent sidecars wait briefly and
 *    fail closed whenever a TaskGraph or session run binding is active.
 *  - `SessionStart` failures roll back `.active`/`.machine` flags and persist
 *    `startError`, enforced by both `PreInvocation` (`terminate`) and `PreToolUse` (`deny`).
 */

import { match } from "ts-pattern";
import { runtimeTaskGraphExists, subagentDir } from "../config";
import { isImplementationAgent } from "../core/agent-catalog-projections";
import { agyReadOnlyCommandRefusal } from "../core/agy-agent-tools";
import { agyToolCall } from "../core/harness-tool-call";
import { identifyImplementationAttempt } from "../core/implementation-binding";
import type { ImplementationAttemptAuthority } from "../core/implementation-completion";
import { unreadReceiptNotice } from "../core/unread-receipt";
import {
  attributeEvidence,
  fsSessionRegistry,
  parseCallerIdentity,
  parseReportedAgentId,
  parseSessionId,
  recordToolEvidence,
  unattributedReason,
} from "../machine";
import { unstoredReceipts } from "../machine/extract-evidence";
import { publishImplementationAttemptSidecar } from "../implementation-attempt-sidecar";
import {
  markAgyStartReady,
  readAgySpawnSidecar,
  recordAgyStartError,
  waitForAgySpawnSidecar,
  type AgySpawnSidecar,
  type AgySpawnSidecarLookup,
} from "../orchestration/agy-spawn-sidecar";
import { readSessionRunBindings } from "../orchestration/session-run-bindings";
import { StateManager } from "../state-manager";
import { describeCause } from "../utils/describe-cause";
import { isEngineCliScript } from "../utils/engine-cli-path";
import blockDirectEdits from "../handlers/pre-tool-use/block-direct-edits";
import enforcePhaseTools from "../handlers/pre-tool-use/enforce-phase-tools";
import guardRedThenGreen from "../handlers/pre-tool-use/guard-red-then-green";
import guardStateFile from "../handlers/pre-tool-use/guard-state-file";
import guardSubagentAuthority from "../handlers/pre-tool-use/guard-subagent-authority";
import readyAttemptWorktreeHandler from "../handlers/pre-tool-use/ready-attempt-worktree";
import { claudeOrderWatch } from "../handlers/post-tool-use/record-evidence";
import markSubagentActive from "../handlers/subagent-start/mark-subagent-active";
import cleanupSubagentFlag from "../handlers/subagent-stop/cleanup-subagent-flag";
import { rollbackTaskExecutionRegistration } from "../handlers/task-execution";
import { handleAgyChildStop } from "./child-stop";
import { composeAgyEditPostResult } from "./parent";
import { handleAgyPreDefineSubagent } from "./spawn-gates";
import {
  AGY_EMPTY_RESPONSE,
  agyDeny,
  agyOverwriteResult,
  agyTerminateInvocation,
  readAgySpillFile,
  readAgyStepResultFromTranscript,
  toClaudeToolPayload,
  type AgyHookPayload,
  type AgyHookResponse,
} from "./payload";

function hasActiveLoomOrchestration(rootConversationId: string): boolean {
  if (runtimeTaskGraphExists()) return true;
  const bindings = readSessionRunBindings(subagentDir(), rootConversationId, "agy");
  return !bindings.ok || bindings.value.length > 0;
}

function identifyAgyImplAuthority(
  payload: AgyHookPayload,
  sidecar: AgySpawnSidecar,
): Readonly<{ kind: "none" }> | Readonly<{ kind: "identified"; mgr: StateManager; authority: ImplementationAttemptAuthority }> | Readonly<{ kind: "error"; message: string }> {
  if (!isImplementationAgent(sidecar.agentType)) return { kind: "none" };
  let mgr: StateManager | null;
  try {
    mgr = StateManager.fromLocalSession(payload.rootConversationId, payload.cwd);
  } catch (error) {
    return { kind: "error", message: `failed to resolve TaskGraph for implementation sidecar: ${describeCause(error)}` };
  }
  if (mgr === null) return { kind: "none" };
  const identified = identifyImplementationAttempt({ kind: "prompt", text: sidecar.prompt }, mgr.load());
  if (identified.kind === "refused") return { kind: "error", message: identified.reason };
  if (identified.kind === "unavailable") return { kind: "none" };
  return { kind: "identified", mgr, authority: identified.authority };
}

function bindAgyImplementationSidecar(
  payload: AgyHookPayload,
  mgr: StateManager,
  authority: ImplementationAttemptAuthority,
): string | null {
  const sessionId = parseSessionId(payload.rootConversationId);
  const agentId = parseReportedAgentId(payload.conversationId);
  if (sessionId === null || agentId === null) return "invalid session or child conversation id for implementation sidecar";
  try {
    publishImplementationAttemptSidecar({
      sessionId,
      agentId,
      taskGraphPath: mgr.getPath(),
      authority,
    });
    return null;
  } catch (error) {
    return `failed to publish implementation sidecar: ${describeCause(error)}`;
  }
}

async function rollbackMarkedChild(
  payload: AgyHookPayload,
  agentType: string,
  authority: ImplementationAttemptAuthority | null,
): Promise<void> {
  const stopStdin = JSON.stringify({
    session_id: payload.rootConversationId,
    agent_id: payload.conversationId,
    agent_type: agentType,
  });
  try {
    const res = await cleanupSubagentFlag(stopStdin, []);
    if (res.kind === "error" || res.kind === "block") {
      process.stderr.write(`loom(agy): start rollback cleanup failed: ${res.message}\n`);
    }
  } catch (error) {
    process.stderr.write(`loom(agy): start rollback cleanup crashed: ${describeCause(error)}\n`);
  }
  if (authority !== null) {
    const rolled = await rollbackTaskExecutionRegistration([authority], payload.cwd);
    if (rolled.kind === "error" || rolled.kind === "block") {
      process.stderr.write(`loom(agy): start rollback reservation release failed: ${rolled.message}\n`);
    }
  }
}

function persistStartError(sidecar: AgySpawnSidecar, message: string): void {
  const recorded = recordAgyStartError(sidecar, message);
  if (!recorded.ok) {
    process.stderr.write(`loom(agy): failed to record startError (${message}): ${recorded.error}\n`);
  }
}

async function failChildInit(
  payload: AgyHookPayload,
  sidecar: AgySpawnSidecar,
  authority: ImplementationAttemptAuthority | null,
  message: string,
  rollbackFlag: boolean,
): Promise<string> {
  if (rollbackFlag) {
    await rollbackMarkedChild(payload, sidecar.agentType, authority);
  } else if (authority !== null) {
    const rolled = await rollbackTaskExecutionRegistration([authority], payload.cwd);
    if (rolled.kind === "error" || rolled.kind === "block") {
      process.stderr.write(`loom(agy): start failure reservation release failed: ${rolled.message}\n`);
    }
  }
  persistStartError(sidecar, message);
  return message;
}

async function initializeAgyChildSidecar(payload: AgyHookPayload, sidecar: AgySpawnSidecar): Promise<string | null> {
  if (sidecar.startState === "ready") return null;
  if (sidecar.startState === "failed") return sidecar.startError ?? "child initialization previously failed";

  const impl = identifyAgyImplAuthority(payload, sidecar);
  if (impl.kind === "error") return failChildInit(payload, sidecar, null, impl.message, false);
  const authority = impl.kind === "identified" ? impl.authority : null;

  const startStdin = JSON.stringify({
    session_id: payload.rootConversationId,
    agent_id: payload.conversationId,
    agent_type: sidecar.agentType,
    cwd: payload.cwd,
  });
  try {
    const marked = await markSubagentActive(startStdin, []);
    if (marked.kind === "block" || marked.kind === "error") {
      return failChildInit(payload, sidecar, authority, marked.message, false);
    }
    if (impl.kind === "identified") {
      const bindError = bindAgyImplementationSidecar(payload, impl.mgr, impl.authority);
      if (bindError !== null) return failChildInit(payload, sidecar, authority, bindError, true);
    }
    const ready = markAgyStartReady(sidecar);
    if (!ready.ok) return failChildInit(payload, sidecar, authority, `failed to finalize child readiness: ${ready.error}`, true);
    return null;
  } catch (error) {
    return failChildInit(payload, sidecar, authority, `SessionStart initialization crashed: ${describeCause(error)}`, true);
  }
}

export async function handleAgyChildSessionStart(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const lookup = await waitForAgySpawnSidecar(payload.rootConversationId, payload.conversationId, subagentDir(), 3_000);
  if (lookup.kind === "unreadable") {
    process.stderr.write(`loom(agy): Child SessionStart unreadable sidecar: ${lookup.reason}\n`);
    return AGY_EMPTY_RESPONSE;
  }
  if (lookup.kind !== "found" || !lookup.sidecar.isLoomAgent) return AGY_EMPTY_RESPONSE;
  await initializeAgyChildSidecar(payload, lookup.sidecar);
  return AGY_EMPTY_RESPONSE;
}

async function resolveChildSidecar(payload: AgyHookPayload, waitMs: number): Promise<AgySpawnSidecarLookup> {
  const immediate = readAgySpawnSidecar(payload.rootConversationId, payload.conversationId);
  if (immediate.kind === "absent" && hasActiveLoomOrchestration(payload.rootConversationId)) {
    return waitForAgySpawnSidecar(payload.rootConversationId, payload.conversationId, subagentDir(), waitMs);
  }
  return immediate;
}

export async function handleAgyChildPreInvocation(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const lookup = await resolveChildSidecar(payload, 2_000);
  return match(lookup)
    .returnType<Promise<AgyHookResponse>>()
    .with({ kind: "unreadable" }, async ({ reason }) => agyTerminateInvocation(reason))
    .with({ kind: "absent" }, async () =>
      hasActiveLoomOrchestration(payload.rootConversationId)
        ? agyTerminateInvocation("Loom child spawn metadata sidecar is missing during active orchestration; refusing to run unguarded.")
        : AGY_EMPTY_RESPONSE,
    )
    .with({ kind: "found" }, async ({ sidecar }) => {
      if (!sidecar.isLoomAgent) return AGY_EMPTY_RESPONSE;
      if (sidecar.startState === "failed") return agyTerminateInvocation(sidecar.startError ?? "Loom child initialization failed");
      if (sidecar.startState === "pending") {
        const initError = await initializeAgyChildSidecar(payload, sidecar);
        return initError !== null ? agyTerminateInvocation(initError) : AGY_EMPTY_RESPONSE;
      }
      return AGY_EMPTY_RESPONSE;
    })
    .exhaustive();
}

async function runClaudePreGuards(
  claudeJson: string,
  guards: readonly ((stdin: string, args: string[]) => Promise<{ kind: string; message?: string }> | { kind: string; message?: string })[],
): Promise<AgyHookResponse | null> {
  for (const guard of guards) {
    const res = await guard(claudeJson, []);
    if (res.kind === "block" || res.kind === "error") {
      return agyDeny(res.message ?? "BLOCKED by Loom PreToolUse guard");
    }
  }
  return null;
}

async function runSharedChildSafetyGuards(payload: AgyHookPayload, claudeJson: string): Promise<AgyHookResponse | null> {
  if (payload.toolName === "define_subagent") {
    const defined = handleAgyPreDefineSubagent(payload);
    return "decision" in defined ? defined : null;
  }
  if (payload.toolName === "invoke_subagent" && hasActiveLoomOrchestration(payload.rootConversationId)) {
    return agyDeny("BLOCKED: child subagents cannot spawn nested subagents during active Loom orchestration.");
  }
  if (payload.toolName === "manage_task" && payload.toolArgs.Action === "send_input") {
    return agyDeny("BLOCKED: typing into a running command via manage_task send_input cannot be judged; pass input when starting run_command.");
  }
  if (payload.toolName === "write_file" || payload.toolName === "edit_file") {
    return runClaudePreGuards(claudeJson, [blockDirectEdits]);
  }
  if (payload.toolName === "run_command") {
    if (payload.toolArgs.IsDaemon === true) {
      return agyDeny("BLOCKED: a daemon command (IsDaemon: true) cannot be judged by Loom; run the command without IsDaemon.");
    }
    return runClaudePreGuards(claudeJson, [guardStateFile, guardSubagentAuthority]);
  }
  return null;
}

async function runLoomChildPreToolUse(
  payload: AgyHookPayload,
  sidecar: AgySpawnSidecar,
  claudeJson: string,
): Promise<AgyHookResponse> {
  if (!sidecar.isLoomAgent) {
    return (await runSharedChildSafetyGuards(payload, claudeJson)) ?? AGY_EMPTY_RESPONSE;
  }
  if (sidecar.startState !== "ready") {
    return agyDeny(`BLOCKED: child is not initialized (state=${sidecar.startState}${sidecar.startError ? `: ${sidecar.startError}` : ""})`);
  }
  if (payload.toolName === "send_message") {
    return agyDeny("BLOCKED: Loom subagents on Antigravity CLI must return their full final response directly as their final assistant message instead of calling send_message.");
  }
  if (payload.toolName === "define_subagent") {
    return handleAgyPreDefineSubagent(payload);
  }
  if (payload.toolName === "invoke_subagent") {
    return agyDeny("BLOCKED: Loom subagents cannot spawn nested subagents.");
  }
  if (payload.toolName === "manage_task" && payload.toolArgs.Action === "send_input") {
    return agyDeny("BLOCKED: typing into a running command via manage_task send_input cannot be judged; pass input when starting run_command.");
  }
  if (payload.toolName === "write_file" || payload.toolName === "edit_file") {
    return (await runClaudePreGuards(claudeJson, [blockDirectEdits, enforcePhaseTools, guardRedThenGreen])) ?? AGY_EMPTY_RESPONSE;
  }
  if (payload.toolName === "run_command") {
    if (payload.toolArgs.IsDaemon === true) {
      return agyDeny("BLOCKED: a daemon command (IsDaemon: true) cannot be judged by Loom; run the command without IsDaemon.");
    }
    const command = typeof payload.toolArgs.CommandLine === "string" ? payload.toolArgs.CommandLine : "";
    const readOnlyRefusal = agyReadOnlyCommandRefusal(sidecar.agentType, command);
    if (readOnlyRefusal !== null) return agyDeny(readOnlyRefusal);
    return (await runClaudePreGuards(claudeJson, [guardStateFile, guardSubagentAuthority, guardRedThenGreen])) ?? AGY_EMPTY_RESPONSE;
  }
  if (payload.toolName === "read_file") {
    return (await runClaudePreGuards(claudeJson, [readyAttemptWorktreeHandler])) ?? AGY_EMPTY_RESPONSE;
  }
  return AGY_EMPTY_RESPONSE;
}

export async function handleAgyChildPreToolUse(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const lookup = await resolveChildSidecar(payload, 1_500);
  const claudeJson = JSON.stringify(toClaudeToolPayload(payload, payload.conversationId));
  return match(lookup)
    .returnType<Promise<AgyHookResponse>>()
    .with({ kind: "unreadable" }, async ({ reason }) => agyDeny(`BLOCKED: ${reason}`))
    .with({ kind: "absent" }, async () => {
      if (hasActiveLoomOrchestration(payload.rootConversationId)) {
        return agyDeny("BLOCKED: Loom child spawn metadata sidecar is missing during active orchestration; refusing unguarded tool call.");
      }
      return (await runSharedChildSafetyGuards(payload, claudeJson)) ?? AGY_EMPTY_RESPONSE;
    })
    .with({ kind: "found" }, ({ sidecar }) => runLoomChildPreToolUse(payload, sidecar, claudeJson))
    .exhaustive();
}

function collectAgyEvidenceNotices(
  sessionId: ReturnType<typeof parseSessionId> & string,
  binding: Parameters<typeof claudeOrderWatch>[2],
  call: ReturnType<typeof agyToolCall>,
): readonly string[] {
  const watch = claudeOrderWatch(call.tool, sessionId, binding, fsSessionRegistry);
  try {
    const minted = recordToolEvidence(
      { kind: "record", ledger: sessionId, epoch: binding.epoch, stamps: sessionId },
      call,
      { registry: fsSessionRegistry, nowMs: Date.now, isEngineCli: isEngineCliScript },
    );
    const notices: string[] = [];
    const orderNotice = match(watch)
      .with({ kind: "watching" }, ({ noticeAfter }) => {
        const verdict = noticeAfter(minted.events);
        return verdict.kind === "notice" ? verdict.text : null;
      })
      .with({ kind: "none" }, { kind: "stand-down" }, () => null)
      .exhaustive();
    if (orderNotice !== null) notices.push(orderNotice);
    const unreadText = unreadReceiptNotice(minted.unreadReceipts);
    if (unreadText !== null) notices.push(unreadText);
    return notices;
  } catch (error) {
    const cause = describeCause(error);
    process.stderr.write(`loom(agy): record-evidence failed: ${cause}\n`);
    const lost = unstoredReceipts(call, cause, (word) => isEngineCliScript(call.cwd, word));
    const unreadText = unreadReceiptNotice(lost);
    return unreadText === null ? [] : [unreadText];
  }
}

async function recordAgyToolEvidence(
  payload: AgyHookPayload,
  effectiveResult: string | null,
): Promise<readonly string[]> {
  if (payload.toolName === null) return [];
  const sessionId = parseSessionId(payload.rootConversationId);
  if (sessionId === null) {
    process.stderr.write(`loom(agy): record-evidence skipped: invalid rootConversationId ${JSON.stringify(payload.rootConversationId)}\n`);
    return [];
  }
  const caller = parseCallerIdentity(payload.conversationId);
  if (caller.kind === "unparseable") {
    process.stderr.write(`loom(agy): record-evidence skipped: unparseable conversationId ${JSON.stringify(payload.conversationId)}\n`);
    return [];
  }

  await fsSessionRegistry.refreshBindingActivity(sessionId);
  const attribution = attributeEvidence(
    caller,
    fsSessionRegistry.readBindingAuthority(sessionId),
    fsSessionRegistry.readActiveRoster(sessionId),
  );
  if (attribution.kind !== "caller" && attribution.kind !== "sole") {
    const reason = unattributedReason(attribution);
    if (reason !== null) process.stderr.write(`loom(agy): evidence unattributed: ${reason}\n`);
    return [];
  }

  const call = agyToolCall({
    toolName: payload.toolName,
    toolArgs: payload.toolArgs,
    result: effectiveResult,
    error: payload.error,
    conversationId: payload.conversationId,
    stepIdx: payload.stepIdx,
    cwd: payload.cwd,
  }, readAgySpillFile);

  return collectAgyEvidenceNotices(sessionId, attribution.binding, call);
}

const nonEmptyText = (value: string | null): string | null =>
  value !== null && value !== "" ? value : null;

export async function handleAgyChildPostToolUse(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const lookup = readAgySpawnSidecar(payload.rootConversationId, payload.conversationId);
  if (lookup.kind === "unreadable") {
    process.stderr.write(`loom(agy): Child PostToolUse unreadable sidecar: ${lookup.reason}\n`);
    return AGY_EMPTY_RESPONSE;
  }
  if (lookup.kind !== "found" || !lookup.sidecar.isLoomAgent) return AGY_EMPTY_RESPONSE;

  const effectiveResult = nonEmptyText(payload.result)
    ?? nonEmptyText(readAgyStepResultFromTranscript(payload.transcriptPath, payload.stepIdx));
  const notices = await recordAgyToolEvidence(payload, effectiveResult);

  if (payload.toolName === "write_file" || payload.toolName === "edit_file") {
    if (payload.error !== null && payload.error.trim() !== "") {
      if (notices.length === 0) return AGY_EMPTY_RESPONSE;
      const base = effectiveResult ?? nonEmptyText(payload.error) ?? payload.error;
      return agyOverwriteResult(`${base}\n\n${notices.join("\n\n")}`);
    }
    return composeAgyEditPostResult(payload, notices);
  }
  if (notices.length === 0) return AGY_EMPTY_RESPONSE;
  // Never erase tool output via overwriteResult when neither PostToolUse nor transcript provides the original text.
  const base = effectiveResult ?? nonEmptyText(payload.error);
  if (base === null) {
    process.stderr.write(`loom(agy): PostToolUse notices (original result unavailable):\n${notices.join("\n")}\n`);
    return AGY_EMPTY_RESPONSE;
  }
  return agyOverwriteResult(`${base}\n\n${notices.join("\n\n")}`);
}

export async function handleAgyChildStopEvent(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const lookup = await resolveChildSidecar(payload, 2_000);
  if (lookup.kind === "unreadable") {
    process.stderr.write(`loom(agy): Child Stop unreadable sidecar: ${lookup.reason}\n`);
    return AGY_EMPTY_RESPONSE;
  }
  if (lookup.kind !== "found" || !lookup.sidecar.isLoomAgent) return AGY_EMPTY_RESPONSE;
  return handleAgyChildStop(payload, lookup.sidecar);
}
