/**
 * The decisions of a program that issues a fixed roster of slots, one child each
 * and one retry each (functional core: no I/O): what a slot needs next, where the
 * whole run stands, and the two requests a slot has. Shared by the
 * `security-verification` program (ADR-0067) and the `architecture-panel` one
 * (ADR-0213); `handlers/helpers/programs/two-attempt-program.ts` performs the
 * effect a decision names.
 *
 * Every decision is recomputed from the run directory on every drive, so nothing
 * about one needs a checkpoint.
 */
import { match } from "ts-pattern";
import type { OrchestrationProgram } from "./orchestration-contract/programs";
import type { LoomAgentName } from "./model-profiles";
import {
  parseAgentRosterSlot,
  parseStoredAgentRequestAuthorityForAttempt,
  rosterSlotErrorMessages,
  sameAgentRequestAuthority,
  type AgentRequestAuthority,
  type AgentRosterSlot,
  type AgentRosterSlotIdentities,
  type DomainResult,
} from "./orchestration-contract";
import { failure, success } from "./orchestration-contract/identity";

/** What the run directory holds for one attempt of a slot. */
export type AttemptEvidence =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "capture-rejected"; diagnostic: string }>
  | Readonly<{ kind: "captured"; text: string; digest: string }>;

/** An answer the program admitted, and the digest of the bytes it was read from. */
type Admitted<Answer> = Readonly<{ answer: Answer; digest: string }>;

/** What one slot needs next. An attempt-2 retry exists only because attempt 1
 *  was refused, so its diagnostic is present by construction: the awaiting
 *  cases are the two attempts, not one case with a nullable field. */
export type SlotDecision<Answer> =
  | Readonly<{ kind: "awaiting"; attempt: 1; diagnostic: null }>
  | Readonly<{ kind: "awaiting"; attempt: 2; diagnostic: string }>
  | (Readonly<{ kind: "admitted"; attempt: 1 | 2 }> & Admitted<Answer>)
  | Readonly<{ kind: "blocked"; message: string }>;

/** The program's own reading of one captured answer. */
export type AdmitAnswer<Answer> = (text: string) => DomainResult<Answer, string>;

/** An attempt's outcome: an admitted answer, or the diagnostic that refused it. */
function judgeAttempt<Answer>(
  admit: AdmitAnswer<Answer>,
  evidence: Exclude<AttemptEvidence, { kind: "absent" }>,
): DomainResult<Admitted<Answer>, string> {
  return match(evidence)
    .returnType<DomainResult<Admitted<Answer>, string>>()
    .with({ kind: "capture-rejected" }, ({ diagnostic }) => failure(`capture rejected: ${diagnostic}`))
    .with({ kind: "captured" }, ({ text, digest }) => {
      const admitted = admit(text);
      return admitted.ok ? success({ answer: admitted.value, digest }) : admitted;
    })
    .exhaustive();
}

/**
 * One slot's next step, from its two attempts' durable evidence: attempt 1 is
 * awaited until it lands; a refused attempt 1 gets exactly one retry, told why;
 * a refused attempt 2 blocks the run. `name` says whose slot it is.
 */
export function decideSlot<Answer>(
  name: string,
  admit: AdmitAnswer<Answer>,
  first: AttemptEvidence,
  retry: AttemptEvidence,
): SlotDecision<Answer> {
  if (first.kind === "absent") return { kind: "awaiting", attempt: 1, diagnostic: null };
  const judgedFirst = judgeAttempt(admit, first);
  if (judgedFirst.ok) return { kind: "admitted", attempt: 1, ...judgedFirst.value };
  if (retry.kind === "absent") return { kind: "awaiting", attempt: 2, diagnostic: judgedFirst.error };
  const judgedRetry = judgeAttempt(admit, retry);
  return judgedRetry.ok
    ? { kind: "admitted", attempt: 2, ...judgedRetry.value }
    : { kind: "blocked", message: `${name} exhausted its retry: ${judgedRetry.error}` };
}

/** One slot still owed a spawn: an attempt-1 spawn has no rejection to name,
 *  an attempt-2 spawn always has the one that justifies it. */
export type OwedAttempt<Slot> =
  | Readonly<{ slot: Slot; attempt: 1; diagnostic: null }>
  | Readonly<{ slot: Slot; attempt: 2; diagnostic: string }>;

/** One slot whose answer was admitted, and the attempt that gave it. */
export type AdmittedSlot<Slot, Answer> = Readonly<{ slot: Slot; attempt: 1 | 2 }> & Admitted<Answer>;

/** Where a whole run stands: spawns still owed, a terminal block, or every slot
 *  admitted. A blocked slot blocks the run, which can never be complete without
 *  it, so it takes precedence over spawns still owed. */
export type SlotsProgress<Slot, Answer> =
  | Readonly<{ kind: "awaiting"; slots: readonly OwedAttempt<Slot>[] }>
  | Readonly<{ kind: "blocked"; messages: readonly string[] }>
  | Readonly<{ kind: "complete"; admitted: readonly AdmittedSlot<Slot, Answer>[] }>;

export function foldSlotsProgress<Slot, Answer>(
  decisions: readonly Readonly<{ slot: Slot; decision: SlotDecision<Answer> }>[],
): SlotsProgress<Slot, Answer> {
  const blocked = decisions.flatMap(({ decision }) => decision.kind === "blocked" ? [decision.message] : []);
  if (blocked.length > 0) return { kind: "blocked", messages: blocked };
  const awaiting = decisions.flatMap(({ slot, decision }): OwedAttempt<Slot>[] => {
    if (decision.kind !== "awaiting") return [];
    return decision.attempt === 1
      ? [{ slot, attempt: 1, diagnostic: null }]
      : [{ slot, attempt: 2, diagnostic: decision.diagnostic }];
  });
  if (awaiting.length > 0) return { kind: "awaiting", slots: awaiting };
  return {
    kind: "complete",
    admitted: decisions.flatMap(({ slot, decision }) =>
      decision.kind === "admitted" ? [{ slot, attempt: decision.attempt, answer: decision.answer, digest: decision.digest }] : []),
  };
}

/** The request ids of a slot's two attempts. */
export const slotRequestIds = (slotId: string): readonly [string, string] => [`${slotId}:1`, `${slotId}:2`];

/** Who a program issues its slots to. */
export type SlotIssuer = Readonly<{ runId: string; program: OrchestrationProgram; role: LoomAgentName }>;

/** A slot's two request identities, as its program mints them; profile and
 *  binding are the catalog's. */
export function slotIdentities(
  issuer: SlotIssuer,
  slotId: string,
  contextDigests: readonly [string, string],
): AgentRosterSlotIdentities {
  const [first, retry] = slotRequestIds(slotId);
  const identity = <Attempt extends 1 | 2>(attempt: Attempt, requestId: string, contextDigest: string) => ({
    ...issuer,
    requestId,
    slotId,
    attempt,
    contextDigest,
    outputSlot: `transcripts/${slotId}/attempt-${attempt}.raw`,
  });
  return [identity(1, first, contextDigests[0]), identity(2, retry, contextDigests[1])];
}

/**
 * A slot's requests as HISTORY (ADR-0023): when its attempt-1 request is on
 * record, both attempts carry the recorded profile, bindings and Skill — the
 * retry is read from the same issuance — and the recorded attempt 1 must be
 * exactly the request this slot's identity derives. Re-minting a recorded slot
 * would compare today's catalog with the recorded one and strand the run.
 */
export function recordedSlot(
  identities: AgentRosterSlotIdentities,
  recorded: AgentRequestAuthority,
): DomainResult<AgentRosterSlot, string> {
  const fromRecord = { modelProfile: recorded.modelProfile, harnessBinding: recorded.harnessBinding, requiredSkill: recorded.requiredSkill };
  const first = parseStoredAgentRequestAuthorityForAttempt({ ...identities[0], ...fromRecord }, 1);
  const retry = parseStoredAgentRequestAuthorityForAttempt({ ...identities[1], ...fromRecord }, 2);
  if (!first.ok || !retry.ok) return failure(`recorded request ${recorded.requestId} cannot be read back`);
  if (!sameAgentRequestAuthority(first.value, recorded)) {
    return failure(`recorded request ${recorded.requestId} differs from its slot's deterministic request`);
  }
  const slot = parseAgentRosterSlot(first.value, retry.value);
  return slot.ok ? success(slot.value) : failure(rosterSlotErrorMessages(slot.error).join("; "));
}
