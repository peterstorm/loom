/**
 * The Pi child evidence recorder (AD-8, INV-4 sibling entry point).
 *
 * Each Pi subagent is its own `pi --no-session` process. A child that holds a
 * parent-issued write grant records ledger facts for its own tool calls into
 * the PARENT session's ledger, under `epochOf(grant agent id, agent type)`
 * (FR-031, FR-032). The parent names that ledger in the grant
 * (`evidenceLedger`, minted at spawn and bound by the grant MAC), so one child
 * process is one agent and attribution is exact by construction.
 *
 * Minting is not done here: `piToolCall` normalizes the `tool_result` event
 * (`engine/src/core/harness-tool-call.ts`, where the Pi 0.83 event shape is
 * pinned) and the shared shell `recordToolEvidence` mints and appends,
 * exactly as Claude Code's PostToolUse recorder does. The call-start stamp is
 * read from the child's own session, where its `tool_call` guard wrote it.
 *
 * The recorder's one decision on the child's grant state is the pure total
 * `piEvidenceTarget`. A child that may not record records nothing and says
 * why on stderr, once per session and reason (AS-039). Sessions that are not
 * Loom children (the parent, a plain Pi session) stay quiet.
 *
 * `piChildEvidence` is the parent side: it reads one child's epoch back from
 * its own ledger for settlement (I6) and the report-only stop check (I7).
 */

import { readFileSync, statSync } from "node:fs";
import { match } from "ts-pattern";
import {
  piPersistedBashOutput,
  piToolCall,
  piTruncatedOutputSaveError,
  withPersistedPiBashOutput,
  type PiPersistedBashOutput,
  type PiToolResultEvent,
} from "../engine/src/core/harness-tool-call";
import { withCutOutput } from "../engine/src/core/unread-receipt";
import type { LedgerObservation } from "../engine/src/core/red-then-green-types";
import type { AgentId } from "../engine/src/machine/evidence";
import { NOTHING_MINTED, unstoredReceipts } from "../engine/src/machine/extract-evidence";
import type { EvidenceTarget, HarnessToolCall, MintedEvidence } from "../engine/src/machine/harness-tool-call-types";
import {
  epochOf,
  eventsForEpoch,
  fsSessionRegistry,
  parseSessionId,
  recordToolEvidence,
  type AgentType,
  type PiEvidenceNoRecordReason,
  type PiEvidenceTargetDecision,
  type SessionId,
  type SessionRegistry,
  type ToolEvidencePorts,
} from "../engine/src/machine";
import { isEngineCliScript } from "../engine/src/utils/engine-cli-path";
import { childSessionKey, piChildAgentIdentity, type ActiveChildWriteGrant, type PiChildWriteGrants } from "./child-write-grant";
import { piGrantedAgentId } from "./write-grant";

/**
 * Where one child's tool-call facts go, decided from its grant state alone.
 * A rejected grant wins over any cleanup debt it left; a binding that
 * survives only as cleanup debt no longer authorizes evidence; an active
 * grant the parent issued without a ledger address holds no evidence
 * authority either, so it reads as no grant.
 */
export function piEvidenceTarget(
  grant: ActiveChildWriteGrant | undefined,
  rejected: boolean,
  childSession: SessionId,
): PiEvidenceTargetDecision {
  if (rejected) return { kind: "no-record", reason: "grant-rejected" };
  if (grant === undefined) return { kind: "no-record", reason: "no-grant" };
  if (grant.kind !== "active") return { kind: "no-record", reason: "cleanup-pending" };
  if (grant.evidenceLedger === undefined) return { kind: "no-record", reason: "no-grant" };
  return {
    kind: "record",
    ledger: grant.evidenceLedger.sessionId,
    epoch: epochOf(grant.agentId, grant.evidenceLedger.agentType),
    stamps: childSession,
  };
}

const NO_RECORD_EXPLANATION: Readonly<Record<PiEvidenceNoRecordReason, string>> = Object.freeze({
  "no-grant": "this child holds no parent-issued write grant that names an evidence ledger",
  "grant-rejected": "this child's write grant was rejected at activation",
  "cleanup-pending": "this child's binding survives only as cleanup debt",
});

/** What reading a spilled Pi Bash output's file found: its text when the file is readable within the cap, else why not. */
export type PiPersistedOutputRead =
  | Readonly<{ kind: "read"; text: string }>
  | Readonly<{ kind: "over-cap"; bytes: number }>
  | Readonly<{ kind: "unreadable"; error: string }>;

export type ReadPiPersistedOutput = (spill: PiPersistedBashOutput) => PiPersistedOutputRead;

/** The largest spilled Pi Bash output the recorder reads back; a test run's output is far below it. */
const MAX_PERSISTED_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The production reader: the file's whole text, when it is under the read-back cap. */
export const readPiPersistedOutputFile: ReadPiPersistedOutput = (spill) => {
  if (spill.bytes > MAX_PERSISTED_OUTPUT_BYTES) return { kind: "over-cap", bytes: spill.bytes };
  try {
    const size = statSync(spill.path).size;
    if (size > MAX_PERSISTED_OUTPUT_BYTES) return { kind: "over-cap", bytes: size };
    return { kind: "read", text: readFileSync(spill.path, "utf8") };
  } catch (error) {
    return { kind: "unreadable", error: error instanceof Error ? error.message : String(error) };
  }
};

export type PiEvidenceRecorderPorts = ToolEvidencePorts & Readonly<{
  writeStderr: (line: string) => void;
  readPersistedOutput: ReadPiPersistedOutput;
}>;

const productionPorts: PiEvidenceRecorderPorts = Object.freeze({
  registry: fsSessionRegistry,
  nowMs: () => Date.now(),
  isEngineCli: isEngineCliScript,
  writeStderr: (line: string): void => { process.stderr.write(line); },
  readPersistedOutput: readPiPersistedOutputFile,
});

type PiSessionContext = Readonly<{ cwd: string; sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>;

export type PiEvidenceRecorder = Readonly<{
  /** Note whether this session is a Loom subagent child (`before_agent_start`). */
  observeAgentStart: (event: Readonly<{ systemPrompt: string }>, ctx: PiSessionContext) => void;
  /** Record one finished tool call (`tool_result`); returns the appended facts
   *  and the helper calls it recorded nothing of. Never throws: a failure is
   *  reported on stderr, records nothing, and names the receipt it lost. */
  recordToolResult: (event: PiToolResultEvent, ctx: PiSessionContext) => MintedEvidence;
}>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const unexpectedFailure = (error: unknown): string =>
  `loom(pi): evidence recorder: UNEXPECTED failure — evidence for this call may be lost: ${messageOf(error)}\n`;

/** A Bash event after spill restoration: the event to read, and why its output is still cut, or null when it is whole. */
type RestoredBashEvent = Readonly<{ event: PiToolResultEvent; cut: string | null }>;

/**
 * A request whose spilled output could not be read back whole is told to the
 * operator on stderr and to the caller, so a helper's lost receipt is named as
 * cut output rather than pretended unparsed. A spill that does not match the
 * event's own report is read as unreadable output, never trusted.
 */
function unrestoredCause(found: PiPersistedOutputRead): string {
  return match(found)
    .returnType<string>()
    .with({ kind: "read" }, () => "the file does not hold exactly the output this event reported")
    .with({ kind: "over-cap" }, ({ bytes }) => `it is over the ${MAX_PERSISTED_OUTPUT_BYTES}-byte read-back cap (${bytes} bytes)`)
    .with({ kind: "unreadable" }, ({ error }) => `the file is unreadable: ${error}`)
    .exhaustive();
}

/**
 * The event with a Pi-spilled Bash output restored when its file holds exactly
 * the output the event reports. A spill that cannot be read or does not match
 * leaves the truncated event, which carries no receipt and so mints nothing;
 * the operator hears why on stderr, and the caller gets the cut detail.
 */
function restoredBashEvent(event: PiToolResultEvent, ports: PiEvidenceRecorderPorts): RestoredBashEvent {
  const spill = piPersistedBashOutput(event);
  if (spill !== null) {
    const found = ports.readPersistedOutput(spill);
    const restored = found.kind === "read" ? withPersistedPiBashOutput(event, found.text) : null;
    if (restored !== null) return { event: restored, cut: null };
    const cause = unrestoredCause(found);
    ports.writeStderr(
      `loom(pi): evidence recorder: Pi spilled this Bash output (${spill.bytes} bytes) to ${spill.path}, but it could not be read back whole (${cause}); only its kept tail was recorded\n`,
    );
    return { event, cut: `Pi moved its long output to a file, which could not be read back whole (${cause})` };
  }
  const saveError = piTruncatedOutputSaveError(event);
  if (saveError !== null) {
    ports.writeStderr(
      `loom(pi): evidence recorder: Pi could not save this truncated Bash output to a file (${saveError}); only its kept tail was recorded\n`,
    );
    return { event, cut: `Pi could not save its truncated long output to a file (${saveError})` };
  }
  return { event, cut: null };
}

/** The call recorded, or the helper receipt lost because it could not be: the child was told that its helper succeeded. */
function recorded(target: EvidenceTarget, call: HarnessToolCall, ports: PiEvidenceRecorderPorts): MintedEvidence {
  try {
    return recordToolEvidence(target, call, ports);
  } catch (error) {
    ports.writeStderr(unexpectedFailure(error));
    return { events: [], unreadReceipts: unstoredReceipts(call, messageOf(error), (word) => ports.isEngineCli(call.cwd, word)) };
  }
}

/**
 * The per-process recorder over this process's child write grants. It owns
 * only diagnostic bookkeeping: which sessions are Loom children, and which
 * (session, reason) pairs were already explained.
 */
export function createPiEvidenceRecorder(
  grants: PiChildWriteGrants,
  ports: PiEvidenceRecorderPorts = productionPorts,
): PiEvidenceRecorder {
  const childSessions = new Set<string>();
  const explained = new Set<string>();

  const explain = (session: string, reason: PiEvidenceNoRecordReason): void => {
    // A plain session with no grant is no Loom child: nothing was lost.
    if (reason === "no-grant" && !childSessions.has(session)) return;
    const key = `${session}\u0000${reason}`;
    if (explained.has(key)) return;
    explained.add(key);
    ports.writeStderr(
      `loom(pi): evidence recorder: nothing recorded for session ${session} (${reason}) — ${NO_RECORD_EXPLANATION[reason]}\n`,
    );
  };

  return Object.freeze({
    observeAgentStart: (event, ctx) => {
      const session = ctx.sessionManager.getSessionId();
      if (session !== undefined && piChildAgentIdentity(event.systemPrompt) !== null) childSessions.add(session);
    },
    recordToolResult: (event, ctx) => {
      const raw = childSessionKey(ctx);
      try {
        const session = parseSessionId(raw);
        // An unparseable session id can never have activated a grant.
        const decision: PiEvidenceTargetDecision = session === null
          ? { kind: "no-record", reason: "no-grant" }
          : piEvidenceTarget(grants.active.get(raw), grants.rejectedSessions.has(raw), session);
        if (decision.kind === "no-record") {
          explain(raw, decision.reason);
          return NOTHING_MINTED;
        }
        const restored = restoredBashEvent(event, ports);
        const minted = recorded(decision, piToolCall(restored.event, ctx.cwd), ports);
        return restored.cut === null
          ? minted
          : { events: minted.events, unreadReceipts: withCutOutput(minted.unreadReceipts, restored.cut) };
      } catch (error) {
        ports.writeStderr(unexpectedFailure(error));
        return NOTHING_MINTED;
      }
    },
  });
}

/**
 * One child's epoch, read back from the parent's own ledger (FR-035). The
 * child's grant identity is recomputed from the slot's grant token by the
 * same derivation consumption used (`piGrantedAgentId`). A ledger that cannot
 * be read, or a token that names no identity, is `unreadable` — never an
 * empty epoch.
 */
export function piChildEvidence(
  parentSession: SessionId,
  slotToken: string,
  agentType: AgentType,
  registry: Pick<SessionRegistry, "readEvidence"> = fsSessionRegistry,
): LedgerObservation {
  const agentId = piGrantedAgentId(slotToken);
  return agentId === null
    ? { kind: "unreadable", reason: "the slot's write-grant token names no grant identity" }
    : piEpochEvidence(parentSession, agentId, agentType, registry);
}

/** The epoch of the child with this grant identity: what its parent reads back, and what the child reads of itself (ADR-0216). */
export function piEpochEvidence(
  parentSession: SessionId,
  agentId: AgentId,
  agentType: AgentType,
  registry: Pick<SessionRegistry, "readEvidence"> = fsSessionRegistry,
): LedgerObservation {
  try {
    return { kind: "read", events: eventsForEpoch(registry.readEvidence(parentSession), epochOf(agentId, agentType)) };
  } catch (error) {
    return { kind: "unreadable", reason: messageOf(error) };
  }
}
