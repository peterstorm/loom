/**
 * The canonical Loom status read model and its renderers.
 *
 * `deriveLoomStatusFromParsedGraph` is the one entry point: it routes a parsed
 * protected graph to exactly one status branch (non-execute, unpopulated
 * execute, terminal, implementation window, advisory decision, or the
 * ordinary readiness path)
 * and never repeats gate policy — every fact comes from `wave-status-facts`,
 * every gate verdict from `wave-gate-checks`, the implementation window's
 * recovery from `implementation-window`, and every proven action from the
 * proof-carrying snapshot in `wave-gate-machine`. The renderers serialize the
 * value and contain no readiness or action policy.
 */

import { match, P } from "ts-pattern";
import { deferralScopeStatus, renderDeferralScope, type DeferralScopeStatus } from "./deferral-scope";
import { problemReportsStatus, renderProblemReports, type ProblemReportsStatus } from "./problem-report-state";
import { renderRetroStatus, retroStatusReport, type RetroStatusReport } from "./retro-status";
import type {
  CanonicalStatusFacts,
  EngineResumeAction,
  LoomStatus,
  NextActionDecision,
  StatusReason,
  TaskGraph,
  WaveGateCompletionEligibility,
  WaveGateNextAction,
  WaveImplementationAction,
  WaveImplementationRecovery,
  WaveCompletionResultObservation,
  WaveWorkspaceObservation,
} from "../types";
import { sha256Bytes } from "./digest";
import { quoteShellArgument } from "./shell-quoting";
import { renderProjectVerificationCoverage } from "./verification-manifest";
import {
  blockedAction,
  canonicalRecord,
  concatNonEmpty,
  doneAction,
  parseOrchestrationRunId,
  terminalBlockedDiagnostic,
  type ExternalAction,
  type NonEmpty,
  type OrchestrationRunId,
  nonEmptyOf,
} from "./orchestration-contract";
import type { GateDeps } from "./wave-gate-checks";
import { deriveWaveCompletionSuiteReadiness } from "./wave-completion-suite-readiness";
import { parseManifestedTaskGraph, type ManifestedTaskGraph } from "./manifested-task-graph";
import {
  deriveWaveReadiness,
  isCanonicalWaveReadiness,
  projectWaveGateLifecycle,
  snapshotActionProofIsExact,
  type WaveGateLifecycleEvidence,
  type WaveLifecycleProof,
  type WaveReadinessSnapshot,
} from "./wave-gate-machine";
import { deriveWaveAdvisoryNextAction } from "./wave-gate-preparation";
import { judgeOrchestrationCompletion } from "./orchestration-completion";
import { pendingFreezeAdvisories, renderPendingFreezeAdvisories } from "./acceptance-contract";
import {
  deriveFindingCounts,
  deriveWaveFindingCounts,
  deriveTestReadiness,
  deriveTestReadinessForTasks,
  failedProofs,
  panelNeed,
  reviewFacts,
  statusReason,
  taskCounts,
} from "./wave-status-facts";
import { classifyImplementationWindow, describeEscalation, type StandingEscalation } from "./implementation-window";
import { endedScopeNote } from "./reopening-rescope";
import { renderOwedContractReview, type OwedContractReview } from "./contract-review";
import { renderOwedRevisionReview, type OwedRevisionReview } from "./revised-contract-review";
import type { GraphAgentsObservation } from "./reservation-liveness";
import { SPAWN_WIDTH, type SpawnWidth } from "./spawn-width";
import {
  ownerVerificationNotObserved,
  renderOwnerVerificationStatus,
  type OwnerVerificationStatusReport,
} from "./owner-verification/status";
import { openStopChecksNotObserved, renderOpenStopChecks, type OpenStopChecksReport } from "./open-stop-checks";
import {
  renderSkeletonStatus,
  skeletonsUnobserved,
  unresolvedSkeletonBindings,
  type SkeletonStatusReport,
} from "./skeleton/status";

/** What status reads: the gate's own deps plus the observations only status
 *  consumes — reservation liveness for the implementation window, the
 *  skeleton report (AD-13), whose stage-two problems block the window's
 *  spawn, and the Spawn Width of the harness that will spawn what status
 *  offers (ADR-0156). Gate checks never see any of them. A status derived
 *  without a skeleton report reports its skeletons `unobserved`; one derived
 *  without a Spawn Width offers what an unannounced parent may spawn, the
 *  narrowest width every harness accepts. */
export type StatusDeps = GateDeps & Readonly<{
  implementationReservations?: GraphAgentsObservation;
  skeletons?: SkeletonStatusReport;
  /** The contract reviews this orchestration still owes (ADR-0170). */
  contractReviews?: readonly OwedContractReview[];
  /** The contract reviews its Contract Revisions owe (ADR-0222). */
  revisionReviews?: readonly OwedRevisionReview[];
  spawnWidth?: SpawnWidth;
  /** What the stops of the current Wave's attempts left open (ADR-0171); without it status says it was not observed. */
  openStopChecks?: OpenStopChecksReport;
}>;

/**
 * The document `helper orchestration status` emits, as `--json` serializes
 * it and the human renderer reads it: the canonical `LoomStatus` with the
 * owner-verification report (G5b AD-10) and the skeleton report (G2 AD-13,
 * FR-040) beside it. Both are required: `deriveLoomStatusFromParsedGraph` is
 * the only producer and always reports each (`not-observed`, `unobserved` or
 * `not-applicable` when there is nothing to report), so no renderer handles
 * an absent field. The routed `LoomStatus` stays a separate type. Declared
 * here rather than in `types.ts`, whose importers the skeleton core includes.
 */
export type LoomStatusDocument = LoomStatus & Readonly<{
  ownerVerification: OwnerVerificationStatusReport;
  skeletons: SkeletonStatusReport;
  /** Every Wave's friction digest and the Waves worth a retro now (ADR-0083); never blocking. */
  retro: RetroStatusReport;
  /** The stop checks the current Wave's stops let through without an answer (ADR-0171); never blocking. */
  openStopChecks: OpenStopChecksReport;
  /** The Problem Reports no one has answered (ADR-0178), of every Wave. Each holds one Wave's gate: that of the Task it is handed to, else the one it was made in. */
  problemReports: ProblemReportsStatus;
  /** The files advisories deferred to the current Wave's pending Tasks name and those Tasks do not list (ADR-0193). */
  deferralScope: DeferralScopeStatus;
}>;

const SKELETONS_NOT_OBSERVED: SkeletonStatusReport =
  skeletonsUnobserved("status was derived without observing the skeleton paths");

/** The skeleton report status renders and routes on, resolved once at the
 *  StatusDeps boundary: deps that observed none report `unobserved`. */
const skeletonReportOf = (deps: StatusDeps): SkeletonStatusReport => deps.skeletons ?? SKELETONS_NOT_OBSERVED;

export type AdvisoryApprovalObservation =
  | Readonly<{ kind: "approved" }>
  | Readonly<{ kind: "not-approved" }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

/** Shell-supplied observation of the active registration's authoritative Run
 * Directory. Core never performs filesystem I/O; status consumes this proof
 * before it describes a registered run as resumable. */
export type ActiveRunDirectoryObservation =
  | Readonly<{ kind: "unverified" }>
  | Readonly<{
      kind: "present";
      runId: string;
      path: string;
      /** Event-log evidence for this run's exact advisory request. Absent only
       * for compatibility callers, where it reads as not approved. */
      advisoryApproval?: AdvisoryApprovalObservation;
    }>
  | Readonly<{ kind: "absent"; runId: string; path: string }>
  | Readonly<{ kind: "invalid"; runId: string; path: string; message: string }>
  /** The directory carries the immutable abandonment marker while the
   * protected registration still reads as live: the run was abandoned before
   * the state stamp existed, or its stamp failed. Fields mirror the marker. */
  | Readonly<{
      kind: "abandoned";
      runId: string;
      path: string;
      runsRoot: string;
      reason: string;
      supersededBy: string | null;
    }>;

type AbandonedRunDirectory = Extract<ActiveRunDirectoryObservation, { kind: "abandoned" }>;

/** The identical abandon, as flag/value pairs: the one place that knows the replay's shape. */
const abandonReplayFlags = (observation: AbandonedRunDirectory): readonly (readonly [string, string])[] => [
  ["--runs-root", observation.runsRoot],
  ["--run", observation.runId],
  ...(observation.supersededBy === null ? [] : [["--superseded-by", observation.supersededBy] as const]),
  ["--reason", observation.reason],
];

/** The engine refuses to resume an abandoned run, so status names the one
 *  command that stamps the protected registration: the identical abandon,
 *  which replays the immutable marker idempotently. Every value is
 *  shell-quoted, so pasting it reproduces the recorded values exactly. */
function unstampedAbandonmentMessage(observation: AbandonedRunDirectory): string {
  const flags = abandonReplayFlags(observation)
    .map(([flag, value]) => `${flag} ${quoteShellArgument(value)}`)
    .join(" ");
  return `Wave Gate run ${observation.runId} was abandoned in its Run Directory (${observation.path}), ` +
    "but its protected registration was never tombstoned, so it cannot be resumed; repeat the identical abandon " +
    `to stamp it: helper orchestration abandon ${flags}`;
}

const statusRunId = (() => {
  const parsed = parseOrchestrationRunId("loom-status-authority");
  if (!parsed.ok) throw new Error("internal status authority id is invalid");
  return parsed.value;
})();

function invalidAuthorityBlockedAction(runId: OrchestrationRunId, message: string): ExternalAction {
  const diagnostic = terminalBlockedDiagnostic({ category: "invalid-authority", runId, message });
  if (!diagnostic.ok) throw new Error(`internal blocked diagnostic construction failed: ${diagnostic.error.message}`);
  const action = blockedAction(diagnostic.value);
  if (!action.ok) throw new Error(`internal blocked action construction failed: ${action.error.message}`);
  return action.value;
}

/** Status-only projection for a healthy execute Wave that has not registered a
 * Wave Gate run yet. No run exists to name, so the read carries the status
 * authority id rather than inventing a run identity. */
function waveImplementationAction(
  message: string,
  recovery: WaveImplementationRecovery,
): WaveImplementationAction {
  const common = canonicalRecord({ runId: statusRunId, message });
  const terminalRetry = canonicalRecord({
    kind: "advance-wave-lifecycle" as const,
    eligible: false as const,
    consumesSemanticAttempt: false as const,
  });
  const diagnostic: WaveImplementationAction["diagnostic"] = match(recovery)
    .with({ kind: "escalate-wave-implementation" }, (escalation) => canonicalRecord({
      kind: "implementation-escalation-required" as const,
      category: "semantic-attempts-exhausted" as const,
      ...common,
      retry: terminalRetry,
      recovery: escalation,
    }))
    .with({ kind: "repair-wave-start-readiness" }, (repair) => canonicalRecord({
      kind: "wave-start-not-ready" as const,
      category: "wave-start-prerequisites-unmet" as const,
      ...common,
      retry: terminalRetry,
      recovery: repair,
    }))
    .with({ kind: "repair-skeleton-bindings" }, (repair) => canonicalRecord({
      kind: "skeleton-bindings-unresolved" as const,
      category: "skeleton-bindings-unresolved" as const,
      ...common,
      retry: terminalRetry,
      recovery: repair,
    }))
    .with(
      { kind: P.union("spawn-wave-implementation", "await-wave-implementation", "start-wave-gate", "start-successor-wave-gate") },
      (healthy) => canonicalRecord({
        kind: "wave-gate-not-started" as const,
        category: "healthy-wave-unstarted" as const,
        ...common,
        retry: canonicalRecord({
          kind: "advance-wave-lifecycle" as const,
          eligible: true as const,
          consumesSemanticAttempt: false as const,
        }),
        recovery: healthy,
      }),
    )
    .exhaustive();
  return canonicalRecord({ kind: "blocked", runId: statusRunId, diagnostic });
}

/** Status-only recovery projection for a registered run whose durable lifecycle
 * must be replayed before its semantic external action is known. Directory
 * health is established separately by the shell observation. */
function engineResumeAction(runId: OrchestrationRunId): EngineResumeAction {
  return canonicalRecord({
    kind: "blocked",
    runId,
    diagnostic: canonicalRecord({
      kind: "engine-resume-required",
      category: "registered-run-suspended",
      runId,
      message: `Wave Gate run ${runId} is registered and requires engine resume to derive its next external action`,
      retry: canonicalRecord({
        kind: "engine-resume",
        eligible: true,
        consumesSemanticAttempt: false,
      }),
      recovery: canonicalRecord({
        kind: "resume-orchestration",
        runId,
      }),
    }),
  });
}


/**
 * At the advisory pause, the advisories on files this gate's Acceptance Freeze
 * stamps on completion: the decision freezes them, so the operator must see
 * that before approving.
 */
function acceptanceFreezeReasons(snapshot: WaveReadinessSnapshot): readonly StatusReason[] {
  const [first, ...rest] = pendingFreezeAdvisories(snapshot.graph.acceptance_contracts ?? [], snapshot.graph.tasks, snapshot.wave);
  return first === undefined ? [] : [statusReason("acceptance-freeze-pending", renderPendingFreezeAdvisories([first, ...rest]))];
}

/** Why the proven authority selected this action. One arm per authority kind;
 *  only the advisory arm can carry a second reason, the freeze notice. */
function nextActionReasons(
  snapshot: WaveReadinessSnapshot,
  authority: WaveGateNextAction,
  action: NextActionDecision["action"],
): NonEmpty<StatusReason> {
  if (authority.kind === "advisory-decision") {
    return [
      statusReason(
        "advisory-decision-required",
        `${action.kind === "await-user" ? action.request.advisories.length : 0} advisory artifact(s) require a user decision`,
      ),
      ...acceptanceFreezeReasons(snapshot),
    ];
  }
  if (authority.kind === "review-batch") {
    return [statusReason(
      "review-spawn-required",
      `${action.kind === "spawn-batch" ? action.requests.length : 0} exact review request(s) are ready to spawn`,
    )];
  }
  if (authority.kind === "blocked") {
    return [statusReason("blocked-diagnostic", action.kind === "blocked" ? action.diagnostic.message : "Wave Gate is blocked")];
  }
  return [statusReason("run-complete", `Wave Gate run ${action.runId} is complete`)];
}

/** Exactly one action, selected only from the shared readiness snapshot. A
 * copied/stale proof fails closed even if a caller bypasses deriveWaveReadiness. */
export function deriveNextAction(snapshot: WaveReadinessSnapshot): NextActionDecision {
  let action: NextActionDecision["action"];
  let actionReasons: NonEmpty<StatusReason>;
  if (!isCanonicalWaveReadiness(snapshot) || !snapshotActionProofIsExact(snapshot)) {
    const message = "Wave next action proof is stale or disconnected from the exact protected snapshot";
    action = invalidAuthorityBlockedAction(snapshot.registration.runId, message);
    actionReasons = [statusReason("authority-contradiction", message)];
  } else if (snapshot.nextActionAuthority !== null) {
    action = snapshot.nextActionAuthority.action;
    actionReasons = nextActionReasons(snapshot, snapshot.nextActionAuthority, action);
  } else {
    action = engineResumeAction(snapshot.registration.runId);
    actionReasons = [statusReason(
      "engine-resume-required",
      `Resume Wave Gate run ${snapshot.registration.runId}; this recovery is retry eligible and consumes no semantic attempt`,
    )];
  }
  return canonicalRecord({
    action,
    reasons: concatNonEmpty(snapshot.reasons, actionReasons),
  });
}

export function deriveLoomStatus(snapshot: WaveReadinessSnapshot): LoomStatus {
  return canonicalRecord({ schemaVersion: 1, facts: snapshot.facts, next: deriveNextAction(snapshot) });
}

/** Fail-closed status for one unavailable reason. */
function unavailableStatus(message: string): LoomStatus {
  return deriveUnavailableLoomStatus([unavailableStatusReason(message)]);
}

/** Fail-closed status retains the complete fact inventory; no zero/ready value is fabricated. */
function deriveUnavailableLoomStatus(rawReasons: NonEmpty<StatusReason>): LoomStatus {
  const [firstReason, ...otherReasons] = rawReasons;
  const reasons = nonEmptyOf(firstReason, ...otherReasons);
  const unavailable = (): Readonly<{ kind: "unavailable"; reasons: NonEmpty<StatusReason> }> =>
    canonicalRecord({ kind: "unavailable", reasons });
  return canonicalRecord({
    schemaVersion: 1,
    facts: canonicalRecord({
      location: unavailable(),
      tasks: unavailable(),
      failedProofObligations: unavailable(),
      testReadiness: unavailable(),
      reviewRuns: unavailable(),
      findingCounts: unavailable(),
      refutationPanelNeed: unavailable(),
      waveCompletionSuiteReadiness: unavailable(),
      waveGateCompletionEligibility: unavailable(),
    }),
    next: canonicalRecord({
      action: invalidAuthorityBlockedAction(statusRunId, reasons.map((entry) => entry.message).join("; ")),
      reasons,
    }),
  });
}

function unavailableStatusReason(message: string): StatusReason {
  return statusReason("authority-unavailable", message);
}

function deriveNonExecuteLoomStatus(
  graph: TaskGraph,
  currentWorkspace: WaveWorkspaceObservation | undefined,
  currentResult: WaveCompletionResultObservation | undefined,
): LoomStatus {
  const noWaveReason = statusReason(
    "completion-prerequisite-failed",
    `Wave Gate completion is unavailable while the active Phase is ${graph.current_phase}`,
  );
  const reviews = reviewFacts(graph);
  const facts: CanonicalStatusFacts = canonicalRecord({
    location: canonicalRecord({
      kind: "known",
      value: canonicalRecord({ activePhase: graph.current_phase, activeWave: null }),
    }),
    tasks: canonicalRecord({
      kind: "known",
      value: canonicalRecord({ counts: taskCounts(graph) }),
    }),
    failedProofObligations: canonicalRecord({ kind: "known", value: failedProofs(graph) }),
    testReadiness: canonicalRecord({ kind: "known", value: deriveTestReadinessForTasks(graph.tasks) }),
    reviewRuns: canonicalRecord({ kind: "known", value: reviews }),
    findingCounts: canonicalRecord({ kind: "known", value: deriveFindingCounts(graph.tasks) }),
    refutationPanelNeed: canonicalRecord({
      kind: "known",
      value: canonicalRecord({
        kind: "not-needed",
        findingIds: Object.freeze([]) as readonly [],
        reasons: nonEmptyOf("there is no active execute Wave"),
      }),
    }),
    waveCompletionSuiteReadiness: nonExecuteSuiteReadiness(graph, currentWorkspace, currentResult),
    waveGateCompletionEligibility: canonicalRecord({
      kind: "known",
      value: canonicalRecord({
        kind: "ineligible",
        failedPrerequisites: nonEmptyOf(noWaveReason.message),
      }),
    }),
  });
  return canonicalRecord({
    schemaVersion: 1,
    facts,
    next: canonicalRecord({
      action: invalidAuthorityBlockedAction(statusRunId, noWaveReason.message),
      reasons: nonEmptyOf(noWaveReason),
    }),
  });
}

/** A graph before `execute` carries no frozen Verification Manifest, so it has
 * no completion suite readiness: the fact is unavailable and names why. */
function nonExecuteSuiteReadiness(
  graph: TaskGraph,
  currentWorkspace: WaveWorkspaceObservation | undefined,
  currentResult: WaveCompletionResultObservation | undefined,
): CanonicalStatusFacts["waveCompletionSuiteReadiness"] {
  const manifested = parseManifestedTaskGraph(graph);
  return manifested.ok
    ? canonicalRecord({
        kind: "known",
        value: deriveWaveCompletionSuiteReadiness(manifested.value, null, currentWorkspace, currentResult),
      })
    : canonicalRecord({
        kind: "unavailable",
        reasons: nonEmptyOf(statusReason("completion-prerequisite-failed", manifested.error)),
      });
}

/** Wave-scoped fact inventory. Every helper it calls reads only the parsed
 * graph, so this is derivable with or without an active Wave Gate
 * registration — which is what lets an unstarted Wave report real facts
 * instead of a blanket `unavailable`. */
function waveScopedStatusFacts(
  graph: ManifestedTaskGraph,
  wave: number,
  eligibility: WaveGateCompletionEligibility,
  currentWorkspace: WaveWorkspaceObservation | undefined,
  currentResult: WaveCompletionResultObservation | undefined,
): CanonicalStatusFacts {
  const reviews = reviewFacts(graph);
  return canonicalRecord({
    location: canonicalRecord({ kind: "known", value: canonicalRecord({ activePhase: graph.current_phase, activeWave: wave }) }),
    tasks: canonicalRecord({ kind: "known", value: canonicalRecord({ counts: taskCounts(graph) }) }),
    failedProofObligations: canonicalRecord({ kind: "known", value: failedProofs(graph) }),
    testReadiness: canonicalRecord({ kind: "known", value: deriveTestReadiness(graph, wave) }),
    reviewRuns: canonicalRecord({ kind: "known", value: reviews }),
    findingCounts: canonicalRecord({
      kind: "known",
      value: deriveWaveFindingCounts(graph, wave),
    }),
    refutationPanelNeed: canonicalRecord({ kind: "known", value: panelNeed(graph, wave) }),
    waveCompletionSuiteReadiness: canonicalRecord({
      kind: "known",
      value: deriveWaveCompletionSuiteReadiness(graph, wave, currentWorkspace, currentResult),
    }),
    waveGateCompletionEligibility: canonicalRecord({ kind: "known", value: eligibility }),
  });
}

function persistedTerminalBlockedStatus(
  graph: ManifestedTaskGraph,
  currentWorkspace: WaveWorkspaceObservation | undefined,
  currentResult: WaveCompletionResultObservation | undefined,
): LoomStatus | null {
  const registration = graph.active_wave_gate;
  if (registration?.terminalOutcome?.kind !== "terminal-blocked") return null;
  const built = blockedAction(registration.terminalOutcome.diagnostic);
  if (!built.ok) {
    return unavailableStatus(`cannot construct persisted terminal-blocked action: ${built.error.message}`);
  }
  const blockedReason = statusReason("blocked-diagnostic", registration.terminalOutcome.diagnostic.message);
  return canonicalRecord({
    schemaVersion: 1,
    facts: waveScopedStatusFacts(graph, registration.wave, canonicalRecord({
      kind: "ineligible",
      failedPrerequisites: nonEmptyOf(registration.terminalOutcome.diagnostic.message),
    }), currentWorkspace, currentResult),
    next: canonicalRecord({
      action: built.value,
      reasons: nonEmptyOf(blockedReason),
    }),
  });
}

/**
 * What status names once the final Wave committed: the retirement when the
 * run may complete, the run's retrospective when that is all it still owes
 * (ADR-0083), and nothing otherwise.
 */
function finishedRunReasons(graph: TaskGraph): readonly StatusReason[] {
  const completion = judgeOrchestrationCompletion(graph);
  if (completion.kind === "complete") {
    return [statusReason(
      "orchestration-complete",
      "Every Wave is complete; retire the orchestration with `helper complete-orchestration`, " +
        "which archives the TaskGraph and lifts Loom's guards",
    )];
  }
  const onlyRetroOwed = completion.shortfalls.every(({ kind }) => kind === "retro-missing");
  return onlyRetroOwed
    ? [statusReason(
        "retro-required",
        "Every Wave is complete; run /retro for the whole run (or skip it with `helper record-retro --skip --reason <text>`), " +
          "then retire the orchestration with `helper complete-orchestration`",
      )]
    : [];
}

function committedTerminalStatus(
  graph: ManifestedTaskGraph,
  currentWorkspace: WaveWorkspaceObservation | undefined,
  currentResult: WaveCompletionResultObservation | undefined,
): LoomStatus | null {
  if (graph.active_wave_gate !== undefined || graph.current_wave === undefined) return null;
  const wave = graph.current_wave;
  const terminal = (graph.wave_gate_history ?? []).find((entry) => entry.wave === wave);
  if (terminal === undefined) return null;
  const waveTasks = graph.tasks.filter((task) => task.wave === wave);
  const gate = graph.wave_gates[String(wave)];
  const exactTerminalGraph = waveTasks.length > 0 &&
    !graph.tasks.some((task) => task.wave > wave) &&
    waveTasks.every((task) => task.status === "completed") &&
    gate !== undefined && gate.impl_complete && gate.tests_passed === true && gate.reviews_complete && !gate.blocked;
  if (!exactTerminalGraph) return null;
  const receiptBytes = new TextEncoder().encode(JSON.stringify(terminal.completionReceipt));
  const receiptDigest = sha256Bytes(receiptBytes);
  const done = doneAction(terminal.runId, {
    runId: terminal.runId,
    slot: `receipts/${terminal.completionReceipt.effectId}.json`,
    digest: receiptDigest,
    byteLength: receiptBytes.byteLength,
  });
  if (!done.ok) {
    return unavailableStatus(`cannot construct committed terminal action: ${done.error.message}`);
  }
  const completeReason = statusReason("run-complete", `Wave Gate run ${terminal.runId} completed with committed revision ${terminal.revision}`);
  // No later-Wave Task exists here, so this is the final Wave: when every Task
  // is completed the whole orchestration is, and status names the retirement,
  // or the run's retrospective it is still owed first (ADR-0083).
  const finishedReasons = finishedRunReasons(graph);
  return canonicalRecord({
    schemaVersion: 1,
    facts: waveScopedStatusFacts(
      graph,
      wave,
      canonicalRecord({ kind: "eligible", failedPrerequisites: Object.freeze([]) as readonly [] }),
      currentWorkspace,
      currentResult,
    ),
    next: canonicalRecord({
      action: done.value,
      reasons: nonEmptyOf(completeReason, ...finishedReasons),
    }),
  });
}

/** The reason kind naming the window's recovery. */
const windowReasonKind = (recovery: WaveImplementationRecovery): StatusReason["kind"] =>
  match(recovery)
    .with({ kind: "repair-wave-start-readiness" }, () => "wave-start-not-ready" as const)
    .with({ kind: "repair-skeleton-bindings" }, () => "skeleton-bindings-unresolved" as const)
    .with(
      {
        kind: P.union(
          "spawn-wave-implementation",
          "await-wave-implementation",
          "escalate-wave-implementation",
          "start-wave-gate",
          "start-successor-wave-gate",
        ),
      },
      () => "wave-gate-not-started" as const,
    )
    .exhaustive();

/**
 * The named reason a spawn is owed while status could not observe the
 * Wave's skeletons: nothing blocks on it (registration observes them again
 * and refuses on what it cannot read), but the operator sees why status
 * shows no outcome and no stage-two problem. Nothing for any other recovery,
 * or a report that observed.
 */
function skeletonsUnobservedReason(recovery: WaveImplementationRecovery, skeletons: SkeletonStatusReport): readonly StatusReason[] {
  if (recovery.kind !== "spawn-wave-implementation" || skeletons.kind !== "unobserved") return [];
  return [statusReason(
    "skeletons-unobserved",
    `status could not observe Wave ${recovery.wave}'s skeleton paths (${skeletons.reason}); ` +
      "registration observes them again and refuses the spawn on anything it cannot read",
  )];
}

/**
 * A standing escalation, with what remediating it does to a scope the Task's
 * reopening granted: the escalation ended that scope, so the remediated
 * attempt is a full re-implementation unless the operator restores it
 * (ADR-0159).
 */
function standingEscalation(escalated: StandingEscalation): string {
  const described = describeEscalation(escalated, "standing");
  return escalated.endedScope === null ? described : `${described}. ${endedScopeNote(escalated.endedScope)}`;
}

/**
 * The implementation window's status: an execute Wave without a live Wave
 * Gate. Routing it through the readiness path reported invalid authority and
 * blanked every fact category; here the facts are derivable and the owed move
 * is known, so both are reported. `classifyImplementationWindow` decides
 * everything; this only renders its outcome, and returns null outside the
 * window so the next branch runs.
 */
function unstartedWaveStatus(
  graph: ManifestedTaskGraph,
  deps: StatusDeps,
  skeletons: SkeletonStatusReport,
): LoomStatus | null {
  const window = classifyImplementationWindow(
    graph,
    deps.implementationReservations,
    unresolvedSkeletonBindings(skeletons),
    deps.spawnWidth ?? SPAWN_WIDTH.unannounced,
  );
  if (window.kind === "not-in-window") return null;
  if (window.kind === "contradiction") return deriveUnavailableLoomStatus([window.reason]);
  if (window.kind === "unavailable") return unavailableStatus(window.message);
  const { wave, recovery, message } = window;
  const reasons = concatNonEmpty([
    ...window.pendingTaskIds.map((taskId) =>
      statusReason("wave-implementation-pending", `${taskId} has not reached implemented`, taskId)),
    ...window.activeTaskIds.map((taskId) =>
      statusReason("task-running", `${taskId} already has active implementation authority`, taskId)),
    ...window.escalated.map((task) => statusReason(
      "implementation-escalation-required",
      standingEscalation(task),
      task.taskId,
    )),
  ], nonEmptyOf(statusReason(windowReasonKind(recovery), message)), [
    ...skeletonsUnobservedReason(recovery, skeletons),
    ...(deps.contractReviews ?? []).map((owed) =>
      statusReason("contract-review-owed", renderOwedContractReview(owed), owed.contract.contractTask)),
    ...(deps.revisionReviews ?? []).map((owed) =>
      statusReason("contract-review-owed", renderOwedRevisionReview(owed), owed.contract.contractTask)),
  ]);

  return canonicalRecord({
    schemaVersion: 1,
    facts: waveScopedStatusFacts(graph, wave, canonicalRecord({
      kind: "ineligible",
      failedPrerequisites: nonEmptyOf(message),
    }), deps.currentWaveWorkspace, deps.currentWaveCompletionResult),
    next: canonicalRecord({
      action: waveImplementationAction(message, recovery),
      reasons,
    }),
  });
}

/**
 * Status's own LC-1 pass, for the one stage where "resume the engine" is wrong.
 *
 * Of the four actions LC-1 can prove, three resolve to engine work: a review
 * batch, a blocked diagnostic, and a completed run are all things the engine
 * drives or that the terminal branches above already answer. The exception is
 * `awaiting-advisory-decision`, which is waiting on a PERSON. Reporting
 * "resume the engine" there tells the operator to do the one thing that cannot
 * unblock the run, and hides the decision that can.
 *
 * So status reduces LC-1 over the run's durable evidence and, only when the
 * stage is the advisory one, proves and reports the real await-user action.
 * Every other successfully projected stage falls through to the ordinary
 * readiness path — where "resume the engine" is the correct answer, not a
 * placeholder. A failed projection or proof returns explicit unavailable
 * status; `null` is reserved for a successfully proven non-advisory stage.
 */
function projectedAdvisoryStatus(
  graph: TaskGraph,
  deps: GateDeps,
  runDirectory: ActiveRunDirectoryObservation,
): LoomStatus | null {
  const snapshot = deriveWaveReadiness(graph, deps);
  if (!snapshot.ok) return deriveUnavailableLoomStatus(snapshot.error.reasons);
  const counts = snapshot.value.facts.findingCounts;
  const runs = snapshot.value.facts.reviewRuns;
  if (counts.kind !== "known" || runs.kind !== "known") {
    return unavailableStatus(
      "LC-1 advisory projection requires canonical Finding and Review Run facts",
    );
  }

  const rosterComplete = runs.value.rosterGaps.length === 0 && runs.value.evidenceFailures.length === 0;
  const evidence: WaveGateLifecycleEvidence = canonicalRecord({
    // A complete roster necessarily implies the batch was published, so an
    // active Review Run is sufficient evidence but not required — a wave whose
    // reviews already landed must not read as still `preparing`.
    batchPublished: rosterComplete || snapshot.value.waveTasks.some((task) => task.review_run !== undefined),
    acceptedResults: 0,
    rejectedAttempt: null,
    rosterComplete,
    activeCritical: counts.value.activeCritical,
    advisoryCount: counts.value.advisory,
    advisoryApproved: runDirectory.kind === "present" && runDirectory.advisoryApproval?.kind === "approved",
    committed: null,
  });

  const state = projectWaveGateLifecycle(snapshot.value, evidence);
  if (!state.ok) {
    return unavailableStatus(`cannot project LC-1 advisory lifecycle: ${state.error.message}`);
  }
  if (state.value.kind !== "awaiting-advisory-decision") return null;
  const proven = deriveWaveAdvisoryNextAction(snapshot.value, state.value);
  if (!proven.ok) {
    return unavailableStatus(`cannot prove LC-1 advisory action: ${proven.error.message}`);
  }

  const bound = deriveWaveReadiness(graph, deps, canonicalRecord({
    nextActionAuthority: proven.value,
    lifecycleCheckpoint: state.value,
  }));
  return bound.ok
    ? deriveLoomStatus(bound.value)
    : unavailableStatus(
        `cannot bind LC-1 advisory action to protected readiness: ${bound.error.reasons.map(({ message }) => message).join("; ")}`,
      );
}

/**
 * An execute graph with no Tasks (issue #50): the approved task graph was never
 * installed. Graphs written before #73 made population the only way into
 * execute can still be in this state. Both recoveries are named, because only
 * the operator knows whether an approved graph exists.
 */
export const UNPOPULATED_EXECUTE_RECOVERY =
  "the execute Phase holds no Tasks: the approved task graph was never installed. Install it by piping the " +
  "approved decompose output to `helper populate-task-graph`, which also accepts an execute graph; or return to " +
  "decompose with `helper set-phase --phase decompose --clear-artifact decompose` and re-spawn the decompose agent";

/** The unavailable status a live registration's Run Directory observation forces, or null when it is healthy. */
function runDirectoryUnavailableStatus(
  graph: TaskGraph,
  runDirectory: ActiveRunDirectoryObservation,
): LoomStatus | null {
  const active = graph.active_wave_gate;
  if (active?.terminalOutcome !== null || runDirectory.kind === "unverified") return null;
  if (runDirectory.runId !== active.runId) {
    return unavailableStatus(`Run Directory observation belongs to ${runDirectory.runId}, not active run ${active.runId}`);
  }
  if (runDirectory.kind === "abandoned") return unavailableStatus(unstampedAbandonmentMessage(runDirectory));
  if (runDirectory.kind === "absent") {
    return unavailableStatus(
      `orphaned active Wave Gate run ${active.runId}: authoritative Run Directory does not exist at ${runDirectory.path}; ` +
      `recover with exact wave ${active.wave} and authority digest ${active.authorityDigest}`,
    );
  }
  if (runDirectory.kind === "invalid") {
    return unavailableStatus(`cannot verify authoritative Run Directory ${runDirectory.path}: ${runDirectory.message}`);
  }
  if (runDirectory.kind === "present" && runDirectory.advisoryApproval?.kind === "unavailable") {
    return unavailableStatus(
      `cannot determine advisory approval for Wave Gate run ${active.runId}: ${runDirectory.advisoryApproval.reason}`,
    );
  }
  return null;
}

/**
 * The owner-verification report of what status read as the latest persisted
 * completion result (AD-10): "unavailable" versus "absent" is decided here
 * once. A persisted result status could not read is not observed, with the
 * read failure as its reason, so it never passes for "no result".
 */
export const ownerVerificationReportOf = (
  result: WaveCompletionResultObservation | undefined,
): OwnerVerificationStatusReport =>
  match(result)
    .with(P.nullish, { kind: "absent" }, () => ownerVerificationNotObserved("no persisted completion result"))
    .with({ kind: "unavailable" }, ({ reason }) =>
      ownerVerificationNotObserved(`the persisted completion result is unavailable: ${reason}`))
    .with({ kind: "observed" }, ({ result: { ownerVerification } }) => ownerVerification === undefined
      ? ownerVerificationNotObserved("the persisted completion result carries no owner verification")
      : ownerVerification)
    .exhaustive();

/**
 * When the completion suite rejected the Wave and the owner check contributed
 * findings, the next action names each blocking Invariant and its remedy. The
 * remedies travel on the rejection itself (`ownerVerificationRemedies`, #135):
 * readiness rendered them from the very findings it judged, so the next action
 * and the readiness fact are one value and cannot disagree. Any other
 * readiness adds none.
 */
export function withOwnerVerificationRemedies(status: LoomStatus): LoomStatus {
  const suite = status.facts.waveCompletionSuiteReadiness;
  const readiness = suite.kind === "known" ? suite.value : null;
  if (readiness?.kind !== "rejected" || readiness.ownerVerificationRemedies === null) return status;
  const reasons = readiness.ownerVerificationRemedies.map((remedy) =>
    statusReason("completion-prerequisite-failed", `owner verification blocks the Wave Gate: ${remedy}`));
  return canonicalRecord({
    ...status,
    next: canonicalRecord({
      ...status.next,
      reasons: concatNonEmpty([], status.next.reasons, reasons),
    }),
  });
}

/**
 * Anti-corruption adapter from the protected-state parser into the canonical
 * status document: the routed `LoomStatus`, its next action carrying the
 * owner-verification remedies its own readiness fact holds, and the
 * owner-verification and skeleton reports beside it.
 */
export function deriveLoomStatusFromParsedGraph(
  parsed: Readonly<{ ok: true; value: TaskGraph }> | Readonly<{ ok: false; error: string }>,
  deps: StatusDeps,
  lifecycleProof: WaveLifecycleProof | null = null,
  runDirectory: ActiveRunDirectoryObservation = canonicalRecord({ kind: "unverified" }),
): LoomStatusDocument {
  const skeletons = skeletonReportOf(deps);
  const status = withOwnerVerificationRemedies(routeLoomStatus(parsed, deps, skeletons, lifecycleProof, runDirectory));
  return canonicalRecord({
    ...status,
    ownerVerification: ownerVerificationReportOf(deps.currentWaveCompletionResult),
    skeletons,
    retro: retroStatusReport(parsed),
    openStopChecks: deps.openStopChecks ?? openStopChecksNotObserved("status was derived without reading them"),
    problemReports: problemReportsStatus(parsed),
    deferralScope: deferralScopeStatus(parsed),
  });
}

/** Route a parsed graph to exactly one status branch. */
function routeLoomStatus(
  parsed: Readonly<{ ok: true; value: TaskGraph }> | Readonly<{ ok: false; error: string }>,
  deps: StatusDeps,
  skeletons: SkeletonStatusReport,
  lifecycleProof: WaveLifecycleProof | null,
  runDirectory: ActiveRunDirectoryObservation,
): LoomStatus {
  if (!parsed.ok) {
    return unavailableStatus(`protected authority is malformed: ${parsed.error}`);
  }
  if (parsed.value.current_phase !== "execute") {
    return deriveNonExecuteLoomStatus(
      parsed.value,
      deps.currentWaveWorkspace,
      deps.currentWaveCompletionResult,
    );
  }
  if (parsed.value.tasks.length === 0) return unavailableStatus(UNPOPULATED_EXECUTE_RECOVERY);
  const manifested = parseManifestedTaskGraph(parsed.value);
  if (!manifested.ok) return unavailableStatus(manifested.error);
  const graph = manifested.value;
  const directoryUnavailable = runDirectoryUnavailableStatus(graph, runDirectory);
  if (directoryUnavailable !== null) return directoryUnavailable;
  const persistedBlocked = persistedTerminalBlockedStatus(
    graph,
    deps.currentWaveWorkspace,
    deps.currentWaveCompletionResult,
  );
  if (persistedBlocked !== null) return persistedBlocked;
  const committed = committedTerminalStatus(
    graph,
    deps.currentWaveWorkspace,
    deps.currentWaveCompletionResult,
  );
  if (committed !== null) return committed;
  // Before the readiness path, which requires a live registration: an execute
  // Wave may have no registration or only an abandoned Run tombstone.
  const unstarted = unstartedWaveStatus(graph, deps, skeletons);
  if (unstarted !== null) return unstarted;
  if (lifecycleProof === null) {
    const projected = projectedAdvisoryStatus(graph, deps, runDirectory);
    if (projected !== null) return projected;
  }
  const readiness = deriveWaveReadiness(graph, deps, lifecycleProof);
  return readiness.ok
    ? deriveLoomStatus(readiness.value)
    : deriveUnavailableLoomStatus(readiness.error.reasons);
}

/** Versioned machine renderer. It serializes the status document exactly: the
 * canonical read model and the owner-verification report; it contains no
 * readiness or action policy. */
export function renderLoomStatusJson(document: LoomStatusDocument): string {
  return JSON.stringify(document, null, 2);
}

function projectCoverageDiagnostic(status: LoomStatus): readonly string[] {
  const fact = status.facts.waveCompletionSuiteReadiness;
  if (fact.kind === "unavailable") return [];
  return [`- ${renderProjectVerificationCoverage(fact.value.projectVerificationCoverage)}`];
}

/** Versioned human renderer over the same values used by the JSON renderer. */
export function renderLoomStatusHuman(document: LoomStatusDocument): string {
  const { ownerVerification, skeletons, retro, openStopChecks, problemReports, deferralScope, ...status } = document;
  const fact = (name: keyof CanonicalStatusFacts): string => {
    const value = status.facts[name];
    return value.kind === "known"
      ? `- ${name}: ${JSON.stringify(value.value)}`
      : `- ${name}: unavailable (${value.reasons.map(({ message }) => message).join("; ")})`;
  };
  const categories: readonly (keyof CanonicalStatusFacts)[] = [
    "location",
    "tasks",
    "failedProofObligations",
    "testReadiness",
    "reviewRuns",
    "findingCounts",
    "refutationPanelNeed",
    "waveCompletionSuiteReadiness",
    "waveGateCompletionEligibility",
  ];
  return [
    `Loom Status v${status.schemaVersion}`,
    ...categories.map(fact),
    ...projectCoverageDiagnostic(status),
    ...renderOwnerVerificationStatus(ownerVerification),
    ...renderSkeletonStatus(skeletons),
    ...renderRetroStatus(retro),
    ...renderOpenStopChecks(openStopChecks),
    ...renderProblemReports(problemReports),
    ...renderDeferralScope(deferralScope),
    `- nextAction: ${status.next.action.kind}`,
    `- nextActionPayload: ${JSON.stringify(status.next.action)}`,
    "- reasons:",
    ...status.next.reasons.map((entry) => `  - [${entry.kind}] ${entry.message}`),
  ].join("\n");
}
