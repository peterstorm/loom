/**
 * PostToolUse and PostToolUseFailure handler: record-evidence
 *
 * Claude Code fires PostToolUse only for a tool call that succeeded. A Bash
 * command that exits non-zero is a failed call and arrives as
 * PostToolUseFailure instead, so a failing test run, the red that I6 must
 * see, reaches the ledger only through that event.
 *
 * Appends ground-truth evidence records (facts only, epoch-stamped) to the
 * session's ledger — the deterministic core observes what happened at
 * execution time, never the agent's narrative about it.
 *
 * Records ONLY when attribution is sound (attributeEvidence, evidence.ts):
 * a call carrying `agent_id` — Claude Code stamps it on every hook fired
 * inside a subagent — is credited to THAT agent's own binding line, so
 * parallel bound subagents in one session each record into their own epoch.
 * A call without `agent_id` (main agent, older harness) falls back to the
 * sole-active rule: exactly one machine binding and the roster is exactly the
 * bound agent. Everything else records nothing, with a stderr note —
 * commingled evidence is worse than no evidence, because the SubagentStop
 * resolver treats ledger data as high-trust.
 *
 * Never blocks: the PreToolUse gate fails closed on missing evidence, and
 * the SubagentStop resolver labels a bound-but-empty ledger as degraded —
 * so a broken recorder surfaces downstream instead of silently passing.
 *
 * Tells the model two things. One is a helper call in no record: a
 * `helper run-tests` or `helper report-problem` that succeeded, but whose
 * receipt could not be read or stored, or that went to the background
 * (`unreadReceiptNotice`, ADR-0178). The other is the order
 * (ADR-0124): when the facts a PostToolUse call appended put the order an
 * implementation attempt owes at risk, the notice rides back as the call's
 * `additionalContext`. For I6 that is a green after
 * the red with no implementation write, or the first implementation write
 * before any red; for a refactor reopening (ADR-0151), an implementation write
 * before the green baseline. The attempt is read before the append and the
 * notice after it, both through the shared shell's never-throwing watch
 * (`watchCallOrder`), so a fault there never costs the evidence.
 */

import { readFileSync, statSync } from "node:fs";
import { match } from "ts-pattern";
import type { HookHandler, HookResult } from "../../types";
import { passthroughResult, postToolUseContextResult } from "../../types";
import {
  claudeToolCall,
  persistedBashOutput,
  withPersistedBashOutput,
  type ClaudeToolPayload,
  type PersistedBashOutput,
} from "../../core/harness-tool-call";
import { isRecord } from "../../core/plain-record";
import { unreadReceiptNotice, withCutOutput, type UnreadReceipt } from "../../core/unread-receipt";
import {
  attributeEvidence,
  type EvidenceAttribution,
  fsSessionRegistry,
  parseCallerIdentity,
  parseSessionId,
  recordToolEvidence,
  unattributedReason,
  type SessionId,
  type SessionRegistry,
} from "../../machine";
import type { MachineBinding } from "../../machine/evidence";
import { unstoredReceipts } from "../../machine/extract-evidence";
import type { HarnessTool, MintedEvidence } from "../../machine/harness-tool-call-types";
import type { Evidence } from "../../machine/types";
import { isEngineCliScript } from "../../utils/engine-cli-path";
import { enteredLoomCommands } from "../../utils/loom-package-root";
import {
  claudeOrderAttempt,
  claudeOrderFeedbackPorts,
  stderrNote,
  watchCallOrder,
  type OrderWatch,
} from "../write-order-feedback";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";

/** Why a call recorded nothing, as the audit line the operator sees; null
 *  for an ungated session (nothing was ever bound, nothing was lost). */
function standDownNotice(
  sessionId: SessionId,
  attribution: Exclude<EvidenceAttribution, { kind: "caller" | "sole" }>,
): string | null {
  const reason = unattributedReason(attribution);
  return reason === null ? null : `record-evidence: standing down for ${sessionId} — ${reason}; nothing recorded\n`;
}

/** The hook payload: the identity fields this handler reads, plus the call
 *  fields `claudeToolCall` parses, declared once in `ClaudeToolPayload`. */
type RecordEvidenceInput = Readonly<{
  session_id?: string;
  /** Caller identity — set by Claude Code only inside a subagent. Untrusted:
   *  parsed by parseCallerIdentity, never used raw. */
  agent_id?: unknown;
  tool_name?: string;
  cwd?: string;
}> & Omit<ClaudeToolPayload, "tool_name" | "cwd">;

const stringOrAbsent = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * Read the hook payload from parsed JSON, or `null` when it is not a JSON
 * object. An identity field that is not a string reads as absent; the call
 * fields stay untyped for `claudeToolCall`, which parses each one.
 */
export function parseRecordEvidenceInput(raw: unknown): RecordEvidenceInput | null {
  if (!isRecord(raw)) return null;
  return {
    ...raw,
    session_id: stringOrAbsent(raw.session_id),
    tool_name: stringOrAbsent(raw.tool_name),
    cwd: stringOrAbsent(raw.cwd),
  };
}

/** The largest spilled Bash output the recorder reads back. A test run's
 *  output is far below it; a larger file is left unread. */
const MAX_PERSISTED_OUTPUT_BYTES = 64 * 1024 * 1024;

/** What reading a spilled Bash output's file found: its text when the file
 *  holds exactly the bytes the harness reported, else why not. */
export type PersistedOutputRead =
  | Readonly<{ kind: "read"; text: string }>
  | Readonly<{ kind: "over-cap" }>
  | Readonly<{ kind: "size-mismatch"; actualBytes: number }>
  | Readonly<{ kind: "unreadable"; error: string }>;

export type ReadPersistedOutput = (spill: PersistedBashOutput) => PersistedOutputRead;

export const readPersistedOutputFile: ReadPersistedOutput = (spill) => {
  if (spill.bytes > MAX_PERSISTED_OUTPUT_BYTES) return { kind: "over-cap" };
  try {
    const actualBytes = statSync(spill.path).size;
    if (actualBytes !== spill.bytes) return { kind: "size-mismatch", actualBytes };
    return { kind: "read", text: readFileSync(spill.path, "utf8") };
  } catch (e) {
    return { kind: "unreadable", error: e instanceof Error ? e.message : String(e) };
  }
};

/** Why a spill was not restored, as the stderr note names it. */
const unrestoredCause = (read: PersistedOutputRead): string =>
  match(read)
    .with({ kind: "read" }, () => "the file does not begin with the output the harness kept")
    .with({ kind: "over-cap" }, () => `it is over the ${MAX_PERSISTED_OUTPUT_BYTES}-byte read-back cap`)
    .with({ kind: "size-mismatch" }, ({ actualBytes }) => `the file now holds ${actualBytes} bytes`)
    .with({ kind: "unreadable" }, ({ error }) => `the file is unreadable: ${error}`)
    .exhaustive();

/** A payload with the output it was given back, and why that is only the head of it, or null when it is whole. */
type RestoredPayload = Readonly<{ payload: ClaudeToolPayload; cut: string | null }>;

/**
 * The payload whose Bash output Claude Code spilled to a file, with the whole
 * output restored from it, so a receipt on the output's last line reaches the
 * minting rule (loom#241). A spill that cannot be restored keeps the head and
 * says why, to the operator on stderr and to the caller: a helper's receipt is
 * then lost, and the same command would only be cut again.
 */
function restoredPayload(payload: ClaudeToolPayload, read: ReadPersistedOutput): RestoredPayload {
  const spill = persistedBashOutput(payload);
  if (spill === null) return { payload, cut: null };
  const found = read(spill);
  const restored = found.kind === "read" ? withPersistedBashOutput(payload, found.text) : null;
  if (restored !== null) return { payload: restored, cut: null };
  const cause = unrestoredCause(found);
  process.stderr.write(
    `record-evidence: Claude Code spilled this Bash output (${spill.bytes} bytes) to ${spill.path}, but it could not be read back whole (${cause}); only its first ${spill.head.length} characters were recorded\n`,
  );
  return { payload, cut: `Claude Code moved its long output to a file, which could not be read back whole (${cause})` };
}

/** `restoredPayload` for a `claude` in the place of a Pi child, whose recorder reads the payload alone. */
export const restoreSpilledOutput = (payload: ClaudeToolPayload, read: ReadPersistedOutput = readPersistedOutputFile): ClaudeToolPayload =>
  restoredPayload(payload, read).payload;

/**
 * The in-flight order watch over one recorded call (ADR-0124; I6, or a
 * refactor reopening's green baseline, ADR-0151): read before the append,
 * handed the appended facts after. Only this recorder knows which facts a
 * call appended: sibling PostToolUse hooks run in parallel with it.
 */
export type OrderWatchFn = (
  tool: HarnessTool,
  sessionId: SessionId,
  binding: MachineBinding,
  registry: SessionRegistry,
) => OrderWatch;

export const claudeOrderWatch: OrderWatchFn = (tool, sessionId, binding, registry) =>
  watchCallOrder(tool, {
    attempt: () => claudeOrderAttempt(sessionId, binding, "observe"),
    ports: () => claudeOrderFeedbackPorts(enteredLoomCommands(), registry),
  });

/**
 * Only a PostToolUse call is watched. A PostToolUseFailure carries no context
 * channel (`additionalContext` is PostToolUse's only), and a green run exits
 * 0, so it always arrives as PostToolUse; the write a failed Bash call mints
 * was already judged by `guard-red-then-green` before it ran.
 */
const UNWATCHED: OrderWatch = Object.freeze({ kind: "none" });

/** What the order watch has to say once the facts are appended: a notice for the model, or a failure for the operator. */
type OrderWord = Readonly<{ kind: "none" }> | Readonly<{ kind: "model"; text: string }> | Readonly<{ kind: "operator"; text: string }>;

/**
 * The evidence is already appended here, whatever the feedback did: a watch
 * that stood down before the append is noted on stderr, and a notice that
 * stood down after it is surfaced as a diagnostic.
 */
function orderWord(watch: OrderWatch, minted: readonly Evidence[], binding: MachineBinding): OrderWord {
  return match(watch)
    .returnType<OrderWord>()
    .with({ kind: "none" }, () => ({ kind: "none" }))
    .with({ kind: "stand-down" }, ({ reason }) => {
      stderrNote(`record-evidence: red-then-green feedback not judged for ${binding.agentId} (evidence recorded): ${reason}`);
      return { kind: "none" };
    })
    .with({ kind: "watching" }, ({ noticeAfter }) =>
      match(noticeAfter(minted))
        .returnType<OrderWord>()
        .with({ kind: "notice" }, ({ text }) => ({ kind: "model", text }))
        .with({ kind: "none" }, () => ({ kind: "none" }))
        .with({ kind: "stand-down" }, ({ reason }) => ({ kind: "operator", text: `record-evidence: evidence recorded; red-then-green notice failed: ${reason}` }))
        .exhaustive())
    .exhaustive();
}

/**
 * What the recorder has to say of a call: to the model the notice the recorded
 * facts owe and then each helper call it recorded nothing of, a paragraph each,
 * as the call's context; to the operator a failure, whether or not the model
 * hears something too. Only a helper that did not fail can have lost its
 * receipt, so its call always arrives as PostToolUse, which has the context
 * channel.
 */
function noticeResult(word: OrderWord, unread: readonly UnreadReceipt[]): HookResult {
  const paragraphs = [word.kind === "model" ? word.text : null, unreadReceiptNotice(unread)].filter((text) => text !== null);
  const context = paragraphs.length === 0 ? null : paragraphs.join("\n\n");
  if (word.kind !== "operator") return context === null ? passthroughResult() : postToolUseContextResult(context);
  if (context === null) return passthroughDiagnostic(word.text);
  stderrNote(word.text);
  return postToolUseContextResult(context, word.text);
}

/** What came of recording one call: nothing owed, its facts (with the order watch read before them), or the recorder's own failure. */
type Recording =
  | Readonly<{ kind: "stood-down" }>
  | Readonly<{ kind: "recorded"; watch: OrderWatch; minted: MintedEvidence; binding: MachineBinding }>
  | Readonly<{ kind: "failed"; error: string }>;

type RecorderPorts = Readonly<{ registry: SessionRegistry; readPersistedOutput: ReadPersistedOutput; watchOrder: OrderWatchFn }>;

/**
 * Attribute the call to its caller and append its facts. The append is the last
 * step that can fail, so `failed` always means that nothing was recorded.
 */
async function recordCall(input: ClaudeToolPayload, agentId: unknown, sessionId: SessionId, ports: RecorderPorts): Promise<Recording> {
  const { registry } = ports;
  try {
    // Recorder activity keeps a live binding fresh (and reaps expired ones)
    // — no-op for ungated sessions (no binding file, no lock taken).
    await registry.refreshBindingActivity(sessionId);

    const attribution = attributeEvidence(
      parseCallerIdentity(agentId),
      registry.readBindingAuthority(sessionId),
      registry.readActiveRoster(sessionId),
    );
    if (attribution.kind !== "caller" && attribution.kind !== "sole") {
      // Bound-but-unattributable: say so, like the gate does — a silently
      // standing-down recorder is indistinguishable from a broken one.
      // Ungated sessions (no live binding) stay quiet.
      const notice = standDownNotice(sessionId, attribution);
      if (notice !== null) process.stderr.write(notice);
      return { kind: "stood-down" };
    }
    const { binding } = attribution;

    // Normalize the hook payload and hand it to the ONE minting shell shared
    // with the Pi recorder (INV-4): report discovery with the
    // agent-authored-artifact veto and the call-start stamp, mint-time path
    // resolution and the append all live there. On Claude Code the stamp was
    // written under the hook session itself (PreToolUse guard-state-file).
    // Known residual: writes with no static target in the command text — a
    // file authored by an interpreter (`python -c 'open(...)'`), `dd of=` —
    // mint nothing and can still stage an artifact.
    const { payload, cut } = restoredPayload(input, ports.readPersistedOutput);
    // Read before the append: the notice compares the epoch before this
    // call's facts with the epoch after them (ADR-0124).
    const call = claudeToolCall(payload);
    const watch = input.hook_event_name === "PostToolUse" ? ports.watchOrder(call.tool, sessionId, binding, registry) : UNWATCHED;
    const minted = recordToolEvidence(
      { kind: "record", ledger: sessionId, epoch: binding.epoch, stamps: sessionId },
      call,
      { registry, nowMs: Date.now, isEngineCli: isEngineCliScript },
    );
    const unreadReceipts = cut === null ? minted.unreadReceipts : withCutOutput(minted.unreadReceipts, cut);
    return { kind: "recorded", watch, minted: { ...minted, unreadReceipts }, binding };
  } catch (e) {
    return { kind: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/** An exception nothing here expects (a programming error, or a failed write), told apart from the benign "nothing recorded" of a stand-down. */
const unexpectedException = (error: string): string =>
  `record-evidence: UNEXPECTED handler exception — evidence for this call may be lost (failing open): ${error}`;

export const runRecordEvidence = async (
  stdin: string,
  registry: SessionRegistry = fsSessionRegistry,
  readPersistedOutput: ReadPersistedOutput = readPersistedOutputFile,
  watchOrder: OrderWatchFn = claudeOrderWatch,
) => {
  try {
    if (!stdin || stdin.trim() === "") return passthroughResult();
    const raw: unknown = JSON.parse(stdin);
    const input = parseRecordEvidenceInput(raw);
    if (input === null) return passthroughDiagnostic("record-evidence: hook input is not a JSON object — nothing recorded\n");

    const toolName = input.tool_name;
    if (!input.session_id || !toolName) return passthroughResult();
    // Parse the session id once at this boundary. A present-but-unparseable id
    // can address no ledger file — say so (it may signal an attack or a bug)
    // and stand down, exactly as the old in-ledger throw+catch did.
    const sessionId = parseSessionId(input.session_id);
    if (sessionId === null) {
      return passthroughDiagnostic(`record-evidence: invalid session id ${JSON.stringify(input.session_id)} — nothing recorded\n`);
    }

    const payload: ClaudeToolPayload = { ...input, tool_name: toolName, cwd: input.cwd ?? process.cwd() };
    return match(await recordCall(payload, input.agent_id, sessionId, { registry, readPersistedOutput, watchOrder }))
      .returnType<HookResult>()
      .with({ kind: "stood-down" }, () => passthroughResult())
      .with({ kind: "recorded" }, ({ watch, minted, binding }) => noticeResult(orderWord(watch, minted.events, binding), minted.unreadReceipts))
      .with({ kind: "failed" }, ({ error }) => {
        // The head of a spilled output is enough here: only that the helper succeeded counts, not what it printed.
        const call = claudeToolCall(payload);
        const lost = unstoredReceipts(call, error, (word) => isEngineCliScript(call.cwd, word));
        return noticeResult({ kind: "operator", text: unexpectedException(error) }, lost);
      })
      .exhaustive();
  } catch (e) {
    // Fail-open (never block): malformed hook input, or a fault once the facts were appended.
    return passthroughDiagnostic(unexpectedException(e instanceof Error ? e.message : String(e)));
  }
};

const handler: HookHandler = (stdin) => runRecordEvidence(stdin);

export default handler;
