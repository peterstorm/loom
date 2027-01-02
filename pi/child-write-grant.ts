/**
 * Child write grants: the Pi child side of a scoped write capability.
 *
 * Each Pi subagent is a separate `pi --no-session` process. Parent-session
 * roster entries therefore cannot authorize child Edit/Write calls. A child
 * consumes the one-time capability injected into its own task and binds its
 * own session before the first model turn; a child whose grant was rejected
 * keeps direct edits and commands blocked for the rest of its session. This module owns
 * that per-process registry, the activation, and both halves of the binding's
 * cleanup-authority lifecycle as pure decisions: what a rejected activation's
 * partial binding still owes (`rejectedChildWriteGrantDebt`), and a bound
 * binding's authority as a durable claims ledger (`childBindingClaims`) whose
 * release shutdown maps back to what the binding still owes
 * (`retainedChildWriteGrant`). The activation reaches the session registry,
 * the pointer lease and stderr only through `PiChildWriteGrantPorts`, so both
 * halves run against in-memory fakes.
 */

import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import {
  bindSessionTaskGraphPointer,
  currentHostIdentity,
  fsSessionRegistry,
  parseAgentId,
  parseSessionId,
  type SessionId,
  type SessionTaskGraphPointerBinding,
} from "../engine/src/machine";
import type { AgentId } from "../engine/src/machine/evidence";
import type { PiEvidenceLedgerAddress } from "../engine/src/machine/harness-tool-call-types";
import { consumePiWriteGrant, isPhaseGrantTaskId, type StopReceiptKey } from "./write-grant";
import type { AttemptWriteTree, CallerWriteMode } from "../engine/src/core/block-direct-edits";
import { holdsWriteGrant } from "../engine/src/core/pi-write-grant-marker";
import { callerWriteModeOf } from "../engine/src/handlers/attestation-mode";
import { observeAttemptWriteTree } from "../engine/src/orchestration/attempt-code-root";
import { StateManager } from "../engine/src/state-manager";
import { PHASE_AGENT_MAP } from "../engine/src/core/agent-catalog-projections";
import type { Phase } from "../engine/src/types";
import { describeCause } from "../engine/src/utils/describe-cause";
import type { ResolvedBaseDirectory } from "../engine/src/utils/no-follow-fs";
import { cleanupFailureSuffix, runPiCleanupActions } from "./cleanup-actions";
import type { DurableSpawnClaims, RosterClaim } from "./spawn-claims";

/** What a consumed grant was given for, with the TaskGraph it names. */
export type GrantedWork =
  /** An implementation Task: the edit guard reads its attestation mode there (ADR-0085). */
  | Readonly<{ kind: "task"; taskId: string; taskGraphPath: string }>
  /** The phase the granted agent ends (ADR-0216). */
  | Readonly<{ kind: "phase"; phase: Phase; agent: string; taskGraphPath: string }>
  /** A phase grant of an agent that ends no phase, such as a panel's. */
  | Readonly<{ kind: "none" }>;

type ActiveChildWriteGrantScope = Readonly<{
  scopeDirs?: readonly string[];
  /** The consumed grant's authorizing cwd, re-minted at consumption (ADR-0116). */
  grantCwd?: ResolvedBaseDirectory;
  /** The parent ledger address the consumed grant carried (AD-8): where this
   *  child's evidence recorder appends. Absent when the parent issued none. */
  evidenceLedger?: PiEvidenceLedgerAddress;
}>;

/** Scoped write policy plus exact outstanding child cleanup authority. */
export type ActiveChildWriteGrant = ActiveChildWriteGrantScope & (
  | Readonly<{ kind: "active"; agentId: AgentId; pointerBinding: SessionTaskGraphPointerBinding; work: GrantedWork; stopReceiptKey?: StopReceiptKey }>
  | Readonly<{ kind: "roster-cleanup-pending"; agentId: AgentId; pointerBinding: null }>
  | Readonly<{ kind: "pointer-cleanup-pending"; agentId: null; pointerBinding: SessionTaskGraphPointerBinding }>
);

/** The child grants one Pi process holds, keyed by `childSessionKey`. */
export type PiChildWriteGrants = Readonly<{
  active: Map<string, ActiveChildWriteGrant>;
  /** Sessions whose grant was rejected, each with why: their direct edits and their commands stay blocked. */
  rejectedSessions: Map<string, string>;
}>;

export const createPiChildWriteGrants = (): PiChildWriteGrants => Object.freeze({
  active: new Map<string, ActiveChildWriteGrant>(),
  rejectedSessions: new Map<string, string>(),
});

/** The key a session's grant or rejection is kept and looked up under: its raw id, or one that does not parse where it has none. */
export const childSessionKey = (ctx: Readonly<{ sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>): string =>
  ctx.sessionManager.getSessionId() ?? "";

/** The type of the message that tells a child its write grant was rejected. */
export const WRITE_GRANT_ERROR = "loom-write-grant-error";

const PI_AGENT_ID_MARKER = /<!-- LOOM_PI_AGENT_ID:([a-z0-9-]+) -->/g;

/** The refusal of a direct edit of a session whose grant was rejected, by why it was; null for any other session. */
export function rejectedChildWriteGrantBlock(rejection: string | undefined): Readonly<{ block: true; reason: string }> | null {
  return rejection === undefined
    ? null
    : { block: true, reason: `Loom Pi write grant was rejected for this session (${rejection}); direct edits remain blocked.` };
}

/** The refusal of every command of a child whose grant was rejected, by why it was. */
export const rejectedGrantCommandRefusal = (rejection: string): string =>
  `BLOCKED: this session's Loom write grant was rejected when it started (${rejection}), so Loom cannot tell which Task it works on. ` +
  "Its commands stay blocked, as its edits do, and no retry changes that. " +
  "Stop here, and say in your final answer that the write grant was rejected, so that the orchestrator starts the Task again.";

/** The Loom agent identity a child's rendered system prompt carries, or null
 *  unless it carries exactly one. A session with one is a Loom subagent child. */
export function piChildAgentIdentity(systemPrompt: string): string | null {
  PI_AGENT_ID_MARKER.lastIndex = 0;
  const matches = [...systemPrompt.matchAll(PI_AGENT_ID_MARKER)];
  return matches.length === 1 ? matches[0][1] : null;
}

function piSystemAgentIdentity(systemPrompt: string): string {
  const identity = piChildAgentIdentity(systemPrompt);
  if (identity === null) throw new Error("child system prompt must contain exactly one Loom Pi agent identity");
  return identity;
}

/** The I/O one child activation performs, injectable so the rollback and
 *  cleanup-pending lifecycle runs against in-memory fakes. */
export type PiChildWriteGrantPorts = Readonly<{
  markActive: (sessionId: SessionId, agentId: AgentId) => Promise<void>;
  removeActive: (sessionId: SessionId, agentId: AgentId) => Promise<void>;
  bindPointer: (sessionId: SessionId, taskGraphPath: string) => Promise<SessionTaskGraphPointerBinding>;
  writeStderr: (line: string) => void;
}>;

const productionPiChildWriteGrantPorts: PiChildWriteGrantPorts = Object.freeze({
  // The child's own process hosts its roster entry: once it exits, the entry is judged gone (ADR-0123).
  markActive: (sessionId: SessionId, agentId: AgentId) => fsSessionRegistry.markActive(sessionId, agentId, currentHostIdentity()),
  removeActive: (sessionId: SessionId, agentId: AgentId) => fsSessionRegistry.removeActive(sessionId, agentId),
  bindPointer: (sessionId: SessionId, taskGraphPath: string) => bindSessionTaskGraphPointer(sessionId, taskGraphPath),
  writeStderr: (line: string): void => { process.stderr.write(line); },
});

/** The roster entry a failed activation had already written. */
type PartialChildBinding = Readonly<{ sessionId: SessionId; agentId: AgentId }>;

/** A rejected activation's outstanding cleanup authority, keyed by the child
 *  session the shell stores it under. */
export type RejectedChildWriteGrantDebt = Readonly<{
  sessionId: SessionId;
  grant: Extract<ActiveChildWriteGrant, { kind: "roster-cleanup-pending" }>;
}>;

/**
 * What a rejected activation still owes: when its partial roster entry could
 * not be removed, that entry stays as `roster-cleanup-pending` authority so
 * shutdown retries it; a clean (or never-made) partial binding owes nothing.
 * Pure; the shell stores the answer under the session it names. A failed bind
 * leaves no pointer lease, so the roster entry is the only debt this half of
 * the lifecycle can hold.
 */
export function rejectedChildWriteGrantDebt(
  partial: PartialChildBinding | null,
  cleanupErrors: readonly string[],
): RejectedChildWriteGrantDebt | null {
  return partial !== null && cleanupErrors.length > 0
    ? {
        sessionId: partial.sessionId,
        grant: { kind: "roster-cleanup-pending", agentId: partial.agentId, pointerBinding: null },
      }
    : null;
}

function grantedWork({ agent, taskId, taskGraphPath }: Readonly<{ agent: string; taskId: string; taskGraphPath: string }>): GrantedWork {
  if (!isPhaseGrantTaskId(taskId)) return { kind: "task", taskId, taskGraphPath };
  const phase = PHASE_AGENT_MAP[agent];
  return phase === undefined ? { kind: "none" } : { kind: "phase", phase, agent, taskGraphPath };
}

/** The implementation Task an active grant was given for, or null. */
export const grantedTaskOf = (grant: ActiveChildWriteGrant | undefined): Extract<GrantedWork, { kind: "task" }> | null =>
  grant?.kind === "active" && grant.work.kind === "task" ? grant.work : null;

/**
 * Consume the write grant injected into this child's task and bind the child
 * session to it. A rejected grant marks the session rejected, removes any
 * roster entry the partial binding made (retaining it as cleanup debt when
 * that removal fails), and answers a hidden diagnostic message; a prompt
 * without a grant marker is untouched.
 */
export async function activatePiChildWriteGrant(
  event: Readonly<{ prompt: string; systemPrompt: string }>,
  ctx: Readonly<{ cwd: string; sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>,
  grants: PiChildWriteGrants,
  ports: PiChildWriteGrantPorts = productionPiChildWriteGrantPorts,
): Promise<BeforeAgentStartEventResult | undefined> {
  // The one mutable cell: set between the roster write and the binding that
  // completes it, read only by the rejection arm below.
  let partialBinding: PartialChildBinding | null = null;
  try {
    if (!holdsWriteGrant(event.prompt)) return;
    const childAgent = piSystemAgentIdentity(event.systemPrompt);
    const grant = consumePiWriteGrant(event.prompt, ctx.cwd, childAgent);
    if (!grant) return;
    const sessionId = parseSessionId(childSessionKey(ctx));
    const agentId = parseAgentId(grant.agentId);
    if (!sessionId || !agentId) throw new Error("child session or grant agent identity is invalid");
    await ports.markActive(sessionId, agentId);
    partialBinding = { sessionId, agentId };
    const pointerBinding = await ports.bindPointer(sessionId, grant.taskGraphPath);
    grants.active.set(sessionId, {
      kind: "active",
      agentId,
      pointerBinding,
      scopeDirs: grant.scopeDirs,
      grantCwd: grant.cwd,
      work: grantedWork(grant),
      stopReceiptKey: grant.stopReceiptKey,
      ...(grant.evidenceLedger === null ? {} : { evidenceLedger: grant.evidenceLedger }),
    });
    partialBinding = null;
    ports.writeStderr(`loom(pi): activated child write grant for ${grant.taskId}/${sessionId}\n`);
  } catch (error) {
    return rejectChildWriteGrant(error, partialBinding, childSessionKey(ctx), grants, ports);
  }
  return undefined;
}

async function rejectChildWriteGrant(
  error: unknown,
  partial: PartialChildBinding | null,
  rejectedSession: string,
  grants: PiChildWriteGrants,
  ports: PiChildWriteGrantPorts,
): Promise<BeforeAgentStartEventResult> {
  const reason = describeCause(error);
  // Also an id that does not parse, which may be why the grant was rejected.
  grants.rejectedSessions.set(rejectedSession, reason);
  const cleanupErrors: readonly string[] = partial === null
    ? Object.freeze([])
    : await runPiCleanupActions([{
        label: `remove partial child roster entry ${partial.agentId}`,
        run: () => ports.removeActive(partial.sessionId, partial.agentId),
      }]);
  for (const cleanupError of cleanupErrors) {
    ports.writeStderr(`loom(pi): child write-grant cleanup failed: ${cleanupError}\n`);
  }
  const debt = rejectedChildWriteGrantDebt(partial, cleanupErrors);
  if (debt !== null) grants.active.set(debt.sessionId, debt.grant);
  const message = `loom(pi): child write grant rejected — edits and commands remain blocked: ${reason}${cleanupFailureSuffix(cleanupErrors)}`;
  ports.writeStderr(message + "\n");
  return {
    message: { customType: WRITE_GRANT_ERROR, content: message, display: false },
  };
}

/**
 * The cleanup authority a child binding holds, as a durable claims ledger of
 * its own: its roster entry (by bare id) and its pointer lease. It holds no
 * grant — the child consumed its grant at activation, and the parent revokes
 * what it issued — so shutdown releases it by the ledger's one plan and ports.
 */
export function childBindingClaims(binding: ActiveChildWriteGrant): DurableSpawnClaims<RosterClaim> {
  return Object.freeze({
    grants: Object.freeze([]),
    roster: Object.freeze(binding.agentId === null ? [] : [Object.freeze({ rosterId: binding.agentId })]),
    pointer: binding.pointerBinding,
  });
}

/**
 * What a child binding still owes once shutdown released part of it, given
 * what the ledger's remaining-debt rule says its claims still owe
 * (`remainingDurableClaims` over `childBindingClaims`): the roster entry and
 * pointer lease still owed stay as cleanup authority, in the variant that
 * names exactly them, and a binding with nothing left is retired (`null`).
 * Pure; the shell stores the answer.
 */
export function retainedChildWriteGrant(
  binding: ActiveChildWriteGrant,
  owed: DurableSpawnClaims<RosterClaim>,
): ActiveChildWriteGrant | null {
  const agentId = binding.agentId !== null && owed.roster.some(({ rosterId }) => rosterId === binding.agentId)
    ? binding.agentId
    : null;
  const pointerBinding = binding.pointerBinding !== null && owed.pointer === binding.pointerBinding
    ? binding.pointerBinding
    : null;
  // Only an active binding can owe both.
  if (binding.kind === "active" && agentId !== null && pointerBinding !== null) return binding;
  const { scopeDirs, grantCwd, evidenceLedger } = binding;
  const scope: ActiveChildWriteGrantScope = { scopeDirs, grantCwd, evidenceLedger };
  if (agentId !== null) {
    return { ...scope, kind: "roster-cleanup-pending", agentId, pointerBinding: null };
  }
  if (pointerBinding !== null) {
    return { ...scope, kind: "pointer-cleanup-pending", agentId: null, pointerBinding };
  }
  return null;
}

/** The worktree of the Task a child's active grant was bound to (ADR-0167); `undefined` when the Task shares the main tree or the grant names none. */
export function grantAttemptTree(grant: ActiveChildWriteGrant | undefined): AttemptWriteTree | undefined {
  const task = grantedTaskOf(grant);
  if (task === null) return undefined;
  const graph = StateManager.fromPath(task.taskGraphPath);
  return graph === null
    ? { kind: "unresolved", reason: `the TaskGraph ${task.taskGraphPath} is gone` }
    : observeAttemptWriteTree(graph, task.taskId);
}

/**
 * The write mode of the Task a child's active grant was bound to (ADR-0085),
 * read from the TaskGraph the grant names, or `undefined` for a phase grant,
 * a cleanup-pending entry or an ungranted session.
 */
export function grantCallerWriteMode(
  grant: ActiveChildWriteGrant | undefined,
  modeOf: typeof callerWriteModeOf = callerWriteModeOf,
): CallerWriteMode | undefined {
  const task = grantedTaskOf(grant);
  if (task === null) return undefined;
  return modeOf(task.taskId, () => new StateManager(task.taskGraphPath), `write grant ${task.taskId}`);
}

/** What a session's grant says of the attempt it works on, for the guard of its commands (ADR-0221). */
export type ChildAttemptAuthority =
  /** It works on none: no grant, one for a phase's or a panel's document, or one that has ended and only owes its cleanup. */
  | Readonly<{ kind: "no-attempt" }>
  | Readonly<{ kind: "implementation"; caller: CallerWriteMode }>
  /** Its grant was rejected, for this reason, so which Task it works on is not known. */
  | Readonly<{ kind: "refused"; reason: string }>;

/**
 * The attempt authority of `session`. A rejection is read from the rejected
 * sessions alone: a cleanup-pending entry is left by a rejected activation and
 * by an attempt that ended, so it proves neither.
 */
export function childAttemptAuthority(
  grants: PiChildWriteGrants,
  session: string,
  modeOf: typeof callerWriteModeOf = callerWriteModeOf,
): ChildAttemptAuthority {
  const reason = grants.rejectedSessions.get(session);
  if (reason !== undefined) return { kind: "refused", reason };
  const caller = grantCallerWriteMode(grants.active.get(session), modeOf);
  return caller === undefined ? { kind: "no-attempt" } : { kind: "implementation", caller };
}
