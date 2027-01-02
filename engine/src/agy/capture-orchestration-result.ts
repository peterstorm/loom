/**
 * Antigravity CLI (`agy`) request-bound capture at Child `Stop` (ADR-0233).
 *
 * Mirror of `handlers/subagent-stop/capture-orchestration-result.ts` for `"agy"`,
 * reading the child's `transcript_full.jsonl` via `core/agy-transcript-projection`
 * and delegating all capture/attestation/read-coverage/backend recording to the
 * shared `captureHarnessResult({ harness: "agy", ... })`.
 */

import { agyAttemptBackend } from "../core/attempt-backend";
import { isReviewAgent } from "../core/agent-catalog-projections";
import {
  agyAnswerModels,
  agyToolOutputs,
  agyTranscriptCandidates,
  parseAgyTranscript,
  type AgyTranscript,
} from "../core/agy-transcript-projection";
import type { AgentRequestAuthority } from "../core/orchestration-contract";
import { CLAUDE_TRANSCRIPT_MAX_BYTES, readClaudeTranscriptText } from "../orchestration/claude-transcript-file";
import {
  agyRunContext,
  recordAgySpawnCorrelator,
  resolveAgyStopRun,
  type AgyRunAuthority,
  type AgyRunContext,
} from "../orchestration/agy-run-authority";
import {
  captureAuditLine,
  captureCandidates,
  captureHarnessResult,
  captureUnavailable,
  describeCaptureFailure,
  resolveCorrelatedRequest,
  terminalCaptureRefusal,
  type CaptureObservation,
  type CaptureOutcome,
} from "../orchestration/harness-capture-runtime";
import type { BindingResult, RunLocation } from "../orchestration/session-run-bindings";
import type { HookResult } from "../types";
import { readSettledJsonl } from "../utils/read-settled-jsonl";
import { stripNamespace } from "../utils/strip-namespace";
import { parseRegisteredFacadeProgram } from "../handlers/helpers/programs";
import { readAgySpillFile } from "./payload";

export type AgyStopSubject = Readonly<{
  rootConversationId: string;
  childConversationId: string;
  transcriptPath: string | null;
  agentType: string;
  spawnPrompt: string | null;
}>;

class AgyTranscriptReadError extends Error {}
class AgyTranscriptJsonError extends Error {}

function readAgyTranscript(transcriptPath: string, maximumBytes: number): AgyTranscript {
  let text: string;
  try {
    text = readClaudeTranscriptText(transcriptPath, maximumBytes);
  } catch (error) {
    throw new AgyTranscriptReadError(
      `cannot read agy transcript ${transcriptPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseAgyTranscript(text.split("\n"));
}

export async function establishAgyStopRun(
  subject: AgyStopSubject,
  context: AgyRunContext = agyRunContext(subject.rootConversationId),
): Promise<BindingResult<AgyRunAuthority>> {
  const resolved = resolveAgyStopRun(context, subject.childConversationId, () => ({
    ok: true,
    value: subject.spawnPrompt,
  }));
  if (!resolved.ok) return resolved;
  const authority = resolved.value;
  if (authority.kind !== "uncorrelated") return { ok: true, value: authority };

  const role = stripNamespace(subject.agentType);
  if (role.length === 0) {
    return { ok: false, message: `Antigravity CLI child ${subject.childConversationId} has no agent role to correlate` };
  }
  const recorded = await recordAgySpawnCorrelator(authority.run, {
    identity: authority.identity,
    role,
    nativeId: subject.childConversationId,
  });
  return recorded.ok ? { ok: true, value: Object.freeze({ kind: "bound", run: authority.run }) } : recorded;
}

export type AgyRequestAuthority =
  | Readonly<{ ok: true; bound: Readonly<{ request: AgentRequestAuthority; run: RunLocation }> | null }>
  | Readonly<{ ok: false; message: string }>;

export function resolveAgyRequestAuthority(
  childConversationId: string,
  authority: AgyRunAuthority,
): AgyRequestAuthority {
  if (authority.kind === "unbound") return { ok: true, bound: null };
  const resolved = resolveCorrelatedRequest({
    harness: "agy",
    runsRoot: authority.run.runsRoot,
    runDirectory: authority.run.runDirectory,
    nativeId: childConversationId,
  });
  return resolved.ok
    ? { ok: true, bound: Object.freeze({ request: resolved.value.request, run: authority.run }) }
    : { ok: false, message: describeCaptureFailure(resolved.outcome) };
}

function agyObservationUnavailable(
  childConversationId: string,
  runsRoot: string | undefined,
  runDirectory: string | undefined,
  reason: string,
  message: string,
): CaptureObservation {
  const correlated = resolveCorrelatedRequest({ harness: "agy", runsRoot, runDirectory, nativeId: childConversationId });
  if (!correlated.ok) {
    // unread-failure: fallback preserves primary transcript unavailability diagnosis
    return captureUnavailable(reason, message);
  }
  const { handle, request } = correlated.value;
  if (!isReviewAgent(request.role)) return terminalCaptureRefusal(reason, message);
  const stored = handle.readProgramRegistration();
  if (!stored.ok) {
    // unread-failure: unreadable registration falls back to primary transcript unavailability
    return captureUnavailable(reason, message);
  }
  const parsed = stored.value !== null ? parseRegisteredFacadeProgram(stored.value) : null;
  if (parsed?.kind === "registered" && parsed.program.schemaVersion === 1) {
    return terminalCaptureRefusal(reason, message);
  }
  return captureUnavailable(reason, message);
}

export async function captureAgyResult(
  subject: AgyStopSubject,
  runsRoot: string | undefined,
  runDirectory: string | undefined,
): Promise<CaptureOutcome> {
  let observedTranscript: AgyTranscript | null = null;
  const observe = (): CaptureObservation => {
    if (subject.transcriptPath === null) {
      return agyObservationUnavailable(
        subject.childConversationId, runsRoot, runDirectory, "transcript-locator",
        `no transcriptPath was supplied for agy child ${subject.childConversationId}`,
      );
    }
    try {
      const transcript = readAgyTranscript(subject.transcriptPath, CLAUDE_TRANSCRIPT_MAX_BYTES);
      observedTranscript = transcript;
      const candidates = agyTranscriptCandidates(transcript);
      if (!candidates.ok) throw new AgyTranscriptJsonError(candidates.error);
      return captureCandidates(candidates.value);
    } catch (error) {
      if (error instanceof AgyTranscriptReadError) {
        return agyObservationUnavailable(subject.childConversationId, runsRoot, runDirectory, "transcript-read", error.message);
      }
      if (error instanceof AgyTranscriptJsonError) return terminalCaptureRefusal("transcript-json", error.message);
      throw error;
    }
  };
  return captureHarnessResult({
    harness: "agy",
    runsRoot,
    runDirectory,
    nativeId: subject.childConversationId,
    observe,
    observeToolOutputs: () => observedTranscript === null
      ? Object.freeze([])
      : agyToolOutputs(observedTranscript, subject.childConversationId, readAgySpillFile),
    observeBackend: () => agyAttemptBackend(observedTranscript === null ? [] : agyAnswerModels(observedTranscript)),
  });
}

async function waitForSettledTranscript(transcriptPath: string | null): Promise<void> {
  if (transcriptPath === null) return;
  try {
    await readSettledJsonl(() => readClaudeTranscriptText(transcriptPath));
  } catch {
    // unread-failure: bounded transcript read below reports any real read error
  }
}

export async function captureAgyStop(
  subject: AgyStopSubject,
  authority: AgyRunAuthority,
): Promise<HookResult> {
  const run = authority.kind === "bound" ? authority.run : undefined;
  if (run !== undefined) await waitForSettledTranscript(subject.transcriptPath);
  const outcome = await captureAgyResult(subject, run?.runsRoot, run?.runDirectory);
  const audit = captureAuditLine("capture-agy-orchestration-result", outcome);
  if (audit !== null) process.stderr.write(audit);
  if (authority.kind === "bound" && outcome.kind === "no-reservation") {
    return { kind: "error", message: `request-bound capture found no reservation for ${outcome.agentId}` };
  }
  if (authority.kind === "bound" && (outcome.kind === "terminal-rejection" || outcome.kind === "retriable-failure")) {
    return { kind: "error", message: `request-bound capture rejected (${outcome.reason}): ${outcome.message}` };
  }
  return { kind: "passthrough" };
}
