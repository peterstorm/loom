/**
 * The functional core of Pi subagent settlement: every decision the appliers
 * in `subagent-result.ts` act on, as pure functions over a locked TaskGraph
 * snapshot and already-observed evidence.
 *
 * Each locked reducer has one shape — `(state, input) => LockedReduction<T>`
 * — the exact callback `TaskGraphStore.updateAndReturn` runs under the state
 * lock, so the shell's protocol for every role is the same three steps:
 * observe outside the lock, run one reducer here under it, emit the outcome.
 * Nothing in this module touches the store, the filesystem, Git or stderr;
 * the one ledger read (`piImplementationLedger`) goes through the registry
 * port its caller injects.
 */

import type { TestEvidence } from "../engine/src/core/test-evidence";
import { resolveTestEvidence, type ResolvedTestEvidence } from "../engine/src/core/implementation-evidence";
import { PI_STRUCTURED_EVIDENCE_POLICY, TRUSTED_LEDGER_ONLY_POLICY, type ProofEvaluationPolicy } from "../engine/src/core/proof-obligations";
import type { RegressionScope } from "../engine/src/core/regression-attribution";
import type { TestEvidencePolicy } from "../engine/src/core/test-evidence-policy";
import { match } from "ts-pattern";
import {
  decidePhaseResult,
  isPhaseResultEligible,
  notReadyDiagnostic,
  transitionAuthorityMatches,
  type PhaseTransitionObservation,
} from "../engine/src/handlers/subagent-stop/advance-phase";
import {
  applyReviewResolution,
  reviewResolutionLog,
  type ReviewResolution,
} from "../engine/src/core/review-output";
import { settleSpecCheck, type ParsedSpecCheckOutput } from "../engine/src/core/spec-check";
import { epochSettledFloor } from "../engine/src/core/wave-review-authority";
import { SPEC_ARTIFACT_ROOT } from "../engine/src/core/orchestration-records";
import {
  parseSpecArtifactDirectory,
  phaseArtifactUpdates,
} from "../engine/src/core/phase-artifact-paths";
import { PHASES } from "../engine/src/core/phases";
import type { Phase, TaskGraph, WaveSpecCheckDocumentsAuthority } from "../engine/src/types";
import type { ImplementationAttemptAuthority } from "../engine/src/core/implementation-completion";
import {
  describeSettlement,
  environmentBlockDetail,
  type ReportedSettlementApplication,
} from "../engine/src/core/implementation-application";
import type { AttemptFault } from "../engine/src/core/attempt-fault";
import { settlementRemedy } from "../engine/src/core/settlement-remedy";
import type { LedgerObservation } from "../engine/src/core/red-then-green-types";
import { parseAgentType, type SessionId, type SessionRegistry } from "../engine/src/machine";
import { piChildEvidence } from "./evidence-recorder";
import {
  piTranscriptEvidence,
  transcriptDefectFault,
  type PiMessage,
  type PiStructuredTestDiagnostics,
} from "./transcript-adapter";
import {
  decidePiSpecCheckAuthority,
  piReviewAuthorityProblem,
  type PiReviewAttemptAuthority,
  type PiSpecCheckAttemptAuthority,
} from "./reserved-slot";

type LoomTask = TaskGraph["tasks"][number];

/** The next TaskGraph plus what the reduction decided, as one locked step. */
export type LockedReduction<T> = Readonly<{ state: TaskGraph; value: T }>;

/**
 * What an applier did, as data.
 *
 * `processingErrors` are the failures the caller must report back to Pi as an
 * error response; `log` is everything the operator should see on stderr,
 * already ordered. Splitting them keeps the "is this an orchestration failure?"
 * decision inside the applier that knows, instead of in a caller matching on
 * message text.
 */
export type PiResultOutcome = Readonly<{
  processingErrors: readonly string[];
  log: readonly string[];
}>;

export const outcome = (
  log: readonly string[] = [],
  processingErrors: readonly string[] = [],
): PiResultOutcome => Object.freeze({ processingErrors: Object.freeze(processingErrors), log: Object.freeze(log) });

/** A failure that is both logged and reported to Pi as a processing error. */
export const processingFailure = (message: string): PiResultOutcome => outcome([message], [message]);

/** The assistant and tool-result text a reviewer or spec-check transcript carries, in order. */
export const transcriptTextOf = (messages: readonly PiMessage[]): string =>
  messages
    .filter((message) => message.role === "assistant" || message.role === "toolResult")
    .flatMap((message) => message.content.flatMap((block) => block.type === "text" ? [block.text] : []))
    .join("\n");

// ---------------------------------------------------------------------------
// Phase agents
// ---------------------------------------------------------------------------

type PhaseTransition = Extract<PhaseTransitionObservation["resolution"], { kind: "ready" }>;

export type PiPhasePreparation =
  | Readonly<{ kind: "eligible"; state: TaskGraph }>
  | Readonly<{ kind: "mismatch"; state: TaskGraph; relation: "past" | "future" }>;

/** Stale/future phase results cannot route artifacts or advance. Throws on a corrupt `spec_dir`. */
export function preparePiPhaseResult(
  state: TaskGraph,
  completedPhase: Phase,
  writtenPaths: readonly string[],
  phaseArtifactBaseDir: string,
): PiPhasePreparation {
  if (!isPhaseResultEligible(state.current_phase, completedPhase)) {
    const currentIndex = PHASES.indexOf(state.current_phase);
    const completedIndex = PHASES.indexOf(completedPhase);
    return Object.freeze({
      kind: "mismatch",
      state,
      relation: currentIndex > completedIndex ? "past" : "future",
    });
  }
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) throw new Error(specDir.message);
  const updates = phaseArtifactUpdates(writtenPaths, specDir.value, phaseArtifactBaseDir);
  return Object.freeze({
    kind: "eligible",
    state: Object.keys(updates).length === 0 ? state : { ...state, ...updates },
  });
}

/** Pure phase command: rechecks exact eligibility before applying a transition. */
function reducePiPhaseTransition(
  state: TaskGraph,
  completedPhase: Phase,
  transition: PhaseTransition,
  now: string,
  phaseArtifactBaseDir: string,
): TaskGraph {
  if (!isPhaseResultEligible(state.current_phase, completedPhase)) return state;
  const artifactUpdates = phaseArtifactUpdates(
    [transition.artifact],
    // A null spec_dir keeps the shared default root — the exact value the
    // retired parameter default supplied.
    state.spec_dir ?? SPEC_ARTIFACT_ROOT,
    phaseArtifactBaseDir,
  );
  return {
    ...state,
    current_phase: transition.nextPhase,
    phase_artifacts: { ...state.phase_artifacts, [completedPhase]: transition.artifact },
    ...artifactUpdates,
    skipped_phases: transition.skipClarify
      ? [...new Set([...state.skipped_phases, "clarify" as const])]
      : state.skipped_phases,
    updated_at: now,
  };
}

function phaseMismatchOutcome(
  prepared: Extract<PiPhasePreparation, { kind: "mismatch" }>,
  agentType: string,
  completedPhase: Phase,
): PiResultOutcome {
  const diagnostic = prepared.relation === "past"
    ? `Phase ${completedPhase} is already past (current: ${prepared.state.current_phase}); stale result ignored`
    : `${agentType} result cannot advance current Phase ${prepared.state.current_phase}; exact Phase authority required`;
  return outcome(
    [`loom(pi): ${diagnostic}`],
    prepared.relation === "future" ? [diagnostic] : [],
  );
}

/** The locked phase settlement: re-prepare against the locked graph, then apply only an unchanged, ready observation. */
export function reduceLockedPiPhaseResult(
  locked: TaskGraph,
  args: Readonly<{
    agentType: string;
    completedPhase: Phase;
    now: string;
    phaseArtifactBaseDir: string;
  }>,
  writtenPaths: readonly string[],
  observation: PhaseTransitionObservation | null,
): LockedReduction<PiResultOutcome> {
  let prepared: PiPhasePreparation;
  try {
    prepared = preparePiPhaseResult(
      locked,
      args.completedPhase,
      writtenPaths,
      args.phaseArtifactBaseDir,
    );
  } catch (error) {
    const diagnostic = `${args.agentType} phase artifact extraction failed: ` +
      `${error instanceof Error ? error.message : String(error)}`;
    return {
      state: locked,
      value: outcome([`loom(pi): ${diagnostic} — phase was not advanced`], [diagnostic]),
    };
  }
  if (prepared.kind === "mismatch") {
    return {
      state: prepared.state,
      value: phaseMismatchOutcome(prepared, args.agentType, args.completedPhase),
    };
  }
  try {
    if (observation === null || !transitionAuthorityMatches(prepared.state, observation.authority)) {
      const diagnostic = `${args.agentType} phase artifact authority changed after filesystem observation`;
      return {
        state: locked,
        value: outcome([`loom(pi): ${diagnostic} — phase was not advanced`], [diagnostic]),
      };
    }
    const decision = decidePhaseResult(observation.resolution);
    if (decision.kind !== "advance") {
      const value = match(decision)
        .with({ kind: "refuse" }, ({ reason }) => {
          const diagnostic = notReadyDiagnostic(args.agentType, reason);
          return outcome([`loom(pi): ${diagnostic} — phase was not advanced`], [diagnostic]);
        })
        .with({ kind: "note" }, ({ reason }) => outcome([`loom(pi): ${reason}`]))
        .exhaustive();
      return { state: prepared.state, value };
    }
    return {
      state: reducePiPhaseTransition(
        prepared.state,
        args.completedPhase,
        decision.transition,
        args.now,
        args.phaseArtifactBaseDir,
      ),
      value: outcome(),
    };
  } catch (error) {
    const diagnostic = `phase advancement failed: ${error instanceof Error ? error.message : String(error)}`;
    return { state: prepared.state, value: outcome([`loom: ${diagnostic}`], [diagnostic]) };
  }
}

// ---------------------------------------------------------------------------
// Implementation agents
// ---------------------------------------------------------------------------

/** Whether the reserved implementation authority is still its Task's current attempt (exact digest match). */
export function reservedAuthorityIsCurrent(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
): boolean {
  const task = state.tasks.find((candidate) => candidate.id === authority.taskId);
  return task?.active_implementation_attempt?.authorityDigest === authority.authorityDigest;
}

/** Release the authority's Task's attempt state, only when it still carries exactly that authority. */
export function clearCurrentReservedAuthority(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
): TaskGraph {
  return {
    ...state,
    tasks: state.tasks.map((task) =>
      task.id === authority.taskId && task.active_implementation_attempt?.authorityDigest === authority.authorityDigest
        ? {
            ...task,
            active_implementation_attempt: undefined,
            active_implementation_context: undefined,
            attempt_artifact_baseline: undefined,
            attempt_repository_baseline: undefined,
            reserved_at: undefined,
          }
        : task),
  };
}

/**
 * Retire a reservation whose Task is already completed, under the slot's exact
 * authority: release the attempt and executing membership, and drop the
 * completed Task's repository baseline. The authority names its own Task, so
 * no second Task id can disagree with it.
 */
export function retireCompletedImplementation(
  state: TaskGraph,
  authority: ImplementationAttemptAuthority,
): Readonly<{ state: TaskGraph; retired: boolean }> {
  const { taskId } = authority;
  const task = state.tasks.find((candidate) => candidate.id === taskId);
  if (task?.status !== "completed" || !reservedAuthorityIsCurrent(state, authority)) {
    return { state, retired: false };
  }
  const cleared = clearCurrentReservedAuthority({
    ...state,
    executing_tasks: (state.executing_tasks ?? []).filter((id) => id !== taskId),
  }, authority);
  return {
    state: {
      ...cleared,
      tasks: cleared.tasks.map((candidate) =>
        candidate.id === taskId ? { ...candidate, repository_baseline: undefined } : candidate),
    },
    retired: true,
  };
}

/**
 * What an implementation transcript proves about its tests: a structured
 * verdict from a paired, attributable test run, or nothing. There is no
 * third, weaker reading: transcript text that merely looks like a runner
 * summary is not evidence, so a transcript without a structured verdict
 * records no test result and the regression proof fails as
 * `test-result-missing`.
 */
export type ImplementationTestObservation =
  | Readonly<{ kind: "structured"; evidence: TestEvidence }>
  /** `why` is the operator's log line: what the pairing saw instead. */
  | Readonly<{ kind: "missing"; why: string }>;

export type ImplementationTranscriptObservation =
  | Readonly<{ kind: "malformed"; fault: AttemptFault }>
  | Readonly<{
      kind: "accepted";
      /** Every path the transcript's file-tool calls targeted (`piWriteTargets`). */
      writeTargets: readonly string[];
      test: ImplementationTestObservation;
      log: readonly string[];
    }>;

function missingStructuredEvidenceLog(taskId: string, trace: PiStructuredTestDiagnostics): string {
  const summary = trace.classifiedCommands.length === 0
    ? "no Bash call was classified as a test run"
    : `verdict=${trace.verdict}, classified=[${trace.classifiedCommands.join(" | ")}]`;
  return `loom(pi): ${taskId} produced no structured test evidence (${summary}) — no test result recorded ` +
    `(test-result-missing); the wave gate will reject it`;
}

/**
 * Read an implementation transcript through `piTranscriptEvidence` (parse
 * once, project, fold) into the write targets and test evidence settlement
 * reads, or name the fault that makes it malformed (ADR-0130): the agent's
 * own when only its tool calls are malformed, the environment's when the
 * harness envelope is. `cwd` is the directory its relative paths are read
 * against.
 */
export function observeImplementationTranscript(
  messages: unknown,
  taskId: string,
  cwd: string,
): ImplementationTranscriptObservation {
  const evidence = piTranscriptEvidence(messages, cwd);
  if (!evidence.ok) {
    const detail = `Pi transcript evidence capture failed: ${evidence.errors.join("; ")}`;
    return { kind: "malformed", fault: transcriptDefectFault(evidence.defect, detail) };
  }
  const { writeTargets, unprovableWriteCalls, testResult, testDiagnostics } = evidence.value;
  return {
    kind: "accepted",
    writeTargets,
    test: testResult === null
      ? { kind: "missing", why: missingStructuredEvidenceLog(taskId, testDiagnostics) }
      : { kind: "structured", evidence: testResult },
    log: unprovableWriteCallLog(taskId, unprovableWriteCalls, "files_modified"),
  };
}

/**
 * One log line per transcript write call that names no provable target
 * (`piUnprovableWriteCalls`): the path such a call may have written is absent
 * from what `subject`'s settlement attributes (`attributedTo`), so the gap is
 * named rather than silent.
 */
export function unprovableWriteCallLog(
  subject: string,
  unprovableWriteCalls: readonly string[],
  attributedTo: string,
): readonly string[] {
  return unprovableWriteCalls.map((refusal) =>
    `loom(pi): ${subject} transcript write call names no provable target (${refusal}) — not attributed to ${attributedTo}`);
}

/** The test evidence one Pi attempt settles on, the policy that judges it, and what the operator is told. */
export type PiTestEvidence = Readonly<{
  test: ResolvedTestEvidence | null;
  proofEvaluationPolicy: ProofEvaluationPolicy;
  log: readonly string[];
}>;

/**
 * Which test evidence settles a Pi attempt. A graph that froze engine-run
 * evidence counts only runs the engine made, and those reach the child's
 * ledger epoch, not the transcript as a known runner: it is judged from the
 * ledger alone, exactly as Claude Code's stop judges it. Any other graph is
 * judged from the transcript's own test commands.
 */
export function piTestEvidence(
  transcript: ImplementationTestObservation,
  ledger: LedgerObservation,
  policy: TestEvidencePolicy,
  scope: RegressionScope,
): PiTestEvidence {
  return match(policy)
    .with({ kind: "engine-run" }, (engineRuns): PiTestEvidence => ({
      test: resolveTestEvidence(ledger.kind === "read" ? ledger.events : [], engineRuns, "", false, ledger.kind !== "read", scope),
      proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
      log: [],
    }))
    .with({ kind: "agent-command" }, (): PiTestEvidence => ({
      test: implementationTestResult(transcript),
      proofEvaluationPolicy: PI_STRUCTURED_EVIDENCE_POLICY,
      log: transcript.kind === "missing" ? [transcript.why] : [],
    }))
    .exhaustive();
}

/** The untrusted, provenance-labelled test result an implementation
 *  observation contributes, or `null` when it proves none. */
function implementationTestResult(test: ImplementationTestObservation): ResolvedTestEvidence | null {
  return match(test)
    .with({ kind: "structured" }, ({ evidence }): ResolvedTestEvidence => ({
      result: {
        verdict: "untrusted",
        passed: evidence.passed,
        label: `pi-structured: ${evidence.evidence || "test tool result"}`,
        provenance: "pi-structured",
      },
      evidence: evidence.evidence,
    }))
    .with({ kind: "missing" }, () => null)
    .exhaustive();
}

/**
 * The Pi implementation child's attempt epoch, as exact settlement judges it
 * (I6, FR-035): the parent session's ledger read back under the epoch of the
 * child's parent-issued write grant (`piChildEvidence`). Every missing input
 * is a named `unreadable` observation, never an empty epoch, so settlement
 * records infrastructure rather than a red-then-green gap the child never
 * had a chance to close. The one read goes through the injected registry.
 */
export function piImplementationLedger(
  parentSession: SessionId | null,
  grantToken: string | null,
  agentType: string,
  registry: Pick<SessionRegistry, "readEvidence">,
): LedgerObservation {
  if (parentSession === null) {
    return Object.freeze({ kind: "unreadable", reason: "the batch names no parent session, so no child ledger epoch was read" });
  }
  if (grantToken === null) {
    return Object.freeze({ kind: "unreadable", reason: "the reserved slot holds no write grant, so the child recorded no ledger epoch" });
  }
  const parsedAgentType = parseAgentType(agentType);
  if (parsedAgentType === null) {
    return Object.freeze({ kind: "unreadable", reason: `agent type ${JSON.stringify(agentType)} names no ledger epoch` });
  }
  return piChildEvidence(parentSession, grantToken, parsedAgentType, registry);
}

/** The epoch of a child that never ran: nothing was recorded and nothing was lost. */
export const NO_CHILD_EPOCH: LedgerObservation = Object.freeze({ kind: "read", events: Object.freeze([]) });

export function applicationState(state: TaskGraph, application: ReportedSettlementApplication): TaskGraph {
  return application.kind === "error" ? state : application.state;
}

/** An exact settlement application, its attempt's Problem Reports collected; why a blocked one was blocked is read from it (`environmentBlockDetail`). */
export type LockedPiSettlement = Readonly<{
  application: ReportedSettlementApplication;
}>;

/**
 * Render an exact Oracle settlement for a bound Task into the applier's
 * outcome. A blocked settlement's diagnostic is the detail of the environment
 * faults its receipt records, derived from the application.
 */
export function renderExactPiSettlement(
  taskId: string,
  priorLog: readonly string[],
  settled: LockedPiSettlement,
): PiResultOutcome {
  const applied = settled.application;
  if (applied.kind === "error") {
    const diagnostic = `loom(pi): exact Oracle settlement failed for ${taskId}: ${JSON.stringify(applied.error)} — current attempt preserved`;
    return outcome([...priorLog, diagnostic], [diagnostic]);
  }
  if (applied.kind === "ignored") {
    return outcome([...priorLog, `loom(pi): ${taskId} result ignored (${applied.reason})`]);
  }
  const blocked = environmentBlockDetail(applied);
  const log = [...priorLog, `loom(pi): ${taskId} settlement: ${describeSettlement(applied.transition)}`];
  if (blocked !== null) log.push(`loom(pi): ${blocked}`);
  // Running out of attempts names its remedy (ADR-0130): how many more
  // blocks escalate, or the fix and the exact remediation command.
  const remedy = settlementRemedy(taskId, applied);
  if (remedy !== null) log.push(`loom(pi): ${remedy}`);
  return outcome(log, blocked === null ? [] : [blocked]);
}

// ---------------------------------------------------------------------------
// Review agents
// ---------------------------------------------------------------------------

export type LockedReviewEvidenceApplication =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "authority-rejected"; problem: string }>
  | Readonly<{
      kind: "applied";
      resolution: ReviewResolution;
      task: LoomTask;
      changed: boolean;
    }>;

/**
 * The pure locked-review application shared by EVERY reviewer evidence path —
 * parsed findings, malformed transcripts, and failed results alike. Authority
 * validation and resolution derivation stay inside one reducer so the callers
 * cannot drift: it derives the resolution under the lock and applies it;
 * `changed: false` folds the failed path's former "unchanged" arm into the same
 * "applied" shape for its caller to interpret.
 */
export function reduceLockedReviewEvidence(
  state: TaskGraph,
  args: Readonly<{
    agentType: string;
    taskId: string;
    reviewAuthority: PiReviewAttemptAuthority | null;
    resolutionFor(task: LoomTask): ReviewResolution;
  }>,
): LockedReduction<LockedReviewEvidenceApplication> {
  const task = state.tasks.find((candidate) => candidate.id === args.taskId);
  if (task === undefined) return { state, value: { kind: "missing" } };
  const authorityProblem = piReviewAuthorityProblem(task, args.agentType, args.reviewAuthority);
  if (authorityProblem !== null) {
    return { state, value: { kind: "authority-rejected", problem: authorityProblem } };
  }
  const resolution = args.resolutionFor(task);
  const appliedTask = applyReviewResolution(task, resolution);
  return {
    state: appliedTask === task
      ? state
      : {
          ...state,
          tasks: state.tasks.map((candidate) => candidate.id === args.taskId ? appliedTask : candidate),
        },
    value: {
      kind: "applied",
      resolution,
      task: appliedTask,
      changed: appliedTask !== task,
    },
  };
}

/** Render a parsed or malformed reviewer evidence application for a bound review Task. */
export function renderReviewEvidence(
  agentType: string,
  taskId: string,
  application: LockedReviewEvidenceApplication,
): PiResultOutcome {
  switch (application.kind) {
    case "missing":
      return processingFailure(
        `WARNING: ${agentType} review task ${taskId} is not in the task graph — findings NOT stored`,
      );
    case "authority-rejected":
      return processingFailure(`WARNING: ${agentType} review task ${taskId} ${application.problem} — findings NOT stored`);
    case "applied":
      return outcome([reviewResolutionLog(taskId, application.resolution, application.task, application.changed)]);
  }
}

/** Render a FAILED reviewer's evidence application: an unchanged Task means the failure was not stored. */
export function renderFailedReviewEvidence(
  failure: string,
  taskId: string,
  application: LockedReviewEvidenceApplication,
): PiResultOutcome {
  switch (application.kind) {
    case "applied":
      // `changed: false` is the shared reducer's folded "unchanged" arm: the
      // task already rejected this failure evidence, so storing nothing is a
      // processing failure, not a clean log line.
      return application.changed
        ? outcome([reviewResolutionLog(taskId, application.resolution, application.task, true)])
        : processingFailure(
            `loom(pi): ${failure}; review task ${taskId} rejected duplicate/stale failure evidence ` +
              "under the state lock — review evidence NOT stored",
          );
    case "missing":
      return processingFailure(
        `loom(pi): ${failure}; review task ${taskId} is not in the task graph — review evidence NOT stored`,
      );
    case "authority-rejected":
      return processingFailure(
        `loom(pi): ${failure}; review task ${taskId} ${application.problem} under the state lock — review evidence NOT stored`,
      );
  }
}

// ---------------------------------------------------------------------------
// Spec-check invoker
// ---------------------------------------------------------------------------

export type PiSpecCheckObservation =
  | Readonly<{ kind: "capture-failed"; error: string }>
  | Readonly<{ kind: "parsed"; findings: ParsedSpecCheckOutput }>;

/** Pure spec-check authority adapter around the shared aggregate command. */
export function reducePiSpecCheckResult(
  state: TaskGraph,
  authority: PiSpecCheckAttemptAuthority | null,
  observation: PiSpecCheckObservation,
  documents: WaveSpecCheckDocumentsAuthority,
  now: string,
): LockedReduction<PiResultOutcome> {
  const authorityDecision = decidePiSpecCheckAuthority(state, authority, documents);
  if (authorityDecision.kind === "rejected") {
    const diagnostic = `spec-check evidence rejected: ${authorityDecision.problem}; protected state unchanged`;
    return { state, value: outcome([`loom(pi): ${diagnostic}`], [diagnostic]) };
  }
  const wave = authorityDecision.authority.wave;
  const settlement = observation.kind === "capture-failed"
    ? settleSpecCheck(state, { kind: "capture-failure", wave, runAt: now, error: observation.error })
    : settleSpecCheck(state, {
        kind: "registered-transcript",
        parsed: observation.findings,
        wave,
        runAt: now,
        floor: epochSettledFloor(state.wave_review_epoch),
      });
  const value = settlement.specCheck.verdict === "EVIDENCE_CAPTURE_FAILED"
    ? outcome([`loom(pi): ${settlement.specCheck.error} — marking spec-check evidence_capture_failed`])
    : outcome();
  return { state: settlement.state, value };
}
