/**
 * Façade program driver volume (A14): the imperative shell's program drivers
 * were one 2,900-line module; this volume owns ONE program's driver (or, for
 * helpers, the shared recovery/git/scope machinery). The public surface is
 * re-exported by index.ts so all existing import sites are unchanged.
 */
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { STANDALONE_REVIEWER_PROTOCOL_V3 } from '../../../core/standalone-lineage-contract';
import { prepareStandaloneSuccessorSource, readStandaloneSuccessorAuthority } from './standalone-source';
import { boundedStandaloneReadHandle, observeStableStandaloneSuccessorSource } from './standalone-successor-source';
import type { StandaloneSuccessorStartInput, RegisteredStandaloneSuccessorProgram } from './standalone-successor-registration';
import { admitStandaloneReviewerResult, durablePanelRequests, readStandaloneCaptureWitnesses, replayStandaloneCliCaptures, standaloneRefutationPreparation, type StandaloneCaptureWitness, type StandaloneEvidenceReplayResult } from './standalone-evidence';
// Retain existing caller entry points, not the union of the evidence volume's internal exports.
export { replayStandaloneCliCaptures, replayStandaloneResultFromEvidence, readStandaloneReviewedSource, standaloneRefutationPreparation } from './standalone-evidence';
export type { StandaloneCaptureWitness, StandaloneEvidenceReplayResult } from './standalone-evidence';
import { parseRunDirectoryReference } from '../../../orchestration/run-directory-handle';
import { publishStandalonePanelView } from '../../../orchestration/standalone-panel-context';
import { REVIEWER_PROTOCOL_V6 } from '../../../core/reviewer-contract';
import { batchPublicationIdentity, type AgentRequestAuthority, type SpawnRequest, type PublicationAuthorityResolver, type SemanticAttempt } from '../../../core/orchestration-contract';
import { decideAttemptOneSlots } from '../../../core/standalone-attempt-admission';
import {
  aggregateStandaloneReview,
  proveStandaloneRosterCompletion,
  type StandaloneReviewerProtocolResolver,
  reduceStandaloneReviewMachine,
  startStandaloneReviewMachine,
  type StandaloneReviewMachineState,
} from '../../../core/standalone-review';
import { bindStandaloneCaptureAuthority, captureStandaloneReviewerBytes, completeStandaloneReviewerCapture } from '../../../core/standalone-reviewer-capture';
import { canonicalStandaloneResultArtifact, serializeStandaloneReviewAuthority, serializeAdjudicatedStandaloneReview } from '../../../core/standalone-review-records';
import { parseStandaloneReviewScope } from '../../../core/standalone-review-scope';
import { prepareFreshStandaloneReview } from '../../../core/standalone-review-preparation';
import type { FrozenStandaloneReviewAuthority, PreparedStandaloneSuccessor } from '../../../core/standalone-review-model';
import { restartCommand, slotRestarts } from '../../../core/standalone-slot-restart';
import { readSlotRestarts } from '../../../orchestration/slot-restart-store';
import { parseStandaloneReviewMachineState, serializeStandaloneReviewMachineState } from '../../../core/standalone-review-checkpoint';
import { parseStandaloneRefutationCompletion } from '../../../core/standalone-refutation-completion';
import { completePersistentRefutationPanel, panelRequestIdentity, refutationPanelCheckpoint, rejectRefutationVerdict, startPersistentRefutationPanel, submitRefutationVerdict, type PersistentRefutationPanelEvent } from '../../../core/persistent-panel';
import { readRunBytesNoFollow, writeRunBytesExclusiveNoFollow } from '../../../utils/no-follow-fs';
import { captureKey } from '../../../core/harness-capture';
import { type RunDirHandle } from '../../../orchestration/run-directory-handle';
import { authorityWithRestarts, standaloneReviewerProtocolResolver, readRegisteredStandaloneAuthority } from './reviewer-protocol-resolution';
import { publishRestartedRequests } from './slot-restart-requests';
import { readPublishedStandaloneResult, durableRequests, recoverOrPublishStandaloneRetry, standalonePackets, standalonePublicationEffectId, standaloneReadCoverageStart, type ReviewLens } from './standalone-requests';
import { deriveChangedPaths, gitText, metadata, type DerivedChangedPaths } from './changed-paths';
import type { PreparedFixReview } from './fix-review-start';
import type { PreparedContractReview } from './contract-review';
import { deriveReviewScope, recordsOnlyRefusal } from '../../../core/scope-classification';
import { STANDALONE_READ_COVERAGE_V1, readCoverageBudgetProblem } from '../../../core/standalone-read-coverage';
import { decideRefutationTranscriptRead, refutationRejectionDiagnostic } from '../../../core/reviewer-retry';
import { durableCaptureRejection, durablePublishedReceipt, durablePublicationDigest, publicationResolver } from './durable-requests';
import { executableRefutationRequests, appendRefutationRejection, observedRefutationRetryDiagnostics, recoverOrPublishRefutationRetry } from './refutation-requests';
import { failed, type ExhaustedStandaloneSlot, type FacadeDriveResult, type ProgramParse } from './program-result';
import { renderIssuedRequestBatch } from './spawn-task';
import { observeStandaloneRestart, observeStandaloneRetry, standaloneProtocolVersion } from './retry-appendix-observation';
import type { RetryAppendix } from '../../../core/issued-request-task';
import { publishLegacyInitialBatch, publishReviewInitialBatch } from './request-publication';
import { parsedAuthority, type BranchReviewStartInput, type FreshReviewStartInput, type RegisteredStandaloneProgram } from './registration';
import { CURRENT_PI_CATALOG, type PiCatalog } from '../../../core/model-profiles';

const preparedSuccessorStarts = new WeakSet<object>();

function preparationMetadata(reviewMetadata: ReturnType<typeof metadata>) {
  return {
    requested_kinds: reviewMetadata.requestedKinds,
    docs_only: reviewMetadata.docsOnly,
    source_or_test_changed: reviewMetadata.sourceOrTestChanged,
    types_changed: reviewMetadata.typesChanged,
    comments_changed: reviewMetadata.commentsChanged,
    additions: reviewMetadata.additions,
    file_count: reviewMetadata.fileCount,
    new_structure: reviewMetadata.newStructure,
    languages: reviewMetadata.languages,
  };
}

function initialStandaloneRequests(authority: FrozenStandaloneReviewAuthority) {
  return authority.roster.orderedSlots.map((slot) => {
    const request = slot.attempts[0];
    return Object.freeze({
      authority: request,
      context: Object.freeze({
        digest: request.contextDigest,
        slot: Object.freeze({ kind: "fixed-artifact-slot" as const, path: `contexts/${request.contextDigest}.json` }),
      }),
    });
  });
}

const successorGitAuthorityWitness = (): string =>
  // With --branch, git always emits branch header lines on stdout (verified
  // across clean, dirty, unborn-HEAD, and -z forms), so this probe can never
  // legitimately answer empty: the confirmed-empty decision here is "refuse" —
  // a confirmed-empty throws loudly with attribution instead of passing a
  // fabricated empty witness that could never detect change.
  gitText([
    "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all",
  ], "refuse");

export async function prepareStandaloneSuccessorFacadeStart(runsRoot: string, run: string, input: StandaloneSuccessorStartInput) {
  try {
    const destination = parseRunDirectoryReference(runsRoot, run);
    if (!destination.ok) return { ok: false as const, message: destination.error.message };
    const source = observeStableStandaloneSuccessorSource(input.files, () => {
      const before = successorGitAuthorityWitness();
      const changed = deriveChangedPaths();
      const reviewMetadata = metadata(input.kind, input.files, changed);
      const witness = successorGitAuthorityWitness();
      if (before !== witness) throw new Error("successor Git/reviewer authority changed during observation");
      return {
        headRevision: changed.authority.head_revision,
        value: Object.freeze({ changed, reviewMetadata }),
        stability: Object.freeze({ witness, observe: successorGitAuthorityWitness }),
      };
    });
    if (!source.ok) return source;
    const { changed, reviewMetadata } = source.value.observation;
    const lineage = await prepareStandaloneSuccessorSource(input, destination.value.runId, source.value.source, reviewMetadata,
      { visited: [destination.value.runDirectory], remaining: 64 * 1024 * 1024 });
    if (!lineage.ok) return lineage;
    const prepared = prepareFreshStandaloneReview({ runId: destination.value.runId, explicitScope: input.files,
      changedPaths: changed.authority, successor: lineage.value.prepared, reviewerContexts: lineage.value.contexts,
      scopeSafety: lineage.value.prepared.snapshot.map(row => ({ path: row.path, status: row.kind === "absent" ? "absent" : "safe" })),
      reviewMetadata: preparationMetadata(reviewMetadata) });
    if (!prepared.ok) return { ok: false as const, message: prepared.error.errors.join("; ") };
    const registration: RegisteredStandaloneSuccessorProgram = Object.freeze({ schemaVersion: 3, kind: "standalone-review",
      reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3, input, currentSource: source.value.source,
      previousContexts: Object.freeze(lineage.value.packets[0].variableContext.slice(1)),
      authority: JSON.parse(serializeStandaloneReviewAuthority(prepared.value.authority), (_key: string, value: unknown) =>
        typeof value === "object" && value !== null ? Object.freeze(value) : value) });
    // Mint the registration's wire bytes ONCE at preflight: the start token
    // carries these exact bytes and registration publishes them verbatim, so
    // JSON.stringify's silent-drop semantics are confined to this one seam and
    // the registered program is byte-identical to the preflight-proved form
    // instead of a second stringify's re-projection.
    const registrationWire = JSON.stringify(registration);
    if (Buffer.byteLength(registrationWire) > 16_777_216) return { ok: false as const, message: "successor registration exceeds byte budget" };
    const start = Object.freeze({ registration, registrationWire, authority: prepared.value.authority, packets: lineage.value.packets });
    preparedSuccessorStarts.add(start);
    return { ok: true as const, value: start };
  } catch (cause) { return { ok: false as const, message: cause instanceof Error ? cause.message : String(cause) }; }
}

export async function startPreparedStandaloneSuccessor(handle: RunDirHandle,
  prepared: Extract<Awaited<ReturnType<typeof prepareStandaloneSuccessorFacadeStart>>, { ok: true }>["value"]): Promise<FacadeDriveResult> {
  if (!preparedSuccessorStarts.has(prepared) || handle.runId !== prepared.authority.runId) return failed("successor start requires this Run's actual bounded preflight");
  // Registration publishes the preflight-MINTED wire bytes, parsed — never a
  // second live-object stringify.
  const registered = await handle.registerProgram(JSON.parse(prepared.registrationWire) as unknown);
  if (!registered.ok) return failed(registered.error.message);
  if (await handle.readCheckpoint(16_777_216) !== null) return resumeStandaloneFacade(handle, prepared.registration);
  // Initial publication owns attempt-one packets; freeze only retries here to avoid duplicate serialization/writes.
  for (const packet of prepared.packets.filter((_, index) => index % 2 === 1)) {
    const published = await handle.publishContext(packet);
    if (!published.ok) return failed(published.error.message);
  }
  return issueInitialBatch(handle, prepared.authority, prepared.registration, prepared.packets);
}

/** Issue a registered review's first batch from its attempt-1 packets (the even ones) and checkpoint it as awaiting results. */
async function issueInitialBatch(handle: RunDirHandle, authority: FrozenStandaloneReviewAuthority, registration: RegisteredStandaloneProgram,
  packets: Parameters<typeof publishReviewInitialBatch>[2]): Promise<FacadeDriveResult> {
  const batch = await publishReviewInitialBatch(handle, initialStandaloneRequests(authority), packets.filter((_, index) => index % 2 === 0), "standalone-review", registration);
  if (!batch.ok) return failed(batch.message);
  const awaiting = reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), { kind: "review-batch-published", runId: handle.runId });
  if (!awaiting.ok) return failed(awaiting.error.message);
  await handle.writeCheckpoint(serializeStandaloneReviewMachineState(awaiting.value));
  return { ok: true, action: batch.action };
}

/**
 * Say on stderr which Orchestration Records a started derived scope left out
 * (ADR-0135), so an operator never takes a record for reviewed. A scope the
 * operator named leaves none out. Silent when none were left out; stdout stays
 * the typed action alone.
 */
function reportLeftOutRecords(runId: string, records: readonly string[]): void {
  if (records.length === 0) return;
  process.stderr.write(`${JSON.stringify({ kind: "standalone-review-records-left-out", runId, records, review: "name them with --files" })}\n`);
}

/** Start a review that needs no preflight. A successor, a Fix Review and a contract review each start from what theirs prepared. */
export const startStandaloneFacade = (handle: RunDirHandle, input: BranchReviewStartInput): Promise<FacadeDriveResult> =>
  startFreshReview(handle, input, () => ({ changed: deriveChangedPaths(), scope: input.files }));

/** Start the contract review its preflight prepared (`prepareContractReviewStart`). */
export const startPreparedContractReview = (handle: RunDirHandle, { input, lens }: PreparedContractReview): Promise<FacadeDriveResult> =>
  startFreshReview(handle, input, () => ({ changed: deriveChangedPaths(), scope: input.files, lens }));

/** Start the Fix Review its preflight prepared (`prepareFixReviewStart`). */
export const startPreparedFixReview = (handle: RunDirHandle, prepared: PreparedFixReview): Promise<FacadeDriveResult> =>
  startFreshReview(handle, prepared.input, () => prepared);

/** The scope a fresh review reads: the files the operator named, or the derived change without its Orchestration Records. */
function freshScope(files: readonly string[] | null, changed: DerivedChangedPaths) {
  const derived = files === null
    ? deriveReviewScope({ lists: changed.authority, records: changed.orchestrationRecords })
    : null;
  if (derived?.kind === "records-only") return { ok: false as const, message: recordsOnlyRefusal(derived.records) };
  const parsed = parseStandaloneReviewScope(derived?.kind === "reviewable" ? derived.paths : files ?? []);
  return parsed.ok ? { ok: true as const, scope: parsed.value } : { ok: false as const, message: parsed.errors.join("; ") };
}

async function startFreshReview(
  handle: RunDirHandle,
  input: FreshReviewStartInput,
  /** The change, the files the review names (null leaves them to the change), and the lens its preflight prepared. */
  observe: () => Readonly<{ changed: DerivedChangedPaths; scope: readonly string[] | null; lens?: ReviewLens }>,
): Promise<FacadeDriveResult> {
  try {
    const { changed, scope: named, lens } = observe();
    const resolved = freshScope(named, changed);
    if (!resolved.ok) return failed(resolved.message);
    const { scope } = resolved;
    const reviewMetadata = metadata(input.kind, scope, changed);
    // Every fresh standalone review carries the read obligation (ADR-0022):
    // each reviewer must be engine-observed reading the scope's whole frozen
    // diff. A scope too large for one reviewer to read is refused here, before
    // anything is registered or issued.
    const reviewerProtocol = REVIEWER_PROTOCOL_V6;
    const packetSet = standalonePackets(handle.runId, reviewMetadata, scope, changed.authority.head_revision, reviewerProtocol,
      standaloneReadCoverageStart(input.kind, changed, scope), lens);
    const budget = packetSet.frozenDiff === null ? "read-coverage frozen diff was not built" : readCoverageBudgetProblem(packetSet.frozenDiff);
    if (budget !== null) return failed(budget);
    const prepared = prepareFreshStandaloneReview({
      runId: handle.runId,
      ...(named === null ? {} : { explicitScope: scope }),
      changedPaths: changed.authority,
      reviewMetadata: preparationMetadata(reviewMetadata),
      scopeSafety: packetSet.scopeSafety,
      reviewerContexts: packetSet.contexts,
    });
    if (!prepared.ok) return failed(prepared.error.errors.join("; "));
    const registration: RegisteredStandaloneProgram = Object.freeze({
      schemaVersion: 2,
      reviewerProtocol,
      readCoverage: STANDALONE_READ_COVERAGE_V1,
      kind: "standalone-review",
      input,
      authority: JSON.parse(serializeStandaloneReviewAuthority(prepared.value.authority)),
    });
    const registered = await handle.registerProgram(registration);
    if (!registered.ok) return failed(registered.error.message);
    // Publish every attempt-1 AND attempt-2 context up front. Attempt 2 is the
    // engine's only recovery path for a semantically rejected reviewer slot; a
    // retry must find its frozen packet already content-addressed in the run
    // directory, so the attempt-2 digest the roster froze at start can never
    // drift from the bytes a later retry reads (the frozen-source section hashes
    // worktree bytes at start time and must not be re-derived later).
    for (const packet of packetSet.packets) {
      const published = await handle.publishContext(packet);
      if (!published.ok) return failed(published.error.message);
    }
    const issued = await issueInitialBatch(handle, prepared.value.authority, registration, packetSet.packets);
    if (issued.ok && input.files === null) reportLeftOutRecords(handle.runId, changed.orchestrationRecords);
    return issued;
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/** Shared durable capture replay; optional process witnesses impose Pi's additional current-session authority. */
export async function replayStandaloneCapturedEvidence(handle: RunDirHandle, registration: RegisteredStandaloneProgram,
  witnesses?: ReadonlyMap<string, StandaloneCaptureWitness>): Promise<StandaloneEvidenceReplayResult> {
  try {
    const admission = await admitStandaloneRun(handle, registration);
    if (!admission.ok) return { ok: false, message: admission.message };
    return replayStandaloneCliCaptures(admission.handle, registration, admission.authenticated?.prepared, witnesses);
  } catch (cause) { return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }; }
}

export async function finalizeStandaloneState(
  handle: RunDirHandle,
  ready: Extract<StandaloneReviewMachineState, { kind: "ready-to-finalize" }>,
): Promise<FacadeDriveResult> {
  const json = serializeAdjudicatedStandaloneReview(ready.result);
  const artifact = canonicalStandaloneResultArtifact(ready.result);
  if (!artifact.ok) return failed(artifact.error.message);
  const resultBytes = Buffer.from(json, "utf8");
  try { writeRunBytesExclusiveNoFollow(`${handle.runDirectory}/result.json`, resultBytes); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      return failed(error instanceof Error ? error.message : String(error));
    }
    let existing: Buffer;
    try {
      existing = readRunBytesNoFollow(`${handle.runDirectory}/result.json`);
    } catch (readError) {
      return failed(
        `cannot verify existing standalone result after exclusive publication collision: ${readError instanceof Error ? readError.message : String(readError)}`,
      );
    }
    if (!existing.equals(resultBytes)) {
      return failed(
        `standalone result publication collision for ${handle.runDirectory}: existing result.json differs from the bytes this finalize derived `
        + `(existing sha256 ${createHash("sha256").update(existing).digest("hex")}, derived sha256 ${createHash("sha256").update(resultBytes).digest("hex")}); `
        + `original exclusive-write error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const receipt = { kind: "artifact-set-published" as const, effectId: ready.publicationIntent.effectId,
    runId: handle.runId, artifacts: Object.freeze([artifact.value]) as readonly [typeof artifact.value] };
  const recorded = await handle.recordReceipt(receipt);
  if (!recorded.ok) return failed(`cannot durably record publication receipt: ${recorded.error.message}`);
  const done = reduceStandaloneReviewMachine(ready, { kind: "result-published", result: JSON.parse(json), receipt });
  if (!done.ok || done.value.kind !== "done") return failed(done.ok ? "standalone result did not reach done" : done.error.message);
  await handle.writeCheckpoint(serializeStandaloneReviewMachineState(done.value));
  return { ok: true, action: { kind: "done", runId: handle.runId, outcome: done.value.outcome } };
}

/**
 * Record that one standalone reviewer result was refused.
 *
 * Phase A (attempt-1 rejections, which stay awaiting-results) and Phase C (an
 * attempt-2 rejection, which terminal-blocks) wrote the same event with the same
 * dedup-key derivation, independently. Note the deliberate asymmetry the shared
 * form preserves: the dedup key is keyed by the SLOT's own attempt, so a replay
 * of the same slot is a no-op, while `eventAttempt` is what the machine already
 * reduced against.
 */
async function appendStandaloneRejection(
  handle: RunDirHandle,
  slot: Readonly<{ requestId: string; slotId: string; attempt: number }>,
  eventAttempt: number,
  diagnostic: string,
): Promise<void> {
  await handle.appendEvent({
    schemaVersion: 1,
    sequence: 0,
    dedupKey: `standalone-result-rejected:${createHash("sha256").update(`${slot.requestId}:${slot.attempt}`).digest("hex")}`,
    recordedAtMs: Date.now(),
    event: {
      kind: "standalone-result-rejected",
      runId: handle.runId,
      requestId: slot.requestId,
      slotId: slot.slotId,
      attempt: eventAttempt,
      diagnostic,
    },
  });
}

/**
 * The one v2-vs-v3 admission seam (ADR-0010). A v3 registration admits its
 * bounded read handle, current capture witnesses, and successor authority IN
 * THIS ORDER before any registered-authority read; v2 keeps the plain handle
 * and no successor admission. The ordering invariant is enforced HERE at one
 * seam instead of per-caller by discipline — every standalone orchestrator
 * (inspect, resume, capture replay) crosses the same seam, so a caller cannot
 * silently skip the witness check or read registered authority before the
 * successor authority it must authenticate.
 */
type StandaloneSuccessorAdmission = Extract<Awaited<ReturnType<typeof readStandaloneSuccessorAuthority>>, { ok: true }>["value"];

async function admitStandaloneRun(
  opened: RunDirHandle,
  registration: RegisteredStandaloneProgram,
): Promise<
  | { ok: true; handle: RunDirHandle; authenticated: StandaloneSuccessorAdmission | undefined }
  | { ok: false; message: string }
> {
  const handle = registration.schemaVersion === 3 ? boundedStandaloneReadHandle(opened) : opened;
  if (registration.schemaVersion !== 3) return { ok: true, handle, authenticated: undefined };
  const captures = readStandaloneCaptureWitnesses(handle);
  if (!captures.ok) return { ok: false, message: captures.message };
  const authenticated = await readStandaloneSuccessorAuthority(handle, registration);
  if (!authenticated.ok) return { ok: false, message: authenticated.message };
  return { ok: true, handle, authenticated: authenticated.value };
}

/**
 * The stored checkpoint, read against the roster in force. A restart is
 * recorded before the checkpoint follows it (ADR-0204), so one a crash left
 * `behind` still ends at the exhausted slot: it is read against the roster
 * before the last restart, and that restart is applied to it.
 */
function storedStandaloneState(
  handle: RunDirHandle,
  registration: RegisteredStandaloneProgram,
  successor: PreparedStandaloneSuccessor | undefined,
  authority: FrozenStandaloneReviewAuthority,
  raw: unknown,
): ProgramParse<Readonly<{ state: StandaloneReviewMachineState; behind: boolean }>> {
  const resolver = publicationResolver(handle);
  const reviewerProtocols = standaloneReviewerProtocolResolver(handle, registration, successor);
  const current = parseStandaloneReviewMachineState(raw, resolver, reviewerProtocols, authority);
  if (current.ok) return { ok: true, value: { state: current.value, behind: false } };
  const refused = { ok: false as const, message: current.error.message };
  const registered = parsedAuthority(registration, successor);
  const restarts = readSlotRestarts(handle);
  const last = restarts.ok ? restarts.value.at(-1) : undefined;
  if (!registered.ok || !restarts.ok || last === undefined) return refused;
  const before = authorityWithRestarts(registered.value, restarts.value.slice(0, -1));
  if (!before.ok) return refused;
  const exhausted = parseStandaloneReviewMachineState(raw, resolver, reviewerProtocols, before.value);
  if (!exhausted.ok) return refused;
  const restarted = reduceStandaloneReviewMachine(exhausted.value, { kind: "slot-restarted", restart: last });
  return restarted.ok ? { ok: true, value: { state: restarted.value, behind: true } } : refused;
}

/** What a review reports that cannot go on until its exhausted slot gets a fresh one. */
function blockedOnExhaustedSlot(handle: RunDirHandle, exhausted: ExhaustedStandaloneSlot): FacadeDriveResult {
  const restart = restartCommand(dirname(handle.runDirectory), handle.runDirectory);
  return { ok: true, action: { kind: "blocked", runId: handle.runId, diagnostic: { ...exhausted, restart } } };
}

/** Read-only LC-2 inspection: independent registration/protocol/publication proof, never checkpoint self-authority. */
export async function inspectStandaloneFacade(
  opened: RunDirHandle,
  registration: RegisteredStandaloneProgram,
): Promise<ProgramParse<StandaloneReviewMachineState>> {
  try {
    const admission = await admitStandaloneRun(opened, registration);
    if (!admission.ok) return { ok: false, message: admission.message };
    const { handle, authenticated } = admission;
    const successor = authenticated?.prepared;
    const authority = readRegisteredStandaloneAuthority(handle, registration, successor);
    if (!authority.ok) return authority;
    const checkpoint = await handle.readCheckpoint(16_777_216);
    if (checkpoint === null) return { ok: false, message: "standalone review checkpoint is missing" };
    const stored = storedStandaloneState(handle, registration, successor, authority.value, JSON.parse(checkpoint));
    if (!stored.ok) return stored;
    const { state } = stored.value;
    return state.kind === "done" ? readPublishedStandaloneResult(handle, state) : { ok: true, value: state };
  } catch (cause) {
    return { ok: false, message: `standalone review checkpoint cannot be inspected safely: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

/**
 * Resume a standalone review. `catalog` is the catalog a Refutation Panel
 * with no record is minted under: today's in production; a replay of a run
 * written before a catalog retargeting passes the catalog as it stood
 * (`piCatalogAsOf`).
 */
export async function resumeStandaloneFacade(
  opened: RunDirHandle,
  registration: RegisteredStandaloneProgram,
  catalog: PiCatalog = CURRENT_PI_CATALOG,
): Promise<FacadeDriveResult> {
  try {
    const admission = await admitStandaloneRun(opened, registration);
    if (!admission.ok) return failed(admission.message);
    const handle = admission.handle;
    const authenticated = admission.authenticated;
    const successor = authenticated?.prepared;
    if (authenticated) {
      for (const packet of authenticated.packets) {
        const published = await handle.publishContext(packet);
        if (!published.ok) return failed(published.error.message);
      }
    }
    const authorityResult = readRegisteredStandaloneAuthority(handle, registration, successor);
    if (!authorityResult.ok) return failed(authorityResult.message);
    const resolver = publicationResolver(handle);
    const checkpoint = await handle.readCheckpoint();
    let rawState: unknown;
    if (checkpoint === null) {
      // Initial-batch crash window: publishInitialBatch persists contexts,
      // requests, and the publication receipt BEFORE the awaiting-results
      // checkpoint is written. A crash inside that window leaves no checkpoint;
      // reconstruct the exact awaiting-results state from the registered frozen
      // authority (the same pure state start would have checkpointed) so
      // reviewer evidence captured before the crash is not discarded.
      const effectId = standalonePublicationEffectId(authorityResult.value);
      if (!effectId.ok) return failed(effectId.error.message);
      const publication = durablePublicationDigest(handle, effectId.value);
      if (publication.kind === "corrupt") return failed(publication.message);
      if (publication.kind === "absent") {
        if (registration.schemaVersion !== 3 || authenticated === undefined) {
          return failed("standalone review checkpoint is missing and no durable batch publication exists");
        }
        const published = await publishReviewInitialBatch(
          handle,
          initialStandaloneRequests(authorityResult.value),
          authenticated.packets.filter((_, index) => index % 2 === 0),
          "standalone-review",
          registration,
        );
        if (!published.ok) return failed(published.message);
      }
      const reconstructed = reduceStandaloneReviewMachine(
        startStandaloneReviewMachine(authorityResult.value),
        { kind: "review-batch-published", runId: handle.runId },
      );
      if (!reconstructed.ok || reconstructed.value.kind !== "awaiting-results") {
        return failed(reconstructed.ok
          ? "standalone recovery did not reach awaiting-results"
          : reconstructed.error.message);
      }
      const serialized = serializeStandaloneReviewMachineState(reconstructed.value);
      await handle.writeCheckpoint(serialized);
      rawState = JSON.parse(serialized) as unknown;
    } else {
      try {
        rawState = JSON.parse(checkpoint);
      } catch (error) {
        return failed(
          `standalone review checkpoint is invalid JSON for ${handle.runDirectory}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const reviewerProtocols = standaloneReviewerProtocolResolver(handle, registration, successor);
    const stored = storedStandaloneState(handle, registration, successor, authorityResult.value, rawState);
    if (!stored.ok) return failed(stored.message);
    const { state, behind } = stored.value;
    if (behind) await handle.writeCheckpoint(serializeStandaloneReviewMachineState(state));
    switch (state.kind) {
      case "done": {
        const published = readPublishedStandaloneResult(handle, state);
        return published.ok ? { ok: true, action: { kind: "done", runId: handle.runId, outcome: published.value.outcome } } : failed(published.message);
      }
      case "terminal-blocked":
        return blockedOnExhaustedSlot(handle, state);
      case "recoverable-blocked":
        return { ok: true, action: { kind: "blocked", runId: handle.runId, diagnostic: state } };
      case "ready-to-finalize":
        return finalizeStandaloneState(handle, state);
      case "awaiting-refutation":
        // Awaited here, so the catch below reports a panel that cannot be prepared.
        return await resumeAwaitingRefutation(handle, state, resolver, registration);
      case "awaiting-results":
        return resumeAwaitingResults(handle, state, resolver, reviewerProtocols, registration, catalog);
      case "preparing":
      case "aggregating":
        return failed(`unsupported standalone resume state ${state.kind}`);
      default: {
        // Exhaustive totality proof: a new StandaloneReviewMachineState variant
        // is a compile error here instead of an unhandled resume fall-through.
        const exhausted: never = state;
        return failed(`unsupported standalone resume state ${JSON.stringify(exhausted)}`);
      }
    }
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

async function resumeAwaitingRefutation(
  handle: RunDirHandle,
  state: Extract<StandaloneReviewMachineState, { kind: "awaiting-refutation" }>,
  resolver: PublicationAuthorityResolver,
  registration: RegisteredStandaloneProgram,
): Promise<FacadeDriveResult> {
  // The checkpointed panel is this run's record of issuance: resume reads it, never re-mints it.
  const preparation = standaloneRefutationPreparation(handle, state.authority, state.aggregate, state.refutationAuthority, CURRENT_PI_CATALOG);
  if (state.authority.schemaVersion === 3) for (const packet of preparation.packets) await publishStandalonePanelView(handle, packet);
  const { inForce } = preparation;
  const unpublished = await publishRestartedRequests(handle, inForce.inputs.map(({ authority }) => authority), resolver, registration);
  if (unpublished !== null) return failed(unpublished);
  // The checkpoint keeps the panel as it was issued; the restarts recorded since are put in place on every resume.
  const current = reduceStandaloneReviewMachine(state, {
    kind: "verifiers-in-force", panelAuthority: inForce.frozen, refutationAuthority: inForce.refutationAuthority,
  });
  if (!current.ok) return failed(current.error.message);
  const recovered = durablePanelRequests(handle, preparation, resolver);
  if (recovered.kind === "corrupt") return failed(recovered.message);
  if (recovered.kind === "absent") {
    // Panel verdicts are the explicit extraction-only publication route: the
    // refutation batch carries no reviewer emission authority, so the shared
    // core renders every task with the caller's instruction verbatim.
    const published = await publishLegacyInitialBatch(handle, preparation.inputs, preparation.packets, "standalone-refutation");
    return published.ok ? { ok: true, action: published.action } : failed(published.message);
  }
  const panelRequests = recovered.requests;
  const captured = handle.readCapturedAttempts();
  if (!captured.ok) return failed(captured.error.message);
  // Phase A — decideAttemptOneSlots owns the canonical deadlock reasoning.
  // Gather every non-captured slot's capture-rejection receipt first (the
  // same durableCaptureRejection call per slot as before), then apply the
  // pure decision; the I/O is no longer interleaved with the policy.
  const rejectionReceipts = new Map<string, string>();
  for (const request of panelRequests) {
    if (captured.value.has(captureKey(request.authority.slotId, request.authority.attempt))) continue;
    const rejection = await durableCaptureRejection(handle, request.authority);
    if (rejection !== null) rejectionReceipts.set(request.authority.slotId, rejection);
  }
  const attemptOneDecisions = decideAttemptOneSlots(
    panelRequests.map((request) => ({ slotId: request.authority.slotId, attempt: request.authority.attempt })),
    captured.value, rejectionReceipts,
  );
  const reissues: (typeof panelRequests)[number][] = [];
  const tombstones = new Map<string, string>();
  for (const request of panelRequests) {
    const decision = attemptOneDecisions.get(request.authority.slotId);
    if (decision?.kind === "reissue") reissues.push(request);
    else if (decision?.kind === "tombstoned") tombstones.set(request.authority.slotId, decision.diagnostic);
  }
  if (reissues.length > 0) {
    // A re-issued retry names the rejection the discovering pass journaled
    // before it published this request. No record means no fact to name, so
    // the drive refuses instead of rendering a notice as if it knew one.
    const diagnostics = await observedRefutationRetryDiagnostics(handle, reissues);
    if (!diagnostics.ok) return failed(diagnostics.error);
    return {
      ok: true,
      action: { kind: "spawn-batch", runId: handle.runId, requests: executableRefutationRequests(handle, reissues, diagnostics.value) },
    };
  }
  let panelState = startPersistentRefutationPanel(inForce.refutationAuthority).state;
  // Collect the FULL immutable event prefix as the panel runs. The legacy
  // completed-state projection records accepted verdicts only, so a slot
  // accepted on attempt 2 (after an attempt-1 verdict was rejected) cannot
  // be replayed from it — the durable restart would see the slot still
  // awaiting attempt 1 and reject the :2 request. The canonical T2
  // checkpoint below carries the rejection events and replay reaches the
  // exact terminal state.
  const panelEvents: PersistentRefutationPanelEvent[] = [];
  const exhaustedVerifier = ({ slotId, requestId }: AgentRequestAuthority, message: string): FacadeDriveResult =>
    blockedOnExhaustedSlot(handle, { kind: "refutation-verifier-exhausted", slotId, requestId, message });
  for (const request of panelRequests) {
    const transcript = decideRefutationTranscriptRead(
      handle.readTranscriptBytes(request.authority),
      tombstones.get(request.authority.slotId),
    );
    if (transcript.kind === "infrastructure-failure") return failed(transcript.message);
    // A tombstoned attempt-1 slot has no evidence: the capture runtime
    // terminally rejected the attempt, so there is no verdict to parse.
    // Only that explicit tombstone advances the slot through the panel's
    // semantic rejection path; an unreadable captured transcript returned
    // above as infrastructure failure and cannot consume a retry.
    let submitted = transcript.kind === "verdict"
      ? submitRefutationVerdict(panelState, resolver, panelRequestIdentity(request), transcript.transcript)
      : rejectRefutationVerdict(panelState, resolver, panelRequestIdentity(request), transcript.diagnostic);
    if (!submitted.ok) return failed(submitted.error.message);
    panelState = submitted.value.state;
    if (submitted.value.recordedEvent !== undefined) panelEvents.push(submitted.value.recordedEvent);
    if (submitted.value.action?.kind === "spawn-refutation-verifiers") {
      const retryAuthority = submitted.value.action.requests[0];
      // The retry's words become durable BEFORE the retry is published: the
      // panel's own event prefix is memory-only until the panel completes, so
      // this append is what a later re-issue drive reads back.
      const rejection = refutationRejectionDiagnostic(submitted.value.recordedEvent);
      if (rejection === null) {
        return failed(`refutation panel recorded a retry for ${retryAuthority.requestId} without a rejection`);
      }
      await appendRefutationRejection(handle, retryAuthority, rejection);
      const retry = await recoverOrPublishRefutationRetry(
        handle, retryAuthority, inForce.retryInputs, resolver, "standalone-refutation",
      );
      if (!retry.ok) {
        // The attempt-2 capture was TERMINALLY rejected: the capture
        // runtime refuses any future capture for this slot, so re-issuing
        // the spawn can never land evidence — that is the attempt-2 doom
        // loop this exists to break. Attempt 2 is the FINAL attempt, so
        // the panel machine records the rejection as an explicit panel
        // rejection (terminal-blocked) instead of the resume re-failing
        // the same raw recovery error forever — the same terminal path a
        // semantic attempt-2 rejection already takes.
        if (retry.kind !== "capture-rejected" || retry.request === null) return failed(retry.message);
        submitted = rejectRefutationVerdict(panelState, resolver, panelRequestIdentity(retry.request), retry.rejection);
        if (!submitted.ok) return failed(submitted.error.message);
        panelState = submitted.value.state;
        if (submitted.value.recordedEvent !== undefined) panelEvents.push(submitted.value.recordedEvent);
        if (submitted.value.action?.kind === "refutation-blocked") {
          return exhaustedVerifier(retryAuthority, submitted.value.action.diagnostic.message);
        }
        return failed("refutation capture rejection did not terminal-block the panel");
      }
      const attempts = handle.readCapturedAttempts();
      if (!attempts.ok) return failed(attempts.error.message);
      if (!attempts.value.has(captureKey(retry.request.authority.slotId, retry.request.authority.attempt))) {
        const observed = await observedRefutationRetryDiagnostics(handle, [retry.request]);
        if (!observed.ok) return failed(observed.error);
        return { ok: true, action: {
          kind: "spawn-batch", runId: handle.runId,
          requests: executableRefutationRequests(handle, [retry.request], observed.value),
        } };
      }
      const retryBytes = handle.readTranscriptBytes(retry.request.authority);
      if (!retryBytes.ok) return failed(retryBytes.error.message);
      submitted = submitRefutationVerdict(
        panelState, resolver, panelRequestIdentity(retry.request), Buffer.from(retryBytes.value).toString("utf8"),
      );
      if (!submitted.ok) return failed(submitted.error.message);
      panelState = submitted.value.state;
      if (submitted.value.recordedEvent !== undefined) panelEvents.push(submitted.value.recordedEvent);
      if (submitted.value.action?.kind === "refutation-blocked") {
        return exhaustedVerifier(retryAuthority, submitted.value.action.diagnostic.message);
      }
    }
  }
  const completed = completePersistentRefutationPanel(panelState, resolver);
  if (!completed.ok || completed.value.state.stage !== "done") return failed(completed.ok ? "refutation did not reach done" : completed.error.message);
  if (completed.value.recordedEvent !== undefined) panelEvents.push(completed.value.recordedEvent);
  const canonical = refutationPanelCheckpoint(completed.value.state, panelEvents, resolver);
  if (!canonical.ok) return failed(canonical.error.message);
  const completion = parseStandaloneRefutationCompletion({
    panelAuthority: inForce.frozen,
    aggregate: state.aggregate,
    completedPanelState: completed.value.state,
    completedPanelCheckpoint: canonical.value,
    publicationResolver: resolver,
  });
  if (!completion.ok) return failed(completion.error.message);
  const ready = reduceStandaloneReviewMachine(current.value, { kind: "refutation-completed", completion: completion.value });
  if (!ready.ok || ready.value.kind !== "ready-to-finalize") return failed(ready.ok ? "refutation did not unlock finalization" : ready.error.message);
  return finalizeStandaloneState(handle, ready.value);
}

async function terminalBlockStandaloneAttemptTwo(
  handle: RunDirHandle,
  machine: StandaloneReviewMachineState,
  request: AgentRequestAuthority,
  diagnostic: string,
  failureLabel: string,
): Promise<FacadeDriveResult> {
  const terminal = reduceStandaloneReviewMachine(machine, {
    kind: "result-rejected", request, message: diagnostic,
  });
  if (!terminal.ok || terminal.value.kind !== "terminal-blocked") {
    return failed(terminal.ok ? `${failureLabel} did not terminal-block` : terminal.error.message);
  }
  // Append before committing the checkpoint; resume re-derives a failed append
  // and the journal's dedup key makes a completed append idempotent.
  await appendStandaloneRejection(handle, request, 2, diagnostic);
  await handle.writeCheckpoint(serializeStandaloneReviewMachineState(terminal.value));
  return blockedOnExhaustedSlot(handle, terminal.value);
}

async function resumeAwaitingResults(
  handle: RunDirHandle,
  state: Extract<StandaloneReviewMachineState, { kind: "awaiting-results" }>,
  resolver: PublicationAuthorityResolver,
  reviewerProtocols: StandaloneReviewerProtocolResolver,
  registration: RegisteredStandaloneProgram,
  catalog: PiCatalog,
): Promise<FacadeDriveResult> {
  const activeAuthority = state.authority;
  const unpublished = await publishRestartedRequests(
    handle, activeAuthority.roster.orderedSlots.map(({ attempts }) => attempts[0]), resolver, registration,
  );
  if (unpublished !== null) return failed(unpublished);
  const recovered = durableRequests(handle, activeAuthority, resolver);
  if (recovered.kind !== "found") {
    return failed(recovered.kind === "absent"
      ? "standalone publication authority is absent"
      : recovered.message);
  }
  const attemptOneBySlot = new Map(recovered.requests.map((request) => [request.authority.slotId, request] as const));
  const captured = handle.readCapturedAttempts();
  if (!captured.ok) return failed(captured.error.message);
  const pendingBySlot = new Map(state.pending.map(({ slotId, expectedAttempt }) => [slotId, expectedAttempt] as const));

  // Phase A admission — decideAttemptOneSlots owns the canonical deadlock
  // reasoning. Gather every expected-attempt-1 slot's capture-rejection
  // receipt first, then apply the pure decision in slot order: tombstoned
  // slots advance to attempt 2 through the rejection path; reissue slots stay
  // missing and Phase B re-issues them; captured slots proceed to semantic
  // admission below.
  const expectedAttemptOneSlots: { slotId: string; attempt: SemanticAttempt; authority: AgentRequestAuthority }[] = [];
  const rejectionReceipts = new Map<string, string>();
  for (const slot of activeAuthority.roster.orderedSlots) {
    if ((pendingBySlot.get(slot.slotId) ?? 1) !== 1) continue;
    const attemptOne = attemptOneBySlot.get(slot.slotId);
    if (attemptOne === undefined) {
      return failed(`standalone attempt-1 issuance authority is missing for ${slot.slotId}`);
    }
    expectedAttemptOneSlots.push({ slotId: slot.slotId, attempt: 1, authority: attemptOne.authority });
    if (!captured.value.has(captureKey(slot.slotId, 1))) {
      const captureRejection = await durableCaptureRejection(handle, attemptOne.authority);
      if (captureRejection !== null) rejectionReceipts.set(slot.slotId, captureRejection);
    }
  }
  const attemptOneDecisions = decideAttemptOneSlots(expectedAttemptOneSlots, captured.value, rejectionReceipts);
  const rejected: Readonly<{ slot: AgentRequestAuthority; problems: readonly string[] }>[] = [];
  for (const { slotId, authority } of expectedAttemptOneSlots) {
    const decision = attemptOneDecisions.get(slotId);
    if (decision?.kind === "tombstoned") {
      rejected.push({ slot: authority, problems: Object.freeze([decision.diagnostic]) });
      continue;
    }
    if (decision?.kind !== "captured") continue;
    const bytes = handle.readTranscriptBytes(authority);
    if (!bytes.ok) return failed(bytes.error.message);
    const admission = admitStandaloneReviewerResult(handle, reviewerProtocols, authority, bytes.value);
    if (!admission.ok) rejected.push({ slot: authority, problems: [...admission.problems] });
  }
  let machine: StandaloneReviewMachineState = state;
  if (rejected.length > 0) {
    for (const { slot, problems } of rejected) {
      const reduced = reduceStandaloneReviewMachine(machine, {
        kind: "result-rejected",
        request: { runId: handle.runId, slotId: slot.slotId, requestId: slot.requestId, attempt: 1 },
        message: problems.join("; "),
      });
      if (!reduced.ok || reduced.value.kind !== "awaiting-results") {
        return failed(reduced.ok ? "standalone semantic rejection did not remain awaiting results" : reduced.error.message);
      }
      machine = reduced.value;
    }
    // Append the append-only audit events BEFORE committing the attempt-2
    // projection: a failed append leaves the checkpoint still expecting
    // attempt 1, so the next resume rediscovers the rejection and retries
    // it; a succeeded append followed by a failed checkpoint write is
    // re-discovered the same way, and the journal's dedup key makes the
    // repeat idempotent.
    for (const { slot, problems } of rejected) {
      await appendStandaloneRejection(handle, slot, slot.attempt, problems.join("; "));
    }
    await handle.writeCheckpoint(serializeStandaloneReviewMachineState(machine));
  }

  // Phase B — assemble the issued-request set. Slots still expected at
  // attempt 1 come from the original batch publication; slots at attempt 2
  // (freshly rejected here or retried in an earlier resume) come from the
  // per-slot retry batch, published now if a crash left it unpublished.
  const rejectedSlotIds = new Set(rejected.map(({ slot }) => slot.slotId));
  const issued: SpawnRequest[] = [];
  for (const slot of activeAuthority.roster.orderedSlots) {
    const expected = rejectedSlotIds.has(slot.slotId) ? 2 : (pendingBySlot.get(slot.slotId) ?? 1);
    if (expected === 1) {
      const attemptOne = attemptOneBySlot.get(slot.slotId);
      if (attemptOne === undefined) {
        return failed(`standalone attempt-1 issuance authority is missing for ${slot.slotId}`);
      }
      issued.push(attemptOne);
      continue;
    }
    const retry = await recoverOrPublishStandaloneRetry(handle, activeAuthority, slot, resolver, registration);
    if (!retry.ok) return failed(retry.message);
    issued.push(retry.request);
  }
  const captureAuthority = bindStandaloneCaptureAuthority(activeAuthority, issued);
  if (!captureAuthority.ok) return failed(captureAuthority.error.message);

  // Phase C — accept captured expected attempts. A captured attempt 2 that
  // STILL fails the frozen-scope validator terminal-blocks the run exactly as
  // the LC-2 lifecycle prescribes for a second and final attempt.
  const accepted = [];
  const missing: SpawnRequest[] = [];
  for (const request of issued) {
    if (!captured.value.has(captureKey(request.authority.slotId, request.authority.attempt))) {
      const rejection = request.authority.attempt === 2 ? await durableCaptureRejection(handle, request.authority) : null;
      if (rejection !== null) {
        return terminalBlockStandaloneAttemptTwo(handle, machine, request.authority, rejection, "final capture rejection");
      }
      missing.push(request);
      continue;
    }
    const bytes = handle.readTranscriptBytes(request.authority);
    if (!bytes.ok) return failed(bytes.error.message);
    if (request.authority.attempt === 2) {
      const admission = admitStandaloneReviewerResult(
        handle,
        reviewerProtocols,
        request.authority,
        bytes.value,
      );
      if (!admission.ok) {
        return terminalBlockStandaloneAttemptTwo(
          handle, machine, request.authority, admission.problems.join("; "), "standalone attempt-2 rejection",
        );
      }
    }
    const prepared = captureStandaloneReviewerBytes(captureAuthority.value, request.authority.requestId, bytes.value);
    if (!prepared.ok) return failed(prepared.error.message);
    const completed = completeStandaloneReviewerCapture(prepared.value, {
      kind: "raw-transcript-captured",
      effectId: prepared.value.intent.effectId,
      runId: handle.runId,
      requestId: request.authority.requestId,
      artifact: prepared.value.expectedArtifact,
    });
    if (!completed.ok) return failed(completed.error.message);
    accepted.push(completed.value);
  }
  if (missing.length > 0) {
    const effectId = standalonePublicationEffectId(activeAuthority);
    if (!effectId.ok) return failed(effectId.error.message);
    // Resume never re-derives request authority from prose: the durable
    // receipt is parsed (never cast) and must name exactly this run/effect,
    // or the re-spawn fails closed. The identity digest is a projection of
    // that parsed receipt.
    const publication = durablePublishedReceipt(handle, effectId.value);
    if (publication.kind === "absent") return failed("initial reviewer publication receipt is absent; roster re-spawn cannot proceed");
    if (publication.kind === "corrupt") return failed(publication.message);
    // The retry appendix is RE-OBSERVED from the durable rejection record — the
    // discovering pass's own journal event, or the capture runtime's tombstone —
    // never read from a remembered field: a resume that only re-issues an
    // already-recorded retry must name the same defect, and the checkpoint
    // authenticates nothing it carries.
    const appendices: RetryAppendix[] = [];
    for (const request of missing) {
      let appendix: RetryAppendix = { kind: 'none' };
      if (request.authority.attempt === 2) {
        const attemptOne = attemptOneBySlot.get(request.authority.slotId);
        if (attemptOne === undefined) {
          return failed(`standalone attempt-1 issuance authority is missing for ${request.authority.slotId}`);
        }
        const observed = await observeStandaloneRetry({
          handle,
          authority: request.authority,
          attemptOne: attemptOne.authority,
          protocolVersion: standaloneProtocolVersion(registration),
        });
        if (!observed.ok) return failed(observed.error);
        appendix = observed.value;
      } else if (slotRestarts(request.authority.slotId) > 0) {
        const observed = await observeStandaloneRestart(handle, request.authority);
        if (!observed.ok) return failed(observed.error);
        appendix = observed.value;
      }
      appendices.push(appendix);
    }
    const spawns = renderIssuedRequestBatch(handle, missing.map(({ authority }, index) =>
      ({ authority, emissionAuthority: registration, appendix: appendices[index] })));
    const spawnable: (SpawnRequest & Readonly<{ task: string }>)[] = missing.map((request, index) =>
      ({ ...request, task: spawns[index].task }));
    return { ok: true, action: {
      kind: "spawn-batch",
      runId: handle.runId,
      publicationIdentity: batchPublicationIdentity(publication.receipt),
      idempotencyKey: { runId: handle.runId, effectId: effectId.value },
      receipt: publication.receipt,
      requests: spawnable,
    } };
  }
  const completion = proveStandaloneRosterCompletion(activeAuthority, resolver, accepted, reviewerProtocols);
  if (!completion.ok) return failed(completion.error.violations.map((entry) => JSON.stringify(entry)).join("; "));
  let reduced = reduceStandaloneReviewMachine(machine, { kind: "complete-roster-proved", completion: completion.value });
  if (!reduced.ok) return failed(reduced.error.message);
  if (reduced.value.kind !== "aggregating") return failed("standalone roster did not reach aggregation");
  const aggregate = aggregateStandaloneReview({ authority: activeAuthority, completion: completion.value });
  if (!aggregate.ok) return failed(aggregate.errors.join("; "));
  if (aggregate.value.kind !== "clean") {
    // No panel checkpoint exists yet: it is written below, after this preparation.
    const preparation = standaloneRefutationPreparation(handle, activeAuthority, aggregate.value.aggregate, null, catalog);
    reduced = reduceStandaloneReviewMachine(reduced.value, {
      kind: "aggregate-has-criticals",
      aggregate: aggregate.value.aggregate,
      panelAuthority: preparation.frozen,
      refutationAuthority: preparation.refutationAuthority,
    });
    if (!reduced.ok || reduced.value.kind !== "awaiting-refutation") return failed(reduced.ok ? "critical route did not reach refutation" : reduced.error.message);
    await handle.writeCheckpoint(serializeStandaloneReviewMachineState(reduced.value));
    // Panel verdicts are the explicit extraction-only publication route: the
    // refutation batch carries no reviewer emission authority, so the shared
    // core renders every task with the caller's instruction verbatim.
    const published = await publishLegacyInitialBatch(handle, preparation.inputs, preparation.packets, "standalone-refutation");
    return published.ok ? { ok: true, action: published.action } : failed(published.message);
  }
  reduced = reduceStandaloneReviewMachine(reduced.value, { kind: "aggregate-clean", aggregate: aggregate.value.aggregate });
  if (!reduced.ok || reduced.value.kind !== "ready-to-finalize") return failed(reduced.ok ? "standalone finalization did not become ready" : reduced.error.message);
  return finalizeStandaloneState(handle, reduced.value);
}


