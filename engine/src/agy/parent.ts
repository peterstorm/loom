/**
 * Antigravity CLI (`agy`) parent-session hook handlers (ADR-0233).
 *
 * Covers parent SessionStart, PreInvocation, PreToolUse, and PostToolUse.
 * Calls pure/shell helpers directly rather than Claude stdout-writing handlers
 * so `agy`'s strict protojson stdout is never corrupted by raw text.
 */

import { match } from "ts-pattern";
import { DEFAULT_RULES_DIR, locateDeclaredTaskGraph } from "../config";
import { isRecord } from "../core/plain-record";
import { heldEngineRevisionRefusals, renderEngineRevisionRefusals } from "../core/engine-revision-refusal-note";
import { renderPhaseRefusals } from "../core/phase-end-refusal";
import { renderStopCheckNotes } from "../core/stop-check-note";
import { coverageCheckFailedNote, formatBlockMessage, formatOutput } from "../linter/index";
import { StateManager } from "../state-manager";
import { drainStopCheckNotes } from "../stop-check-note-sidecar";
import { CLAUDE_TRANSCRIPT_MAX_BYTES, readClaudeTranscriptText } from "../orchestration/claude-transcript-file";
import { describeCause } from "../utils/describe-cause";
import { LOOM_PACKAGE_ROOT } from "../utils/loom-package-root";
import { coverageReminderAt } from "../handlers/lint-coverage-shell";
import cleanupStaleSubagents from "../handlers/session-start/cleanup-stale-subagents";
import { buildContextOutput } from "../handlers/session-start/resume-after-clear";
import blockDirectEdits from "../handlers/pre-tool-use/block-direct-edits";
import guardStateFile from "../handlers/pre-tool-use/guard-state-file";
import { lintEditedFile } from "../handlers/post-tool-use/lint-file";
import { PRODUCTION_REFUSAL_PORTS } from "../handlers/post-tool-use/surface-stop-check-notes";
import { adviceForEdit } from "../handlers/type-diagnostics-edit";
import { typeDiagnosticsAdvisory } from "../handlers/type-diagnostics-runner";
import {
  AGY_EMPTY_RESPONSE,
  agyDeny,
  agyInjectSystemMessages,
  agyOverwriteResult,
  readAgyStepResultFromTranscript,
  toClaudeToolPayload,
  type AgyHookPayload,
  type AgyHookResponse,
} from "./payload";
import { runAgyRulesGate } from "./rules-gate";
import {
  handleAgyPostInvokeSubagent,
  handleAgyPreDefineSubagent,
  handleAgyPreInvokeSubagent,
} from "./spawn-gates";

const LOOM_RESUME_MARKER = "<!-- LOOM RESUME CONTEXT -->";

function resumeContextForCwd(cwd: string): string | null {
  try {
    const located = locateDeclaredTaskGraph(cwd);
    if (!located.ok) {
      process.stderr.write(`loom(agy): resume context skipped: ${located.error.reason}\n`);
      return null;
    }
    const mgr = StateManager.fromPath(located.value.graphPath);
    if (mgr === null) return null;
    const state = mgr.load();
    if (state.current_phase !== "execute" || state.tasks.length === 0) return null;
    return buildContextOutput(state, LOOM_PACKAGE_ROOT);
  } catch (error) {
    process.stderr.write(`loom(agy): resume context unavailable: ${describeCause(error)}\n`);
    return null;
  }
}

/** True only after a `CHECKPOINT` compaction step with no subsequent Loom resume context injection. */
function needsPostCompactionResume(transcriptPath: string | null): boolean {
  if (transcriptPath === null) return false;
  try {
    const lines = readClaudeTranscriptText(transcriptPath, CLAUDE_TRANSCRIPT_MAX_BYTES).split("\n");
    let lastCheckpoint = -1;
    let lastResume = -1;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith("{")) continue;
      if (trimmed.includes('"CHECKPOINT"')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isRecord(parsed) && parsed.type === "CHECKPOINT") {
            lastCheckpoint = i;
            continue;
          }
        } catch {
          // unread-failure: malformed transcript line cannot be a compaction checkpoint
        }
      }
      if (trimmed.includes(LOOM_RESUME_MARKER)) lastResume = i;
    }
    return lastCheckpoint >= 0 && lastResume < lastCheckpoint;
  } catch {
    // unread-failure: unreadable parent transcript skips duplicate PreInvocation resume injection
    return false;
  }
}

export async function handleAgyParentSessionStart(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const messages: string[] = [];
  const claudeStdin = JSON.stringify({
    session_id: payload.rootConversationId,
    cwd: payload.cwd,
    source: "startup",
  });
  try {
    const cleaned = await cleanupStaleSubagents(claudeStdin, []);
    if (cleaned.kind === "error" || cleaned.kind === "block") {
      process.stderr.write(`loom(agy): cleanup-stale-subagents failed: ${cleaned.message}\n`);
    } else if (cleaned.kind === "passthrough" && typeof cleaned.systemMessage === "string" && cleaned.systemMessage.trim() !== "") {
      messages.push(cleaned.systemMessage);
    }
  } catch (error) {
    process.stderr.write(`loom(agy): cleanup-stale-subagents crashed: ${describeCause(error)}\n`);
  }

  try {
    const reminder = coverageReminderAt(payload.cwd);
    if (reminder !== null) messages.push(reminder.forModel);
  } catch (error) {
    process.stderr.write(`${coverageCheckFailedNote(error)}\n`);
  }

  const resumeText = resumeContextForCwd(payload.cwd);
  if (resumeText !== null) messages.push(resumeText);

  return agyInjectSystemMessages(messages);
}

export async function handleAgyParentPreInvocation(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const messages: string[] = [];
  const drained = drainStopCheckNotes(payload.rootConversationId);
  const revisionText = renderEngineRevisionRefusals(
    heldEngineRevisionRefusals(drained.refusals, PRODUCTION_REFUSAL_PORTS.pinAt),
    PRODUCTION_REFUSAL_PORTS.adoption(),
  );
  if (revisionText !== null) messages.push(revisionText);
  const phaseText = renderPhaseRefusals(drained.phaseRefusals);
  if (phaseText !== null) messages.push(phaseText);
  const stopCheckText = renderStopCheckNotes(drained.notes);
  if (stopCheckText !== null) messages.push(stopCheckText);
  for (const fault of drained.faults) process.stderr.write(`loom(agy): unreadable note sidecar: ${fault}\n`);
  if (drained.faults.length > 0) {
    messages.push(`Loom could not read ${drained.faults.length} stop-check note(s): ${drained.faults.join("; ")}`);
  }

  if (needsPostCompactionResume(payload.transcriptPath)) {
    const resumeText = resumeContextForCwd(payload.cwd);
    if (resumeText !== null) messages.push(resumeText);
  }
  return agyInjectSystemMessages(messages);
}

export async function handleAgyParentPreToolUse(payload: AgyHookPayload): Promise<AgyHookResponse> {
  if (payload.toolName === "invoke_subagent") return handleAgyPreInvokeSubagent(payload);
  if (payload.toolName === "define_subagent") return handleAgyPreDefineSubagent(payload);
  if (payload.toolName === "manage_task" && payload.toolArgs.Action === "send_input") {
    return agyDeny("BLOCKED: typing into a running command via manage_task send_input cannot be judged; pass input when starting run_command.");
  }

  const claudeJson = JSON.stringify(toClaudeToolPayload(payload));
  if (payload.toolName === "write_file" || payload.toolName === "edit_file") {
    const direct = await blockDirectEdits(claudeJson, []);
    if (direct.kind === "block" || direct.kind === "error") return agyDeny(direct.message);
    return runAgyRulesGate(payload);
  }
  if (payload.toolName === "run_command") {
    const stateGuard = await guardStateFile(claudeJson, []);
    if (stateGuard.kind === "block" || stateGuard.kind === "error") return agyDeny(stateGuard.message);
    return runAgyRulesGate(payload);
  }
  return AGY_EMPTY_RESPONSE;
}

/** Compose lint-file + type-diagnostics advisories onto an edited file's tool result. */
export async function composeAgyEditPostResult(
  payload: AgyHookPayload,
  extraNotices: readonly string[] = [],
): Promise<AgyHookResponse> {
  const notices: string[] = [...extraNotices];
  if ((payload.toolName === "write_file" || payload.toolName === "edit_file") && typeof payload.toolArgs.Path === "string") {
    const filePath = payload.toolArgs.Path;
    try {
      const lintResult = lintEditedFile(filePath, DEFAULT_RULES_DIR, payload.cwd);
      const lintMessage = match(lintResult)
        .with({ kind: "pass" }, () => null)
        .with({ kind: "violations" }, (r) => formatBlockMessage(formatOutput(r, filePath)))
        .with({ kind: "error" }, (r) => `Lint engine error: ${r.message}`)
        .exhaustive();
      if (lintMessage !== null) notices.push(lintMessage);
    } catch (error) {
      notices.push(`Lint hook error: ${describeCause(error)}`);
    }
    try {
      const { forModel, forOperator } = await adviceForEdit(filePath, payload.cwd, (file) => typeDiagnosticsAdvisory(file));
      if (forOperator !== null) process.stderr.write(`${forOperator}\n`);
      if (forModel !== null) notices.push(forModel);
    } catch (error) {
      process.stderr.write(`loom(agy): type-diagnostics failed: ${describeCause(error)}\n`);
    }
  }
  if (notices.length === 0) return AGY_EMPTY_RESPONSE;
  const nonEmpty = (value: string | null): string | null => (value !== null && value !== "" ? value : null);
  const original = nonEmpty(payload.result)
    ?? nonEmpty(readAgyStepResultFromTranscript(payload.transcriptPath, payload.stepIdx))
    ?? nonEmpty(payload.error);
  const base = original ?? "File edit succeeded.";
  return agyOverwriteResult(`${base}\n\n${notices.join("\n\n")}`);
}

export async function handleAgyParentPostToolUse(payload: AgyHookPayload): Promise<AgyHookResponse> {
  if (payload.toolName === "invoke_subagent") return handleAgyPostInvokeSubagent(payload);
  if (payload.toolName === "write_file" || payload.toolName === "edit_file") {
    if (payload.error !== null && payload.error.trim() !== "") return AGY_EMPTY_RESPONSE;
    return composeAgyEditPostResult(payload);
  }
  return AGY_EMPTY_RESPONSE;
}
