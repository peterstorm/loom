/**
 * Shared Loom schemas and Hook result/input types.
 */

import type {
  FailedTaskProof,
  PendingTaskProof,
  SatisfiedTaskProof,
  TaskProof,
} from "./core/proof-obligations";
import type {
  ImplementationAttemptAuthority,
  ImplementationAttemptSettlementReceipt,
  ImplementationSettlementReceiptId,
} from "./core/implementation-completion";
import type { ImplementationAttemptContext } from "./core/implementation-retry";
import type { StoredVerificationPolicy } from "./core/verification-policy";
import type { DeclaredArtifactBaseline } from "./core/artifact-baseline";
import type { RecordedReopenNeeds, ReopenScope, RescopeNeeds } from "./core/reopen-scope";
import type { IssuedReviewPacketRegistration } from "./core/review-packet";
import type { CompletionCheckPass } from "./core/completion-check-passes";
import type { CompletionTimeLimitRaise } from "./core/completion-time-limits";
import type {
  AcceptedWaveCompletionReceipt,
  CompletionCheckId,
  CompletionSemanticFailure,
  WaveCompletionSuiteResult,
} from "./core/completion-suite";
import type { FrozenVerificationManifest, ProjectVerificationCoverage } from "./core/verification-manifest";
import type { EngineRunTestEvidence } from "./core/test-evidence-mode";
import type { Phase } from "./core/phases";
import type { SettledFloor, SpecIndexObservation } from "./core/requirement-coverage";
import type { ProofBoundaryObservation } from "./core/proof-boundary-observation";
import type { RecordedPlanDesignReview } from "./core/plan-design-review";
import type { DecomposeCapture } from "./core/decompose-capture";
import type { AcceptanceContract, PlanContract } from "./core/acceptance-contract";
import type { MutationPolicy, OwnerObligation } from "./core/owner-verification/types";
import type { SiblingEntryPoint } from "./core/sibling-entry-point";
import type { InvariantId } from "./core/invariant-id";
import type { TaskId } from "./core/task-id";
import type { Reshape } from "./core/type-reshapes";
import type { AdvisoryDisposition } from "./core/advisory-disposition-shape";
import type { ProblemReportAnswer, ProblemReportHandover, ProblemReportRecord } from "./core/problem-report-record";
import type { ProjectRelativePath } from "./core/phase-artifact-paths";
// The G2 values (AD-4) are owned by their dependency-free leaf, which imports
// nothing from this file, so the canonical Task and TaskGraph declare them.
import type { BoundExport, ExportBinding, ExportBindingChange, PathSkeletonOutcome, SkeletonRecord } from "./core/skeleton/persisted";
export type { IssuedReviewPacketRegistration } from "./core/review-packet";
export { PHASES, type Phase } from "./core/phases";
// The sibling entry point is owned by its dependency-free leaf, which both
// this file and the owner-verification contract import, so neither imports
// the other through it.
export type { SiblingEntryPoint } from "./core/sibling-entry-point";
export type { InvariantId } from "./core/invariant-id";
import type {
  ArtifactDigest,
  ArtifactRef,
  AwaitUserAction,
  BlockedAction,
  DoneAction,
  NonEmpty as OrchestrationNonEmpty,
  OrchestrationRunId,
  ProtectedWaveStateCommitted,
  SpawnBatchAction,
  TerminalBlockedDiagnostic,
} from "./core/orchestration-contract";

// --- Hook Result (discriminated union) ---

export type HookResult =
  /**
   * The tool call proceeds. `systemMessage` is for the case where it proceeds
   * but the operator needs to know something anyway — a gate reporting that it
   * could NOT run, most of all.
   *
   * It exists because stderr does not reach anyone on a successful hook: an
   * exit-0 PreToolUse hook's stderr is not surfaced outside `--debug`, so
   * `validate-agent-skill` announcing "skill enforcement SKIPPED for this spawn"
   * was as silent as the `allow` it replaced. The harness DOES surface a
   * `systemMessage` from a hook's JSON stdout, which is the only channel that
   * actually reaches the operator on this path.
   */
  | { kind: "allow"; systemMessage?: string }
  /**
   * A PostToolUse success that tells the MODEL something. `context` is a
   * channel separate from the operator's: Claude Code adds a PostToolUse hook's
   * `hookSpecificOutput.additionalContext` to the conversation after the tool
   * result. It is a variant of its own, not an optional field on `allow`, so
   * the PostToolUse event name it renders with cannot be attached to a result
   * from any other event. It is advisory context, never a veto. Construct with
   * `postToolUseContextResult`.
   */
  | { kind: "post-tool-use-context"; context: string; systemMessage?: string }
  /**
   * A PreToolUse admission that also replaces the tool call's input. Claude
   * Code hands the call `hookSpecificOutput.updatedInput` instead of what the
   * model sent, without any permission decision (probed on 2.1.286). Hooks
   * on one matcher run in parallel on the ORIGINAL input, so only one hook may
   * rewrite a call, and its siblings never see the rewrite. Construct with
   * `preToolUseRewriteResult`.
   */
  | { kind: "pre-tool-use-rewrite"; updatedInput: Readonly<Record<string, unknown>>; systemMessage?: string }
  | { kind: "block"; message: string }
  | { kind: "error"; message: string }
  /**
   * The hook declines to decide and the tool call proceeds untouched.
   * `systemMessage` carries the same operator channel `allow` has, and for the
   * same reason: `passthrough` also exits 0, so a handler that wrote its
   * diagnostic to stderr immediately before returning here wrote it to nobody.
   * A reviewer whose findings were discarded, a task graph that could not be
   * read, an evidence write that did not land — every one of those was reported
   * through a channel the harness swallows.
   *
   * Hook handlers populate this. CLI helpers under `handlers/helpers/` do NOT:
   * their stderr does reach their caller, and several of them emit machine-read
   * JSON on stdout that a second `systemMessage` object would corrupt.
   */
  | { kind: "passthrough"; systemMessage?: string };

/** Defense-in-depth: collapse empty diagnostic messages to a sentinel so
 *  a silent error/block can never reach the user. Used at the cli exit boundary. */
export function nonEmptyMessage(s: string | undefined | null): string {
  return s && s.trim() !== "" ? s : "<no message provided>";
}

/** Smart constructors — preferred over object literals so callers funnel through nonEmptyMessage. */
export const allowResult = (): HookResult => ({ kind: "allow" });
export const passthroughResult = (systemMessage?: string): HookResult =>
  systemMessage === undefined
    ? { kind: "passthrough" }
    : { kind: "passthrough", systemMessage: nonEmptyMessage(systemMessage) };
/** A PostToolUse success that tells the model something (and optionally the operator). */
export const postToolUseContextResult = (context: string, systemMessage?: string): Extract<HookResult, { kind: "post-tool-use-context" }> => ({
  kind: "post-tool-use-context",
  context: nonEmptyMessage(context),
  ...(systemMessage === undefined ? {} : { systemMessage: nonEmptyMessage(systemMessage) }),
});
export const errorResult = (message: string): HookResult => ({ kind: "error", message: nonEmptyMessage(message) });
/** A PreToolUse admission that replaces the call's input with `updatedInput`. */
export const preToolUseRewriteResult = (
  updatedInput: Readonly<Record<string, unknown>>,
  systemMessage?: string,
): Extract<HookResult, { kind: "pre-tool-use-rewrite" }> => ({
  kind: "pre-tool-use-rewrite",
  updatedInput,
  ...(systemMessage === undefined ? {} : { systemMessage: nonEmptyMessage(systemMessage) }),
});

/** The hook results that let the tool call proceed (exit 0). */
export type HookSuccess = Extract<HookResult, { kind: "allow" | "passthrough" | "post-tool-use-context" | "pre-tool-use-rewrite" }>;

/** The event-specific part of a success's stdout, if its arm has one. */
function hookSpecificOutputOf(result: HookSuccess): Readonly<Record<string, unknown>> | undefined {
  switch (result.kind) {
    case "allow":
    case "passthrough":
      return undefined;
    case "post-tool-use-context":
      return { hookEventName: "PostToolUse", additionalContext: result.context };
    case "pre-tool-use-rewrite":
      return { hookEventName: "PreToolUse", updatedInput: result.updatedInput };
  }
}

/** The JSON a successful hook writes to stdout, or null when it has nothing to
 *  say. Successful hooks have stderr swallowed, so stdout JSON is the only
 *  channel that reaches the operator (`systemMessage`), the model
 *  (`hookSpecificOutput.additionalContext`), or the tool call itself
 *  (`hookSpecificOutput.updatedInput`). */
export function hookSuccessStdout(result: HookSuccess): string | null {
  const hookSpecificOutput = hookSpecificOutputOf(result);
  if (result.systemMessage === undefined && hookSpecificOutput === undefined) return null;
  return JSON.stringify({
    ...(result.systemMessage === undefined ? {} : { systemMessage: result.systemMessage }),
    ...(hookSpecificOutput === undefined ? {} : { hookSpecificOutput }),
  });
}
export const blockResult = (message: string): HookResult => ({ kind: "block", message: nonEmptyMessage(message) });

// --- Handler signature ---

export type HookHandler = (stdin: string, args: string[]) => Promise<HookResult>;

// --- Hook input types (from Claude Code stdin JSON) ---

export interface PreToolUseInput {
  tool_name: string;
  tool_input: Record<string, unknown>;
  session_id: string;
  /** Harness id of this tool call — stamped as the call-start key so the
   *  PostToolUse recorder can scope report artifacts to THIS call. */
  tool_use_id?: string;
  /** Session transcript JSONL — the rules gate reads context evidence from it. */
  transcript_path?: string;
  cwd?: string;
  /** Set by Claude Code only when the call originates inside a subagent. */
  agent_id?: string;
}

export interface SubagentStopInput {
  session_id: string;
  agent_id?: string;
  agent_type?: string;
  agent_transcript_path?: string;
}

export interface SubagentStartInput {
  session_id: string;
  agent_id?: string;
  agent_type?: string;
  agent_transcript_path?: string;
}

// --- Task Graph state ---

/** Task status values — the const tuple is the source of truth so parsers
 *  (parseTaskGraph) can prove disk values against it. */
export const TASK_STATUSES = ["pending", "implemented", "completed", "failed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const REVIEW_STATUSES = ["pending", "passed", "blocked", "evidence_capture_failed"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

// The wave-gate domain model (TaskTestResult, testResultPassed, WaveGate,
// newWaveGate) lives in the PURE core module core/wave-gate-model — a
// functional-core consumer must not import runtime values from this legacy
// catch-all, which also declares outer-shell hook contracts. Re-exported here
// (and imported for this module's own schema-root declarations) so the import
// surface is unchanged; only the dependency arrow moved. See
// core/wave-gate-model.ts.
export { newWaveGate, testResultPassed } from "./core/wave-gate-model";
import type { TaskTestResult, WaveGate } from "./core/wave-gate-model";
export type { TaskTestResult, WaveGate } from "./core/wave-gate-model";

// --- Review findings ---
//
// The Finding/ReviewRun/Refutation vocabulary lives in the Finding concept's
// core modules — the leaf shape volume core/findings-shape.ts plus its
// behaviour owner core/findings.ts (the wave-gate extraction pattern, one
// concept one owner). The shapes used to sit here beside `Task` to avoid a
// shape-level cycle; the leaf volume is what keeps the module graph acyclic:
// types.ts binds its schema-root Task fields to findings-shape one-way, and
// core/findings keeps its type-only Task/ReviewStatus edge to this file.
// Re-exported here so the import surface is unchanged; only the dependency
// arrow moved. See core/findings-shape.ts and core/findings.ts.
export { FINDING_SEVERITIES, NOT_ASSESSED_REASON, PRIOR_FINDING_VERDICTS } from "./core/findings-shape";
import type {
  AcceptedReviewAuthority,
  CurrentAcceptedReviewAuthority,
  DispositionCount,
  Finding,
  FindingId,
  RefutedFinding,
  ResolvedFinding,
  ReviewRun,
  StoredPriorUnassessed,
} from "./core/findings-shape";

/** A content-addressed Loom runtime revision (`sha256:<64 hex>`), minted only by `core/engine-revision-pin.ts`. */
export type EngineRevision = string & { readonly __brand: "EngineRevision" };

/** One audited move of a TaskGraph's engine pin: from the pinned revision (null: the graph had none) to the running one. */
export type EngineRevisionAdoption = Readonly<{ from: EngineRevision | null; to: EngineRevision; reason: string }>;

/**
 * A TaskGraph's engine revision pin. `pinned`: only that runtime revision may
 * write the graph, and each move is audited in `adoptions`, oldest first.
 * `self-hosted`: the project is the engine package itself, so no pin applies.
 */
export type EngineRevisionPin =
  | Readonly<{ schemaVersion: 1; kind: "pinned"; revision: EngineRevision; adoptions: readonly EngineRevisionAdoption[] }>
  | Readonly<{ schemaVersion: 1; kind: "self-hosted" }>;
export type {
  AcceptedReviewAuthority,
  CitedDraftFinding,
  CitedPriorFindingAssessment,
  CurrentAcceptedReviewAuthority,
  CurrentDraftFinding,
  CurrentReviewRun,
  CurrentReviewRunEvidence,
  CurrentReviewRunSlotAuthority,
  DraftFinding,
  EngineCompletedAssessment,
  Finding,
  FindingIdentity,
  FindingResolution,
  FindingResolutionAssessment,
  FindingSeverity,
  JudgedPriorFindingAssessment,
  LegacyAcceptedReviewAuthority,
  LegacyDraftFinding,
  LegacyReviewRun,
  LegacyReviewRunEvidence,
  LegacyReviewRunSlotAuthority,
  NonEmptyPriorAssessments,
  NonEmptyRefutations,
  NotAssessedPriorFinding,
  PriorFindingAssessment,
  PriorFindingVerdict,
  Refutation,
  RefutedFinding,
  ResolutionLedger,
  ResolvedFinding,
  ReviewBasisReference,
  ReviewNarrowing,
  ReviewRun,
  ReviewRunEvidence,
  ReviewRunSlotAuthority,
  SlotBoundReviewRunEvidence,
  UnboundReviewRunEvidence,
  UncitedDraftFinding,
} from "./core/findings-shape";

export interface RecoveredArtifactWriteEvidence {
  readonly baseline_sha: string;
  readonly packet_id: string;
  readonly packet_path: string;
  readonly modified_paths: readonly string[];
}

declare const NON_EMPTY_NEW_TEST_EVIDENCE: unique symbol;
export type NonEmptyNewTestEvidence = string & { readonly [NON_EMPTY_NEW_TEST_EVIDENCE]: true };

/** One normalized new-test observation. A positive observation cannot exist without evidence. */
export type NewTestEvidence =
  | Readonly<{ kind: "not-written"; written: false; evidence: string }>
  | Readonly<{ kind: "written"; written: true; evidence: NonEmptyNewTestEvidence }>;

/** Compatibility parser for legacy boolean/string evidence pairs. */
export function parseNewTestEvidence(written: unknown, evidence: unknown): NewTestEvidence {
  const text = typeof evidence === "string" ? evidence : "";
  return written === true && text.trim() !== ""
    ? Object.freeze({ kind: "written", written: true, evidence: text as NonEmptyNewTestEvidence })
    : Object.freeze({ kind: "not-written", written: false, evidence: text });
}

/** The canonical absent new-test observation: nothing written, no evidence.
 *  Producers with no transport evidence hand this exact value to the ADT
 *  instead of re-running the legacy pair parser on empty input. */
export const NEW_TEST_EVIDENCE_NOT_WRITTEN: NewTestEvidence =
  Object.freeze({ kind: "not-written", written: false, evidence: "" });

export function parseStoredNewTestEvidence(raw: unknown):
  | Readonly<{ ok: true; value: NewTestEvidence }>
  | Readonly<{ ok: false; error: string }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    return Object.freeze({ ok: false, error: "new_test_observation must be a plain object" });
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 3 || keys[0] !== "evidence" || keys[1] !== "kind" || keys[2] !== "written") {
    return Object.freeze({ ok: false, error: "new_test_observation must contain exactly evidence, kind, written" });
  }
  if (record.kind === "written" && record.written === true &&
      typeof record.evidence === "string" && record.evidence.trim() !== "") {
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        kind: "written",
        written: true,
        evidence: record.evidence as NonEmptyNewTestEvidence,
      }),
    });
  }
  if (record.kind === "not-written" && record.written === false && typeof record.evidence === "string") {
    return Object.freeze({
      ok: true,
      value: Object.freeze({ kind: "not-written", written: false, evidence: record.evidence }),
    });
  }
  return Object.freeze({ ok: false, error: "new_test_observation tag, written flag, and evidence are contradictory" });
}

/** Persisted Task projection: one optional ADT replaces two independently optional wire fields. */
export type StoredNewTestEvidence = Readonly<{ new_test_observation: NewTestEvidence }>;

export function storedNewTestEvidence(evidence: NewTestEvidence): StoredNewTestEvidence {
  return Object.freeze({ new_test_observation: evidence });
}

interface TaskCommonMetadataBase {
  /** Base fields are `readonly` like the rest: every mutation flows through
   *  StateManager.update's locked transform, which returns a NEW task object.
   *  An in-place assignment on a loaded graph would bypass that transform and
   *  the wave-gate/review invariants it protects. */
  readonly id: string;
  readonly description: string;
  readonly agent: string;
  readonly wave: number;
  readonly depends_on: readonly string[];
  /** Requirement Completion Claims: this Task's Wave must fully satisfy each Requirement. */
  readonly spec_anchors?: readonly string[];
  /** Partial Requirement Contributions; never part of Wave Gate spec-check completion scope. */
  readonly spec_contributions?: readonly string[];
  /**
   * Spec Index content hash per Requirement Completion Claim, recorded by the
   * engine when the Task→Requirement edge was created. Engine-derived, never
   * authored: decompose describes WHICH Requirements a Task completes, and the
   * specification's own bytes decide what those Requirements SAID at that
   * moment. Absent on graphs decomposed before this field existed and on graphs
   * whose spec file did not project during population. A later successful gate
   * projection reports that absence as unverifiable drift; if projection still
   * cannot be established, settlement refuses with `projection-unavailable`.
   */
  readonly spec_anchor_hashes?: Readonly<Record<string, string>>;
  /** Explicit independent regression/new-test policy. New graphs carry this;
   * new_tests_required remains a read-compatible legacy projection. */
  readonly verification_policy?: StoredVerificationPolicy;
  readonly new_tests_required?: boolean;
  /** Exact architecture context selected for this Task by decompose. */
  readonly plan_context?: string;
  /** Files this task creates/modifies (decompose contract); older graphs may lack it */
  readonly file_list?: readonly string[];
  /**
   * Declared Deletions (loom#340, ADR-0134): the `file_list` paths this Task
   * removes from the repository. Non-empty when present (the type says so);
   * distinct, a subset of `file_list` and in its order (`parseStoredDeletedFiles`
   * proves it on load and `deletedFilesField` writes only that shape). A
   * deleted test file is no test file a run must pass once settlement observes
   * it absent (`observeTaskFiles`). Absent is none, as on every graph stored
   * before the field existed.
   */
  readonly deleted_files?: OrchestrationNonEmpty<string>;
  /**
   * May-Change Files (loom#366, ADR-0174): the `file_list` paths this Task may
   * write but owes no change to. Non-empty when present; distinct, in
   * `file_list` order, none of them a Declared Deletion and never every path
   * (`parseStoredMayChangeFiles` proves it on load). Absent is none, as on
   * every graph stored before the field existed.
   */
  readonly may_change_files?: OrchestrationNonEmpty<string>;
  /**
   * The Reshapes this Task declared, each a type or a function (loom#375,
   * loom#530, ADR-0168), judged again before its first attempt. Non-empty when present; each `path` is in
   * `file_list` (`parseStoredReshapes` proves it on load). Absent is none,
   * as on every graph stored before the field existed.
   */
  readonly reshaped_types?: OrchestrationNonEmpty<Reshape>;
  /** Test outcome + trust provenance; absent until an impl agent completes. */
  readonly test_result?: TaskTestResult;
  readonly test_evidence?: string;
  readonly new_test_observation?: NewTestEvidence;
  readonly files_modified?: readonly string[];
  readonly review_status?: ReviewStatus;
  /** Monotonic implementation generation; incremented whenever task bytes change. */
  readonly review_generation?: number;
  /** Packet-bound reviewer batch currently collecting evidence. */
  readonly review_run?: ReviewRun;
  /** Immutable packet/context authority that produced accepted review evidence. */
  readonly accepted_review_authority?: AcceptedReviewAuthority;
  /**
   * The Review Basis a reopening kept (ADR-0094): the last current-protocol
   * acceptance, held after the reopening cleared `accepted_review_authority`,
   * so the next Wave Gate can choose reviewers by what changed since. Absent
   * on a Task never reopened after such an acceptance (`reviewBasisOf`).
   */
  readonly review_basis?: CurrentAcceptedReviewAuthority;
  /**
   * Why evidence capture failed. Meaningful ONLY alongside
   * `review_status: "evidence_capture_failed"` — every writer that moves the
   * status off that value clears this field in the same update. It used to
   * survive the transition, so a task could sit at `passed` carrying
   * "CRITICAL_COUNT marker not found…" from a run two reviewers ago.
   */
  readonly review_error?: string;
  /**
   * The reviewers whose transcript could not be parsed, still outstanding.
   *
   * `review_status` is per-TASK but evidence capture fails per-AGENT, and that
   * mismatch was a silent data-loss bug: `/wave-gate` spawns every reviewer in
   * one message, so a later reviewer emitting `CRITICAL_COUNT: 0` overwrote an
   * earlier one's `evidence_capture_failed` with `passed` — the same transcripts
   * producing a different gate outcome depending on completion order, and
   * `checkReviews` advancing the wave. Naming the agents makes the failure
   * SURVIVE a sibling's clean pass and, just as importantly, CLEARABLE: the
   * reviewer that failed re-runs, drops out of this set, and the status leaves
   * `evidence_capture_failed` only once the set is empty. A single sticky
   * boolean would have fixed the loss and dead-ended the operator.
   *
   * Biconditional with the status, proven at the load boundary
   * (`evidenceFailureError`): `review_status === "evidence_capture_failed"` iff
   * this array is present and non-empty. `--fix` repairs a violation by clearing
   * the whole review record — unreviewed also blocks the gate, so the repair
   * fails closed rather than guessing which reviewer broke.
   */
  readonly review_evidence_failures?: readonly string[];
  /**
   * The failed reviewer slots whose final attempt left issued prior Findings
   * without a verdict (ADR-0128), one per reviewer, each naming a reviewer of
   * `review_evidence_failures`. The typed failure the Gate, its retries and
   * status render the exact restart from; `review_error` keeps the prose.
   * Present only while one of those slots stands, and cleared with the
   * evidence-capture failure it describes (`priorUnassessedError` proves it).
   */
  readonly review_prior_unassessed?: readonly [StoredPriorUnassessed, ...StoredPriorUnassessed[]];
  /**
   * Authoritative review findings: each with a derived id, its emitting agent,
   * and (when the reviewer supplied one) a file/line. This is the field the
   * refutation panel votes on — a k-of-n vote needs items two verifiers can
   * agree they are discussing, which free text cannot provide.
   *
   * `critical_findings` and `advisory_findings` below are DERIVED VIEWS over
   * this array. They remain the fields the wave gate counts and the GH comment
   * prints, so no consumer had to migrate when identity arrived; they can
   * migrate opportunistically.
   *
   * The coordinated writers keep the three in lockstep, and every one of them
   * writes all three together: `populatedTask` (the initializer, in
   * core/task-graph-population); `mergeFindings` (legacy/unbound
   * review), `finalizeReviewRun` (packet-bound review),
   * `applyFindingOutcomes` (panel adjudication), and
   * `preserveAcceptedReviewRunFindings` (incomplete-run retirement), all in
   * core/findings; `updateTaskFindings` (the manual operator override) in
   * handlers/helpers/store-review-findings; and `fixTaskFindings` (repair) in
   * handlers/helpers/validate-task-graph. A writer that touched only the views
   * would produce a critical no panel can reach and no gate can clear — and one
   * that touched only the array would produce a critical the gate never counts.
   * `findingsLockstepError` refuses to load either.
   *
   * `readonly` for the same reason `findings` is. The DERIVED fields were the
   * mutable ones, which is exactly backwards: a holder of a `Task` could
   * `push` a claim into a view and break, in place and with no compile error,
   * the invariant a load-boundary check, coordinated writers and a `--fix`
   * repair path all exist to protect. Every producer already returns a fresh
   * array, so nothing had to change but the type.
   */
  readonly findings?: readonly Finding[];
  readonly critical_findings?: readonly string[];
  readonly advisory_findings?: readonly string[];
  /**
   * Findings a refutation panel killed, kept with the verifiers' reasoning
   * instead of deleted. A wrong refutation must stay auditable — a silently
   * dropped critical is indistinguishable from one that was never found.
   */
  readonly refuted_findings?: readonly RefutedFinding[];
  /** Findings that held before code changed and were explicitly verified fixed. */
  readonly resolved_findings?: readonly ResolvedFinding[];
  /** Exact declared-artifact state captured before the implementation agent
   *  starts. Proof compares current bytes to this baseline; transcript tool
   *  calls remain lint targets and cannot vouch that a change occurred. */
  readonly artifact_baseline?: readonly DeclaredArtifactBaseline[];
  /** Active attempt authority remains compatibility-optional on shared metadata.
   * StateManager proves authority/baseline/reservation lockstep; historical
   * attempt 1 may omit context, but semantic attempt 2 may not. */
  readonly active_implementation_attempt?: ImplementationAttemptAuthority;
  /** Exact prompt/retry authority frozen before the active Agent dispatch.
   * Unversioned historical attempts may omit it; every protocol-2 registration requires it. */
  readonly active_implementation_context?: ImplementationAttemptContext;
  readonly attempt_artifact_baseline?: readonly DeclaredArtifactBaseline[];
  readonly attempt_repository_baseline?: readonly DeclaredArtifactBaseline[];
  /** The repository boundary frozen at the current attempt's registration.
   * Every settlement retires it, so a re-armed attempt freezes a fresh one.
   * (The former `unresolved_repository_paths` carry had no writer after that
   * retirement; the State File load refuses a copy, ADR-0098.) */
  readonly repository_baseline?: readonly DeclaredArtifactBaseline[];
  readonly reserved_at?: string;
  /** Engine-issued packet authority retained after a review run closes. A
   * self-hashed packet is integrity evidence, not provenance; historical write
   * recovery accepts a packet only when every registration field matches. */
  readonly issued_review_packets?: readonly IssuedReviewPacketRegistration[];
  /** Historical commit explicitly supplied to the sanctioned recovery helper
   * after a legacy retry overwrote the original baseline. Persisted so the
   * exceptional evidence source remains auditable. */
  readonly artifact_baseline_recovered_from?: string;
  /** Audited immutable Review Packets used to recover cumulative write
   * attribution after a legacy retry replaced files_modified. */
  readonly recovered_artifact_writes?: readonly RecoveredArtifactWriteEvidence[];
  readonly start_sha?: string;
  readonly failure_reason?: string;
  readonly retry_count?: number;
  /** Strict bounded-retry lineage marker. Attempt history REQUIRES protocol-2
   * metadata; there is no read-only compatibility projection — a history
   * without it fails closed at load, and the Task must be re-registered
   * through a modern implementation dispatch (or re-populated). */
  readonly implementation_retry_protocol?: 2;
  readonly implementation_retry_history_start?: number;
  readonly implementation_retry_predecessor_receipt_id?: ImplementationSettlementReceiptId;
  /**
   * Attestation mode: the declared artifacts already carry the completed work,
   * so the dispatched child must prove EXISTING bytes instead of producing new
   * ones. The proof's declared-artifact obligations carry the `attested` arm
   * (satisfied when bytes are unchanged vs the attempt baseline; a write is
   * drift), the stored policy waives new tests, and the child's prompt must
   * bind the engine-derived attestation context. Load-locked: a Task carrying
   * this flag without attested obligations, or obligations without the flag,
   * is refused by the TaskGraph task validator.
   */
  readonly implementation_attestation?: true;
  /**
   * The verification policy `attest` replaced, put back when the Task leaves
   * attestation mode (ADR-0188). Belongs to a Task in the mode; absent on one
   * an engine before the record armed.
   */
  readonly attestation_replaced_policy?: StoredVerificationPolicy;
  /**
   * A scoped reopening in force: tests only (ADR-0093, `reopen-task --needs
   * tests`) or comments only (ADR-0149, `--needs comments`, or a pending
   * reopening re-scoped by `rescope-reopening`). Either carries the Task's
   * frozen Test-File Classification and the position of the reopening's audit
   * in `task_reopening_history`; a comments-only one also carries the Review
   * Basis fingerprint of each implementation file. A tests-only Proof owes
   * changed test files, unchanged implementation files and passing tests; a
   * comments-only Proof owes comment-only implementation changes and passing
   * tests; neither owes an I6 order. Absent is a full re-implementation.
   * Load-locked to its Proof's obligations, to that audit (or its re-scope)
   * and to the frozen classification; cleared when the reopened lineage
   * settles implemented or escalated, or when the operator widens the
   * reopening (ADR-0189).
   */
  readonly reopen_scope?: ReopenScope;
  /**
   * The declared-artifact snapshot of `file_list` the first attempt after a
   * tests-only reopening registered with: what that lineage's attempts are
   * measured from. Only beside a tests-only `reopen_scope`; absent until that
   * attempt registers, and refused while an attempt is registered without it.
   */
  readonly reopen_baseline?: readonly DeclaredArtifactBaseline[];
  /** Immutable exact receipts; append-only settlement audit in wire order. */
  readonly implementation_attempt_history?: readonly ImplementationAttemptSettlementReceipt[];
  /** The skeleton outcome registration recorded for each non-test file_list
   * path (FR-030, AD-4): one per path, each path in file_list, and a
   * `skeleton-written` outcome only with its `TaskGraph.skeletons` record.
   * Absent until the Task's first registration; the State File wire proves it. */
  readonly skeleton_outcomes?: readonly PathSkeletonOutcome[];
}

export type TaskCommonMetadata = Readonly<TaskCommonMetadataBase>;

/** Existing flat wire fields, represented as a closed lifecycle union. */
export type TaskLifecycle =
  | Readonly<{
      status: "pending";
      proof: PendingTaskProof | FailedTaskProof;
      revalidation_required?: never;
    }>
  | Readonly<{
      status: "pending";
      proof: TaskProof;
      revalidation_required: true;
    }>
  | Readonly<{
      status: "implemented";
      proof: SatisfiedTaskProof;
      revalidation_required?: never;
    }>
  | Readonly<{
      status: "completed";
      proof: SatisfiedTaskProof;
      revalidation_required?: never;
    }>
  | Readonly<{
      status: "failed";
      proof: FailedTaskProof;
      revalidation_required?: never;
    }>;

export type Task = Readonly<TaskCommonMetadata & TaskLifecycle>;

// WaveGate + newWaveGate moved to the pure core module core/wave-gate-model
// (re-exported above); the functional core must not pull runtime values from
// this legacy catch-all file.

/**
 * Closed verdict union for spec-check runs, parsed at the store boundaries
 * (store-spec-check helper, store-spec-check-findings hook) — free-text
 * verdicts never reach the gate's typed logic.
 */
export const SPEC_CHECK_VERDICTS = ["PASSED", "BLOCKED", "EVIDENCE_CAPTURE_FAILED", "UNKNOWN"] as const;
export type SpecCheckVerdict = (typeof SPEC_CHECK_VERDICTS)[number];

/** Smart constructor: null when the raw text is not a known verdict. */
export function parseSpecCheckVerdict(raw: string): SpecCheckVerdict | null {
  return (SPEC_CHECK_VERDICTS as readonly string[]).includes(raw) ? (raw as SpecCheckVerdict) : null;
}

interface SpecCheckBase {
  readonly wave: number;
  readonly run_at: string;
}

export type ManualSpecCheckEvidenceSource = Readonly<{
  kind: "manual-override";
  reason: string;
}>;

/**
 * Captured evidence is complete: count/view lockstep is established at
 * construction. Registered and historical captures need no duplicate source
 * field because their Wave epoch is the authority; a manual bypass always
 * carries its attributable reason in the evidence itself.
 */
export type CapturedSpecCheckVerdict = Extract<SpecCheckVerdict, "PASSED" | "BLOCKED">;

declare const CAPTURED_SPEC_CHECK: unique symbol;

export type CapturedSpecCheck = Readonly<SpecCheckBase & {
  /** Nominal constructor-origin witness; only core/spec-check mints this type. */
  readonly [CAPTURED_SPEC_CHECK]: true;
  verdict: CapturedSpecCheckVerdict;
  critical_count: number;
  high_count: number;
  /** `readonly` for the reason `Task.critical_findings` is: a holder that can
   *  `push` into a findings view mutates gate input in place, with no compile
   *  error at the site that did it. */
  critical_findings: readonly string[];
  high_findings: readonly string[];
  medium_findings: readonly string[];
  error?: never;
} & (
  | Readonly<{ evidence_source?: never }>
  | Readonly<{ evidence_source: ManualSpecCheckEvidenceSource }>
)>;

/**
 * Why a spec-check capture failed, as a closed set rather than prose.
 *
 * `transcript` is a capture the harness could not read or whose footer does not
 * parse, and is the only re-applyable arm. `settled-floor` means a parsed report
 * omitted engine-settled findings. `projection-unavailable` means no structural
 * projection could be proved, which is an absence of evidence and therefore a
 * decided refusal. The `error` string is for operators; control flow branches
 * only on this closed cause.
 */
export type SpecCheckEvidenceFailureCause =
  | "transcript"
  | "settled-floor"
  | "projection-unavailable";

/** A failed capture carries a cause and cannot masquerade as usable counts. */
export type EvidenceFailedSpecCheck = Readonly<SpecCheckBase & {
  verdict: "EVIDENCE_CAPTURE_FAILED";
  error: string;
  cause: SpecCheckEvidenceFailureCause;
  critical_count?: never;
  high_count?: never;
  critical_findings?: never;
  high_findings?: never;
  medium_findings?: never;
}>;

export type SpecCheck = CapturedSpecCheck | EvidenceFailedSpecCheck;

// --- Protected Wave Gate registration and canonical status read model ---

/**
 * The sole protected reference to an active Wave Gate Run Directory program.
 * Run-directory progress is inert until this parser-proven registration is
 * atomically installed through StateManager.
 */
export type ActiveWaveGateTerminalOutcome =
  | Readonly<{ kind: "done"; outcome: ArtifactRef }>
  | Readonly<{ kind: "terminal-blocked"; diagnostic: TerminalBlockedDiagnostic }>
  /** The operator's terminal decision recorded by `helper orchestration abandon`.
   *  Fields mirror the run directory's immutable abandonment marker exactly —
   *  no invented timestamp — so the state stamp and the on-disk marker can
   *  never disagree about why the run ended or what replaced it. A tombstoned
   *  registration is no longer active authority: `start` supersedes it, while
   *  the spec-trace retirement flow can still prove the run from it. */
  | Readonly<{ kind: "terminal-abandoned"; reason: string; supersededBy: OrchestrationRunId | null }>;

type ProtectedWaveGateRegistrationBase = Readonly<{
  schemaVersion: 1;
  kind: "active-wave-gate";
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  revision: number;
  /** Absolute authoritative parent of this run. Absent only on registrations
   * created before directory authority was persisted. */
  runsRoot?: string;
}>;

/** Live authority and retained terminal audit are distinct states. */
export type LiveWaveGateRegistration = Readonly<ProtectedWaveGateRegistrationBase & {
  terminalOutcome: null;
}>;

export type RetiredWaveGateRegistration = ActiveWaveGateTerminalOutcome extends infer Outcome
  ? Outcome extends ActiveWaveGateTerminalOutcome
    ? Readonly<ProtectedWaveGateRegistrationBase & {
        /** A retained terminal registration is audit only, never live authority. */
        terminalOutcome: Outcome;
      }>
    : never
  : never;

export type ActiveWaveGateRegistration = LiveWaveGateRegistration | RetiredWaveGateRegistration;

type CompletedWaveGateRegistrationCommon = Readonly<{
  kind: "completed-wave-gate";
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  revision: number;
  completionReceipt: ProtectedWaveStateCommitted;
}>;

/** Terminal audit is not active authority for the newly-current Wave. It
 * archives the suite receipt that authorized the terminal transition. Schema
 * v2 is the only shape; the suite-less v1 is refused at load (ADR-0098). */
export type CompletedWaveGateRegistration = Readonly<CompletedWaveGateRegistrationCommon & {
  schemaVersion: 2;
  completionSuite: AcceptedWaveCompletionReceipt;
}>;

declare const REOPENED_TASK_IDS: unique symbol;

/**
 * The Task ids a reopening audit records: every Task the reopening returned
 * to revalidation and, apart, the Distill Tasks among them that returned only
 * because a sibling did (ADR-0068 §7). Minted only in
 * `core/task-revalidation` (`reopenedTaskIds` for ids read from the State
 * File, `reopenedTaskIdsOf` for the ids a reopening returned), so every audit
 * holds what they establish: the swept ids are a strict subset of the
 * reopened ones, because a Distill Task is swept only with another Task that
 * returned on the reopening's own ground.
 *
 * Each audit says what its own ground is, and so which Distill Tasks count as
 * swept: see `TaskReopeningAudit` and `WaveReopeningAudit`.
 */
export type ReopenedTaskIds = Readonly<{
  /** The distinct Tasks the reopening returned; at least one. */
  reopenedTaskIds: OrchestrationNonEmpty<TaskId>;
  /** The Distill Tasks among `reopenedTaskIds` that returned with a sibling.
   *  Absent when the reopening swept none, and on every audit written before
   *  the Distill Task; never empty, and never every reopened Task. */
  sweptDistillTaskIds?: OrchestrationNonEmpty<TaskId>;
  readonly [REOPENED_TASK_IDS]: true;
}>;

/** Immutable audit of a completed Wave reopened because exact workspace
 * bytes drifted, or because legacy completion authority could not prove those
 * bytes. This is completed-Wave history; orphaned active-run replacement is
 * modeled separately by `OrphanedWaveGateRetirement`.
 *
 * Its `reopenedTaskIds` are the operator's exact payload, in payload order;
 * legacy authority never labels them as proven drift. The payload is the
 * whole returned set, so it names the Wave's Distill Task too, and
 * `sweptDistillTaskIds` are the Distill Tasks in it that sit beside a
 * reopened authored Task of their Wave: no byte comparison ever judged them
 * (`exactRevalidationTargets`). */
export type WaveReopeningAudit = Readonly<{
  schemaVersion: 1;
  kind: "completed-wave-reopened-for-review-integrity";
  /** Exact bytes were compared, or historical authority could not prove them. */
  proofMode: "modern-exact-workspace-drift" | "legacy-workspace-authority-unverifiable";
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  completionReceipt: ProtectedWaveStateCommitted;
}> & ReopenedTaskIds;

/** One Finding a reopening is for (ADR-0176): a Task it returned, and the Finding's id on that Task. */
export type ReopenedFinding = Readonly<{ taskId: TaskId; findingId: FindingId }>;

/** Immutable audit of implemented Tasks of the active Wave that the operator
 * reopened for re-implementation (`helper orchestration reopen-task`), so a
 * Wave Gate Finding on them can be fixed after the run is abandoned. Unlike
 * `WaveReopeningAudit` it names no completion receipt: the Wave never
 * completed.
 *
 * Its `reopenedTaskIds` are Tasks of `wave` in TaskGraph order: the ones the
 * operator named and, beyond them, `sweptDistillTaskIds`, the Distill Tasks
 * the operator did NOT name and the engine swept back with the named Tasks
 * (`revalidationTargets`). A Distill Task the operator named is reopened on
 * the operator's ground and is never recorded as swept, so every reopened id
 * outside `sweptDistillTaskIds` is one the operator named. */
export type TaskReopeningAudit = Readonly<{
  schemaVersion: 1;
  kind: "implemented-tasks-reopened";
  wave: number;
  /** The operator's non-blank reason, at most 512 characters. */
  reason: string;
  /** The abandoned Wave Gate run whose review authority the reopening
   *  retired; null when no abandoned run was still on the graph (none had
   *  registered, or an earlier reopening already retired it). */
  abandonedRunId: OrchestrationRunId | null;
  /** What the reopening said the Finding needs (ADR-0093, ADR-0149, ADR-0151).
   *  Recorded only for `tests`, `comments` and `refactor`; absent is the default full
   *  re-implementation, so an audit of a reopening that named no `--needs` is
   *  byte-identical to before. */
  needs?: RecordedReopenNeeds;
  /** The Findings the operator named as what the reopening is for (ADR-0176),
   *  in TaskGraph then Finding order; absent when none was named and on every
   *  earlier audit. Each is of a Task the operator named, never a swept one,
   *  and may since have been resolved. */
  findings?: OrchestrationNonEmpty<ReopenedFinding>;
  /** How many `advisory_dispositions` records stood when `findings` were
   *  named: a deferral or dismissal of a named Finding among those is what the
   *  reopening overrode, a later one is a new decision. Only beside
   *  `findings`; absent when there was no record. */
  dispositionsSeen?: DispositionCount;
  /** Whether the Wave's spec-check, which this reopening cleared, held a
   *  critical: the rest of the round is decided as the round of a critical
   *  (ADR-0190). Absent when it held none. */
  specCheckCritical?: true;
}> & ReopenedTaskIds;

/** Immutable audit of one Task, reopened and still pending its retry as a
 * full re-implementation (its reopening granted no scope, or the scope it
 * granted ended by escalation, ADR-0159), that the operator re-scoped to
 * comments only (ADR-0149) or to a refactor (ADR-0151) (`helper orchestration
 * rescope-reopening`), or one still scoped that the operator widened to a full
 * re-implementation (ADR-0189). It names the reopening it re-scopes by its
 * position in `task_reopening_history`, which stays as it was: the reopening
 * happened, and this audit is what lets the Task's scoped `reopen_scope` cite
 * it, or accounts for the scope a widening ended. */
export type PendingReopeningRescopeAudit = Readonly<{
  schemaVersion: 1;
  kind: "pending-reopening-rescoped";
  wave: number;
  taskId: TaskId;
  /** The `task_reopening_history` position of the reopening re-scoped. */
  reopening: number;
  /** The scope the pending reopening was narrowed to; `implementation` ended the scope in force. */
  needs: RescopeNeeds;
  /** The operator's non-blank reason, at most 512 characters. */
  reason: string;
}>;

/** Immutable audit of one Forward Fix, the retired operation that appended
 * `fixTaskId` to the active `wave` to change `sealedPaths`, code a completed
 * Wave wrote, because each of `heldTaskIds` judged that code (ADR-0077).
 * `helper orchestration add-task` replaced it (ADR-0086). A State File written
 * before then still carries these audits, and each still orders its held
 * Tasks after the fix Task, read as same-Wave dependencies
 * (`core/dispatch-holds.ts`). Nothing writes a new one. Dropped by
 * re-population, which replaces the roster it describes. */
export type ForwardFixAudit = Readonly<{
  schemaVersion: 1;
  kind: "forward-fix-added";
  wave: number;
  fixTaskId: TaskId;
  heldTaskIds: OrchestrationNonEmpty<TaskId>;
  /** The fix Task's paths that a Task of a completed Wave wrote, in its file_list order; at least one. */
  sealedPaths: OrchestrationNonEmpty<string>;
  /** The operator's non-blank reason, at most 512 characters. */
  reason: string;
  /** The abandoned Wave Gate run whose review authority adding the Task retired; null when none was on the graph. */
  abandonedRunId: OrchestrationRunId | null;
}>;

/** Immutable record of one Forward Fix withdrawn before its fix Task was ever
 * dispatched, by the retired withdraw-forward-fix (ADR-0086: nothing writes a
 * new one; an older State File still carries them). The fix Task left
 * the roster and its audit left `forward_fix_history`, which released its
 * hold; the audit is kept here whole, so the history is moved, never lost.
 * A withdrawn fix Task's id is never minted again. Dropped by re-population. */
export type ForwardFixWithdrawal = Readonly<{
  schemaVersion: 1;
  kind: "forward-fix-withdrawn";
  /** The withdrawn Forward Fix's audit, exactly as it stood. */
  audit: ForwardFixAudit;
  /** The operator's non-blank reason, at most 512 characters. */
  reason: string;
}>;

export type OrphanedWaveGateRetirement = Readonly<{
  schemaVersion: 1;
  kind: "orphaned-wave-gate-retirement";
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  revision: number;
  reason: "authoritative-run-directory-missing";
  runsRoot: string;
  runDirectory: string;
  replacementRunId: OrchestrationRunId;
  replacementAuthorityDigest: ArtifactDigest;
}>;

/** Immutable audit of the exceptional trace-v2 migration that retired an
 * operator-abandoned Wave Gate. It records the old authority; it is neither
 * completed Wave history nor orphan recovery. */
export type SpecTraceWaveGateRetirement = Readonly<{
  schemaVersion: 1;
  kind: "spec-trace-wave-gate-retirement";
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  revision: number;
  runsRoot: string;
  reason: string;
  supersededBy: OrchestrationRunId | null;
}>;

/**
 * How a Wave Gate run that can be succeeded ended: abandoned by the operator
 * (its tombstone was superseded or retired), or completed and then reopened
 * because some Task's bytes drifted (ADR-0091). The tuple is the one source
 * the type, the State File parser and the registration parser read.
 */
export const WAVE_REVIEW_RUN_RETIREMENTS = ["abandoned", "completed-reopened"] as const;
export type WaveReviewRunRetirement = (typeof WAVE_REVIEW_RUN_RETIREMENTS)[number];

/** Whether `raw` names a way a succeedable run ended. */
export const isWaveReviewRunRetirement = (raw: unknown): raw is WaveReviewRunRetirement =>
  (WAVE_REVIEW_RUN_RETIREMENTS as readonly unknown[]).includes(raw);

/**
 * Successor Carry provenance (ADR-0091): one Wave Gate run whose review
 * authority was retired without a replacement taking it over. The next fresh
 * start of `wave` succeeds the latest of these, and a carried acceptance is
 * admitted only along a lineage that starts from one. Appended when an
 * abandoned run's tombstone is retired and when a completed Wave is reopened;
 * never edited. Dropped by re-population.
 */
export type RetiredWaveReviewRun = Readonly<{
  schemaVersion: 1;
  kind: "retired-wave-review-run";
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  retirement: WaveReviewRunRetirement;
}>;

/** One Task's Requirement trace: its Completion Claims and Contributions. */
export type SpecTraceOwnership = Readonly<{
  spec_anchors: readonly string[];
  spec_contributions: readonly string[];
}>;

/** One Task whose trace an amendment changed, before and after. */
export type SpecTraceAmendmentChange = Readonly<{
  taskId: string;
  before: SpecTraceOwnership;
  after: SpecTraceOwnership;
}>;

/**
 * One audited edit of the Wave plan (loom#198 Cause 3, loom#199 Cause 2;
 * ADR-0081, ADR-0086). A union over edit kinds: a pending Task's file list
 * re-scoped (`rescope-task`), dependency edges added to a Task
 * (`add-dependency`), a Task appended to the active Wave (`add-task`), an
 * added Task withdrawn (`withdraw-task`), or one export of a Task's Export
 * Binding dropped or renamed (`amend-export-binding`, ADR-0105).
 */
export type WavePlanEdit = TaskRescopedEdit | DependencyAddedEdit | TaskAddedEdit | TaskWithdrawnEdit | ExportBindingAmendedEdit;

/**
 * One export of a pending Task's Export Binding changed in place
 * (`helper orchestration amend-export-binding`, ADR-0105): the stamped
 * binding of `path` to `contract` before and after, and why. `after` is
 * `before` with `change` applied (the one constructor derives it); empty when
 * the drop removed the binding's last export, so the stamp no longer binds
 * the path. The operation is parent-only (ADR-0067 D6), so the operator is
 * its actor by construction; like every plan edit it records no identity.
 */
export type ExportBindingAmendedEdit = Readonly<{
  schemaVersion: 1;
  kind: "export-binding-amended";
  wave: number;
  taskId: string;
  path: string;
  contract: string;
  change: ExportBindingChange;
  before: OrchestrationNonEmpty<BoundExport>;
  after: readonly BoundExport[];
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
}>;

/**
 * A Task appended to the active Wave (`helper orchestration add-task`,
 * ADR-0086). Its own `depends_on` edges are `dependsOn`; `dependents` are the
 * pending Tasks of the Wave that now wait for it. Both kinds of same-Wave edge
 * are legal because this edit records them.
 */
export type TaskAddedEdit = Readonly<{
  schemaVersion: 1;
  kind: "task-added";
  wave: number;
  taskId: string;
  /** The Task's file_list as added, distinct, in the order named. */
  files: OrchestrationNonEmpty<string>;
  /** The files a completed Wave's Task lists, named explicitly with `--sealed-file`; a subset of `files`.
   *  Omitted, never empty, when none was sealed. */
  sealed?: OrchestrationNonEmpty<string>;
  /** The Tasks it depends on, distinct, in the order named; possibly none. */
  dependsOn: readonly string[];
  /** The pending Tasks of the Wave that now depend on it, distinct, in the order named; possibly none. */
  dependents: readonly string[];
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
  /** The abandoned Wave Gate run whose review authority adding the Task retired; null when none was on the graph. */
  abandonedRunId: OrchestrationRunId | null;
}>;

/**
 * A Task `add-task` appended, removed before it was ever dispatched
 * (`helper orchestration withdraw-task`, ADR-0086). Every edge to it left the
 * roster with it. Its id is never minted again.
 */
export type TaskWithdrawnEdit = Readonly<{
  schemaVersion: 1;
  kind: "task-withdrawn";
  wave: number;
  taskId: string;
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
  /** The abandoned Wave Gate run whose review authority removing the Task retired; null when none was on the graph. */
  abandonedRunId: OrchestrationRunId | null;
}>;

/** Dependency edges added to a pending Task of the active Wave (ADR-0081). */
export type DependencyAddedEdit = Readonly<{
  schemaVersion: 1;
  kind: "dependency-added";
  wave: number;
  taskId: string;
  /** The Tasks it now depends on, distinct, in the order added; none it depended on before. */
  dependsOn: OrchestrationNonEmpty<string>;
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
}>;

/** What a retrospective covers: the whole run, or one Wave. */
export type RetroScope = Readonly<{ kind: "run" }> | Readonly<{ kind: "wave"; wave: number }>;

/**
 * One retro audit (ADR-0083, `helper record-retro`): a retro written to a
 * Markdown file under the retro directory, bound to its bytes' sha256; or the
 * run's retro deliberately skipped, with the operator's reason.
 */
export type RetroRecord =
  | Readonly<{ schemaVersion: 1; kind: "retro-recorded"; scope: RetroScope; path: string; digest: string }>
  | Readonly<{ schemaVersion: 1; kind: "retro-skipped"; scope: Readonly<{ kind: "run" }>; reason: string }>;

/** A pending Task's `file_list` changed: what was added and removed, and why. */
export type TaskRescopedEdit = Readonly<{
  schemaVersion: 1;
  kind: "task-rescoped";
  wave: number;
  taskId: string;
  /** Paths added, in file-list order; disjoint from `removed`. */
  added: readonly string[];
  /** Paths removed, in their former file-list order. At least one of `added`, `removed`, `deleted`, `waived` and `mayChange` is non-empty. */
  removed: readonly string[];
  /** Paths newly declared as Declared Deletions (`--delete-file`, loom#340), in
   *  file-list order. Omitted, never empty, when none was (including audits
   *  written before this field existed). */
  deleted?: OrchestrationNonEmpty<string>;
  /** Files newly waived for every type and function the Task reshapes (`--waive-file`,
   *  loom#375), in request order. Omitted, never empty, when none was. */
  waived?: OrchestrationNonEmpty<string>;
  /** Paths newly declared May-Change Files (`--may-change-file`, loom#366), in file-list order.
   *  Omitted, never empty, when none was. */
  mayChange?: OrchestrationNonEmpty<string>;
  /** The added paths a completed Wave's Task lists, named explicitly with `--add-sealed-file`
   *  (ADR-0081); a subset of `added`. Omitted, never empty, when no added path was sealed
   *  (including audits written before this field existed). */
  sealed?: OrchestrationNonEmpty<string>;
  /** The Task's `start_sha` the added files' population baseline was read at;
   *  null when nothing was added or the Task carried no population baseline to extend. */
  baselineRevision: string | null;
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
}>;

/**
 * A completed Task's claim a spec amendment changed: rewritten (judged again at
 * the next Wave Gate) or withdrawn (recorded; it stays completed-claim drift
 * until `amend-spec-trace` drops it).
 */
export type SpecAmendmentRejudgement = Readonly<{ taskId: string; claim: string }>;

/** A Spec Index observation of bytes that parsed. */
export type IndexedSpecIndexObservation = Extract<SpecIndexObservation, Readonly<{ kind: "indexed" }>>;

/**
 * Immutable audit of one Spec Amendment (`helper amend-spec`, ADR-0087): an
 * operator-authored change to the specification's text while the TaskGraph is
 * live. It names the Spec Index observations before and after (both parsed),
 * the Requirement ids the change rewrote, added and withdrew (disjoint), the
 * completed claims it changed, and the abandoned Wave Gate run whose review
 * authority it retired. Dropped by re-population.
 */
export type SpecAmendment = Readonly<{
  schemaVersion: 1;
  kind: "spec-amended";
  wave: number;
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
  before: IndexedSpecIndexObservation;
  after: IndexedSpecIndexObservation;
  rewritten: readonly string[];
  added: readonly string[];
  withdrawn: readonly string[];
  rejudge: readonly SpecAmendmentRejudgement[];
  retiredRunId: OrchestrationRunId | null;
}>;

/** Immutable audit of one in-place v2 Requirement trace amendment. It names
 * the Wave whose review authority it retired (and the abandoned run, when one
 * was tombstoned), every changed Task, and the Spec Index observation any
 * newly recorded Requirement Content Hash was minted from. */
export type SpecTraceAmendment = Readonly<{
  schemaVersion: 1;
  kind: "spec-trace-amendment";
  wave: number;
  retiredRunId: OrchestrationRunId | null;
  changes: OrchestrationNonEmpty<SpecTraceAmendmentChange>;
  specIndexObservation: SpecIndexObservation;
}>;

/** A TaskGraph field that names a Phase Artifact by path. */
export type PhaseArtifactField = "spec_file" | "plan_file" | `phase_artifacts.${Phase}`;

/** One Phase Artifact path a relocation rewrote: the absolute path recorded under
 *  the former checkout, and the project-relative path that replaced it. */
export type PhaseArtifactRewrite = Readonly<{
  field: PhaseArtifactField;
  before: string;
  after: ProjectRelativePath;
}>;

/**
 * Immutable audit of one Phase Artifact relocation
 * (`helper orchestration relocate-phase-artifacts`, ADR-0107): the absolute
 * root the TaskGraph's artifact paths were recorded under, the operator's
 * reason, and every path rewritten to its project-relative form. Not a plan
 * edit: it names no Wave or Task. Kept by re-population, whose plan and spec
 * pointers are the ones it rewrote.
 */
export type PhaseArtifactRelocation = Readonly<{
  schemaVersion: 1;
  kind: "phase-artifacts-relocated";
  /** The former project root, absolute and normalized. */
  from: string;
  /** The operator's non-blank reason, at most 500 characters. */
  reason: string;
  rewrites: OrchestrationNonEmpty<PhaseArtifactRewrite>;
}>;

export type StatusFact<T> =
  | Readonly<{ kind: "known"; value: T }>
  | Readonly<{ kind: "unavailable"; reasons: OrchestrationNonEmpty<StatusReason> }>;

export type StatusReasonKind =
  | "authority-unavailable"
  | "authority-contradiction"
  | "task-running"
  | "proof-failed"
  | "tests-not-ready"
  | "review-roster-gap"
  | "review-evidence-failure"
  | "refutation-required"
  | "advisory-decision-required"
  /** Some of the awaited advisories touch files this Wave Gate's Acceptance
   *  Freeze stamps on completion: approving freezes them as they are. */
  | "acceptance-freeze-pending"
  /** A contract Task has written its contract, and no contract review has read
   *  it or status cannot tell (ADR-0170): informational, never blocking. */
  | "contract-review-owed"
  | "review-spawn-required"
  | "blocked-diagnostic"
  | "engine-resume-required"
  | "wave-implementation-pending"
  | "implementation-escalation-required"
  | "wave-gate-not-started"
  | "wave-start-not-ready"
  /** A frozen types file no longer resolves an export binding of an
   *  outstanding Task of the Wave (stage two, AS-051): registration refuses
   *  the spawn until a Contract Revision or a re-planned binding repairs it. */
  | "skeleton-bindings-unresolved"
  /** Status could not observe the current Wave's skeleton paths while a spawn
   *  is owed (AD-13): informational, never blocking, because registration
   *  observes them again and refuses the spawn on anything it cannot read. */
  | "skeletons-unobserved"
  | "run-complete"
  /** The final Wave's gate committed, every Task is completed and a whole-run
   *  retro is recorded (ADR-0083): `helper complete-orchestration` retires it. */
  | "orchestration-complete"
  /** Every Wave is complete but the run's retro is neither recorded nor
   *  skipped: run /retro, or `helper record-retro --skip`, then retire. */
  | "retro-required"
  | "completion-prerequisite-failed"
  | "completion-eligible"
  | "wave-gate-ready";

export type StatusReason = Readonly<{
  kind: StatusReasonKind;
  message: string;
  taskId: string | null;
}>;

export type StatusTaskCounts = Readonly<{
  pending: number;
  running: number;
  implemented: number;
  blocked: number;
  completed: number;
}>;

export type FailedProofObligation = Readonly<{
  taskId: string;
  failure: import("./core/proof-obligations").ProofFailure;
}>;

export type TestReadinessIssue = Readonly<{
  taskId: string;
  reasons: OrchestrationNonEmpty<string>;
}>;

export type TestReadiness =
  | Readonly<{ kind: "ready"; affectedTasks: readonly [] }>
  | Readonly<{ kind: "not-ready"; affectedTasks: OrchestrationNonEmpty<TestReadinessIssue> }>;

export type ReviewRosterGap = Readonly<{
  taskId: string;
  generation: number;
  packetId: string;
  agent: string;
}>;

export type ReviewEvidenceFailure = Readonly<{
  taskId: string;
  generation: number | null;
  packetId: string | null;
  agent: string;
  error: string;
}>;

export type FindingCounts = Readonly<{
  /** Active blocking critical Findings only; advisories are counted separately. */
  activeCritical: number;
  advisory: number;
  resolved: number;
  refuted: number;
}>;

export type RefutationPanelNeed =
  | Readonly<{
      kind: "needed";
      findingIds: OrchestrationNonEmpty<string>;
      reasons: OrchestrationNonEmpty<string>;
    }>
  | Readonly<{
      kind: "not-needed";
      findingIds: readonly [];
      reasons: OrchestrationNonEmpty<string>;
    }>;

export type WaveGateCompletionEligibility =
  | Readonly<{ kind: "eligible"; failedPrerequisites: readonly [] }>
  | Readonly<{ kind: "ineligible"; failedPrerequisites: OrchestrationNonEmpty<string> }>;

/** A shell observation of the current Git-visible Wave workspace. The core
 * compares it with accepted suite authority and never performs repository I/O. */
export type WaveWorkspaceObservation =
  | Readonly<{ kind: "observed"; workspaceDigest: ArtifactDigest }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** A shell observation of the exact persisted completion result for the
 * current active Wave authority. Absence is ordinary; unreadable or malformed
 * bytes are unavailable and retain their cause. */
export type WaveCompletionResultObservation =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "observed"; result: WaveCompletionSuiteResult }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

export type WaveCompletionSuiteRequiredReason =
  | "accepted-suite-missing"
  | "accepted-suite-invalid"
  | "completion-result-invalid"
  | "completion-result-unavailable"
  | "workspace-observation-missing"
  | "workspace-observation-unavailable";

/** Canonical completion-suite status of a graph whose Verification Manifest
 * is frozen (`ManifestedTaskGraph`): a graph before `execute` has no suite
 * readiness, and status reports that fact unavailable. Digest/count data is
 * carried by the status value so JSON and human renderers remain policy-free
 * projections. */
export type WaveCompletionSuiteReadiness =
  | Readonly<{
      kind: "required";
      projectVerificationCoverage: ProjectVerificationCoverage;
      reason: WaveCompletionSuiteRequiredReason;
      detail: string;
      verificationManifestDigest: ArtifactDigest;
      acceptedResultDigest: ArtifactDigest | null;
    }>
  | Readonly<{
      kind: "accepted";
      projectVerificationCoverage: ProjectVerificationCoverage;
      verificationManifestDigest: ArtifactDigest;
      suiteDigest: ArtifactDigest;
      resultDigest: ArtifactDigest;
      workspaceDigest: ArtifactDigest;
      checkCount: number;
    }>
  | Readonly<{
      kind: "rejected";
      projectVerificationCoverage: ProjectVerificationCoverage;
      verificationManifestDigest: ArtifactDigest;
      suiteDigest: ArtifactDigest;
      workspaceDigest: ArtifactDigest;
      failureKinds: OrchestrationNonEmpty<CompletionSemanticFailure["kind"]>;
      checkIds: OrchestrationNonEmpty<CompletionCheckId>;
      /** The owner check's findings in this rejection, one remedy line each, in
       *  the gate diagnostic's own wording (`ownerVerificationFindingLines`):
       *  non-null exactly when the owner check contributed a finding, so the
       *  next action names exactly what the gate blocked on. */
      ownerVerificationRemedies: OrchestrationNonEmpty<string> | null;
    }>
  | Readonly<{
      kind: "stale";
      projectVerificationCoverage: ProjectVerificationCoverage;
      verificationManifestDigest: ArtifactDigest;
      suiteDigest: ArtifactDigest;
      resultDigest: ArtifactDigest;
      acceptedWorkspaceDigest: ArtifactDigest;
      currentWorkspaceDigest: ArtifactDigest;
      checkCount: number;
    }>;

export type CanonicalStatusFacts = Readonly<{
  location: StatusFact<Readonly<{ activePhase: Phase; activeWave: number | null }>>;
  tasks: StatusFact<Readonly<{ counts: StatusTaskCounts }>>;
  failedProofObligations: StatusFact<readonly FailedProofObligation[]>;
  testReadiness: StatusFact<TestReadiness>;
  reviewRuns: StatusFact<Readonly<{
    rosterGaps: readonly ReviewRosterGap[];
    evidenceFailures: readonly ReviewEvidenceFailure[];
  }>>;
  findingCounts: StatusFact<FindingCounts>;
  refutationPanelNeed: StatusFact<RefutationPanelNeed>;
  waveCompletionSuiteReadiness: StatusFact<WaveCompletionSuiteReadiness>;
  waveGateCompletionEligibility: StatusFact<WaveGateCompletionEligibility>;
}>;

export type WaveGateProtectedSnapshotBinding = Readonly<{
  runId: OrchestrationRunId;
  registrationRevision: number;
  authorityDigest: ArtifactDigest;
  readinessDigest: ArtifactDigest;
  lifecycleCheckpointDigest: ArtifactDigest;
}>;

/** Lifecycle-issued action authority. Every arm carries the complete protected
 * snapshot identity so a same-run proof cannot cross a registration revision,
 * readiness derivation, or durable lifecycle checkpoint. */
export type WaveGateNextAction =
  | Readonly<{ kind: "review-batch"; lifecycle: "preparing" | "awaiting-review-results"; action: SpawnBatchAction; binding: WaveGateProtectedSnapshotBinding }>
  | Readonly<{ kind: "advisory-decision"; lifecycle: "awaiting-advisory-decision"; action: AwaitUserAction; binding: WaveGateProtectedSnapshotBinding }>
  | Readonly<{ kind: "blocked"; lifecycle: "recoverable-blocked" | "terminal-blocked"; action: BlockedAction; binding: WaveGateProtectedSnapshotBinding }>
  | Readonly<{ kind: "completed"; lifecycle: "done"; action: DoneAction; binding: WaveGateProtectedSnapshotBinding }>;

/** A registered program can be temporarily unable to expose its next semantic
 * action until the engine replays its checkpoint. Status calls it registered,
 * not healthy: health additionally requires a shell proof that the authoritative
 * Run Directory still exists. */
export type EngineResumeDiagnostic = Readonly<{
  kind: "engine-resume-required";
  category: "registered-run-suspended";
  runId: OrchestrationRunId;
  message: string;
  retry: Readonly<{
    kind: "engine-resume";
    eligible: true;
    consumesSemanticAttempt: false;
  }>;
  recovery: Readonly<{
    kind: "resume-orchestration";
    runId: OrchestrationRunId;
  }>;
}>;

export type EngineResumeAction = Readonly<{
  kind: "blocked";
  runId: OrchestrationRunId;
  diagnostic: EngineResumeDiagnostic;
}>;

/** One exact implementation spawn instruction derived from protected history. */
export type WaveImplementationDispatch =
  | Readonly<{
      kind: "initial-implementation";
      taskId: string;
      semanticAttempt: 1;
      promptAppendix: string | null;
    }>
  | Readonly<{
      kind: "retry-implementation";
      taskId: string;
      semanticAttempt: 2;
      promptAppendix: string;
    }>;

/** What the orchestrator owes to leave the implementation window. */
export type WaveImplementationRecovery =
  | Readonly<{
      kind: "spawn-wave-implementation";
      wave: number;
      dispatches: OrchestrationNonEmpty<WaveImplementationDispatch>;
    }>
  | Readonly<{
      kind: "await-wave-implementation";
      wave: number;
      activeTaskIds: OrchestrationNonEmpty<string>;
    }>
  | Readonly<{
      kind: "escalate-wave-implementation";
      wave: number;
      tasks: OrchestrationNonEmpty<Readonly<{
        taskId: string;
        receiptId: string;
        failureKinds: OrchestrationNonEmpty<string>;
      }>>;
    }>
  | Readonly<{ kind: "start-wave-gate"; wave: number }>
  /** The Wave's tombstone names its successor, and registration admits only
   *  that run: start the Wave Gate with exactly `runId`, never a fresh id. */
  | Readonly<{
      kind: "start-successor-wave-gate";
      wave: number;
      runId: OrchestrationRunId;
      abandonedRunId: OrchestrationRunId;
    }>
  | Readonly<{
      kind: "repair-wave-start-readiness";
      wave: number;
      /** Every failed start prerequisite, in gate order — exactly the reasons
       * `start wave-gate` refuses with before claiming a Run Directory. */
      failures: OrchestrationNonEmpty<string>;
    }>
  /** Implementation is owed, but stage two refuses it: a frozen types file no
   *  longer resolves an export binding (AS-051). Registration would refuse
   *  the spawn with these same problems, so status owes their repair. */
  | Readonly<{
      kind: "repair-skeleton-bindings";
      wave: number;
      /** One line per stage-two problem, naming the alias, binding file and types file it has. */
      unresolved: OrchestrationNonEmpty<string>;
    }>;

/** An execute Wave holds no Wave Gate registration between entering the Wave
 * and starting its gate. Healthy implementation work is retryable; exhausted
 * attempt-2 authority is a separate terminal escalation arm. */
export type WaveImplementationDiagnostic =
  | Readonly<{
      kind: "wave-gate-not-started";
      category: "healthy-wave-unstarted";
      runId: OrchestrationRunId;
      message: string;
      retry: Readonly<{
        kind: "advance-wave-lifecycle";
        eligible: true;
        consumesSemanticAttempt: false;
      }>;
      recovery: Exclude<
        WaveImplementationRecovery,
        { kind: "escalate-wave-implementation" | "repair-wave-start-readiness" | "repair-skeleton-bindings" }
      >;
    }>
  | Readonly<{
      kind: "skeleton-bindings-unresolved";
      category: "skeleton-bindings-unresolved";
      runId: OrchestrationRunId;
      message: string;
      retry: Readonly<{
        kind: "advance-wave-lifecycle";
        eligible: false;
        consumesSemanticAttempt: false;
      }>;
      recovery: Extract<WaveImplementationRecovery, { kind: "repair-skeleton-bindings" }>;
    }>
  | Readonly<{
      kind: "wave-start-not-ready";
      category: "wave-start-prerequisites-unmet";
      runId: OrchestrationRunId;
      message: string;
      retry: Readonly<{
        kind: "advance-wave-lifecycle";
        eligible: false;
        consumesSemanticAttempt: false;
      }>;
      recovery: Extract<WaveImplementationRecovery, { kind: "repair-wave-start-readiness" }>;
    }>
  | Readonly<{
      kind: "implementation-escalation-required";
      category: "semantic-attempts-exhausted";
      runId: OrchestrationRunId;
      message: string;
      retry: Readonly<{
        kind: "advance-wave-lifecycle";
        eligible: false;
        consumesSemanticAttempt: false;
      }>;
      recovery: Extract<WaveImplementationRecovery, { kind: "escalate-wave-implementation" }>;
    }>;

export type WaveImplementationAction = Readonly<{
  kind: "blocked";
  runId: OrchestrationRunId;
  diagnostic: WaveImplementationDiagnostic;
}>;

export type NextActionDecision = Readonly<{
  /** Exactly one of the fixed four transport tags. `blocked` is a transport
   * tag: engine resume and healthy implementation actions are retryable, while
   * implementation escalation is terminal with `retry.eligible: false`. */
  action: WaveGateNextAction["action"] | EngineResumeAction | WaveImplementationAction;
  reasons: OrchestrationNonEmpty<StatusReason>;
}>;

export type LoomStatus = Readonly<{
  schemaVersion: 1;
  facts: CanonicalStatusFacts;
  next: NextActionDecision;
}>;

// `LoomStatusDocument` — the document `helper orchestration status` emits —
// is declared beside its one producer in `core/loom-status.ts`, not here: its
// `skeletons` report (G2 AD-13) is built from `core/skeleton/*`, which imports
// this file, so naming it here would close an import cycle.

export type WaveSpecCheckSlotAuthority = Readonly<{
  readonly slot_id: string;
  readonly attempted: 1 | 2;
}>;

export type WaveSpecCheckDocumentAuthority =
  | Readonly<{ path: null; contentDigest: null }>
  | Readonly<{ path: string; contentDigest: ArtifactDigest }>;

export type WaveSpecCheckDocumentsAuthority = Readonly<{
  readonly spec: WaveSpecCheckDocumentAuthority;
  readonly plan: WaveSpecCheckDocumentAuthority;
}>;

export interface WaveReviewEpochAuthority {
  readonly runId: OrchestrationRunId;
  readonly wave: number;
  readonly batchEpoch: ArtifactDigest;
  /** Exact spec/plan paths and bytes. Absent only on historical epochs. */
  readonly specCheckDocuments?: WaveSpecCheckDocumentsAuthority;
  /** Exact spec-check slot attempt issued for this epoch. Absent on historical
   * epochs and while modern task-attempt invalidation awaits reissuance; exact
   * recovery refuses to infer it from evidence. */
  readonly specCheckSlotAuthority?: WaveSpecCheckSlotAuthority;
  /**
   * The exact settled CRITICAL authority rendered into this epoch's spec-check
   * packet: current epochs carry both count and Finding identities; historical
   * epochs may carry count only.
   *
   * Recorded at installation because it is the ONLY authority the Agent was
   * actually shown. Re-projecting it at capture time reads `spec_anchor_hashes`
   * and out-of-Wave `spec_anchors` that no epoch digest covers, so enforcement
   * could drift from the packet. Absent on epochs installed before any floor
   * existed; `epochSettledFloor` maps that absence to stated unavailability.
   */
  readonly settledSpecCheckFloor?: SettledFloor;
}

export interface TaskGraph {
  /** Absent only on legacy completion-only graphs; every fresh graph uses v2. */
  readonly spec_trace_version?: 2;
  readonly current_phase: Phase;
  /** Readonly like `tasks`: every mutation must flow through StateManager.update's locked transform. */
  readonly phase_artifacts: Readonly<Partial<Record<Phase, string>>>;
  readonly skipped_phases: readonly Phase[];
  readonly spec_dir?: string | null;
  readonly spec_file: string | null;
  /** Compact identity/reason from the exact Spec Index observation used when
   * Tasks and Requirement Content Hashes were populated. Absent on legacy
   * graphs; never contains the derived ParsedSpec itself. */
  readonly spec_index_observation?: SpecIndexObservation;
  /** Whether population captured every Task's proof boundary from Git, or the
   * cause it could not. Absent on legacy graphs, which means unknown. */
  readonly proof_boundary_observation?: ProofBoundaryObservation;
  readonly plan_file: string | null;
  /** Whether the plan's design was reviewed before decompose (ADR-0070).
   * Absent on a graph initialized before the review existed, which the gate
   * reads as not required (`planDesignReviewOf`). */
  readonly plan_design_review?: RecordedPlanDesignReview;
  /** The engine's record of the decompose agent's last answer, captured and
   * admitted at its SubagentStop (ADR-0129): the admitted payload's digest,
   * the only payload population installs, or every defect of a refused one.
   * Absent until a decompose agent has answered. */
  readonly decompose_capture?: DecomposeCapture;
  readonly plan_title?: string;
  /** `readonly` for the same reason `Task.findings` is: every producer already
   *  returns a fresh array, and an in-place `push`/`sort` on the task list is a
   *  state mutation that bypasses `StateManager.update`'s locked transform. */
  readonly tasks: readonly Task[];
  readonly current_wave?: number;
  readonly executing_tasks?: readonly string[];
  /** Readonly like `tasks`: wave gates are derived per wave and every writer
   *  replaces the record (or a gate) with a fresh object through
   *  StateManager.update's locked transform. A holder of the graph must not be
   *  able to mutate a gate — or add a gate — in place and bypass that. */
  readonly wave_gates: Readonly<Record<string, WaveGate>>;
  readonly github_issue?: number;
  readonly github_repo?: string;
  readonly spec_check?: SpecCheck;
  /** Exact current Wave review batch epoch, shared by reviewer and spec-check slots. */
  readonly wave_review_epoch?: WaveReviewEpochAuthority;
  /** Operator-owned verification authority frozen before implementation begins. */
  readonly verification_manifest?: FrozenVerificationManifest;
  /** The frozen test-evidence mode (loom#198). Absent: every TestRun is
   *  admitted, as before. Present: only engine runs (`helper run-tests`) bound
   *  to this graph's repository and frozen manifest are a Task's evidence.
   *  Its shape is `core/test-evidence-mode.ts`; its parser and policy live in `core/test-evidence-authority.ts`. */
  readonly test_evidence?: EngineRunTestEvidence;
  /** The Loom engine revision this graph is written by (loom#198, Cause 4):
   *  pinned at population, moved only by `orchestration adopt-engine-revision`.
   *  Absent on a graph populated before the pin existed. The rules are in
   *  `core/engine-revision-pin.ts`; `StateManager` enforces them. */
  readonly engine_revision?: EngineRevisionPin;
  /** The audited edits of a pending Task's plan in the active Wave or a later
   *  one (`orchestration rescope-task`, loom#198 Cause 3), oldest first.
   *  Re-population drops them with the Tasks they edited. */
  readonly wave_plan_edits?: readonly WavePlanEdit[];
  /** Retrospectives written or skipped, per Wave or for the run (ADR-0083), oldest first.
   *  `complete-orchestration` refuses until one covers the run. */
  readonly retro_records?: readonly RetroRecord[];
  /** The operator's decision on each advisory a Wave Gate raised
   *  (`orchestration disposition`, ADR-0090), append-only: the latest record
   *  per advisory stands. A deferred or dismissed advisory is not reissued to
   *  reviewers while its anchored bytes hold; a reopening for it ends the
   *  decision (`standingDispositions`, ADR-0176).
   *  Re-population drops them with the Tasks they named. */
  readonly advisory_dispositions?: readonly AdvisoryDisposition[];
  /** What implementation agents reported through `helper report-problem` and
   *  their settlements collected (ADR-0178), append-only and oldest first.
   *  Kept by a Task's reset and by re-population, so a record may name a Task
   *  the roster no longer holds. */
  readonly problem_reports?: readonly ProblemReportRecord[];
  /** The Tasks the operator handed open Problem Reports to
   *  (`orchestration hand-report`, ADR-0193), append-only: the latest one of a
   *  report stands. Re-population drops them with the Tasks they named. */
  readonly problem_report_handovers?: readonly ProblemReportHandover[];
  /** The operator's one answer to each answered Problem Report
   *  (`orchestration answer-report`), append-only. Kept as the reports are. */
  readonly problem_report_answers?: readonly ProblemReportAnswer[];
  /** The last clean pass of each completion check whose operator declared what
   *  cannot affect it, kept across Wave Gate runs so a later suite need not
   *  run it again (ADR-0194). Dropped by re-population. */
  readonly completion_check_passes?: readonly CompletionCheckPass[];
  /** The operator's raises of the Wave checks' time limits
   *  (`orchestration raise-time-limit`, ADR-0200), append-only: the last raise
   *  of a check stands for the rest of the run. Dropped by re-population. */
  readonly completion_time_limits?: readonly CompletionTimeLimitRaise[];
  /** Accepted quiescent-Wave result bound to the exact active registration. */
  readonly active_wave_completion_suite?: AcceptedWaveCompletionReceipt;
  /** Parser-proven protected registration; absent until a Wave Gate is explicitly registered. */
  readonly active_wave_gate?: ActiveWaveGateRegistration;
  /** Immutable terminal registrations, separate from authority for the next Wave. */
  readonly wave_gate_history?: readonly CompletedWaveGateRegistration[];
  /** Immutable audit of a completed Wave reopened after modern byte proof or legacy authority loss. */
  readonly wave_reopening_history?: readonly WaveReopeningAudit[];
  /** Append-only audit of implemented active-Wave Tasks the operator reopened
   *  for re-implementation (`helper orchestration reopen-task`). Dropped by
   *  re-population. */
  readonly task_reopening_history?: readonly TaskReopeningAudit[];
  /** Append-only audit of pending reopenings the operator re-scoped
   *  (`helper orchestration rescope-reopening`): narrowed to comments only or
   *  a refactor (ADR-0149, ADR-0151, ADR-0159), or widened to a full
   *  re-implementation, which ends a scope and grants none (ADR-0189).
   *  Dropped by re-population with the reopenings it re-scopes. */
  readonly reopening_rescope_history?: readonly PendingReopeningRescopeAudit[];
  /** Append-only audit of Forward Fix Tasks appended to the active Wave by the
   *  retired add-forward-fix (ADR-0086; read, never written); each audit holds
   *  its judges' dispatch until its fix settles. Dropped by re-population. */
  readonly forward_fix_history?: readonly ForwardFixAudit[];
  /** Forward Fixes withdrawn before their fix Task was dispatched, by the
   *  retired withdraw-forward-fix (read, never written). Dropped by re-population. */
  readonly forward_fix_withdrawals?: readonly ForwardFixWithdrawal[];
  /** Nonterminal retirement audit for missing Run Directories replaced in-place. */
  readonly orphaned_wave_gate_history?: readonly OrphanedWaveGateRetirement[];
  /** Abandoned active authority retired only to install Requirement trace v2. */
  readonly spec_trace_wave_gate_retirements?: readonly SpecTraceWaveGateRetirement[];
  /** Runs a fresh Wave Gate may succeed, oldest first (ADR-0091): the
   *  protected provenance of a Successor Carry. Dropped by re-population. */
  readonly retired_wave_review_runs?: readonly RetiredWaveReviewRun[];
  /** Append-only audit of in-place v2 trace amendments; each Task's latest
   *  change must agree with its current trace. Dropped by re-population. */
  readonly spec_trace_amendments?: readonly SpecTraceAmendment[];
  /** Operator-authored spec text changes (`helper amend-spec`, ADR-0087). Dropped by re-population. */
  readonly spec_amendments?: readonly SpecAmendment[];
  /** Phase Artifact paths re-anchored after the checkout moved
   *  (`orchestration relocate-phase-artifacts`, ADR-0107), oldest first. Kept
   *  by re-population. */
  readonly phase_artifact_relocations?: readonly PhaseArtifactRelocation[];
  /**
   * The plan's Contracts, stamped at population: each one's contract Task,
   * frozen paths and covered Requirements, and its Acceptance Freeze. Absent
   * when the plan declares no contract; re-population replaces it.
   */
  readonly acceptance_contracts?: readonly AcceptanceContract[];
  /**
   * The plan's owned Invariants, stamped at population as Owner Obligations
   * (`obligationsFromPlan`), `[]` when the plan owns none. Absent only on a
   * graph populated before owner verification, which owes nothing; present,
   * the Wave Gate re-reads the plan and blocks on drift. Re-population
   * replaces it. Every selection over it goes through
   * `core/owner-verification/obligations.ts` (INV-3).
   */
  readonly owner_obligations?: readonly OwnerObligation[];
  /**
   * The plan's export bindings, stamped at population (AD-4), in plan order.
   * Absent only on a graph populated before G2, which owes no skeleton and no
   * conformance check; `[]` is a G2 graph that binds nothing. Re-population
   * replaces it.
   */
  readonly export_bindings?: readonly ExportBinding[];
  /** The engine-written skeleton records (FR-031), sorted by path with no
   * path twice, each a stamped binding's path under its contract. Absent
   * until the engine writes its first skeleton. */
  readonly skeletons?: readonly SkeletonRecord[];
  readonly updated_at?: string;
}

// ---------------------------------------------------------------------------
// Plan executable-model declarations
// ---------------------------------------------------------------------------
//
// These are pure data shapes describing what a plan DECLARED, not how it is
// parsed. They live here rather than in `core/parse-plan-models.ts` because
// consumers that need only the shapes (`core/wave-gate-checks.ts`, which binds
// lifecycle artifacts to a wave; the implementation brief) need not depend on
// the grammar. `core/parse-plan-models.ts` re-exports only the shapes its
// importers take through it (`PlanModels`, `PlanInvariant`, `Stray`); import
// every other shape — the ownership ones included — from here. The `parsers`
// barrel no longer exposes the plan grammar.

export type InvariantTier = "checkable" | "advisory";

/**
 * The three states a `**Tier:**` line can be in: absent, recognized, or
 * present-but-unrecognized. The old `InvariantTier | null` conflated absent
 * with unrecognized — a consumer that wanted to say which failure it was
 * looking at had no way to know.
 */
export type PlanInvariantTier =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly tier: InvariantTier }
  | { readonly status: "unrecognized"; readonly raw: string };

/** Model sections that carry `### ` id-blocks. */
export type BlockSection = "Lifecycles" | "Invariants" | "Contracts";

/** The id prefix of each block section's `### {prefix}-N: title` headings. */
export type BlockPrefix = "LC" | "INV" | "CT";

/** All canonical model sections. */
export type ModelSection = BlockSection | "Pipeline";

/** Where a model label belongs: a model section, or `## File Structure` for
 *  `**Export bindings:**` (AD-3). */
export type LabelHome = ModelSection | "File Structure";

/**
 * A near-miss or misplaced model marker. Each variant carries the context
 * needed to explain itself (`renderStray`); validation treats ANY stray as
 * an error — a typo must never read as an opt-out.
 */
export type Stray =
  | { readonly kind: "unterminated-fence" }
  | { readonly kind: "empty-section"; readonly section: BlockSection }
  | { readonly kind: "near-miss-heading"; readonly heading: string }
  | {
      readonly kind: "bad-block-grammar";
      readonly heading: string;
      readonly section: BlockSection;
      readonly prefix: BlockPrefix;
    }
  | { readonly kind: "misplaced-heading"; readonly heading: string; readonly home: BlockSection }
  | { readonly kind: "misplaced-label"; readonly label: string; readonly home: LabelHome };

export interface PlanLifecycle {
  /** e.g. "LC-1" */
  readonly id: string;
  readonly title: string;
  /** Path from the `**Machine file:**` line; null when the line is missing */
  readonly machineFile: string | null;
}

export interface PlanPipeline {
  /** Path from the `**AuthoredDag:**` line; null when the line is missing */
  readonly dagFile: string | null;
  /** Node names from the first column of the Pipeline section's node table
   *  (header/separator rows skipped); empty when the section has no table.
   *  Cross-checked against the sidecar to catch plan↔sidecar drift. */
  readonly declaredNodes: readonly string[];
}

/** Why an invariant's ownership declaration is malformed. Each names exactly
 *  one way the plan text failed the grammar, so validation can say which. */
export type OwnershipProblem =
  | Readonly<{ kind: "missing-owner" }>
  | Readonly<{ kind: "unowned-without-reason" }>
  | Readonly<{ kind: "owner-fields-on-unowned"; labels: readonly string[] }>
  | Readonly<{ kind: "reason-on-owned" }>
  | Readonly<{ kind: "missing-siblings" }>
  | Readonly<{ kind: "malformed-sibling"; line: string }>
  | Readonly<{ kind: "missing-matrix-test" }>
  /** `**Mutation exemption:**` on an owned invariant with a blank reason. */
  | Readonly<{ kind: "exemption-without-reason" }>
  /** `**Mutation exemption:**` on an owned invariant whose reason is a
   *  placeholder (`none`, `n/a`, `TBD`, ...) that states no reason. */
  | Readonly<{ kind: "exemption-placeholder-reason"; reason: string }>
  /** `**Mutation exemption:**` on an `Owner module: none` invariant: there is no owner to mutate. */
  | Readonly<{ kind: "exemption-on-unowned" }>;

/**
 * Who owns an invariant's implementation. An owned invariant names its one
 * home, every other entry point that applies the rule, and the test that runs
 * the rule through all of them; an unowned one (a prohibition, an SLA) says
 * why it has no home. A declaration that is neither is `malformed`, carrying
 * at least one problem — never a half-filled owned or unowned value, and never
 * a malformed one that cannot say why. An owned invariant's `mutation` is
 * `verify` unless the plan declares a reasoned `**Mutation exemption:**`.
 */
export type InvariantOwnership =
  | Readonly<{
      kind: "owned";
      owner: string;
      siblings: readonly SiblingEntryPoint[];
      matrixTest: string;
      mutation: MutationPolicy;
    }>
  | Readonly<{ kind: "unowned"; reason: string }>
  | Readonly<{ kind: "malformed"; problems: OrchestrationNonEmpty<OwnershipProblem> }>;

export interface PlanInvariant {
  /** e.g. "INV-1": minted by the plan grammar parser, the one source of plan Invariant ids */
  readonly id: InvariantId;
  readonly title: string;
  /** The `**Tier:**` line, three-state: absent, recognized, or unrecognized */
  readonly tier: PlanInvariantTier;
  /** Path from the `**Rule file:**` line; null when the line is missing */
  readonly ruleFile: string | null;
  /** The `**Statement:**` line; null when the line is missing */
  readonly statement: string | null;
  /** The owner module, sibling entry points and matrix test — or why none */
  readonly ownership: InvariantOwnership;
}

// The contract shapes are owned by core/acceptance-contract, the module that
// makes them executable; they are re-exported here beside the other plan
// shapes, and that module imports nothing from this file.
export type {
  ContractAcceptanceFile,
  ContractDeclaration,
  ContractProblem,
  ContractTypes,
  PlanContract,
} from "./core/acceptance-contract";

// The Owner Obligation shapes are owned by the frozen owner-verification
// contract, and re-exported beside the ownership shapes they derive from.
export type { MutationPolicy, OwnerObligation } from "./core/owner-verification/types";

export interface PlanModels {
  readonly lifecycles: readonly PlanLifecycle[];
  readonly pipeline: PlanPipeline | null;
  readonly invariants: readonly PlanInvariant[];
  /** `## Contracts` blocks: the acceptance each feature slice is built against. */
  readonly contracts: readonly PlanContract[];
  /**
   * Near-miss / misplaced model markers: section headings that almost match
   * (`## Lifecycles:`, `## Pipelines`), `###` blocks inside a model section
   * that don't match the block grammar (`### INV-A1:`, `### lc-1:`, missing
   * colon), LC/INV headings outside their sections, and model field labels
   * (`**Machine file:**` etc.) outside their sections. Each entry is a
   * discriminated Stray carrying its context; render with `renderStray`.
   * Any stray means the plan tried to declare a model and failed —
   * validation must error, not skip.
   */
  readonly strays: readonly Stray[];
}
