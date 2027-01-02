/**
 * SubagentStop dispatch for Pi: the spawn tools' `tool_result` handler.
 *
 * When a subagent batch completes, this settles it against the reservation
 * its `tool_call` recorded (recovering that reservation from the Run
 * Directory when the in-memory copy is gone, and parsing either against the
 * session that owns the batch): it releases the batch's write grants and
 * roster entries, finalizes reserved implementation attempts, withdraws the
 * attempt claims of slots refused before launch, reconciles missing
 * gate-owned results, captures request-bound results,
 * hands each remaining result to its named applier in `pi/subagent-result`,
 * and releases the pointer lease last — the equivalent of Claude Code's
 * SubagentStop hooks. Both releases run the batch's claims ledger
 * (`pi/spawn-claims.ts`) through `releaseHeldSpawnClaims`
 * (`pi/spawn-claim-shell.ts`) — the release path session shutdown shares —
 * with the same plan and remaining-debt rule as an
 * admission rollback; settlement also retries the capabilities failed
 * admission compensations orphaned on the owner's session.
 *
 * Each stage is one function at one altitude that takes the reservation
 * explicitly and returns the processing errors it raised; the dispatcher
 * concatenates them in stage order. Every routing decision between a result's
 * I/O observations is pure in `pi/subagent-result-route.ts`; the stages here
 * observe, execute that decision, and write stderr. One failing result never
 * aborts its siblings.
 */

import { observeChangedFileLint } from "../engine/src/handlers/helpers/changed-file-lint-observation";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { match } from "ts-pattern";
import { settleSpecCheck } from "../engine/src/core/spec-check";
import { settleAttemptFault } from "../engine/src/core/implementation-application";
import { environmentFault, type AttemptFault } from "../engine/src/core/attempt-fault";
import { reportSettlement } from "../engine/src/core/settlement-remedy";
import {
  applyReviewResolution,
  hasStandaloneReviewContext,
} from "../engine/src/core/review-output";
import { isRecord } from "../engine/src/core/plain-record";
import { CHILD_FAILED_REASON } from "../engine/src/core/request-attempt";
import { observeTaskGraphProjectBoundary } from "../engine/src/config";
import { observeSharedCodeRoot } from "../engine/src/attempt-workspace";
import { observeAttemptCodeRoot } from "../engine/src/orchestration/attempt-code-root";
import {
  observeWorkspaceDigest,
  type WorkspaceDigestObservation,
  type WorkspaceDigestOptions,
  type WorkspaceDigestResult,
} from "../engine/src/utils/workspace-digest";
import { StateManager } from "../engine/src/state-manager";
import type { Task, TaskGraph } from "../engine/src/types";
import { fsSessionRegistry, parseSessionId } from "../engine/src/machine";
import { stripNamespace } from "../engine/src/utils/strip-namespace";
import { extractTaskId } from "../engine/src/utils/extract-task-id";
import { runtimeWriteBoundaryForTasks } from "../engine/src/utils/runtime-baseline-restore";
import { resolveBaseDirectory, type ResolvedBaseDirectory } from "../engine/src/utils/no-follow-fs";
import { STRICT_RUNTIME_WRITE_BOUNDARY, type RuntimeWriteBoundary } from "../engine/src/runtime-compatibility";
import {
  RUN_DIR_ENV,
  RUNS_ROOT_ENV,
  terminalCaptureRefusal,
} from "../engine/src/orchestration/harness-capture-runtime";
import type { SessionRunBinding } from "../engine/src/orchestration/session-run-bindings";
import { parseIsoInstant, type ImplementationAuthorityDigest } from "../engine/src/core/implementation-completion";
import {
  REPORT_ONLY_STOP_CHECK_PORTS,
  type StopCheckShellPorts,
} from "../engine/src/handlers/subagent-stop/acceptance-stop-check";
import { epochChangedFiles, reportOnlyBlockNote, runStopChecks, stopChecksReportLine, type StopChecksInput } from "../engine/src/handlers/subagent-stop/stop-checks";
import { contractStubStopNote, type ContractStubStore } from "../engine/src/orchestration/contract-stub-materialization";
import { observeTaskMutation } from "../engine/src/orchestration/task-mutation-record";
import { observeTaskOwnerCheck } from "../engine/src/orchestration/task-owner-check-record";
import { LOOM_COMMANDS } from "../engine/src/utils/loom-package-root";
import type { LedgerObservation } from "../engine/src/core/red-then-green-types";
import { renderStopCheckNotes, type StopCheckNote } from "../engine/src/core/stop-check-note";
import {
  applyFailedPiResult,
  applyImplementationPiResult,
  applyDecomposePiResult,
  applyPhaseAgentPiResult,
  applyReviewPiResult,
  applySpecCheckPiResult,
  type RepositoryProbe,
} from "./subagent-result";
import {
  piAllSlotsFailedNote,
  piLauncherSignal,
  piSilentStopNote,
  parsePiSubagentResults,
  piSubagentFailureSignals,
  piSubagentResultFailed,
  type PiSubagentResultEntry,
} from "./subagent-result-batch";
import {
  implementationAuthorityOf,
  piReviewAuthorityProblem,
  piSpecCheckAuthorityProblem,
  reviewAuthorityOf,
  specCheckAuthorityOf,
  type ReservedSlot,
} from "./reserved-slot";
import {
  NO_CHILD_EPOCH,
  piImplementationLedger,
  retireCompletedImplementation,
  type PiResultOutcome,
} from "./subagent-settlement";
import {
  allRunResultsRejectedNote,
  classifyMissingReservedResults,
  missingRunResultDiagnostics,
  reservedSlotsAnswered,
  unrecordableMissingEvidenceDiagnostic,
} from "./reserved-results";
import {
  childStopKey,
  describeChildStop,
  forgetChildStop,
  observeChildStopReceiptExpectation,
  readChildStop,
  verifyChildStopReceipt,
  type ChildStop,
  type ChildStopKey,
} from "./child-stop-record";
import { deriveStopReceiptKey, piGrantedAgentId } from "./write-grant";
import { piSpawnRosterId } from "./tool-input";
import type { PiEmissionLaunchBridge } from "./emission-launch-bridge";
import {
  disposeBatchSlots,
  type BatchSlotDispositions,
  type SlotDisposition,
} from "../engine/src/core/slot-disposition";
import {
  piIssuingRun,
  piResultAuthorityProblem,
  piTaskIdentity,
  recordPiRequestCaptureRejection,
  withdrawPiUndispatchedAttempt,
} from "./review-run-authority";
import type { TrustedReviewWitnesses } from "./trusted-review-witness";
import { capturePiSubagentResult, classifyPiEmissionStartupRefusal } from "./review-capture";
import { describeCause } from "./cleanup-actions";
import {
  pointerLeaseOnly,
  settlementReleasePhrasing,
  withoutPointerLease,
  type DurableClaimReleasePorts,
  type DurableSpawnClaims,
  type SpawnClaimHolder,
} from "./spawn-claims";
import { releaseHeldSpawnClaims, releaseOrphanedSpawnClaims } from "./spawn-claim-shell";
import {
  checkoutMoveBatchNotice,
  dispatchRefusedSlotNotice,
  missingResultMarkersProblem,
  missingTaskGraphNotice,
  piDecomposeAgentId,
  reservedAgentMismatch,
  resultAuthorityRejection,
  resultEvidenceCapabilityOf,
  routeCapturedPiResult,
  routeEmissionStartup,
  type PiResultNotice,
} from "./subagent-result-route";
import {
  ownPiSpawnReservation,
  recoverPiSpawnReservation,
  reservedImplementationFailure,
  spawnedWithoutTaskGraph,
  type OwnedPiSpawnReservation,
  type PiParentSessions,
  type PiSessionId,
  type PiSpawnReservation,
} from "./spawn-reservation";

/**
 * The `RuntimeWriteBoundary` for the implementation settlements this batch
 * finalizes: a restoring boundary over the whole runtime revision domain,
 * provably clean at the in-flight attempts' start and hashed at those
 * attempt-start bytes by the boundary's revision comparison, or the strict
 * boundary.
 *
 * An implementation attempt's writes live inside the runtime revision domain
 * (`engine/src`, `pi`) and are NOT bounded by its declared artifact list — the
 * attempt writing those files is the product — so under the strict boundary
 * the settlement reads its own authorized writes as runtime drift and refuses
 * the state update that records its outcome. Any proven-unrestorable input
 * yields the strict boundary, which keeps the full-domain live comparison in
 * force (fail closed).
 */
function implementationWriteBoundaryFor(
  manager: StateManager,
  taskIds: readonly string[],
): RuntimeWriteBoundary {
  if (taskIds.length === 0) return STRICT_RUNTIME_WRITE_BOUNDARY;
  try {
    const state = manager.load();
    const tasks = state.tasks.filter((task) => taskIds.includes(task.id));
    if (tasks.length === 0) return STRICT_RUNTIME_WRITE_BOUNDARY;
    const boundary = observeTaskGraphProjectBoundary(manager.getPath());
    if (boundary.kind !== "git-repository") return STRICT_RUNTIME_WRITE_BOUNDARY;
    return runtimeWriteBoundaryForTasks(resolveBaseDirectory(boundary.root), tasks);
  } catch (error) {
    process.stderr.write(
      `loom(pi): implementation runtime-baseline restore unavailable, strict revision comparison stays: ` +
      `${describeCause(error)}\n`,
    );
    return STRICT_RUNTIME_WRITE_BOUNDARY;
  }
}

/** The Task ids of a reservation's implementation slots that name one. */
const reservedImplementationTaskIds = (reservation: PiSpawnReservation | undefined): readonly string[] =>
  (reservation?.items ?? []).flatMap((item) =>
    item.kind === "implementation" && item.taskId !== null ? [item.taskId] : []);

/** The Task an ended child worked on, and the attempt it was issued: null when its reservation holds no exact authority. */
export type EndedImplementation = Readonly<{ taskId: string; attempt: ImplementationAuthorityDigest | null }>;

/** What a result's reserved slot says it worked on, or null when it names no Task. */
export const endedImplementationOf = (slot: ReservedSlot | undefined): EndedImplementation | null =>
  slot === undefined || slot.taskId === null
    ? null
    : Object.freeze({ taskId: slot.taskId, attempt: implementationAuthorityOf(slot)?.authorityDigest ?? null });

/**
 * The stop checks, report-only: run by the parent after the subagent has ended
 * when no verified child stop-check receipt can be reused (see
 * `settleImplementationStopChecks`, loom#624; ADR-0216). So a failing
 * owed acceptance testcase or affected test, a Task mutation check that is
 * missing, stale or left survivors (ADR-0071), a Task owner check that is
 * missing, stale or left a finding the Task answers (ADR-0092), or a changed
 * file that fails full-tier lint (ADR-0164) is an operator note here, never a
 * block. The affected check runs over the changed files of the child's own
 * epoch in the parent ledger (`ledger`, FR-035), the same epoch settlement
 * judges. The checks are total, so they never raise a processing
 * error. Prints the report line to the operator and returns it as the note the
 * parent model also gets (#121), or null when there is nothing to say.
 */
export async function reportImplementationStopChecks(
  manager: Readonly<{ load: () => TaskGraph; getPath: () => string }>,
  ended: EndedImplementation | null,
  ledger: LedgerObservation,
  ports: StopCheckShellPorts = REPORT_ONLY_STOP_CHECK_PORTS,
  notifyOperator: (line: string) => void = piStderrNote,
  taskMutation: StopChecksInput["taskMutation"] = observeTaskMutation(LOOM_COMMANDS),
  taskOwnerCheck: StopChecksInput["taskOwnerCheck"] = observeTaskOwnerCheck(LOOM_COMMANDS),
  lint: StopChecksInput["lint"] = observeChangedFileLint,
): Promise<StopCheckNote | null> {
  if (ended === null) return null;
  const { taskId, attempt } = ended;
  const outcome = await runStopChecks({
    loadGraph: () => manager.load(),
    stateFilePath: manager.getPath(),
    taskId,
    attempt,
    agentKey: `pi.${taskId}`,
    changedFiles: epochChangedFiles(ledger, ports),
    taskMutation,
    taskOwnerCheck,
    lint,
    hookStartedAtMs: ports.now(),
    undelivered: async (blockMessage) => reportOnlyBlockNote(taskId, blockMessage),
  }, ports);
  const line = stopChecksReportLine(taskId, outcome);
  if (line === null) return null;
  notifyOperator(line);
  return Object.freeze({ taskId, message: line });
}

/** Inputs to parent-side stop-check settlement, including the child's optional signed receipt (loom#624). */
export type ImplementationStopCheckSettlement = Readonly<{
  manager: Readonly<{ load: () => TaskGraph; getPath: () => string }>;
  ended: EndedImplementation | null;
  ledger: LedgerObservation;
  codeRoot: ResolvedBaseDirectory;
  childStop: ChildStop | null;
  grantToken: string | undefined;
  ports?: StopCheckShellPorts;
  notifyOperator?: (line: string) => void;
  /** Diagnostic sink for rejected or unreadable child receipts; defaults to `piStderrNote`. */
  logRejection?: (line: string) => void;
  observeDigest?: (startPath: string, options?: WorkspaceDigestOptions) => WorkspaceDigestResult<WorkspaceDigestObservation>;
}>;

type ReceiptReuseCheck =
  | Readonly<{ kind: "reused"; taskId: string; reportLine: string | null }>
  | Readonly<{ kind: "rejected"; taskId: string; reason: string }>
  | Readonly<{ kind: "absent" }>;

/**
 * Read-only verification of a child's signed stop-check receipt against the
 * parent's grant-derived key and live workspace, manifest, and ledger
 * observations. Performs no output side effects; every missing, unreadable,
 * tampered, or drifted case fails closed so the caller re-runs stop checks.
 */
function checkChildStopReceipt(input: ImplementationStopCheckSettlement): ReceiptReuseCheck {
  const { manager, ended, ledger, codeRoot, childStop, grantToken } = input;
  if (ended === null || ended.attempt === null) return { kind: "absent" };
  if (childStop?.kind === "unreadable") {
    return { kind: "rejected", taskId: ended.taskId, reason: `child stop record unreadable: ${childStop.reason}` };
  }
  if (childStop?.kind !== "judged" || childStop.receipt === undefined) return { kind: "absent" };
  const key = grantToken === undefined ? null : deriveStopReceiptKey(grantToken);
  if (key === null) return { kind: "rejected", taskId: ended.taskId, reason: "grant token unavailable for receipt verification" };
  const expected = observeChildStopReceiptExpectation({
    taskId: ended.taskId,
    attempt: ended.attempt,
    loadGraph: () => manager.load(),
    codeRoot,
    ledger,
    observeDigest: input.observeDigest ?? observeWorkspaceDigest,
  });
  if (!expected.ok) return { kind: "rejected", taskId: ended.taskId, reason: expected.error };
  const verified = verifyChildStopReceipt(key, childStop.receipt, expected.value);
  return verified.kind === "verified"
    ? { kind: "reused", taskId: ended.taskId, reportLine: verified.reportLine }
    : { kind: "rejected", taskId: ended.taskId, reason: verified.reason };
}

/**
 * Settle an implementation child's stop checks in the parent (loom#624): reuse
 * the child's HMAC-bound receipt when its exact workspace, manifest, and ledger
 * digests still match live observations, and otherwise re-run
 * `reportImplementationStopChecks` from scratch.
 */
export async function settleImplementationStopChecks(
  input: ImplementationStopCheckSettlement,
): Promise<StopCheckNote | null> {
  const notify = input.notifyOperator ?? piStderrNote;
  const logRejection = input.logRejection ?? piStderrNote;
  const checked = checkChildStopReceipt(input);
  return match(checked)
    .with({ kind: "reused" }, ({ taskId, reportLine }) => {
      if (reportLine === null) return null;
      notify(reportLine);
      return Object.freeze({ taskId, message: reportLine });
    })
    .with({ kind: "rejected" }, ({ taskId, reason }) => {
      logRejection(`child stop receipt for ${taskId} not reused (${reason}); re-running stop checks`);
      return reportImplementationStopChecks(input.manager, input.ended, input.ledger, input.ports ?? REPORT_ONLY_STOP_CHECK_PORTS, notify);
    })
    .with({ kind: "absent" }, () =>
      reportImplementationStopChecks(input.manager, input.ended, input.ledger, input.ports ?? REPORT_ONLY_STOP_CHECK_PORTS, notify))
    .exhaustive();
}

/**
 * The contract stubs (AD-9), run before the report-only stop checks: when the
 * result's Task is a contract Task, the stubs its contract's acceptance tests
 * import are written and recorded. Total. What it could not stub is printed
 * to the operator and returned as the note the parent model also gets, or
 * null when there is nothing to say.
 */
export async function reportContractStubs(
  store: ContractStubStore,
  taskId: string | null,
  notifyOperator: (line: string) => void = piStderrNote,
): Promise<StopCheckNote | null> {
  if (taskId === null) return null;
  const message = await contractStubStopNote(store, taskId);
  if (message === null) return null;
  notifyOperator(message);
  return Object.freeze({ taskId, message });
}

/** An operator line on stderr, the channel Pi always has. */
const piStderrNote = (line: string): void => {
  process.stderr.write(`loom(pi): ${line}\n`);
};

/** Write a notice's stderr line and return the processing error it raises. */
const emitNotice = (notice: PiResultNotice): readonly string[] => {
  process.stderr.write(`${notice.stderr}\n`);
  return notice.processingError === null ? [] : [notice.processingError];
};

/** The processing-error result Pi shows the parent in place of the batch's. */
export type PiSubagentStopResponse = { content: { type: "text"; text: string }[]; isError: true };

/** The batch's own result with the stop-check notes appended; `isError` is left as Pi reported it. */
export type PiSubagentStopAmendment<C> = { content: (C | { type: "text"; text: string })[] };

/**
 * What the parent model is shown after settlement (#121), pure. Processing
 * errors replace the result, and any stop-check notes follow them. Notes alone
 * are appended to the batch's own content. Neither means the result stands
 * untouched.
 */
export function piStopResponse<C>(
  original: Readonly<{ content: readonly C[] }>,
  processingErrors: readonly string[],
  stopCheckNotes: readonly StopCheckNote[],
): PiSubagentStopResponse | PiSubagentStopAmendment<C> | undefined {
  const rendered = renderStopCheckNotes(stopCheckNotes);
  const notes = rendered === null ? [] : [{ type: "text" as const, text: rendered }];
  if (processingErrors.length > 0) {
    return {
      content: [{
        type: "text" as const,
        text: `Loom Pi subagent evidence processing failed:\n- ${processingErrors.join("\n- ")}`,
      }, ...notes],
      isError: true,
    };
  }
  return notes.length === 0 ? undefined : { content: [...original.content, ...notes] };
}

export type PiSubagentStopPorts = Readonly<{
  parentSessions: PiParentSessions;
  emissionLaunchBridge: PiEmissionLaunchBridge;
  /** The witness aggregate exactly captured standalone transcripts join. */
  reviewWitnesses: TrustedReviewWitnesses;
  /** The durable release ports (`piDurableClaimReleasePorts` in production)
   *  settlement releases the batch's grants, roster entries and lease by —
   *  the same ports admission rollback and shutdown use. */
  durableClaimReleases: (sessionId: PiSessionId) => DurableClaimReleasePorts;
  /** Where an operator line goes: the extension passes `piOperatorNoteSink`
   *  (the UI when there is one); unset is stderr, the channel Pi always has. */
  notifyOperator?: (line: string) => void;
}>;

/** What every stage of one batch's settlement reads. */
type PiStopBatch = Readonly<{
  /** The raw tool call id, as the per-result capture authority reads it. */
  toolCallId: unknown;
  resultSessionId: PiSessionId | null;
  /** The session's directory: its graph settles a batch no session pointer names one for. */
  cwd: string;
  /** Both identities parsed, once; `null` when either is missing, so the
   *  batch owns no session debt to settle. */
  owner: SpawnClaimHolder | null;
  /** The reservation the batch settles against, proven to name the owner's
   *  session; `undefined` when none exists or none resolved. */
  reservation: OwnedPiSpawnReservation | undefined;
  parentSessions: PiParentSessions;
  durableClaimReleases: PiSubagentStopPorts["durableClaimReleases"];
  /** Each spawn item's write-grant token, captured before settlement releases
   *  the grants: the parent reads each child's ledger epoch through it. */
  grantTokens: ReadonlyMap<number, string>;
  /** Each slot's disposition (loom#226): the one decision of which slots the
   *  batch's dispatch guard refused before launch, which to settle from their
   *  result and which to reconcile as missing. Every stage switches on it. */
  dispositions: BatchSlotDispositions;
  notifyOperator: (line: string) => void;
}>;

/** The ledger epoch of the child in the batch's slot `index`: what every settlement of that slot reads. */
const batchChildLedger = (batch: Pick<PiStopBatch, "resultSessionId" | "grantTokens">, index: number, agentType: string): LedgerObservation =>
  piImplementationLedger(batch.resultSessionId, batch.grantTokens.get(index) ?? null, agentType, fsSessionRegistry);

/** The key each spawn slot's child kept its stops under (ADR-0216). A slot without a grant has none. */
const batchChildStopKeys = ({ owner, grantTokens }: Pick<PiStopBatch, "owner" | "grantTokens">): ReadonlyMap<number, ChildStopKey> =>
  new Map(owner === null ? [] : [...grantTokens].flatMap(([slot, token]) => {
    const agentId = piGrantedAgentId(token);
    return agentId === null ? [] : [[slot, childStopKey(owner.sessionId, agentId)] as const];
  }));

/** What the note over slot `index` adds about its child's own stops, or null when there is nothing to add. */
function batchChildStopText(batch: PiStopBatch, index: number): string | null {
  const key = batchChildStopKeys(batch).get(index);
  return key === undefined ? null : describeChildStop(readChildStop(key));
}

/** How one batch's reservation resolved against its owner. */
type PiStopReservationResolution = Readonly<{
  reservation: OwnedPiSpawnReservation | undefined;
  /** Why no reservation could be settled against, a processing error. */
  resolutionFailure: string | null;
}>;

/**
 * The reservation in memory, else its durable Run Directory recovery (stored
 * back on the session), parsed against the owner's session either way. A
 * failed recovery, or a reservation naming another session, is a processing
 * error and leaves the batch nothing to settle against.
 */
function resolveStopReservation(
  owner: SpawnClaimHolder | null,
  parentSessions: PiParentSessions,
): PiStopReservationResolution {
  if (owner === null) return { reservation: undefined, resolutionFailure: null };
  const { sessionId, toolCallId } = owner;
  const refuse = (diagnostic: string): PiStopReservationResolution => {
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
    return { reservation: undefined, resolutionFailure: diagnostic };
  };
  const owned = (reservation: PiSpawnReservation): PiStopReservationResolution => {
    const parsed = ownPiSpawnReservation(sessionId, reservation);
    return parsed.ok ? { reservation: parsed.value, resolutionFailure: null } : refuse(parsed.error);
  };
  const inMemory = parentSessions.get(sessionId)?.spawnReservations.get(toolCallId);
  if (inMemory !== undefined) return owned(inMemory);
  let recovered: PiSpawnReservation | null;
  try {
    recovered = recoverPiSpawnReservation(sessionId, toolCallId);
  } catch (error) {
    return refuse(`durable Pi orchestration reservation recovery failed: ${describeCause(error)}`);
  }
  if (recovered === null) return { reservation: undefined, resolutionFailure: null };
  const resolution = owned(recovered);
  if (resolution.reservation !== undefined) {
    parentSessions.runtimeFor(sessionId).spawnReservations.set(toolCallId, resolution.reservation);
  }
  return resolution;
}

/**
 * Release the part `select` picks of the durable claims ledger the batch
 * still holds through `releaseHeldSpawnClaims` — the release path shutdown
 * shares, over durable release ports only, because a dispatched batch holds
 * no launch, prompt rewrite or witness claim. Every step runs; the session
 * keeps exactly what failed, so shutdown can retry a transient result-time
 * failure without replaying released capabilities.
 *
 * Roster entries are removed under the owner's session, which the stored
 * reservation is parsed against. A batch whose reservation did not resolve
 * holds only its grants here; a stored reservation naming another session
 * stays on the parent session as debt rather than being released under the
 * wrong session (its refusal is already this batch's resolution failure).
 */
async function releaseSettledClaims(
  batch: PiStopBatch,
  select: (held: DurableSpawnClaims) => DurableSpawnClaims,
): Promise<readonly string[]> {
  const { owner, parentSessions, durableClaimReleases } = batch;
  if (owner === null) return [];
  const { errors } = await releaseHeldSpawnClaims(
    owner,
    parentSessions,
    select,
    settlementReleasePhrasing(owner),
    durableClaimReleases(owner.sessionId),
  );
  for (const error of errors) process.stderr.write(`loom(pi): reserved subagent cleanup failed: ${error}\n`);
  return errors;
}

/**
 * Retry the capabilities failed admission compensations orphaned on the
 * owner's session. They belong to no batch, so a failure is reported on
 * stderr but never becomes this batch's processing error; shutdown retries
 * again and surfaces whatever is still owed.
 */
async function retryOrphanedClaims(batch: PiStopBatch): Promise<void> {
  const { owner, parentSessions, durableClaimReleases } = batch;
  if (owner === null) return;
  const errors = await releaseOrphanedSpawnClaims(owner.sessionId, parentSessions, durableClaimReleases(owner.sessionId));
  for (const error of errors) process.stderr.write(`loom(pi): orphaned spawn claim cleanup failed: ${error}\n`);
}

/** Terminalise one request-bound result's capture slot; returns the failure
 *  to record when the rejection itself could not be recorded cleanly. */
async function persistCaptureRejection(
  runBinding: SessionRunBinding,
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
  diagnostic: string,
): Promise<readonly string[]> {
  const failure = await recordPiRequestCaptureRejection(runBinding, toolCallId, resultIndex, agentType, diagnostic);
  if (failure === null) return [];
  process.stderr.write(`loom(pi): ${failure}\n`);
  return [failure];
}

/** Settle the batch's reserved implementation slot `index`, whose result processing crashed. */
async function settleReservedImplementationCrash(
  batch: PiStopBatch,
  index: number,
  diagnostic: string,
): Promise<readonly string[]> {
  const { reservation } = batch;
  const item = reservation?.items[index];
  if (item?.role !== "implementation") return [];
  const ledger = batchChildLedger(batch, index, item.agentType);
  const finalizedAt = parseIsoInstant(new Date().toISOString(), "Pi crash-settlement instant");
  if (!finalizedAt.ok) return [finalizedAt.error.errors.join("; ")];
  try {
    const plainManager = StateManager.fromLocalSession(reservation?.sessionId ?? "", batch.cwd);
    if (plainManager === null) return [`cannot settle crashed reserved implementation ${item.taskId}: task graph unavailable`];
    // The crashed attempt may have written engine/src/pi artifacts (declared
    // or not) before failing: restore the whole in-flight batch's baseline
    // domain for the write boundary's revision comparison, exactly like the
    // finalize path below. Unprovable inputs yield the strict boundary.
    const manager = plainManager.withWriteBoundary(implementationWriteBoundaryFor(plainManager, reservedImplementationTaskIds(reservation)));
    const applied = await manager.updateAndReturn((state) => {
      const settlement = settleAttemptFault(
        state,
        item.authority,
        finalizedAt.value,
        environmentFault("result-processing-crashed", diagnostic),
        ledger,
      );
      if (settlement.kind === "error") throw new Error(JSON.stringify(settlement.error));
      return { state: settlement.state, value: settlement };
    });
    if (applied.kind === "ignored") {
      process.stderr.write(
        `loom(pi): crashed result for ${item.taskId} was ${applied.reason}; current authority preserved\n`,
      );
      return [];
    }
    process.stderr.write(`loom(pi): ${item.taskId} settlement: ${reportSettlement(item.taskId, applied)}\n`);
    return [];
  } catch (error) {
    return [
      `cannot settle crashed reserved implementation ${item.taskId}: ` +
      `${describeCause(error)}`,
    ];
  }
}

/**
 * Finalize every reserved implementation attempt the batch settles. A slot
 * the dispatch guard refused before launch settles as unavailable under the
 * batch's one cause: the reservation is released and no retry budget is
 * spent, so the Task is dispatched again after /reload.
 */
async function finalizeReservedImplementations(
  batch: PiStopBatch,
  entries: readonly PiSubagentResultEntry[],
): Promise<readonly string[]> {
  const { reservation, dispositions } = batch;
  if (!reservation || !reservation.items.some((item) => item.kind === "implementation")) return [];
  let manager: StateManager | null;
  try {
    manager = StateManager.fromLocalSession(reservation.sessionId, batch.cwd);
  } catch (error) {
    // Guarded like the sibling `manager.update` below. An unguarded throw here
    // — resolveTaskGraph REFUSES its local fallback and throws for any
    // non-ENOENT read of the session pointer (EACCES/EIO/ELOOP/ENOTDIR) —
    // would escape the whole `tool_result` handler: no finalization, no
    // per-result evidence loop, no capture terminalization, zero
    // diagnostics, tasks stuck `executing`. The throw becomes a diagnostic
    // and the batch continues.
    const diagnostic = `cannot finalize reserved implementation attempts for session ${reservation.sessionId} ` +
      `— task graph pointer unreadable: ${describeCause(error)}`;
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
    return [diagnostic];
  }
  if (!manager) {
    // Ad-hoc: no graph existed at spawn, so there is no attempt record to
    // finalize and nothing was lost.
    if (spawnedWithoutTaskGraph(reservation)) {
      process.stderr.write(
        `loom(pi): ad-hoc implementation spawn for session ${reservation.sessionId} — no task graph to finalize\n`,
      );
      return [];
    }
    const diagnostic = `cannot finalize reserved implementation attempts for session ${reservation.sessionId} — task graph unavailable`;
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
    return [diagnostic];
  }
  const finalizedAt = parseIsoInstant(new Date().toISOString(), "Pi finalization instant");
  if (!finalizedAt.ok) return [finalizedAt.error.errors.join("; ")];
  // Restore the reserved attempts' declared artifacts to their attempt-start
  // bytes for the write boundary's revision comparison, so the settlement of
  // an attempt that (correctly) wrote engine/src or pi files is not refused
  // as runtime drift. Unprovable inputs yield the strict boundary.
  manager = manager.withWriteBoundary(implementationWriteBoundaryFor(manager, reservedImplementationTaskIds(reservation)));
  // Every attempt's epoch is read before the State File is locked, so no file
  // but the State File is read under its lock. A slot refused before launch
  // ran no child: it has no epoch by design, which is not a ledger that was lost.
  const ledgers = reservation.items.map((item, index) =>
    item.role === "implementation" && dispositions.slots[index]?.kind !== "refused-before-launch"
      ? batchChildLedger(batch, index, item.agentType)
      : NO_CHILD_EPOCH);
  try {
    const committed = await manager.updateAndReturn((initial) => {
      let state: TaskGraph = initial;
      const diagnostics: string[] = [];
      const logs: string[] = [];
      for (const [index, item] of reservation.items.entries()) {
        if (item.kind !== "implementation" || item.taskId === null) continue;
        if (item.role !== "implementation") {
          logs.push(
            `implementation slot ${index + 1}/${item.taskId} has no exact attempt authority — current reservation preserved`,
          );
          continue;
        }
        const retired = retireCompletedImplementation(state, item.authority);
        if (retired.retired) {
          state = retired.state;
          logs.push(`retired completed/missing implementation reservation for ${item.taskId}`);
          continue;
        }
        const failure = match<SlotDisposition, AttemptFault | null>(dispositions.slots[index])
          .with({ kind: "refused-before-launch" }, ({ cause }) =>
            environmentFault("spawn-refused", `${item.agentType} was refused before launch: ${cause}`))
          .with({ kind: "settle" }, { kind: "missing" }, () => reservedImplementationFailure(
            item.agentType,
            item.taskId,
            item.authority.taskId,
            entries[index],
          ))
          .exhaustive();
        if (failure === null) continue;

        const applied = settleAttemptFault(state, item.authority, finalizedAt.value, failure, ledgers[index]);
        if (applied.kind === "error") {
          const diagnostic = `Oracle could not finalize ${item.taskId}: ${JSON.stringify(applied.error)}`;
          diagnostics.push(diagnostic);
          logs.push(`${diagnostic}; current attempt preserved`);
          continue;
        }
        state = applied.state;
        if (applied.kind === "applied") logs.push(`${item.taskId} settlement: ${reportSettlement(item.taskId, applied)}`);
        if (applied.kind === "ignored" && applied.reason === "stale") {
          logs.push(`late result for ${item.taskId} does not match its current attempt authority — replacement preserved`);
        }
      }
      return {
        state,
        value: Object.freeze({
          diagnostics: Object.freeze(diagnostics),
          logs: Object.freeze(logs),
        }),
      };
    });
    // The callback may accumulate in-memory diagnostics, but performs no
    // external I/O. Emit only after the protected-state commit proves they
    // describe durable state.
    for (const line of committed.logs) process.stderr.write(`loom(pi): ${line}\n`);
    return committed.diagnostics;
  } catch (error) {
    const diagnostic = `reserved implementation finalization failed: ${describeCause(error)}`;
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
    return [diagnostic];
  }
}

/**
 * A reservation is the authoritative expected batch. Pi may return a shorter
 * or reordered results array after a child disappears. Reconcile every
 * gate-owned slot before any malformed-details early return so stale
 * review/spec evidence cannot remain authoritative. Only `missing` slots are
 * reconciled: a slot the batch's dispatch guard refused is not missing, since
 * the parent knows why it has no result, and it stays retriable. Each terminal
 * rejection carries what the launcher left at its slot, and a batch rejected
 * whole is named once as the shared-infrastructure signature it is (loom#226).
 */
async function reconcileMissingReservedResults(
  reservation: OwnedPiSpawnReservation,
  rawResults: readonly unknown[],
  { toolCallId, dispositions, cwd }: Pick<PiStopBatch, "toolCallId" | "dispositions" | "cwd">,
): Promise<readonly string[]> {
  const processingErrors: string[] = [];
  const { reviews: missingReviews, specChecks: missingSpecChecks, runResults: missingRunResults } =
    classifyMissingReservedResults(
      reservation.items,
      dispositions.slots,
      reservation.orchestrationRunBinding !== null,
    );
  const rejectedRunResults = missingRunResults.map((missing) =>
    Object.freeze({ ...missing, signal: piLauncherSignal(rawResults, missing.index) }));
  const wholeBatchRejected = allRunResultsRejectedNote(
    rejectedRunResults.map(({ signal }) => signal),
    reservation.items.length,
  );
  if (wholeBatchRejected !== null) {
    processingErrors.push(wholeBatchRejected);
    process.stderr.write(`loom(pi): ${wholeBatchRejected}\n`);
  }
  for (const { item, index, signal } of rejectedRunResults) {
    const { result: resultDiagnostic, capture: captureDiagnostic } = missingRunResultDiagnostics(index, item.agentType, signal);
    processingErrors.push(resultDiagnostic);
    process.stderr.write(`loom(pi): ${resultDiagnostic}\n`);
    const runBinding = reservation.orchestrationRunBinding;
    if (runBinding === null) {
      const failure = `cannot terminalize absent or unusable ${item.agentType}[${index}]: reservation lost its run binding`;
      processingErrors.push(failure);
      process.stderr.write(`loom(pi): ${failure}\n`);
    } else {
      processingErrors.push(...await persistCaptureRejection(runBinding, toolCallId, index, item.agentType, captureDiagnostic));
    }
  }
  // An ad-hoc batch has no State File to mark, so the persistence arm below
  // cannot run — which used to skip the whole reporting block, and a reserved
  // reviewer that died without returning left no trace anywhere. There is no
  // protected state to record an evidence failure against, so this stays
  // operator-visible rather than an orchestration failure; what must not
  // happen is silence.
  const missingGateOwned = missingReviews.length > 0 || missingSpecChecks.length > 0;
  if (!missingGateOwned) return processingErrors;
  if (spawnedWithoutTaskGraph(reservation)) {
    const diagnostic = unrecordableMissingEvidenceDiagnostic({
      sessionId: reservation.sessionId,
      reviews: missingReviews.length,
      specChecks: missingSpecChecks.length,
    });
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
    return processingErrors;
  }
  const unpersisted = `cannot persist ${missingReviews.length} missing reserved review result(s) and ` +
    `${missingSpecChecks.length} missing reserved spec-check result(s) for session ${reservation.sessionId}`;
  const fail = (diagnostic: string): readonly string[] => {
    processingErrors.push(diagnostic);
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
    return processingErrors;
  };
  let manager: StateManager | null;
  try {
    manager = StateManager.fromLocalSession(reservation.sessionId, cwd);
  } catch (error) {
    // Guarded exactly like the sibling `manager.update` below: resolveTaskGraph
    // refuses its local fallback and throws for any non-ENOENT read of the
    // session pointer (EACCES/EIO/ELOOP/ENOTDIR). The pointer is
    // present-but-unreadable, not absent, so the ad-hoc and "task graph
    // unavailable" arms do not apply; the batch continues to the per-result
    // evidence loop.
    return fail(`${unpersisted} — task graph pointer unreadable: ${describeCause(error)}`);
  }
  if (!manager) return fail(`${unpersisted} — task graph unavailable`);
  const runAt = new Date().toISOString();
  // Guarded so an unguarded throw (corrupt state JSON, lock contention, disk
  // failure) cannot escape the whole `tool_result` handler — skipping the
  // per-result evidence loop, whose contract is that one failure must not
  // abort the rest of the batch — and leave tasks stuck `executing` with zero
  // `processingErrors` and zero stderr. The throw becomes a diagnostic and the
  // batch continues.
  try {
    const settled = await manager.updateAndReturn((state) => {
      const appliedReviewIndexes: number[] = [];
      const tasks = state.tasks.map<Task>((task) => {
        const failures = missingReviews.filter(({ item }) => item.taskId === task.id);
        return failures.reduce<Task>((current, { item, index }) => {
          if (piReviewAuthorityProblem(current, item.agentType, reviewAuthorityOf(item)) !== null) {
            return current;
          }
          const next = applyReviewResolution(current, {
            kind: "evidence-failed" as const,
            agent: item.agentType,
            message: `reserved reviewer result ${index + 1} for ${item.agentType} was missing or mismatched`,
          });
          if (next !== current) appliedReviewIndexes.push(index);
          return next;
        }, task);
      });
      const reviewedState: TaskGraph = { ...state, tasks };
      const specAuthorityProblems: string[] = [];
      let settledState = reviewedState;
      if (missingSpecChecks.length > 1) {
        specAuthorityProblems.push("multiple reserved spec-check slots were missing; no unique authority exists");
      } else if (missingSpecChecks.length === 1) {
        const missing = missingSpecChecks[0];
        const authority = specCheckAuthorityOf(missing.item);
        const problem = piSpecCheckAuthorityProblem(state, authority);
        if (problem !== null || authority === null) {
          specAuthorityProblems.push(problem ?? "reserved spec-check authority is absent");
        } else {
          settledState = settleSpecCheck(reviewedState, {
            kind: "capture-failure",
            wave: authority.wave,
            runAt,
            error: `reserved spec-check result ${missing.index + 1} for spec-check-invoker was missing or mismatched`,
          }).state;
        }
      }
      return {
        state: settledState,
        value: Object.freeze({
          appliedReviewIndexes: Object.freeze(appliedReviewIndexes),
          specAuthorityProblems: Object.freeze(specAuthorityProblems),
        }),
      };
    });
    // These lines announce evidence that was RECORDED, so they stay inside the
    // `try`: printing them after a failed write would report a state change
    // that never happened.
    for (const { item, index } of missingReviews) {
      if (settled.appliedReviewIndexes.includes(index)) {
        process.stderr.write(
          `loom(pi): reserved reviewer result ${index + 1} for ${item.agentType}/${item.taskId} was missing or mismatched — marking evidence_capture_failed\n`,
        );
      } else {
        const diagnostic = `reserved reviewer result ${index + 1} for ${item.agentType}/${item.taskId} was not applied under locked current review authority`;
        processingErrors.push(diagnostic);
        process.stderr.write(`loom(pi): ${diagnostic}\n`);
      }
    }
    for (const { index } of missingSpecChecks) {
      process.stderr.write(
        settled.specAuthorityProblems.length === 0
          ? `loom(pi): reserved spec-check result ${index + 1} for spec-check-invoker was missing or mismatched — marking evidence_capture_failed\n`
          : `loom(pi): reserved spec-check result ${index + 1} was not applied: ${settled.specAuthorityProblems.join("; ")}\n`,
      );
    }
    processingErrors.push(...settled.specAuthorityProblems);
    return processingErrors;
  } catch (error) {
    return fail(`${unpersisted}: ${describeCause(error)}`);
  }
}

/**
 * Withdraw the attempt claim of every reserved slot the batch's dispatch guard
 * refused before launch (loom#226 with loom#258). The child never received its
 * task — the same fact that makes `retain-authority` withdraw — so its issued
 * request stays retriable only once the claim its correlator took is released:
 * a claim that outlived its child would refuse the documented retry as a
 * duplicate spawn.
 *
 * Driven by the reservation, not by the results array: the claim was taken
 * under the reserved item's own agent identity, and a refused slot Pi returned
 * no result for still holds one. A batch without a run binding took no claim.
 */
async function withdrawRefusedAttemptClaims(
  reservation: OwnedPiSpawnReservation,
  toolCallId: unknown,
  dispositions: BatchSlotDispositions,
): Promise<readonly string[]> {
  const runBinding = reservation.orchestrationRunBinding;
  if (runBinding === null) return [];
  const failures: string[] = [];
  for (const [index, item] of reservation.items.entries()) {
    if (dispositions.slots[index]?.kind !== "refused-before-launch") continue;
    failures.push(...await withdrawUndispatchedAttempt(runBinding, toolCallId, index, item.agentType));
  }
  return failures;
}

/** Withdraw one undispatched child's attempt claim; returns the failure to
 *  record when the claim could not be withdrawn. */
async function withdrawUndispatchedAttempt(
  runBinding: SessionRunBinding,
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
): Promise<readonly string[]> {
  const failure = await withdrawPiUndispatchedAttempt(runBinding, toolCallId, resultIndex, agentType);
  if (failure === null) return [];
  process.stderr.write(`loom(pi): ${failure}\n`);
  return [failure];
}

/** The per-result facts every stage of one result's processing reads. */
type PiResultContext = Readonly<{
  batch: PiStopBatch;
  /** The one port result processing crosses: exact captures are witnessed. */
  reviewWitnesses: TrustedReviewWitnesses;
  sessionId: string;
  rawResults: readonly unknown[];
  resultIndex: number;
  result: Extract<PiSubagentResultEntry, { ok: true }>["result"];
}>;

/**
 * Process one parsed result: authority, startup outcome, capture, routing,
 * then — only on a settle route — the TaskGraph applier. Appends the
 * processing errors it raises to `processingErrors`, and any stop-check note
 * to `stopCheckNotes`, as it goes, so the ones raised before a throw survive
 * it; the caller isolates the throw.
 */
async function processPiResult(
  context: PiResultContext,
  processingErrors: string[],
  stopCheckNotes: StopCheckNote[],
): Promise<void> {
  const { batch, reviewWitnesses, sessionId, rawResults, resultIndex, result } = context;
  const { toolCallId, resultSessionId, reservation } = batch;
  const record = (notice: PiResultNotice | null): void => {
    if (notice !== null) processingErrors.push(...emitNotice(notice));
  };
  const agentType = stripNamespace(result.agent);
  const reservedItem = reservation?.items[resultIndex];
  const markers = piTaskIdentity(result.task, `Pi result ${resultIndex + 1}/${agentType}`);
  // Without a reservation, only the session's own bindings can name the run:
  // the reservation is where a spawn-time explicit run was carried.
  const durableRunBinding = reservation?.orchestrationRunBinding ??
    (markers !== null && resultSessionId !== null
      ? piIssuingRun(resultSessionId, null, [markers]).binding
      : null);
  const runBound = durableRunBinding !== null ||
    process.env[RUNS_ROOT_ENV] !== undefined || process.env[RUN_DIR_ENV] !== undefined;
  const mismatch = reservedAgentMismatch({
    agentType,
    reservedAgentType: reservedItem?.agentType,
    resultIndex,
    runBound,
  });
  if (mismatch !== null) return record(mismatch);
  if (durableRunBinding !== null) {
    const authorityProblem = markers === null
      ? missingResultMarkersProblem(resultIndex, agentType)
      : piResultAuthorityProblem(durableRunBinding, toolCallId, resultIndex, agentType, markers);
    if (authorityProblem !== null) {
      const rejection = resultAuthorityRejection(agentType, authorityProblem);
      record(rejection.notice);
      processingErrors.push(...await persistCaptureRejection(
        durableRunBinding,
        toolCallId,
        resultIndex,
        agentType,
        rejection.captureRejection,
      ));
      return;
    }
  }

  // Cleanup subagent flag. Parse the session id before interpolating it into
  // the SUBAGENT_DIR path (path-traversal guard); an unsafe id could never
  // have named a tracking file, so there is nothing to clean up.
  const safeSessionId = parseSessionId(sessionId);
  if (safeSessionId === null) {
    process.stderr.write(`loom: invalid session id ${JSON.stringify(sessionId)} — subagent flag cleanup skipped\n`);
  } else if (!reservedItem) {
    // Compatibility for a result emitted by an older Pi call that predates
    // reservation capture. New calls release their roster entry in
    // releaseSettledClaims, from reservation authority, before any result
    // is processed.
    try {
      await fsSessionRegistry.removeActive(safeSessionId, piSpawnRosterId(toolCallId, resultIndex, agentType));
    } catch (err) {
      const diagnostic = `subagent flag cleanup failed for ${agentType}/${safeSessionId}: ${describeCause(err)}`;
      processingErrors.push(diagnostic);
      process.stderr.write(`loom: ${diagnostic}\n`);
    }
  }

  const startup = routeEmissionStartup(
    durableRunBinding !== null && reservation !== undefined && reservedItem !== undefined
      ? classifyPiEmissionStartupRefusal({
          rawResult: rawResults[resultIndex],
          result,
          reservation,
          reservedItem,
          runBinding: durableRunBinding,
          toolCallId,
          resultIndex,
          agentType,
        })
      : Object.freeze({ kind: "ordinary" as const }),
    agentType,
    resultIndex,
  );
  record(startup.notice);
  if (startup.kind === "retain-authority") {
    // The child never received its task, so its attempt claim is withdrawn:
    // the same issued request is retried by a new tool call, and a claim that
    // outlived its child would refuse that retry as a duplicate spawn.
    // `retain-authority` is only reachable under a run binding.
    if (durableRunBinding !== null) {
      processingErrors.push(...await withdrawUndispatchedAttempt(durableRunBinding, toolCallId, resultIndex, agentType));
    }
    return;
  }

  // Request-bound capture runs BEFORE the standalone short-circuit and before
  // any StateManager resolution — the same two orderings dispatch.ts documents
  // as load-bearing on the Claude side. It reads only the run directory it is
  // pointed at, never a State File, so a run beside an active wave cannot
  // cross into it.
  const evidence = resultEvidenceCapabilityOf(result);
  const resultFailed = piSubagentResultFailed(result);
  const captureOutcome = await capturePiSubagentResult(
    toolCallId,
    resultIndex,
    agentType,
    { evidence, messages: result.messages, model: result.model },
    durableRunBinding,
    resultFailed && runBound
      ? terminalCaptureRefusal(
          CHILD_FAILED_REASON,
          `${agentType} exited without a successful result (${piSubagentFailureSignals(result)})`,
        )
      : null,
  );
  if (captureOutcome.kind === "captured" && durableRunBinding !== null && resultSessionId !== null) {
    try {
      reviewWitnesses.remember(resultSessionId, durableRunBinding, agentType, result.task, captureOutcome);
    } catch (error) {
      const diagnostic = `cannot retain process-local review authority for ${agentType}: ${describeCause(error)}`;
      processingErrors.push(diagnostic);
      process.stderr.write(`loom(pi): ${diagnostic}\n`);
    }
  }

  const route = routeCapturedPiResult({
    agentType,
    reservedKind: reservedItem?.kind,
    runBound,
    standaloneContext: hasStandaloneReviewContext(result.task),
    resultFailed,
    spawnedWithoutTaskGraph: spawnedWithoutTaskGraph(reservation),
    capture: captureOutcome,
    evidence,
  });
  if (route.kind === "skip") return record(route.notice);

  const mgr = StateManager.fromLocalSession(sessionId, batch.cwd);
  if (!mgr) return record(missingTaskGraphNotice(agentType, sessionId));

  // Implementation settlement in this batch may have written declared
  // engine/src/pi artifacts: restore those attempts' declared, clean-at-spawn
  // artifacts to their attempt-start bytes for the write boundary's revision
  // comparison (see implementationWriteBoundaryFor). Unprovable inputs yield
  // the strict boundary, so the full-domain live comparison stays.
  let settlementMgr = mgr;
  try {
    const state = mgr.load();
    const settleTaskIds = [
      ...new Set([
        ...(state.executing_tasks ?? []),
        ...(reservation?.items ?? []).flatMap((item) => item.taskId === null ? [] : [item.taskId]),
      ]),
    ];
    settlementMgr = mgr.withWriteBoundary(implementationWriteBoundaryFor(mgr, settleTaskIds));
  } catch (error) {
    process.stderr.write(
      `loom(pi): implementation runtime-baseline restore unavailable, strict revision comparison stays: ` +
      `${describeCause(error)}\n`,
    );
  }
  const store = settlementMgr;
  // A Git failure throws and the per-result shell records infrastructure
  // failure; it never substitutes the runtime checkout or cwd for the
  // TaskGraph's project boundary.
  const projectBoundary = observeTaskGraphProjectBoundary(mgr.getPath());
  const emit = (applied: PiResultOutcome): void => {
    processingErrors.push(...applied.processingErrors);
    for (const line of applied.log) process.stderr.write(`${line}\n`);
  };

  // Each applier is one named concern in `pi/subagent-result`, taking the
  // state store and the repository as ports. They decide and persist; this
  // dispatcher owns stderr and which of their diagnostics count as
  // orchestration processing errors. A failed process may retain
  // valid-looking assistant text: it is settled as a failure, persisted only
  // under exact current reserved authority, so stale evidence cannot
  // overwrite a newer slot while a healthy sibling remains visible.
  switch (route.applier.kind) {
    case "failed":
      return emit(await applyFailedPiResult({
        store,
        agentType,
        result,
        reservedSlot: reservedItem,
        now: new Date().toISOString(),
        projectBoundary,
        readLedger: () => batchChildLedger(batch, resultIndex, agentType),
      }));
    case "phase": {
      const applied = await applyPhaseAgentPiResult({
        store,
        agentType,
        completedPhase: route.applier.phase,
        result,
        now: new Date().toISOString(),
        phaseArtifactBaseDir: projectBoundary.root,
      });
      // Told beside a refusal only: a phase that advanced needs no more said about its agent.
      const childStop = applied.processingErrors.length === 0 ? null : batchChildStopText(batch, resultIndex);
      return emit(childStop === null ? applied : { ...applied, processingErrors: [...applied.processingErrors, `${agentType}: ${childStop}`] });
    }
    case "decompose": {
      // The decompose agent's answer is captured and admitted where it is
      // produced (ADR-0129), under the spawning call's id and its place in the batch.
      const agentId = piDecomposeAgentId(toolCallId, resultIndex);
      if (!agentId.ok) return record({ stderr: `loom(pi): ${agentId.error}`, processingError: agentId.error });
      return emit(await applyDecomposePiResult({
        store,
        agentType,
        completedPhase: "decompose",
        result,
        now: new Date().toISOString(),
        phaseArtifactBaseDir: projectBoundary.root,
        agentId: agentId.value,
        statePath: mgr.getPath(),
      }));
    }
    case "implementation": {
      // Resolved once, here (ADR-0116), so every path settlement compares with it is spelled the way the root is.
      // A result no Task's slot reserved settles nothing, so it has no attempt whose root to ask for.
      const taskId = reservedItem?.taskId ?? null;
      const codeRoot = taskId === null ? observeSharedCodeRoot(mgr.getPath()) : observeAttemptCodeRoot(mgr.getPath(), taskId);
      if (!codeRoot.ok) throw new Error(codeRoot.reason);
      const repository: RepositoryProbe = {
        root: () => codeRoot.root,
        isRepo: () => projectBoundary.kind === "git-repository",
      };
      // One read of the child's epoch, shared by the report-only stop checks (I7) and settlement (I6).
      const ledger = batchChildLedger(batch, resultIndex, agentType);
      const stubNote = await reportContractStubs(mgr, taskId, batch.notifyOperator);
      if (stubNote !== null) stopCheckNotes.push(stubNote);
      const childStopKeyForSlot = batchChildStopKeys(batch).get(resultIndex);
      const childStop = childStopKeyForSlot === undefined ? null : readChildStop(childStopKeyForSlot);
      const note = await settleImplementationStopChecks({
        manager: mgr,
        ended: endedImplementationOf(reservedItem),
        ledger,
        codeRoot: codeRoot.root,
        childStop,
        grantToken: batch.grantTokens.get(resultIndex),
        ports: REPORT_ONLY_STOP_CHECK_PORTS,
        notifyOperator: batch.notifyOperator,
      });
      if (note !== null) {
        const childStopText = childStop === null ? null : describeChildStop(childStop);
        if (childStopText !== null) batch.notifyOperator(`${note.taskId}: ${childStopText}`);
        stopCheckNotes.push(childStopText === null ? note : Object.freeze({ taskId: note.taskId, message: `${note.message}\n(${childStopText})` }));
      }
      return emit(await applyImplementationPiResult({
        store,
        repository,
        authoritativeStatePath: mgr.getPath(),
        agentType,
        result,
        reservedSlot: reservedItem,
        ledger,
      }));
    }
    case "review":
      return emit(await applyReviewPiResult({
        store,
        agentType,
        result,
        reservedSlot: reservedItem,
      }));
    case "spec-check":
      return emit(await applySpecCheckPiResult({
        store,
        result,
        reservedSlot: reservedItem,
        now: new Date().toISOString(),
        projectBoundary,
      }));
    case "none":
      return;
  }
}

/** Settle every authorized result, isolating each one's failure. Stop-check
 *  notes are appended to `stopCheckNotes`; processing errors are returned. */
async function settleBatchResults(
  batch: PiStopBatch,
  reviewWitnesses: TrustedReviewWitnesses,
  sessionId: string,
  rawResults: readonly unknown[],
  entries: readonly PiSubagentResultEntry[],
  stopCheckNotes: StopCheckNote[],
): Promise<readonly string[]> {
  const { reservation } = batch;
  const processingErrors: string[] = [];
  // Per-element parse, not a cast: the array-shape guard says nothing about
  // any individual element, and `agent`/`task`/`exitCode` are read as
  // guaranteed strings and numbers downstream.
  if (reservation && entries.length > reservation.items.length) {
    const diagnostic =
      `subagent tool_result returned ${entries.length} result(s) for ${reservation.items.length} reserved slot(s) — surplus evidence ignored`;
    processingErrors.push(diagnostic);
    process.stderr.write(`loom(pi): ${diagnostic}\n`);
  }
  const authorizedEntries = reservation ? entries.slice(0, reservation.items.length) : entries;
  // A batch its dispatch guard refused already names its one cause; the
  // generic shared-fault guess would only blur it.
  const allSlotsFailed = batch.dispositions.refusal === null
    ? piAllSlotsFailedNote(authorizedEntries.flatMap((entry) => (entry.ok ? [entry.result] : [])))
    : null;
  if (allSlotsFailed !== null) process.stderr.write(`loom(pi): ${allSlotsFailed}\n`);
  for (const [resultIndex, entry] of authorizedEntries.entries()) {
    // A malformed element keeps its slot rather than shifting the ones after
    // it, and is reported as loudly as the array-level shape drift.
    if (!entry.ok) {
      processingErrors.push(entry.problem);
      process.stderr.write(`loom(pi): ${entry.problem}\n`);
      continue;
    }
    const result = entry.result;
    const disposition = batch.dispositions.slots[resultIndex];
    switch (disposition.kind) {
      case "refused-before-launch":
        // The child never ran: nothing it returned is evidence, and capturing
        // or rejecting it would spend a retriable request. Its attempt claim
        // was already withdrawn, by `withdrawRefusedAttemptClaims`.
        processingErrors.push(...emitNotice(dispatchRefusedSlotNotice(stripNamespace(result.agent), resultIndex)));
        continue;
      case "settle":
      case "missing":
        // A missing slot's present result answers for another agent or Task;
        // processing names that mismatch.
        break;
      default: {
        const unreachable: never = disposition;
        return unreachable;
      }
    }
    // Per-result error isolation (mirrors dispatch.ts's safeRun): a throw
    // while processing result #1 must not abort results #2..N — that leaves
    // tasks stuck "executing" with zero diagnostics.
    try {
      await processPiResult({ batch, reviewWitnesses, sessionId, rawResults, resultIndex, result }, processingErrors, stopCheckNotes);
    } catch (err) {
      // Loud + isolated: name the agent, the task (best effort), and the
      // cause, then continue with the next result.
      let taskIdForLog = "<unknown>";
      let taskIdFailure = "";
      try {
        taskIdForLog = extractTaskId(result?.task ?? "") ?? "<unknown>";
      } catch (error) {
        taskIdFailure = `; task-id extraction failed: ${describeCause(error)}`;
      }
      const diagnostic = `result ${resultIndex + 1} for agent ${String(result?.agent ?? "<unknown>")} (task ${taskIdForLog}${taskIdFailure}): ${describeCause(err)}`;
      const settlementErrors = await settleReservedImplementationCrash(batch, resultIndex, diagnostic);
      processingErrors.push(diagnostic, ...settlementErrors);
      process.stderr.write(
        `loom(pi): subagent-stop processing failed for ${diagnostic} — continuing with remaining results\n`,
      );
      for (const settlementError of settlementErrors) {
        process.stderr.write(`loom(pi): ${settlementError}\n`);
      }
    }
  }
  return processingErrors;
}

/** Each spawn slot's write-grant token the owner's session issued for this
 *  batch, read before settlement releases the grants. No owner, or no grants
 *  recorded for the call, is no tokens. Pure over the session map. */
export function issuedGrantTokens(owner: SpawnClaimHolder | null, parentSessions: PiParentSessions): ReadonlyMap<number, string> {
  if (owner === null) return new Map();
  const grants = parentSessions.get(owner.sessionId)?.issuedWriteGrants.get(owner.toolCallId) ?? [];
  return new Map(grants.map(({ slot, token }) => [slot, token] as const));
}

/** A batch's `details.results`, read once: the raw results array, or the
 *  stderr/processing-error diagnostic when a pi version drifts the field away
 *  from an array. Pure. */
type PiResultsField =
  | Readonly<{ kind: "results"; raw: readonly unknown[] }>
  | Readonly<{ kind: "unusable"; diagnostic: string }>;

function piResultsField(rawDetails: unknown): PiResultsField {
  if (!isRecord(rawDetails) || !Object.hasOwn(rawDetails, "results")) {
    return { kind: "unusable", diagnostic: "subagent tool_result is missing details.results — successful evidence was not applied" };
  }
  const results: unknown = rawDetails.results;
  return Array.isArray(results)
    ? { kind: "results", raw: results }
    : {
        kind: "unusable",
        diagnostic: `subagent tool_result has unrecognized details.results shape (${typeof results}) — successful evidence was not applied`,
      };
}

/** Settle one completed spawn batch. Resolves what `piStopResponse` shows the
 *  parent: processing errors, stop-check notes, or `undefined` when every
 *  result was processed and no check had anything to say. */
export async function dispatchPiSubagentStop(
  event: ToolResultEvent,
  ctx: Readonly<{ cwd: string; sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>,
  ports: PiSubagentStopPorts,
): Promise<PiSubagentStopResponse | PiSubagentStopAmendment<ToolResultEvent["content"][number]> | undefined> {
  const { parentSessions, emissionLaunchBridge, reviewWitnesses, durableClaimReleases } = ports;
  const toolCallId = (event as { toolCallId?: unknown }).toolCallId;
  const rawSessionId = ctx.sessionManager.getSessionId() ?? "";
  // One step: the finished batch is dropped and what its dispatch guard
  // refused is handed over.
  const dispatchRefusal = typeof toolCallId === "string"
    ? emissionLaunchBridge.settleToolCall(rawSessionId, toolCallId)
    : null;
  const resultSessionId = parseSessionId(rawSessionId);
  const owner = typeof toolCallId === "string" && resultSessionId !== null
    ? Object.freeze({ sessionId: resultSessionId, toolCallId })
    : null;
  const resolved = resolveStopReservation(owner, parentSessions);
  const resultsField = piResultsField(event.details);
  const rawResults = resultsField.kind === "results" ? resultsField.raw : [];
  // Exact per-entry parsing precedes finalization. A matching-agent/exit-0
  // shell is not a successful implementation envelope until transcript shape
  // and exact returned Task identity have both parsed.
  const entries = parsePiSubagentResults(rawResults);
  const batch: PiStopBatch = Object.freeze({
    toolCallId,
    resultSessionId,
    cwd: ctx.cwd,
    owner,
    reservation: resolved.reservation,
    parentSessions,
    durableClaimReleases,
    grantTokens: issuedGrantTokens(owner, parentSessions),
    dispositions: disposeBatchSlots(
      resolved.reservation === undefined
        ? entries.map((entry) => entry.ok)
        : reservedSlotsAnswered(resolved.reservation.items, entries),
      dispatchRefusal,
      LOOM_COMMANDS.adoptEngineRevision,
    ),
    notifyOperator: ports.notifyOperator ?? piStderrNote,
  });
  const { refusal } = batch.dispositions;
  const processingErrors: string[] = [
    // One run, one revision: the batch's one named cause leads, in place of a
    // diagnosis per refused child.
    ...(refusal === null ? [] : emitNotice(checkoutMoveBatchNotice(refusal))),
    ...(resolved.resolutionFailure === null ? [] : [resolved.resolutionFailure]),
    ...await releaseSettledClaims(batch, withoutPointerLease),
  ];
  const stopCheckNotes: StopCheckNote[] = [];
  await retryOrphanedClaims(batch);
  if (resolved.resolutionFailure !== null) return piStopResponse(event, processingErrors, stopCheckNotes);
  const { reservation } = batch;

  if (!spawnedWithoutTaskGraph(reservation)) {
    processingErrors.push(...await finalizeReservedImplementations(batch, entries));
  }
  // Silent-stop observability: an exit-0 result with no assistant text and no
  // answer through the child's emission tool is the failure mode the appliers
  // cannot name — they parse the empty transcript and report "not ready"/"no
  // structured evidence" without the stopReason that discriminates it. The note
  // is stderr-only: the state side above already settled or preserved what it
  // owns, and a processing error here would turn a settled batch into an
  // orchestration failure.
  for (const entry of entries) {
    if (!entry.ok) continue;
    const note = piSilentStopNote(entry.result);
    if (note !== null) process.stderr.write(`loom(pi): ${note}\n`);
  }

  if (reservation) {
    processingErrors.push(...await withdrawRefusedAttemptClaims(reservation, toolCallId, batch.dispositions));
    processingErrors.push(...await reconcileMissingReservedResults(reservation, rawResults, batch));
  }

  // Shape guard: a pi version drifting details.results away from an array
  // must be a LOUD no-op, not a silent one (or a throw mid-dispatch).
  if (resultsField.kind === "unusable") {
    processingErrors.push(resultsField.diagnostic);
    process.stderr.write(`loom(pi): ${resultsField.diagnostic}\n`);
  } else {
    const sessionId = ctx.sessionManager.getSessionId() ?? "unknown";
    processingErrors.push(...await settleBatchResults(batch, reviewWitnesses, sessionId, rawResults, entries, stopCheckNotes));
  }
  // Every child of the batch has ended and was settled: its counts and its word are read no more.
  for (const key of batchChildStopKeys(batch).values()) {
    for (const fault of forgetChildStop(key)) process.stderr.write(`loom(pi): a child's stop record could not be removed: ${fault}\n`);
  }
  // The pointer lease is released once, last, after every result settled.
  processingErrors.push(...await releaseSettledClaims(batch, pointerLeaseOnly));
  return piStopResponse(event, processingErrors, stopCheckNotes);
}
