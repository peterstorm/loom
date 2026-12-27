/**
 * A restarted slot of a standalone review (ADR-0204): a reviewer or verifier
 * whose two attempts were both refused gets a fresh slot in the same run.
 *
 * The fresh slot carries the replaced one's identity and its restart count
 * (`orchestration-contract/slot-identity`), so who got a fresh slot, and how
 * often, is readable from the ids alone. The frozen roster never changes; the
 * roster in force is that one with the run's recorded restarts put in place,
 * in the order they were recorded.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { readDenseDataArray, readExactDataRecord } from "./orchestration-contract/bytes";
import { reissuedContextPacket, type ContextPacket, type StandaloneReviewerContextPacketV3 } from "./context-packets";
import {
  baseIdentity,
  mintAgentRosterSlot,
  nonEmpty,
  parseAgentRosterSlot,
  parseExactRoster,
  parseRequestId,
  parseSlotId,
  restartedIdentity,
  rosterSlotErrorMessages,
  slotRestarts,
  type AgentRequestAuthority,
  type AgentRequestIdentity,
  type AgentRosterSlot,
  type AgentRosterSlotIdentities,
  type DomainResult,
  type ExactRoster,
  type NonEmpty,
  type SlotId,
} from "./orchestration-contract";
import { failure, success } from "./orchestration-contract/identity";
import { parseRestartableRefutationPanelAuthority, type RefutationPanelAuthority } from "./panel-authority";
import { quoteShellArgument } from "./shell-quoting";

/** What an operator runs to give `run`'s exhausted slots a fresh one. */
export const restartCommand = (runsRoot: string, run: string): string =>
  `helper orchestration restart --runs-root ${quoteShellArgument(runsRoot)} --run ${quoteShellArgument(run)}`;

/** The most fresh slots one slot may be given. */
export const MAX_SLOT_RESTARTS = 16;

/** The most restarts one run records, over all its slots: every read of a run's records is bounded by it. */
export const MAX_RUN_RESTARTS = 32;

declare const slotRestartBrand: unique symbol;

/** One recorded restart: the slot it replaced, and the fresh one as it was minted. Only `restartOfSlot` and `parseSlotRestart` make one. */
export type SlotRestart = Readonly<{
  [slotRestartBrand]: true;
  schemaVersion: 1;
  kind: "standalone-slot-restart";
  replaced: SlotId;
  slot: AgentRosterSlot;
}>;

/** The one mint of the brand: its callers have shown that `slot` is the next restart of `replaced`. */
const slotRestartRecord = (replaced: SlotId, slot: AgentRosterSlot): SlotRestart =>
  Object.freeze({ schemaVersion: 1, kind: "standalone-slot-restart", replaced, slot }) as SlotRestart;

/** How often a slot was restarted once `slotId` is restarted again; refused past the most one slot may be. */
function nextRestart(slotId: string): DomainResult<number, string> {
  const restarts = slotRestarts(slotId) + 1;
  return restarts > MAX_SLOT_RESTARTS
    ? failure(`slot ${baseIdentity(slotId)} was restarted ${MAX_SLOT_RESTARTS} times, the most one run allows; start a new review`)
    : success(restarts);
}

/** The identities a fresh slot for `slot` is minted from, over the digests of its two packets; or why it is given none. */
export function restartedSlotIdentities(slot: AgentRosterSlot, contexts: readonly [string, string]): DomainResult<AgentRosterSlotIdentities, string> {
  const restarts = nextRestart(slot.slotId);
  if (!restarts.ok) return restarts;
  const slotId = restartedIdentity(slot.slotId, restarts.value);
  const identity = <Attempt extends 1 | 2>({ runId, requestId, program, role, attempt }: AgentRequestAuthority<Attempt>, contextDigest: string): AgentRequestIdentity<Attempt> => ({
    runId, requestId: restartedIdentity(requestId, restarts.value), slotId, program, role, attempt, contextDigest,
    outputSlot: `transcripts/${slotId}/attempt-${attempt}.raw`,
  });
  return success([identity(slot.attempts[0], contexts[0]), identity(slot.attempts[1], contexts[1])]);
}

/** A packet a review's or its panel's request was issued with. */
type AskedPacket = ContextPacket | StandaloneReviewerContextPacketV3;

/**
 * `slot` restarted over `asked`, the packets of its two attempts, in a run that
 * `recorded` those restarts before: what to record, and the packets of the
 * fresh slot, which ask the same. Both limits are refused here, so nothing of
 * a slot past them is ever published.
 */
export function restartOfSlot(
  slot: AgentRosterSlot,
  asked: readonly [AskedPacket, AskedPacket],
  recorded: readonly SlotRestart[],
): DomainResult<Readonly<{ restart: SlotRestart; packets: readonly [AskedPacket, AskedPacket] }>, string> {
  if (recorded.length >= MAX_RUN_RESTARTS) {
    return failure(`this run has restarted ${MAX_RUN_RESTARTS} slots, the most one run allows; start a new review`);
  }
  const identities = restartedSlotIdentities(slot, [asked[0].digest, asked[1].digest]);
  if (!identities.ok) return identities;
  const [first, retry] = identities.value;
  const firstPacket = askedAgain(asked[0], first.requestId);
  if (!firstPacket.ok) return firstPacket;
  const retryPacket = askedAgain(asked[1], retry.requestId);
  if (!retryPacket.ok) return retryPacket;
  const fresh = mintAgentRosterSlot({ ...first, contextDigest: firstPacket.value.digest }, { ...retry, contextDigest: retryPacket.value.digest });
  return fresh.ok
    ? success({ restart: slotRestartRecord(slot.slotId, fresh.value), packets: [firstPacket.value, retryPacket.value] })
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

/** Read one stored restart. The fresh slot and both its requests must be the next restart of the slot it replaced, and one it may be given. */
export function parseSlotRestart(raw: unknown): DomainResult<SlotRestart, string> {
  const record = readExactDataRecord(raw, ["schemaVersion", "kind", "replaced", "slot"], "record");
  if (!record.ok) return malformed(record.error.message);
  if (record.value.schemaVersion !== 1 || record.value.kind !== "standalone-slot-restart") return malformed("unknown version or kind");
  const replaced = parseSlotId(record.value.replaced);
  if (!replaced.ok) return malformed(replaced.error.message);
  const slot = recordedSlot(record.value.slot);
  if (!slot.ok) return slot;
  const next = nextRestart(replaced.value);
  if (!next.ok) return next;
  const { slotId, attempts } = slot.value;
  return slotId === restartedIdentity(replaced.value, next.value) && attempts.every(({ requestId }) => slotRestarts(requestId) === next.value)
    ? success(slotRestartRecord(replaced.value, slot.value))
    : failure(`slot restart does not follow ${replaced.value}`);
}

/** `roster` with the fresh slot of `restart` in the place of the one it replaced; refused when that one is not in it. */
export function withSlotRestart(roster: ExactRoster, { replaced, slot }: SlotRestart): DomainResult<ExactRoster, string> {
  const { role } = slot.attempts[0];
  if (roster.byId.get(replaced)?.attempts[0].role !== role) return failure(`the roster has no ${role} slot ${replaced} to restart`);
  const next = parseExactRoster(roster.orderedSlots.map((entry) => entry.slotId === replaced ? slot : entry));
  return next.ok ? next : failure(`the restart of ${replaced} breaks the roster: ${next.error.violations.map(({ kind }) => kind).join(", ")}`);
}

/** Those of a run's `restarts` that gave a slot of `roster`'s program a fresh one: its reviewers and its verifiers are restarted in one record. */
export const restartsOf = ({ program }: ExactRoster, restarts: readonly SlotRestart[]): readonly SlotRestart[] =>
  restarts.filter(({ slot }) => slot.attempts[0].program === program);

/** `roster` with those of `restarts` that are its program's put in place, in the order they were recorded. */
export function withSlotRestarts(roster: ExactRoster, restarts: readonly SlotRestart[]): DomainResult<ExactRoster, string> {
  let inForce = roster;
  for (const restart of restartsOf(roster, restarts)) {
    const next = withSlotRestart(inForce, restart);
    if (!next.ok) return next;
    inForce = next.value;
  }
  return success(inForce);
}

/** The panel in force: `issued` with its restarted verifiers in place, each answering for the lens of the one it replaced. Without one it is `issued` itself. */
export function panelWithRestarts(issued: RefutationPanelAuthority, restarts: readonly SlotRestart[]): DomainResult<RefutationPanelAuthority, string> {
  const { runId, identityRunId, findings, lenses, verifierRoster } = issued;
  const roster = withSlotRestarts(verifierRoster, restarts);
  if (!roster.ok) return roster;
  if (roster.value === verifierRoster) return success(issued);
  const panel = parseRestartableRefutationPanelAuthority({ runId, identityRunId, findings, lenses, verifierSlots: roster.value.orderedSlots });
  return panel.ok ? panel : failure(panel.error.message);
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

const isName = (raw: unknown): raw is string => typeof raw === "string" && raw.trim() !== "";

/** One restarted slot as a stored result names it: its id says how often, and `restarts` must say the same. */
function parseRestartedSlot(raw: unknown): DomainResult<RestartedSlot, string> {
  const unnamed = readExactDataRecord(raw, ["slot_id", "role", "restarts"], "restarted slot");
  const record = unnamed.ok ? unnamed : readExactDataRecord(raw, ["slot_id", "role", "lens", "restarts"], "restarted slot");
  if (!record.ok) return failure(record.error.message);
  const { role, lens, restarts } = record.value;
  const slotId = parseSlotId(record.value.slot_id);
  if (!slotId.ok) return failure(slotId.error.message);
  if (!isName(role) || (lens !== undefined && !isName(lens))) return failure(`restarted slot ${slotId.value} names no role or no lens`);
  const counted = slotRestarts(slotId.value);
  return restarts === counted && counted >= 1 && counted <= MAX_SLOT_RESTARTS
    ? success(Object.freeze({ slot_id: slotId.value, role, ...(lens === undefined ? {} : { lens }), restarts: counted }))
    : failure(`restarted slot ${slotId.value} does not say how often it was restarted`);
}

/** Read the restarted slots of a stored result: at least one, and each slot once. */
export function parseRestartedSlots(raw: unknown): DomainResult<NonEmpty<RestartedSlot>, string> {
  const entries = readDenseDataArray(raw, "restarted slots");
  if (!entries.ok) return failure(entries.error.message);
  const slots: RestartedSlot[] = [];
  for (const entry of entries.value) {
    const slot = parseRestartedSlot(entry);
    if (!slot.ok) return slot;
    slots.push(slot.value);
  }
  const named = nonEmpty(slots);
  return named !== null && new Set(named.map(({ slot_id }) => baseIdentity(slot_id))).size === named.length
    ? success(named)
    : failure("restarted slots must name at least one slot, and each slot once");
}

/** Each restarted slot and how often, in words: "code-reviewer (once), review-verifier-agent, lens intent (2 times)". */
export const describeRestartedSlots = (slots: readonly RestartedSlot[]): string =>
  slots.map(({ role, lens, restarts }) =>
    `${role}${lens === undefined ? "" : `, lens ${lens}`} (${restarts === 1 ? "once" : `${restarts} times`})`).join(", ");
