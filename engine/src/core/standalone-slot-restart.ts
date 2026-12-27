/**
 * A restarted slot of a standalone review (ADR-0204): a reviewer or verifier
 * whose two attempts were both refused gets a fresh slot in the same run.
 *
 * The fresh slot is the replaced one's identity with `:restart-<n>` after it,
 * on the slot and on both its requests, `n` counting that slot's restarts. So
 * who got a fresh slot, and how often, is readable from the ids alone. The
 * frozen roster never changes; the roster in force is that one with the run's
 * recorded restarts put in place, in the order they were recorded.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { readDenseDataArray, readExactDataRecord } from "./orchestration-contract/bytes";
import { reissuedContextPacket, type ContextPacket, type StandaloneReviewerContextPacketV3 } from "./context-packets";
import {
  mintAgentRosterSlot,
  parseAgentRosterSlot,
  parseExactRoster,
  parseRequestId,
  parseSlotId,
  rosterSlotErrorMessages,
  type AgentRequestAuthority,
  type AgentRequestIdentity,
  type AgentRosterSlot,
  type AgentRosterSlotIdentities,
  type DomainResult,
  type ExactRoster,
  type SlotId,
} from "./orchestration-contract";
import { failure, success } from "./orchestration-contract/identity";
import { quoteShellArgument } from "./shell-quoting";

/** What an operator runs to give `run`'s exhausted slots a fresh one. */
export const restartCommand = (runsRoot: string, run: string): string =>
  `helper orchestration restart --runs-root ${quoteShellArgument(runsRoot)} --run ${quoteShellArgument(run)}`;

/** The most fresh slots one slot may be given; every read of a run's records is bounded by it. */
export const MAX_SLOT_RESTARTS = 16;

const RESTART_SUFFIX = /:restart-([1-9]\d?)$/u;

/** A slot or request id as it was before any restart. */
export const baseIdentity = (id: string): string => id.replace(RESTART_SUFFIX, "");

/** How often the slot `id` names was restarted. */
export const slotRestarts = (id: string): number => Number(RESTART_SUFFIX.exec(id)?.[1] ?? 0);

const restartedIdentity = (id: string, restarts: number): string => `${baseIdentity(id)}:restart-${restarts}`;

/** Where one attempt stands among all attempts of its slot, those of its restarts included: a later one is larger. */
export const slotAttemptOrder = ({ slotId, attempt }: Readonly<{ slotId: string; attempt: number }>): number => slotRestarts(slotId) * 2 + attempt;

/** Whether `one` was asked after `other` of the same slot, its restarts included. */
export const isLaterAttempt = (one: Readonly<{ slotId: string; attempt: number }>, other: Readonly<{ slotId: string; attempt: number }>): boolean =>
  baseIdentity(one.slotId) === baseIdentity(other.slotId) && slotAttemptOrder(one) > slotAttemptOrder(other);

/** One recorded restart: the slot it replaced, and the fresh one as it was minted. */
export type SlotRestart = Readonly<{
  schemaVersion: 1;
  kind: "standalone-slot-restart";
  replaced: SlotId;
  slot: AgentRosterSlot;
}>;

/** What a restart of `replaced` by `slot` writes. */
export const slotRestartRecord = (replaced: Readonly<{ slotId: SlotId }>, slot: AgentRosterSlot): SlotRestart =>
  Object.freeze({ schemaVersion: 1, kind: "standalone-slot-restart", replaced: replaced.slotId, slot });

/** The identities a fresh slot for `slot` is minted from, over the digests of its two packets; or why it is given none. */
export function restartedSlotIdentities(slot: AgentRosterSlot, contexts: readonly [string, string]): DomainResult<AgentRosterSlotIdentities, string> {
  const restarts = slotRestarts(slot.slotId) + 1;
  if (restarts > MAX_SLOT_RESTARTS) {
    return failure(`slot ${baseIdentity(slot.slotId)} was restarted ${MAX_SLOT_RESTARTS} times, the most one run allows; start a new review`);
  }
  const slotId = restartedIdentity(slot.slotId, restarts);
  const identity = <Attempt extends 1 | 2>({ runId, requestId, program, role, attempt }: AgentRequestAuthority<Attempt>, contextDigest: string): AgentRequestIdentity<Attempt> => ({
    runId, requestId: restartedIdentity(requestId, restarts), slotId, program, role, attempt, contextDigest,
    outputSlot: `transcripts/${slotId}/attempt-${attempt}.raw`,
  });
  return success([identity(slot.attempts[0], contexts[0]), identity(slot.attempts[1], contexts[1])]);
}

/** A packet a review's or its panel's request was issued with. */
type AskedPacket = ContextPacket | StandaloneReviewerContextPacketV3;

/** `slot` restarted over `asked`, the packets of its two attempts: what to record, and the packets of the fresh slot, which ask the same. */
export function restartOfSlot(
  slot: AgentRosterSlot,
  asked: readonly [AskedPacket, AskedPacket],
): DomainResult<Readonly<{ restart: SlotRestart; packets: readonly [AskedPacket, AskedPacket] }>, string> {
  const identities = restartedSlotIdentities(slot, [asked[0].digest, asked[1].digest]);
  if (!identities.ok) return identities;
  const [first, retry] = identities.value;
  const firstPacket = askedAgain(asked[0], first.requestId);
  if (!firstPacket.ok) return firstPacket;
  const retryPacket = askedAgain(asked[1], retry.requestId);
  if (!retryPacket.ok) return retryPacket;
  const fresh = mintAgentRosterSlot({ ...first, contextDigest: firstPacket.value.digest }, { ...retry, contextDigest: retryPacket.value.digest });
  return fresh.ok
    ? success({ restart: slotRestartRecord(slot, fresh.value), packets: [firstPacket.value, retryPacket.value] })
    : failure(rosterSlotErrorMessages(fresh.error).join("; "));
}

function askedAgain(packet: AskedPacket, requestId: string): DomainResult<AskedPacket, string> {
  const id = parseRequestId(requestId);
  if (!id.ok) return failure(id.error.message);
  const reissued = reissuedContextPacket(packet, id.value);
  return reissued.ok ? reissued : failure(reissued.error.message);
}

const malformed = (reason: string): DomainResult<never, string> => failure(`slot restart is malformed: ${reason}`);

/** The slot one stored restart records, its two requests read as they were minted. */
function recordedSlot(raw: unknown): DomainResult<AgentRosterSlot, string> {
  const slot = readExactDataRecord(raw, ["slotId", "attempts"], "fresh slot");
  if (!slot.ok) return malformed(slot.error.message);
  const attempts = readDenseDataArray(slot.value.attempts, "fresh slot attempts");
  if (!attempts.ok) return malformed(attempts.error.message);
  const parsed = parseAgentRosterSlot(attempts.value[0], attempts.value[1]);
  return parsed.ok ? parsed : malformed(parsed.error.violations.map(({ kind }) => kind).join(", "));
}

/** Read one stored restart. The fresh slot and both its requests must be the next restart of the slot it replaced. */
export function parseSlotRestart(raw: unknown): DomainResult<SlotRestart, string> {
  const record = readExactDataRecord(raw, ["schemaVersion", "kind", "replaced", "slot"], "record");
  if (!record.ok) return malformed(record.error.message);
  if (record.value.schemaVersion !== 1 || record.value.kind !== "standalone-slot-restart") return malformed("unknown version or kind");
  const replaced = parseSlotId(record.value.replaced);
  if (!replaced.ok) return malformed(replaced.error.message);
  const slot = recordedSlot(record.value.slot);
  if (!slot.ok) return slot;
  const { slotId, attempts } = slot.value;
  const restarts = slotRestarts(replaced.value) + 1;
  return slotId === restartedIdentity(replaced.value, restarts) && attempts.every(({ requestId }) => slotRestarts(requestId) === restarts)
    ? success(slotRestartRecord({ slotId: replaced.value }, slot.value))
    : failure(`slot restart does not follow ${replaced.value}`);
}

/** `roster` with those of `restarts` that are its program's put in place, in the order they were recorded. */
export function withSlotRestarts(roster: ExactRoster, restarts: readonly SlotRestart[]): DomainResult<ExactRoster, string> {
  let inForce = roster;
  for (const [index, { replaced, slot }] of restarts.entries()) {
    const { program, role } = slot.attempts[0];
    if (program !== roster.program) continue;
    if (inForce.byId.get(replaced)?.attempts[0].role !== role) return failure(`slot restart ${index + 1} replaces ${replaced}, which is no ${role} slot of the roster`);
    const next = parseExactRoster(inForce.orderedSlots.map((entry) => entry.slotId === replaced ? slot : entry));
    if (!next.ok) return failure(`slot restart ${index + 1} breaks the roster: ${next.error.violations.map(({ kind }) => kind).join(", ")}`);
    inForce = next.value;
  }
  return success(inForce);
}

/** A slot as a reader knows it: a reviewer by its role, a verifier by its lens. */
export type NamedSlot = Readonly<{ slotId: string; role: string; lens?: string }>;

/** One restarted slot as a result and its summary say it. */
export type RestartedSlot = Readonly<{ slot_id: string; role: string; lens?: string; restarts: number }>;

/** The slots of `slots` that were restarted, and how often. */
export const restartedSlots = (slots: readonly NamedSlot[]): readonly RestartedSlot[] =>
  Object.freeze(slots.flatMap(({ slotId, ...name }) => {
    const restarts = slotRestarts(slotId);
    return restarts === 0 ? [] : [Object.freeze({ slot_id: slotId, ...name, restarts })];
  }));

/** Each restarted slot and how often, in words: "code-reviewer (once), review-verifier-agent, lens intent (2 times)". */
export const describeRestartedSlots = (slots: readonly RestartedSlot[]): string =>
  slots.map(({ role, lens, restarts }) =>
    `${role}${lens === undefined ? "" : `, lens ${lens}`} (${restarts === 1 ? "once" : `${restarts} times`})`).join(", ");
