/**
 * The drive of a program that issues a fixed roster of slots, one child each and
 * one retry each: `security-verification` (ADR-0067) and `architecture-panel`
 * (ADR-0213). The shell over `core/two-attempt-slots`: it reads the run's durable
 * requests, captures and capture rejections, lets the core decide every slot, and
 * publishes and emits the spawns a decision owes.
 *
 * There is no checkpoint: every decision is recomputed from durable evidence, so
 * a drive that stopped anywhere is resumed by driving again.
 */
import { join } from "node:path";
import { match } from "ts-pattern";
import type { ContextPacket } from "../../../core/context-packets";
import { captureKey } from "../../../core/harness-capture";
import { sha256Bytes } from "../../../core/digest";
import type { RetryAppendix } from "../../../core/issued-request-task";
import {
  mintAgentRosterSlot,
  parseArtifactRef,
  rosterSlotErrorMessages,
  type AgentRequestAuthority,
  type AgentRosterSlot,
  type AgentRosterSlotIdentities,
  type SpawnRequest,
} from "../../../core/orchestration-contract";
import type { PreparedVerifierRequest } from "../../../core/refutation-verifiers";
import {
  foldSlotsProgress,
  recordedSlot,
  type AttemptEvidence,
  type OwedAttempt,
  type SlotDecision,
} from "../../../core/two-attempt-slots";
import type { RunDirHandle } from "../../../orchestration/run-directory-handle";
import { describeCause } from "../../../utils/describe-cause";
import { publishRunBytesExclusiveNoFollow, readRunBytesNoFollow } from "../../../utils/no-follow-fs";
import { durableCaptureRejection, durablePublishedReceipt, durableRefutationRequests, publicationResolver, refutationBatchEffectId } from "./durable-requests";
import { failed, type FacadeBlockedDiagnostic, type FacadeDriveResult, type FacadeSpawnRequest, type ProgramParse } from "./program-result";
import { recoverOrPublishRefutationRetry } from "./refutation-requests";
import { publishLegacyInitialBatch } from "./request-publication";
import { renderIssuedRequestBatch } from "./spawn-task";

/** One slot of the roster: what the program calls it, who it is issued to, and
 *  what each of its attempts is given to read. */
export type SlotPlan<Slot> = Readonly<{
  slot: Slot;
  packets: readonly [ContextPacket, ContextPacket];
  identities: AgentRosterSlotIdentities;
}>;

/** What one program supplies: its roster, its reading of a slot's evidence, and
 *  the words of its own around them. */
export type TwoAttemptProgram<Slot, Answer> = Readonly<{
  /** The durable effect label every batch of the program is published under. */
  label: string;
  plans: readonly SlotPlan<Slot>[];
  decide: (slot: Slot, first: AttemptEvidence, retry: AttemptEvidence) => SlotDecision<Answer>;
  retryAppendix: (diagnostic: string) => RetryAppendix;
  blockedAs: Extract<FacadeBlockedDiagnostic["kind"], "security-verification-blocked" | "architecture-panel-blocked">;
}>;

/** One slot with its two attempts' requests and packets. */
type PreparedSlot<Slot> = Readonly<{ slot: Slot; first: PreparedVerifierRequest; retry: PreparedVerifierRequest }>;

/** One slot's admitted answer, the request that gave it, and the bytes it was read from. */
export type AnsweredSlot<Slot, Answer> = Readonly<{ slot: Slot; authority: AgentRequestAuthority; answer: Answer; digest: string }>;

/** Where a run stands, decided by the core from durable evidence. */
export type SlotsOutcome<Slot, Answer> =
  | Readonly<{ kind: "unpublished"; slots: readonly PreparedSlot<Slot>[] }>
  | Readonly<{ kind: "awaiting"; slots: readonly OwedAttempt<PreparedSlot<Slot>>[]; requests: readonly SpawnRequest[] }>
  | Readonly<{ kind: "blocked"; messages: readonly string[] }>
  | Readonly<{ kind: "complete"; answers: readonly AnsweredSlot<Slot, Answer>[] }>;

// --- Preparation: each slot's packets and requests ---

const preparedRequest = (authority: AgentRequestAuthority, packet: ContextPacket): PreparedVerifierRequest => Object.freeze({
  input: Object.freeze({
    authority,
    context: Object.freeze({ digest: packet.digest, slot: Object.freeze({ kind: "fixed-artifact-slot" as const, path: `contexts/${packet.digest}.json` }) }),
  }),
  packet,
});

/** The attempt-1 authorities the batch receipt recorded, keyed by request id;
 *  null when the batch was never published (the slots are minted today). */
function recordedFirstRequests(
  handle: RunDirHandle,
  { label, plans }: Pick<TwoAttemptProgram<unknown, unknown>, "label" | "plans">,
): ProgramParse<ReadonlyMap<string, AgentRequestAuthority> | null> {
  const effectId = refutationBatchEffectId(label, plans.map(({ identities }) => identities[0].requestId));
  if (!effectId.ok) return { ok: false, message: effectId.error.message };
  const receipt = durablePublishedReceipt(handle, effectId.value);
  if (receipt.kind === "corrupt") return { ok: false, message: receipt.message };
  if (receipt.kind === "absent") return { ok: true, value: null };
  return { ok: true, value: new Map<string, AgentRequestAuthority>(receipt.receipt.issuedRequests.map(({ authority }) => [authority.requestId, authority] as const)) };
}

/** A slot read back as history when its batch is on record, minted from today's catalog otherwise. */
function slotAuthority(
  identities: AgentRosterSlotIdentities,
  recorded: ReadonlyMap<string, AgentRequestAuthority> | null,
): ProgramParse<AgentRosterSlot> {
  if (recorded !== null) {
    const record = recorded.get(identities[0].requestId);
    if (record === undefined) return { ok: false, message: `the batch record lacks request ${identities[0].requestId}` };
    const slot = recordedSlot(identities, record);
    return slot.ok ? { ok: true, value: slot.value } : { ok: false, message: slot.error };
  }
  const minted = mintAgentRosterSlot(identities[0], identities[1]);
  return minted.ok
    ? { ok: true, value: minted.value }
    : { ok: false, message: `slot ${identities[0].slotId} cannot be minted: ${rosterSlotErrorMessages(minted.error).join("; ")}` };
}

function prepareSlots<Slot>(
  handle: RunDirHandle,
  program: Pick<TwoAttemptProgram<Slot, unknown>, "label" | "plans">,
): ProgramParse<readonly PreparedSlot<Slot>[]> {
  const recorded = recordedFirstRequests(handle, program);
  if (!recorded.ok) return recorded;
  const slots: PreparedSlot<Slot>[] = [];
  for (const { slot, packets, identities } of program.plans) {
    const authority = slotAuthority(identities, recorded.value);
    if (!authority.ok) return authority;
    slots.push({
      slot,
      first: preparedRequest(authority.value.attempts[0], packets[0]),
      retry: preparedRequest(authority.value.attempts[1], packets[1]),
    });
  }
  return { ok: true, value: slots };
}

// --- Evidence and the run's outcome ---

/** What the run directory holds for one attempt: its captured bytes, its
 *  durable capture rejection, or nothing. An unreserved attempt holds nothing. */
async function attemptEvidence(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  reserved: ReadonlySet<string>,
  captured: ReadonlySet<string>,
): Promise<ProgramParse<AttemptEvidence>> {
  if (!reserved.has(authority.requestId)) return { ok: true, value: { kind: "absent" } };
  if (captured.has(captureKey(authority.slotId, authority.attempt))) {
    const bytes = handle.readTranscriptBytes(authority);
    if (!bytes.ok) return { ok: false, message: bytes.error.message };
    const digest = sha256Bytes(bytes.value);
    return { ok: true, value: { kind: "captured", text: Buffer.from(bytes.value).toString("utf8"), digest } };
  }
  const rejection = await durableCaptureRejection(handle, authority);
  return { ok: true, value: rejection === null ? { kind: "absent" } : { kind: "capture-rejected", diagnostic: rejection } };
}

/** Derive a run's outcome from its durable evidence, writing nothing. */
export async function deriveSlotsOutcome<Slot, Answer>(
  handle: RunDirHandle,
  program: TwoAttemptProgram<Slot, Answer>,
): Promise<ProgramParse<SlotsOutcome<Slot, Answer>>> {
  const slots = prepareSlots(handle, program);
  if (!slots.ok) return slots;
  const recovered = durableRefutationRequests(handle, slots.value.map(({ first }) => first.input), publicationResolver(handle), program.label);
  if (recovered.kind === "corrupt") return { ok: false, message: recovered.message };
  if (recovered.kind === "absent") return { ok: true, value: { kind: "unpublished", slots: slots.value } };
  return decideFromEvidence(handle, program, slots.value, recovered.requests);
}

async function decideFromEvidence<Slot, Answer>(
  handle: RunDirHandle,
  { decide }: Pick<TwoAttemptProgram<Slot, Answer>, "decide">,
  slots: readonly PreparedSlot<Slot>[],
  requests: readonly SpawnRequest[],
): Promise<ProgramParse<SlotsOutcome<Slot, Answer>>> {
  const issued = handle.readIssuedRequests();
  if (!issued.ok) return { ok: false, message: issued.error.message };
  const captured = handle.readCapturedAttempts();
  if (!captured.ok) return { ok: false, message: captured.error.message };
  const reserved = new Set<string>(issued.value.map(({ requestId }) => requestId));
  const decisions: Readonly<{ slot: PreparedSlot<Slot>; decision: SlotDecision<Answer> }>[] = [];
  for (const slot of slots) {
    const first = await attemptEvidence(handle, slot.first.input.authority, reserved, captured.value);
    if (!first.ok) return first;
    const retry = await attemptEvidence(handle, slot.retry.input.authority, reserved, captured.value);
    if (!retry.ok) return retry;
    decisions.push({ slot, decision: decide(slot.slot, first.value, retry.value) });
  }
  return { ok: true, value: match(foldSlotsProgress(decisions))
    .returnType<SlotsOutcome<Slot, Answer>>()
    .with({ kind: "awaiting" }, ({ slots: awaiting }) => ({ kind: "awaiting", slots: awaiting, requests }))
    .with({ kind: "blocked" }, ({ messages }) => ({ kind: "blocked", messages }))
    .with({ kind: "complete" }, ({ admitted }) => ({ kind: "complete", answers: admitted.map(({ slot, attempt, answer, digest }) => ({
      slot: slot.slot, authority: (attempt === 1 ? slot.first : slot.retry).input.authority, answer, digest,
    })) }))
    .exhaustive() };
}

// --- The effects a decision names ---

/** One owed spawn: the request and the retry appendix it carries. */
type OwedSpawn<R> = Readonly<{ request: R; appendix: RetryAppendix }>;

/** The spawn tasks of one batch, under one read of the run's program. The
 *  appendix is a value, and the awaiting union has already made a
 *  diagnostic-less attempt-2 retry unrepresentable, so this function cannot be
 *  handed a retry with nothing to say. */
function spawnRequests<R extends Readonly<{ authority: AgentRequestAuthority; context: SpawnRequest["context"] }>>(
  handle: RunDirHandle, owed: readonly OwedSpawn<R>[],
): readonly (R & FacadeSpawnRequest)[] {
  const spawns = renderIssuedRequestBatch(handle, owed.map(({ request, appendix }) => ({ authority: request.authority, emissionAuthority: null, appendix })));
  return Object.freeze(owed.map(({ request }, index) => Object.freeze({ ...request, task: spawns[index].task })));
}

/** Publish the attempt-1 batch and emit it with its tasks. */
async function publishFirstBatch<Slot>(handle: RunDirHandle, label: string, slots: readonly PreparedSlot<Slot>[]): Promise<FacadeDriveResult> {
  const published = await publishLegacyInitialBatch(handle, slots.map(({ first }) => first.input), slots.map(({ first }) => first.packet), label);
  if (!published.ok) return failed(published.message);
  return { ok: true, action: { ...published.action,
    requests: spawnRequests(handle, published.action.requests.map((request) => ({ request, appendix: { kind: "none" } }))) } };
}

/** Emit every owed spawn: an attempt-1 request from its batch, an attempt-2
 *  retry recovered or published first. */
async function emitOwedSpawns<Slot, Answer>(
  handle: RunDirHandle,
  program: TwoAttemptProgram<Slot, Answer>,
  outcome: Extract<SlotsOutcome<Slot, Answer>, { kind: "awaiting" }>,
): Promise<FacadeDriveResult> {
  const resolver = publicationResolver(handle);
  const owed: OwedSpawn<SpawnRequest>[] = [];
  for (const { slot, attempt, diagnostic } of outcome.slots) {
    if (attempt === 1) {
      const request = outcome.requests.find(({ authority }) => authority.requestId === slot.first.input.authority.requestId);
      if (request === undefined) return failed(`the published batch lacks request ${slot.first.input.authority.requestId}`);
      owed.push({ request, appendix: { kind: "none" } });
      continue;
    }
    const retry = await recoverOrPublishRefutationRetry(handle, slot.retry.input.authority, [slot.retry], resolver, program.label);
    if (!retry.ok) return blockedRun(handle, program.blockedAs, [retry.message]);
    owed.push({ request: retry.request, appendix: program.retryAppendix(diagnostic) });
  }
  return { ok: true, action: { kind: "spawn-batch", runId: handle.runId, requests: spawnRequests(handle, owed) } };
}

/** The run does not go on as it stands, and why. */
export const blockedRun = (
  handle: RunDirHandle,
  kind: TwoAttemptProgram<unknown, unknown>["blockedAs"],
  messages: readonly string[],
): FacadeDriveResult => ({
  ok: true,
  action: { kind: "blocked", runId: handle.runId, diagnostic: { kind, message: messages.join("; ") } },
});

/** Perform the effect the run's outcome names; `complete` is the program's own last step. */
export async function driveSlots<Slot, Answer>(
  handle: RunDirHandle,
  program: TwoAttemptProgram<Slot, Answer>,
  outcome: SlotsOutcome<Slot, Answer>,
  complete: (answers: readonly AnsweredSlot<Slot, Answer>[]) => FacadeDriveResult,
): Promise<FacadeDriveResult> {
  return match(outcome)
    .returnType<Promise<FacadeDriveResult> | FacadeDriveResult>()
    .with({ kind: "unpublished" }, ({ slots }) => publishFirstBatch(handle, program.label, slots))
    .with({ kind: "awaiting" }, (awaiting) => emitOwedSpawns(handle, program, awaiting))
    .with({ kind: "blocked" }, ({ messages }) => blockedRun(handle, program.blockedAs, messages))
    .with({ kind: "complete" }, ({ answers }) => complete(answers))
    .exhaustive();
}

/** Write `bytes` at `path` exactly once and whole: a repeat with identical bytes converges, different bytes are a collision. */
export function writeOnce(path: string, bytes: Buffer): ProgramParse<void> {
  try {
    publishRunBytesExclusiveNoFollow(path, bytes);
    return { ok: true, value: undefined };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { ok: false, message: describeCause(error) };
  }
  try {
    return readRunBytesNoFollow(path).equals(bytes)
      ? { ok: true, value: undefined }
      : { ok: false, message: `${path} already holds a different result` };
  } catch (cause) {
    return { ok: false, message: describeCause(cause) };
  }
}

/** End the run with its result, written once at `file` in the run directory. */
export function publishRunResult(handle: RunDirHandle, file: string, text: string): FacadeDriveResult {
  const bytes = Buffer.from(text, "utf8");
  const written = writeOnce(join(handle.runDirectory, file), bytes);
  if (!written.ok) return failed(written.message);
  const artifact = parseArtifactRef({ runId: handle.runId, slot: { kind: "fixed-artifact-slot", path: file },
    digest: sha256Bytes(bytes), byteLength: bytes.byteLength });
  return artifact.ok
    ? { ok: true, action: { kind: "done", runId: handle.runId, outcome: artifact.value } }
    : failed(artifact.error.message);
}
