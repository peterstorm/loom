/**
 * Orchestration façade — one deep interface for the parent.
 *
 * Usage:
 *   helper orchestration status [--json] [--wave N] [--runs-root <wave-gate-runs-root>]
 *   helper orchestration inspect --run <run-directory> --runs-root <root> [--json]
 *   helper orchestration inspect --runs-root <root> --convergence --round <run-directory>... [--repo <repository>]
 *   helper orchestration abandon --run <run-directory> --runs-root <root>
 *                                --reason <text> [--superseded-by <run-directory>]
 *   helper orchestration start <program> --run <run-directory>
 *                              --runs-root <root> [--fresh-review] < program.json
 *   helper orchestration restart --run <exhausted-wave-run> --new-run <fresh-run-directory>
 *                                --runs-root <root>
 *   helper orchestration restart --run <exhausted-standalone-run> --runs-root <root>
 *   helper orchestration recover-orphan --run-id <missing-wave-run-id> --wave <N>
 *                                --digest <authority-digest> --new-run <fresh-run-directory>
 *                                --runs-root <root>
 *   helper orchestration resume --run <run-directory> --runs-root <root> [--repo <repository>]
 *   helper orchestration submit --run <run-directory> --runs-root <root>
 *                               --request <request-id> --slot <slot-id>
 *                               --attempt <1|2>   (raw bytes on stdin)
 *   helper orchestration correlate --run <run-directory> --runs-root <root>
 *                                  --request <request-id> --harness <pi|claude|agy>
 *                                  --native-id <harness-native-id> --agent <role>
 *   helper orchestration decide --run <run-directory> --runs-root <root>
 *                               --request <decision-id>   (decision on stdin)
 *   helper orchestration disposition   ({"dispositions":[...]} on stdin)
 *   helper orchestration remediate --task <task-id> --receipt <terminal escalation receipt id>
 *                               --reason <text>
 *   helper orchestration attest --task <task-id> --reason <text>
 *   helper orchestration reopen-task --wave <N> --task <task-id> [--task <task-id>]...
 *                               [--finding <task-id>:<finding-id>]... [--no-finding <task-id>]...
 *                               --reason <text> [--needs implementation|tests|comments|refactor] [--runs-root <dir>]
 *   helper orchestration rescope-reopening --wave <N> --task <task-id> --needs comments --runs-root <dir>
 *                               --reason <text>
 *   helper orchestration rescope-task --task <task-id> [--add-file <path>]... [--add-sealed-file <path>]... [--remove-file <path>]...
 *                               --reason <text>
 *   helper orchestration hand-report --report <report-id> --task <task-id> --reason <text>
 *   helper orchestration answer-report --report <report-id> --as fixed|dismissed|filed --reason <text>
 *                               [--reference <issue id or https URL>]
 *   helper orchestration add-dependency --task <task-id> --on <task-id> [--on <task-id>]... --reason <text>
 *   helper orchestration amend-export-binding --task <task-id> --file <path> --export <name>
 *                               (--drop | --rebind <newName>) --reason <text>
 *   helper orchestration relocate-phase-artifacts --from <former project root> --reason <text>
 *   helper orchestration add-task --file <path>... [--sealed-file <path>]... [--depends-on <task-id>]...
 *                               [--before <task-id>]... --description <text> --reason <text>
 *                               [--agent <agent>] [--new-tests required|existing-tests-sufficient]
 *   helper orchestration withdraw-task --task <task-id> --reason <text>
 *   helper orchestration raise-time-limit --check <check-id> --timeout-ms <n> --reason <text>
 *   helper orchestration adopt-engine-run-tests --reason <text>
 *   helper orchestration adopt-engine-revision --reason <text>
 *   helper orchestration adopt-red-window-waivers
 *   helper orchestration refresh-skeletons
 *
 * Every `--run`, `--new-run`, and remediation `sourceRun` accepts either the
 * bare run id or a full path to that same direct child of its runs-root. The
 * operations that create a run — `start`, `restart --new-run`, and
 * `recover-orphan --new-run` — create the directory; the runs-root itself must
 * already exist. Every other operation requires the run to exist, because an
 * absent Run Directory is the orphan case recovery adjudicates.
 *
 * Each mutating call parses authority and drives available deterministic work,
 * including event and receipt reconciliation, until the next true external
 * boundary; it then returns exactly one external action. The parent therefore
 * never assembles an action itself or needs to know which program produced it.
 *
 * `restart` replaces an exhausted Wave Gate by a new run that carries its
 * accepted slots (ADR-0089). A standalone review goes on in its own run: each
 * reviewer or verifier whose both attempts were refused gets a fresh slot
 * (ADR-0204), so it takes no `--new-run`.
 *
 * One call at a time works on a run (ADR-0201): `start`, `resume`, `decide`,
 * `submit`, `restart`, `recover-orphan` and `abandon` refuse at once while
 * another of them still runs on it. `correlate`, `disposition`, the reads and
 * the harness hooks' captures never wait for that.
 *
 * `submit` is idempotent: an attempt whose bytes already landed keeps the
 * stored evidence and re-emits the run's current action, which is the expected
 * outcome on a harness that captures transcripts itself.
 *
 * `status` is a pure read: it derives ONE `LoomStatusDocument` and hands it to
 * a renderer. Both renderers project that same value, so the human and JSON
 * forms cannot disagree — neither contains readiness or action policy, and
 * neither re-runs a gate check. If authority cannot be parsed, every fact
 * category is still present as `unavailable` and the sole action is `blocked`,
 * rather than fabricated zero-or-ready values.
 *
 * `inspect` is the same kind of read, aimed at ONE run rather than at the
 * protected graph: run id, registered program, machine state, per-slot capture
 * with the diagnostic that refused it, event tail, and any abandonment marker.
 * It answers "what state is this run in, and is it recoverable or stale?" —
 * which used to mean hand-reading `authority.json`, `program.json`,
 * `checkpoint.json`, and `events/` with `jq` before every replace-or-resume
 * decision. It decides nothing and advances nothing; `resume` remains the only
 * operation that moves a program.
 *
 * `abandon` is the one terminal operation that is NOT a program transition: it
 * records that an operator is finished with a run and, optionally, which run
 * replaced it. Run directories are never deleted — they are the evidence — so
 * without a marker a superseded run sits in the listing indistinguishable from
 * a live one, and the only record of the supersession is a parent session's
 * notes. The marker is immutable, refuses self-supersession, and blocks every
 * operation that would advance the run; nothing is removed.
 */

import { BUN_IN_ROOT } from "../../core/bun-root-start";
import { runsRootBesideStateFile, WAVE_GATE_RUNS } from "../../core/engine-owned-paths";
import { match, P } from "ts-pattern";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { recordReadCoverageObservation, runReadCoverage } from "../../orchestration/standalone-read-coverage-evidence";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import { dirname, join, resolve } from "node:path";
import { changeGateReceiptDir, observeTaskGraphProjectBoundary, SUBAGENT_DIR, TASK_GRAPH_PATH } from "../../config";
import { remediationGateOver } from "../../orchestration/change-gate-evidence";
import { isReviewAgent } from "../../core/agent-catalog-projections";
import { LOOM_PACKAGE_ROOT } from "../../utils/loom-package-root";
import { describeCause } from "../../utils/describe-cause";
import { homedir } from "node:os";
import { emissionParentOf, readPiRouteGateFacts, resolveEmissionEnvironment } from "../../utils/emission-environment";
import { httpRouteProbe, observeRouteReachability, type RouteProbePort } from "../../utils/route-endpoint";
import { reportUnverifiedRoutes } from "../../core/route-reachability";
import { sizedSpawnBatch, spawnWidthOf } from "../../core/spawn-width";
import {
  projectReviewRequestMarkers,
  REVIEW_REQUEST_EXPANDING_HARNESSES,
} from "../../core/review-request-marker";
import {
  gateEmission,
  refusal,
  SESSION_VARIABLE,
  UNGATED,
  type AnnouncedParent,
  type EmissionEnvironment,
  type EmissionParent,
  type EmissionVerdict,
  type PiRouteGateFacts,
  type PiSpawnBatch,
} from "../../core/spawn-emission-gate";
import { parseSpawnBatch, type ParsedSpawnBatch } from "../../core/spawn-request-authority";
import {
  MAX_OPERATOR_NOTES,
  parseOperatorNote,
  renderImplementationBriefRequest,
  type ImplementationBrief,
  type OperatorNote,
} from "../../core/implementation-brief";
import { renderTaskImplementationBrief } from "../../orchestration/implementation-brief";
import { observeSkeletons } from "../../orchestration/skeleton-observation";
import { readKeptStopChecks } from "../../orchestration/open-stop-checks-store";
import { openStopChecksNotObserved, openStopChecksReport, tasksWithOpenChecks, type OpenStopChecksReport } from "../../core/open-stop-checks";
import { LOOM_COMMANDS } from "../../utils/loom-package-root";
import {
  skeletonReportScope,
  skeletonStatusReport,
  skeletonsUnobserved,
  type SkeletonStatusReport,
} from "../../core/skeleton/status";
import { parseTaskGraph, StateManager } from "../../state-manager";
import { abandonWaveGateRegistration, parseWaveGateAbandonment, type ActiveWaveGateAbandonmentResult } from "../../core/wave-gate-registration";
import type {
  ActiveWaveGateRegistration,
  HookHandler,
  HookResult,
  TaskGraph,
  WaveCompletionResultObservation,
} from "../../types";
import { CONTRACT_REVIEW_KIND } from "../../core/standalone-review-kinds";
import { deriveWaveReadiness } from "../../core/wave-gate-machine";
import type { GateDeps } from "../../core/wave-gate-checks";
import type { GraphAgentsObservation } from "../../core/reservation-liveness";
import { observeGraphAgents } from "../../graph-agent-observation";
import {
  deriveLoomStatusFromParsedGraph,
  renderLoomStatusHuman,
  renderLoomStatusJson,
  type ActiveRunDirectoryObservation,
  type AdvisoryApprovalObservation,
  type LoomStatusDocument,
  type StatusDeps,
} from "../../core/loom-status";
import { gateObserversIn } from "./wave-gate-observers";
import { observeGraphProject } from "../../orchestration/graph-project";
import {
  observeCurrentWaveCompletionResult,
  observeCurrentWaveWorkspace,
} from "./wave-completion-suite";
import { abandonedRunRefusal, asTheRunsOneCall, type Claimed } from "./one-run-call";
import { createRunDirectory, inspectRunDirectoryEntry, openRegisteredRunDirectory, openRunDirectory, type RunAbandonment, type RunDirHandle } from "../../orchestration/run-directory-handle";
import {
  deriveRunInspection,
  observed,
  renderRunInspectionHuman,
  renderRunInspectionJson,
  unavailable,
  type InspectedEvent,
  type ObservedFact,
  type RemediationInspectionLabel,
  type RunInspectionObservation,
} from "../../core/run-inspection";
import { readSessionRunBindings, registerSessionRunBinding } from "../../orchestration/session-run-bindings";
import {
  isNonEmpty,
  parseEffectId,
  type AgentRequestAuthority,
  nonEmpty,
  type DomainResult,
  type EffectIntent,
} from "../../core/orchestration-contract";
import { claudeAgentType, expectedSpawnModel, HARNESS_LABEL, type Harness } from "../../core/model-profiles";
import { captureKey, isCaptureHarness } from "../../core/harness-capture";
import { resolveEffectiveAgyBinding, type AgyModelRoutingConfig } from "../../core/agy-model-routing";
import { loadAgyModelRouting } from "../../utils/agy-model-routing";
import { runDirectoryEffectRunner } from "./programs/run-directory-effects";
import {
  applyWaveFacadeSubmission,
  inspectRemediationFacade,
  inspectStandaloneFacade,
  parseCliBindableFacadeProgram,
  parseRegisteredFacadeProgram,
  parseRemediationStartInput,
  prepareRemediationFacadeStart,
  parseStandaloneStartInput,
  parseWaveGateStartInput,
  resumeRemediationFacade,
  resumeStandaloneFacade,
  resumeWaveGateFacade,
  recoverOrphanedWaveGateFacade,
  restartStandaloneFacade,
  restartWaveGateFacade,
  startRemediationFacade,
  earlierRoundRefusal,
  keepCompletion,
  observeOwedContractReviews,
  prepareContractReviewStart,
  prepareFixReviewStart,
  startPreparedContractReview,
  startPreparedFixReview,
  startStandaloneFacade,
  prepareStandaloneSuccessorFacadeStart,
  startPreparedStandaloneSuccessor,
  replayStandaloneCapturedEvidence,
  prepareWaveGateFacadeStart,
  readFixRoundConvergence,
  startWaveGateFacade,
  waveAdvisoryDecisionRequestId,
  type CliBindableFacadeProgram,
  type CliBindableRegistrationParse,
  type FacadeAction,
  type FacadeDriveResult,
  type ProgramParse,
  type RegisteredStandaloneProgram,
} from "./programs";
import { advisoryDecisionApproved, waveAdvisoryApprovalRefusal, waveGateDecisionMismatch } from "../../core/wave-gate-membership";
import { advisoryDispositionOperation } from "./advisory-disposition";
import { parseUserDecision } from "../../core/user-decision";
import { readAttemptBackend } from "../../orchestration/attempt-backend-store";
import { summaryWithUnanswered, withUnansweredFindings } from "../../orchestration/unanswered-findings";
import { observeRepositoryTree, settleBatchTree, type ObserveTree } from "../../orchestration/batch-tree-store";
import type { PrintedStep, TreeChangeReport } from "../../core/batch-tree";
import { parseBoundedReviewerJson } from '../../core/reviewer-protocol';
import { ORCHESTRATION_START_PROGRAMS, parseOrchestrationOperation, parseOrchestrationStartProgram, type OrchestrationOperation, type OrchestrationStartProgram } from "./orchestration-operations";
import { remediateOperation } from "./remediate-implementation-escalation";
import { attestOperation } from "./attest-implementation";
import { reopenTaskOperation } from "./reopen-task";
import { rescopeTaskOperation } from "./rescope-task";
import { rescopeReopeningOperation } from "./rescope-reopening";
import { addDependencyOperation } from "./add-dependency";
import { answerReportOperation } from "./answer-report";
import { handReportOperation } from "./hand-report";
import { amendExportBindingOperation } from "./amend-export-binding";
import { relocatePhaseArtifactsOperation } from "./relocate-phase-artifacts";
import { raiseTimeLimitOperation } from "./raise-time-limit";
import { adoptEngineRunTestsOperation } from "./adopt-engine-run-tests";
import { adoptRedWindowWaiversOperation } from "./adopt-red-window-waivers";
import { adoptEngineRevisionOperation } from "./adopt-engine-revision";
import { refreshSkeletonsOperation } from "./refresh-skeletons";
import { addTaskOperation, withdrawTaskOperation } from "./task-addition-operations";
import { renderStandaloneReviewSummary } from "../../core/standalone-review-records";
import { serializeStandaloneReviewMachineState } from "../../core/standalone-review-checkpoint";
import { argumentValue, argumentValues, hasFlag, unconsumedValueArguments } from "./cli-args";
import { REMEDIATION_EVENT_RESOURCE_POLICY } from "./programs/remediation-events";
import { parseStandaloneDispositionStartBytes } from "../../core/standalone-disposition-machine";
import { STANDALONE_LINEAGE_LIMITS, standalonePublicationReferenceSchema } from "../../core/standalone-lineage-contract";
import { projectStandaloneLineageSource } from "../../core/standalone-review";
import { type StandaloneDispositionSelection } from "../../core/standalone-review-model";
import { readAuthenticatedStandaloneLineageSource } from "./programs/standalone-source";
import { spawnGit } from "../../utils/git-execution-policy";
import { repositoryLedger } from "../../orchestration/branch-review-ledger";
import { parseSecurityVerificationStart } from "../../core/security-verification";
import { parsePanelJudgingStart } from "../../core/panel-judging";
import {
  preparePanelJudgingFacadeStart,
  prepareSecurityVerificationFacadeStart,
  resumePanelJudgingFacade,
  resumeSecurityVerificationFacade,
  startPanelJudgingFacade,
  startSecurityVerificationFacade,
} from "./programs";
import { prepareStandaloneDispositionFacadeStart, startStandaloneDispositionFacade,
  resumeStandaloneDispositionFacade, inspectStandaloneDispositionFacade, readSelectedStandaloneDisposition,
  STANDALONE_DISPOSITION_EVENT_RESOURCE_POLICY } from "./programs/standalone-disposition";


/** The operator's recovery operations on the TaskGraph itself, each audited. */
const OPERATOR_OPERATIONS_USAGE: readonly string[] = [
  "  remediate --task <task-id> --receipt <terminal escalation receipt id> --reason <text>",
  "          (retires the exact terminal implementation escalation so the next status offers a fresh attempt-1 dispatch; prior receipts stay in history)",
  "  attest   --task <task-id> --reason <text>",
  "          (arms implementation re-attestation: rewrites the Task's pending proof to attested obligations + regression-only policy; the next dispatch runs a verify-only child whose writes settle as drift, never as attested)",
  "  reopen-task --wave <N> --task <task-id> [--task <task-id>]... [--finding <task-id>:<finding-id>]... [--no-finding <task-id>]... --reason <text>",
  "          [--needs implementation|tests|comments|refactor] [--runs-root <dir>]",
  "          (after abandoning the Wave's run: returns implemented Tasks of the active Wave to revalidation so status owes each a fresh dispatch; Findings stay as prior Findings, other Tasks stay implemented; audited and idempotent;",
  "           --needs tests: the Finding needs new or strengthened tests only, so the Proof owes changed test files, no implementation-file change and passing tests, and no red-then-green order;",
  "           --needs comments --runs-root <dir>: the Finding is the text of a comment only, so the Proof owes implementation files that differ from the Review Basis read from <dir> only in comments, and passing tests, and no red-then-green order)",
  "  rescope-reopening --wave <N> --task <task-id> --needs comments --runs-root <dir> --reason <text>",
  "          (re-scopes a Task reopened for re-implementation and still pending its attempt or retry to comments only, as reopen-task --needs comments would have:",
  "          keeps its attempt history and owed retry; refused while a gate is live, an attempt is reserved, or an implementation file already changed beyond comments; audited and idempotent)",
  "  rescope-task --task <task-id> [--add-file <path>]... [--add-sealed-file <path>]... [--remove-file <path>]... --reason <text>",
  "          (adds files to, or removes files from, a pending Task of the active Wave or a later one, such as a new-tests Task with no test file;",
  "          a path a completed Wave sealed joins only through --add-sealed-file; a package manifest and its lockfile stay on one Task;",
  "          keeps every population check, extends its population baseline from its start_sha, re-derives its Proof; audited and idempotent)",
  "  hand-report --report <report id> --task <task-id> --reason <text>",
  "          (hands an open Problem Report to a pending Task that lists its file; that Task's Wave gate then waits for the answer;",
  "          the latest handover stands; the same one again changes nothing)",
  "  answer-report --report <report id> --as fixed|dismissed|filed --reason <text> [--reference <issue id or https URL>]",
  "          (answers a Problem Report an implementation agent made, which status lists and which holds its Wave's gate until then;",
  "          filed needs --reference; the same answer again changes nothing, a different one is refused)",
  "  add-dependency --task <task-id> --on <task-id> [--on <task-id>]... --reason <text>",
  "          (makes a pending Task of the active Wave wait for the named Tasks of its Wave or an earlier one; a same-Wave",
  "          dependency is satisfied once it settles its implementation; a cycle is refused; audited and idempotent)",
  "  amend-export-binding --task <task-id> --file <path> --export <name> (--drop | --rebind <newName>) --reason <text>",
  "          (drops one export of the Export Binding of a file a pending Task lists, or renames it keeping its frozen alias,",
  "          when the plan bound something the design cannot implement; a dropped export owes no conformance, and dropping",
  "          the last one unbinds the file, whose engine skeleton is then the Task's own code to replace; audited and idempotent)",
  "  relocate-phase-artifacts --from <former project root> --reason <text>",
  "          (re-anchors the spec, plan and phase artifact paths a TaskGraph recorded as absolute paths under another checkout",
  "          or machine, as paths relative to this one; each must name a file here; refused while a Wave Gate run is live;",
  "          audited and idempotent)",
  "  add-task --file <path> [--file <path>]... [--sealed-file <path>]... [--depends-on <task-id>]... [--before <task-id>]...",
  "          --description <text> --reason <text> [--agent <implementation agent>] [--new-tests required|existing-tests-sufficient]",
  "          (appends a Task to the active Wave; it waits for each --depends-on Task, and each pending --before Task of the Wave waits for it;",
  "          a path a completed Wave sealed joins only through --sealed-file; a cycle is refused; completed Waves stay untouched; audited and idempotent)",
  "  withdraw-task --task <task-id> --reason <text>",
  "          (removes a Task add-task appended that was never dispatched, with every dependency edge to it; audited and idempotent)",
  "  raise-time-limit --check <check-id> --timeout-ms <n> --reason <text>",
  "          (raises the time limit of one Wave check of the frozen manifest for the rest of the run, when a check a gate stopped at its limit",
  "          needs longer; then resume the same run; refused while the active Wave's suite is accepted; audited and idempotent)",
  "  adopt-engine-run-tests --reason <text>",
  "          (freezes engine-run test evidence on a graph populated before it existed: from then on only `helper run-tests` runs prove I6",
  "          and test verdicts; needs the frozen manifest's affectedRunner and no reserved attempt; recorded with the reason; idempotent)",
  "  adopt-engine-revision --reason <text>",
  "          (continues a TaskGraph pinned to another Loom engine revision on the one running now: until then every hook and helper",
  "          refuses to write it; gives a graph populated before pins its first one; recorded with the reason; idempotent)",
  "  adopt-red-window-waivers",
  "          (gives every pending Task add-task appended inside an Acceptance Contract's red window under an engine before ADR-0146",
  "          the engine-only regression waiver acceptance-red-window and the Proof it derives, as add-task now writes it; keeps its",
  "          attempt history and owed retry; never touches a populated, settled or attesting Task; needs no reserved attempt; idempotent)",
  "  refresh-skeletons",
  "          (rewrites every untouched engine-written skeleton in the canonical bytes of the engine running now, re-stamping its record:",
  "          the migration after adopt-engine-revision when the canonical layout changed (ADR-0138); never touches an edited skeleton;",
  "          refused while a Wave Gate run is live; idempotent)",
];

function usage(): HookResult {
  return {
    kind: "error",
    message: [
      `Usage: ${BUN_IN_ROOT} <path>/cli.ts helper orchestration <operation> [flags]`,
      "",
      "  <run-directory> is a bare run id or a full path to that direct child of",
      "  --runs-root. start creates it, and restart/recover-orphan create --new-run; the runs-root must exist.",
      "",
      "  status  [--json] [--wave N] [--runs-root <wave-gate-runs-root>]",
      "          --runs-root <root> --run <run-directory> selects read-only Run inspection",
      "  brief   [--task <task-id> [--note <text>]...] [--prompt]",
      "          (pure read: engine-rendered implementation brief + spawn invocation for each owed dispatch;",
      "          all harnesses pass the LOOM_IMPLEMENTATION_BRIEF marker, which the spawn gate expands; --prompt adds the full brief to read;",
      "          each --note becomes a LOOM_OPERATOR_NOTE line of that Task's marker and an item of its brief's Operator Note section)",
      "  inspect --runs-root <root> --run <run-directory> [--json]",
      "          (pure read: program, state, per-slot capture and rejection diagnostics, event tail)",
      "          --lineage returns authenticated source identity, complete Finding Origins, counts and advisory inventory",
      "          --replay derives exact standalone result JSON/digest from registered CLI capture receipts, without current result/checkpoint",
      "          optional exact policy: --disposition <absolute Run directory> --disposition-run <id> --disposition-digest <sha256>",
      "  inspect --runs-root <root> --convergence --round <run-directory> [--round <run-directory>]... [--repo <repository>]",
      "          (read-only: a branch's Fix Rounds, oldest first, as completed standalone reviews; per round the surviving criticals,",
      "          advisory trend and self-inflicted share, then the Noise Floor stop recommendation and the advisory default;",
      "          Git runs in --repo, the repository the rounds reviewed, by default the working directory)",
      "  abandon --runs-root <root> --run <run-directory> --reason <text> [--superseded-by <run-directory>]",
      "          (terminal marker; deletes nothing and refuses every operation that would advance the run)",
      `  start   <${ORCHESTRATION_START_PROGRAMS.join("|")}> --runs-root <root> --run <run-directory> < program.json`,
      "          (wave-gate: carries each unchanged Task's accepted review from the abandoned or reopened run it succeeds;",
      "          --fresh-review carries nothing and reviews every Task in full;",
      "          standalone-disposition: [--repo <repository>] names the repository the chain's Fix Rounds are read, blamed and recorded in, by default the working directory)",
      "  restart --runs-root <root> --run <exhausted-wave-run> --new-run <fresh-run-directory>",
      "  restart --runs-root <root> --run <exhausted-standalone-review>",
      "          (gives each reviewer or verifier whose both attempts were refused a fresh slot in the same run, and goes on;",
      "          accepted answers stay; refused when no slot is exhausted)",
      "  recover-orphan --runs-root <root> --run-id <missing-run-id> --wave <N> --digest <sha256> --new-run <fresh-run-directory>",
      "  resume  --runs-root <root> --run <run-directory> [--repo <repository>]",
      "          (a completed standalone review or disposition is recorded for --repo, by default the working directory)",
      "  submit  --runs-root <root> --run <run-directory> --request <id> --slot <id> --attempt <1|2>",
      "          (idempotent: a repeat for a captured attempt keeps the stored bytes)",
      "  correlate --runs-root <root> --run <run-directory> --request <id> --harness <pi|claude|agy> --native-id <id> --agent <role>",
      "  decide  --runs-root <root> --run <run-directory> --request <decision-id>",
      "          (a Wave Gate's approval is refused while any advisory it issued has no disposition)",
      "  disposition < {\"dispositions\":[{\"finding\":\"<task>:<finding-id>\",\"decision\":\"fixed|deferred|dismissed\",\"reason\":\"<why>\",\"target\":\"<pending Task of a later Wave>|after-run\"}]}",
      "          (records the decision on advisories of the active Wave on the TaskGraph, at the Wave Gate's advisory pause or after",
      "          abandoning it; a deferred or dismissed advisory is not reissued to reviewers while its bytes hold; target is for deferred only;",
      "          a reopen-task --finding for it ends that decision, so it is issued again and must be decided again if it stays open;",
      "          refused while a subagent is active; the latest decision per advisory stands; idempotent)",
      ...OPERATOR_OPERATIONS_USAGE,
    ].join("\n"),
  };
}


/**
 * The real filesystem seams status reads through: the Wave Gate's own
 * observers, over the TaskGraph's project, observed once. A project that
 * cannot be known (Git failed, or its root cannot be resolved, ADR-0116) is no
 * crash here: each observer reports it when asked, and its check fails closed.
 */
const statusGateDeps = (statePath: string): GateDeps => gateObserversIn(observeGraphProject(statePath));

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/**
 * Derive one canonical status value and render it.
 *
 * A missing or malformed graph is NOT an error exit: an operator asking "where
 * am I" when the state file is unreadable needs the answer "authority is
 * unavailable, here is why", not a stack trace. The status contract already
 * represents that case, so it is rendered like any other.
 */
const STATUS_GRAPH_READ_FAILURE: unique symbol = Symbol("status-graph-read-failure");
type StatusGraphReadFailure = Readonly<{
  [STATUS_GRAPH_READ_FAILURE]: true;
  path: string;
  cause: string;
}>;

function parseStatusGraph(rawGraph: unknown): ReturnType<typeof parseTaskGraph> {
  if (typeof rawGraph === "object" && rawGraph !== null && STATUS_GRAPH_READ_FAILURE in rawGraph) {
    const failure = rawGraph as StatusGraphReadFailure;
    return { ok: false, error: `cannot read task graph at ${failure.path}: ${failure.cause}` };
  }
  return parseTaskGraph(rawGraph);
}

function renderParsedStatus(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
  deps: StatusDeps,
  asJson: boolean,
  runDirectory: ActiveRunDirectoryObservation,
): string {
  return renderStatusDocument(deriveLoomStatusFromParsedGraph(parsedGraph, deps, null, runDirectory), asJson);
}

/** Human or `--json` output of the one status document. */
function renderStatusDocument(document: LoomStatusDocument, asJson: boolean): string {
  return asJson ? renderLoomStatusJson(document) : renderLoomStatusHuman(document);
}

export function renderStatus(
  rawGraph: unknown,
  deps: StatusDeps,
  asJson: boolean,
  runDirectory: ActiveRunDirectoryObservation = Object.freeze({ kind: "unverified" }),
): string {
  return renderParsedStatus(parseStatusGraph(rawGraph), deps, asJson, runDirectory);
}

function readGraph(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as unknown;
  } catch (error) {
    return Object.freeze({
      [STATUS_GRAPH_READ_FAILURE]: true as const,
      path,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function canonicalWaveGateRunsRoot(statePath: string): string {
  return runsRootBesideStateFile(resolve(statePath), WAVE_GATE_RUNS);
}

type StatusRunDirectoryBinding =
  | Readonly<{
      kind: "bound";
      observation: Extract<ActiveRunDirectoryObservation, { readonly kind: "present" }>;
      handle: RunDirHandle;
    }>
  | Readonly<{
      kind: "unavailable";
      observation: Exclude<ActiveRunDirectoryObservation, { readonly kind: "present" }>;
    }>;

const unavailableStatusBinding = (
  observation: Exclude<ActiveRunDirectoryObservation, { readonly kind: "present" }>,
): StatusRunDirectoryBinding => Object.freeze({ kind: "unavailable" as const, observation });

const invalidStatusBinding = (
  runId: string,
  path: string,
  message: string,
): StatusRunDirectoryBinding => unavailableStatusBinding(Object.freeze({ kind: "invalid" as const, runId, path, message }));

function activeStatusRun(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
): ActiveWaveGateRegistration | null {
  if (!parsedGraph.ok || parsedGraph.value.active_wave_gate === undefined ||
      parsedGraph.value.active_wave_gate.terminalOutcome !== null) return null;
  return parsedGraph.value.active_wave_gate;
}

function statusRunsRoot(
  active: ActiveWaveGateRegistration,
  args: readonly string[],
  statePath: string,
): string {
  const requestedRoot = argumentValue(args, "--runs-root");
  return active.runsRoot ?? resolve(requestedRoot ?? canonicalWaveGateRunsRoot(statePath));
}

function protectedRunsRootMismatch(active: ActiveWaveGateRegistration, args: readonly string[]): string | null {
  const requestedRoot = argumentValue(args, "--runs-root");
  return active.runsRoot !== undefined && requestedRoot !== null && resolve(requestedRoot) !== active.runsRoot
    ? `requested runs root ${resolve(requestedRoot)} does not match protected root ${active.runsRoot}`
    : null;
}

function statusRunDirectoryBinding(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
  args: readonly string[],
  statePath: string,
): StatusRunDirectoryBinding {
  const active = activeStatusRun(parsedGraph);
  if (active === null) return unavailableStatusBinding(Object.freeze({ kind: "unverified" }));

  const runId = active.runId;
  const mismatch = protectedRunsRootMismatch(active, args);
  if (mismatch !== null) return invalidStatusBinding(runId, join(active.runsRoot ?? "", runId), mismatch);

  const runsRoot = statusRunsRoot(active, args, statePath);
  const expectedPath = join(runsRoot, runId);
  const inspected = inspectRunDirectoryEntry(runsRoot, expectedPath);
  if (!inspected.ok) return invalidStatusBinding(runId, resolve(expectedPath), inspected.error.message);
  if (inspected.value.kind === "absent") {
    return unavailableStatusBinding(Object.freeze({
      kind: "absent" as const,
      runId,
      path: inspected.value.reference.runDirectory,
    }));
  }
  if (inspected.value.kind === "occupied") {
    return invalidStatusBinding(
      runId,
      inspected.value.reference.runDirectory,
      `expected a directory but found ${inspected.value.entryKind}`,
    );
  }
  const opened = openRunDirectory(inspected.value.reference.runsRoot, inspected.value.reference.runDirectory);
  if (!opened.ok) return invalidStatusBinding(runId, inspected.value.reference.runDirectory, opened.error.message);
  // A live registration over an abandoned directory predates the state stamp
  // (or its stamp failed); every advancing operation refuses it, so status must
  // not describe it as resumable.
  const abandonment = opened.value.readAbandonment();
  if (!abandonment.ok) return invalidStatusBinding(runId, opened.value.runDirectory, abandonment.error.message);
  if (abandonment.value !== null) {
    return unavailableStatusBinding(Object.freeze({
      kind: "abandoned" as const,
      runId,
      path: opened.value.runDirectory,
      runsRoot: opened.value.identity.runsRoot,
      reason: abandonment.value.reason,
      supersededBy: abandonment.value.supersededBy,
    }));
  }
  return Object.freeze({
    kind: "bound" as const,
    observation: Object.freeze({ kind: "present" as const, runId, path: opened.value.runDirectory }),
    handle: opened.value,
  });
}

function openStatusObservationHandle(
  observation: Extract<ActiveRunDirectoryObservation, { readonly kind: "present" }>,
  boundHandle?: RunDirHandle,
): Readonly<{ ok: true; value: RunDirHandle }> | Readonly<{ ok: false; message: string }> {
  if (boundHandle === undefined) {
    const opened = openRunDirectory(dirname(observation.path), observation.path);
    return opened.ok ? { ok: true, value: opened.value } : { ok: false, message: opened.error.message };
  }
  return boundHandle.runId === observation.runId && boundHandle.runDirectory === observation.path
    ? { ok: true, value: boundHandle }
    : { ok: false, message: "bound Run Directory handle does not match its status observation" };
}

function unavailableCompletionReason(
  observation: Exclude<ActiveRunDirectoryObservation, { readonly kind: "present" }>,
): string {
  if (observation.kind === "unverified") return "authoritative Run Directory observation is unavailable";
  if (observation.kind === "absent") return `authoritative Run Directory does not exist at ${observation.path}`;
  if (observation.kind === "abandoned") return `authoritative Run Directory at ${observation.path} is abandoned`;
  return `authoritative Run Directory is invalid at ${observation.path}: ${observation.message}`;
}

function statusCompletionResult(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
  binding: StatusRunDirectoryBinding,
  workspace: NonNullable<GateDeps["currentWaveWorkspace"]>,
): WaveCompletionResultObservation {
  if (!parsedGraph.ok) {
    return Object.freeze({
      kind: "unavailable" as const,
      reason: `protected graph unavailable before completion result observation: ${parsedGraph.error}`,
    });
  }
  if (binding.kind === "bound") {
    return observeCurrentWaveCompletionResult(binding.handle, parsedGraph.value, workspace);
  }
  return Object.freeze({
    kind: "unavailable" as const,
    reason: unavailableCompletionReason(binding.observation),
  });
}

/** Observe the exact advisory decision without conflating absence and I/O loss. */
async function observedAdvisoryApprovalFromParsed(
  parsed: ReturnType<typeof parseStatusGraph>,
  observation: ActiveRunDirectoryObservation,
  gateDeps: GateDeps,
  workspace: NonNullable<GateDeps["currentWaveWorkspace"]>,
  boundHandle?: RunDirHandle,
): Promise<AdvisoryApprovalObservation> {
  if (observation.kind !== "present") return Object.freeze({ kind: "not-approved" });
  const unavailable = (reason: string): AdvisoryApprovalObservation => {
    process.stderr.write(
      `orchestration status: cannot determine advisory approval for ${observation.runId}: ${reason}\n`,
    );
    return Object.freeze({ kind: "unavailable", reason });
  };
  if (!parsed.ok) return unavailable(parsed.error);
  const opened = openStatusObservationHandle(observation, boundHandle);
  if (!opened.ok) return unavailable(opened.message);
  // Readiness refuses a graph with no frozen manifest itself, naming why.
  const readiness = deriveWaveReadiness(parsed.value, Object.freeze({
    ...gateDeps,
    currentWaveWorkspace: workspace,
    currentWaveCompletionResult: observeCurrentWaveCompletionResult(opened.value, parsed.value, workspace),
  }));
  if (!readiness.ok) return unavailable(readiness.error.reasons.map(({ message }) => message).join("; "));
  const findingCounts = readiness.value.facts.findingCounts;
  if (findingCounts.kind !== "known" || findingCounts.value.advisory === 0) {
    return Object.freeze({ kind: "not-approved" });
  }
  const decisionId = waveAdvisoryDecisionRequestId(observation.runId, readiness.value.graph, readiness.value.wave);
  try {
    const approved = advisoryDecisionApproved(await opened.value.readEvents(), decisionId);
    return Object.freeze({ kind: approved ? "approved" : "not-approved" });
  } catch (error) {
    return unavailable(
      `cannot read advisory decision event log: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function statusWorkspaceObservation(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
  statePath: string,
): NonNullable<GateDeps["currentWaveWorkspace"]> {
  return parsedGraph.ok
    ? observeCurrentWaveWorkspace(parsedGraph.value, dirname(resolve(statePath)))
    : Object.freeze({
        kind: "unavailable",
        reason: `protected graph unavailable before Git observation: ${parsedGraph.error}`,
      });
}

export async function observedAdvisoryApproval(
  rawGraph: unknown,
  observation: ActiveRunDirectoryObservation,
  boundHandle?: RunDirHandle,
  statePath: string = TASK_GRAPH_PATH,
): Promise<AdvisoryApprovalObservation> {
  const parsed = parseStatusGraph(rawGraph);
  const workspace = statusWorkspaceObservation(parsed, statePath);
  return observedAdvisoryApprovalFromParsed(parsed, observation, statusGateDeps(statePath), workspace, boundHandle);
}

function implementationReservationObservation(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
  statePath: string,
): GraphAgentsObservation {
  if (!parsedGraph.ok) {
    return Object.freeze({
      kind: "unavailable",
      reason: `protected graph unavailable before roster observation: ${parsedGraph.error}`,
    });
  }
  return observeGraphAgents(statePath);
}

/**
 * The skeleton report (AD-13, FR-040): observe the current Wave's paths and
 * resolve its outstanding Tasks' bindings against their frozen types files
 * (`observeSkeletons`, the observation the brief reads too), then let the pure report
 * decide every outcome. A graph or path status cannot read is reported
 * `unobserved`, naming why, and an owed spawn carries it as the
 * `skeletons-unobserved` reason; registration stays the authority that refuses
 * a spawn on what it cannot read.
 */
function skeletonStatusObservation(
  parsedGraph: ReturnType<typeof parseStatusGraph>,
  statePath: string,
): SkeletonStatusReport {
  if (!parsedGraph.ok) return skeletonsUnobserved(`protected graph unavailable: ${parsedGraph.error}`);
  const graph = parsedGraph.value;
  const scope = skeletonReportScope(graph);
  if (scope.kind === "not-applicable") return scope;
  const observed = observeSkeletons(observeTaskGraphProjectBoundary(statePath).root, graph, scope.tasks, scope.outstanding);
  return observed.ok
    ? skeletonStatusReport(graph, observed.value.observations, observed.value.unresolved)
    : skeletonsUnobserved(observed.error);
}

/** What the stops of the current Wave's attempts left open (ADR-0171). */
function openStopChecksObservation(parsedGraph: ReturnType<typeof parseStatusGraph>): OpenStopChecksReport {
  if (!parsedGraph.ok) return openStopChecksNotObserved(`protected graph unavailable: ${parsedGraph.error}`);
  const observed = tasksWithOpenChecks(parsedGraph.value).map(({ taskId, attempt, reachable }) => ({ taskId, reachable, kept: readKeptStopChecks(attempt) }));
  return openStopChecksReport(observed, LOOM_COMMANDS);
}

export async function currentOrchestrationStatus(
  args: readonly string[] = [],
  statePath: string = TASK_GRAPH_PATH,
): Promise<string> {
  return renderStatusDocument(await deriveCurrentOrchestrationStatus(args, statePath), hasFlag(args, "--json"));
}

/** The canonical status document of the protected graph, derived from every
 *  shell observation status depends on. Renderers and the dispatch helpers
 *  project this value. */
async function deriveCurrentOrchestrationStatus(
  args: readonly string[],
  statePath: string,
): Promise<LoomStatusDocument> {
  const rawGraph = readGraph(statePath);
  const parsedGraph = parseStatusGraph(rawGraph);
  const binding = statusRunDirectoryBinding(parsedGraph, args, statePath);
  const workspace = statusWorkspaceObservation(parsedGraph, statePath);
  const completionResult = statusCompletionResult(parsedGraph, binding, workspace);
  const gateDeps = statusGateDeps(statePath);
  const statusDeps: StatusDeps = Object.freeze({
    ...gateDeps,
    currentWaveWorkspace: workspace,
    currentWaveCompletionResult: completionResult,
    implementationReservations: implementationReservationObservation(parsedGraph, statePath),
    skeletons: skeletonStatusObservation(parsedGraph, statePath),
    contractReviews: parsedGraph.ok ? observeOwedContractReviews(parsedGraph.value, statePath) : [],
    spawnWidth: spawnWidthOf(emissionParentOf(process.env)),
    openStopChecks: openStopChecksObservation(parsedGraph),
  });
  const base = binding.observation;
  const observation: ActiveRunDirectoryObservation = binding.kind === "bound"
    ? Object.freeze({
        ...base,
        advisoryApproval: await observedAdvisoryApprovalFromParsed(parsedGraph, base, gateDeps, workspace, binding.handle),
      })
    : base;
  return deriveLoomStatusFromParsedGraph(parsedGraph, statusDeps, null, observation);
}

async function statusOperation(args: readonly string[]): Promise<HookResult> {
  process.stdout.write(`${await currentOrchestrationStatus(args)}\n`);
  return { kind: "allow" };
}

/** `brief`'s whole argument grammar: `--task <id>`, repeatable `--note <text>`
 *  for that Task, and the `--prompt` switch. Brief answers only while canonical
 *  status owes implementation dispatches for the protected current Wave, so a
 *  status selector (`--wave`, `--runs-root`, `--run`) would have nothing to
 *  select; it and any other argument are refused rather than silently ignored. */
const BRIEF_VALUE_FLAGS: ReadonlySet<string> = new Set(["--task", "--note"]);
const BRIEF_SWITCHES: ReadonlySet<string> = new Set(["--prompt"]);

/** One owed dispatch's brief and its exact spawn invocation per harness. */
export type BriefInvocation = Readonly<{
  taskId: string;
  agent: string;
  dispatch: ImplementationBrief["dispatch"];
  pi: Readonly<{ agent: string; task: string }>;
  claude: Readonly<{ subagent_type: string; model: string; description: string; prompt: string }>;
  agy: Readonly<{ TypeName: string; Role: string; Model: string; Prompt: string }>;
  /** The rendered brief itself, for reading; no spawn passes it. */
  prompt?: string;
}>;

/** The operator notes `brief` was given, admitted one by one; they name one Task. */
function briefOperatorNotes(args: readonly string[], requested: string | null): DomainResult<readonly OperatorNote[], string> {
  const raw = argumentValues(args, "--note");
  if (raw === null) return { ok: false, error: "brief --note requires <text>" };
  if (raw.length === 0) return { ok: true, value: [] };
  if (requested === null) return { ok: false, error: "brief --note requires --task: an operator note belongs to one Task's brief" };
  if (raw.length > MAX_OPERATOR_NOTES) return { ok: false, error: `brief takes at most ${MAX_OPERATOR_NOTES} --note values, got ${raw.length}` };
  const notes: OperatorNote[] = [];
  for (const text of raw) {
    const note = parseOperatorNote(text);
    if (!note.ok) return { ok: false, error: `brief --note: ${note.error}` };
    notes.push(note.value);
  }
  return { ok: true, value: Object.freeze(notes) };
}

/**
 * Pure harness projection of one rendered brief. Both harnesses pass the
 * brief MARKER, never the brief: the Loom Pi extension, and on Claude Code the
 * `validate-task-execution` PreToolUse hook, expand it to the rendered brief
 * before any gate judges the prompt. The marker carries `operatorNotes`, the
 * notes the brief was rendered with (#119), so the gate renders the same
 * brief. `withPrompt` adds the rendered brief for an operator to read. Each
 * harness names the agent the way its registry
 * resolves it: Pi by the bare catalog name, Claude Code by `loom:<agent>`
 * (#117), which the Claude spawn gate requires before it reserves anything.
 */
export function briefInvocation(
  brief: ImplementationBrief,
  operatorNotes: readonly OperatorNote[],
  claudeModel: string,
  withPrompt: boolean,
  agyModel?: string,
): BriefInvocation {
  const marker = renderImplementationBriefRequest({ taskId: brief.taskId, operatorNotes });
  const resolvedAgy = agyModel ?? (() => {
    const expected = expectedSpawnModel(brief.agent, "agy");
    if (!expected.ok) throw new Error(expected.error.message);
    return expected.value;
  })();
  return Object.freeze({
    taskId: brief.taskId,
    agent: brief.agent,
    dispatch: brief.dispatch,
    pi: Object.freeze({ agent: brief.agent, task: marker }),
    claude: Object.freeze({ subagent_type: claudeAgentType(brief.agent), model: claudeModel, description: `Implement ${brief.taskId}`, prompt: marker }),
    agy: Object.freeze({ TypeName: brief.agent, Role: `Implement ${brief.taskId}`, Model: resolvedAgy, Prompt: marker }),
    ...(withPrompt ? { prompt: brief.prompt } : {}),
  });
}

/**
 * `brief [--task Tn [--note <text>]...] [--prompt]` — the engine-rendered
 * implementation brief for every dispatch canonical status owes (or the one
 * named Task, with its operator notes), with the
 * exact spawn invocation per harness (`briefInvocation`). A pure read: the
 * spawn gate still registers and authorizes the attempt. Any argument outside
 * that grammar, a status selector included, is refused.
 */
function loadBriefAgyRouting(): DomainResult<AgyModelRoutingConfig | null, string> {
  const agyRouting = loadAgyModelRouting();
  if (agyRouting.ok) return { ok: true, value: agyRouting.value };
  const agyRequired = emissionParentOf(process.env).harness === "agy"
    || Boolean(process.env.LOOM_AGY_MODEL_ROUTING?.trim());
  if (agyRequired) return { ok: false, error: `cannot load agy model routing config: ${agyRouting.error}` };
  process.stderr.write(`loom: warning: ignoring invalid agy model routing config: ${agyRouting.error}\n`);
  return { ok: true, value: null };
}

function resolveBriefAgyModel(
  agent: string,
  agyRouting: AgyModelRoutingConfig | null,
): DomainResult<string, string> {
  if (agyRouting !== null) {
    const agyBinding = resolveEffectiveAgyBinding(agent, agyRouting);
    return agyBinding.ok ? { ok: true, value: agyBinding.value.model } : agyBinding;
  }
  const fallback = expectedSpawnModel(agent, "agy");
  return fallback.ok ? { ok: true, value: fallback.value } : { ok: false, error: fallback.error.message };
}

async function briefOperation(args: readonly string[]): Promise<HookResult> {
  const unconsumed = unconsumedValueArguments(args, BRIEF_VALUE_FLAGS).filter((token) => !BRIEF_SWITCHES.has(token));
  if (unconsumed.length > 0) {
    return {
      kind: "error",
      message: `brief takes only --task <id>, --note <text> and --prompt; unknown or unconsumed argument(s): ${unconsumed.join(" ")}`,
    };
  }
  const requested = argumentValue(args, "--task");
  const operatorNotes = briefOperatorNotes(args, requested);
  if (!operatorNotes.ok) return { kind: "error", message: operatorNotes.error };
  const status = await deriveCurrentOrchestrationStatus([], TASK_GRAPH_PATH);
  const action = status.next.action;
  const recovery = action.kind === "blocked" && action.diagnostic.kind === "wave-gate-not-started"
    ? action.diagnostic.recovery
    : null;
  if (recovery?.kind !== "spawn-wave-implementation") {
    const owed = recovery?.kind ?? (action.kind === "blocked" ? action.diagnostic.kind : action.kind);
    return { kind: "error", message: `canonical status owes no implementation dispatch (next: ${owed}); run status` };
  }
  const dispatches = recovery.dispatches.filter(({ taskId }) => requested === null || taskId === requested);
  if (dispatches.length === 0) {
    return {
      kind: "error",
      message: `Task ${requested} is not in the owed dispatches (${recovery.dispatches.map(({ taskId }) => taskId).join(", ")})`,
    };
  }
  const withPrompt = hasFlag(args, "--prompt");
  const routingConfig = loadBriefAgyRouting();
  if (!routingConfig.ok) return { kind: "error", message: routingConfig.error };
  const briefs: BriefInvocation[] = [];
  for (const dispatch of dispatches) {
    const request = { taskId: dispatch.taskId, operatorNotes: operatorNotes.value };
    const rendered = renderTaskImplementationBrief(TASK_GRAPH_PATH, LOOM_PACKAGE_ROOT, request);
    if (!rendered.ok) return { kind: "error", message: rendered.error };
    const claudeModel = expectedSpawnModel(rendered.value.agent, "claude-code");
    if (!claudeModel.ok) return { kind: "error", message: claudeModel.error.message };
    const agyModel = resolveBriefAgyModel(rendered.value.agent, routingConfig.value);
    if (!agyModel.ok) return { kind: "error", message: agyModel.error };
    briefs.push(briefInvocation(rendered.value, request.operatorNotes, claudeModel.value, withPrompt, agyModel.value));
  }
  process.stdout.write(`${JSON.stringify({ wave: recovery.wave, briefs }, null, 2)}\n`);
  return { kind: "allow" };
}

// ---------------------------------------------------------------------------
// Run-bound operations
// ---------------------------------------------------------------------------

type RunBinding = Readonly<{ handle: RunDirHandle }>;

/**
 * How a run-bound operation obtains its handle. The two adapters are the whole
 * distinction between the operations that CREATE a run and the ones that resume
 * an existing one: creating makes the directory, resuming fails closed when it
 * is missing, and neither may be reached through the other's flag.
 */
type RunDirectoryBinder = typeof openRunDirectory;

/**
 * Bind to one anchored run directory. Both the runs-root and the run
 * directory are required: the handle proves the run is a direct child of the
 * root it claims, which is what stops a caller naming an arbitrary path.
 */
function bindRun(
  args: readonly string[],
  bind: RunDirectoryBinder = openRunDirectory,
): Readonly<{ ok: true; value: RunBinding }> | HookResult {
  const runsRoot = argumentValue(args, "--runs-root");
  const runDirectory = argumentValue(args, "--run");
  if (runsRoot === null || runDirectory === null) {
    return { kind: "error", message: "both --runs-root and --run are required" };
  }
  const opened = bind(runsRoot, runDirectory);
  return opened.ok
    ? { ok: true, value: { handle: opened.value } }
    : { kind: "error", message: `cannot bind run directory: ${opened.error.message}` };
}

const isBound = (
  value: Readonly<{ ok: true; value: RunBinding }> | HookResult,
): value is Readonly<{ ok: true; value: RunBinding }> => "ok" in value;

/**
 * Bind a run that an operation may still ADVANCE.
 *
 * Abandonment is the operator's terminal decision, so every operation that
 * would move the run refuses one — otherwise a superseded run stays as
 * resumable as its replacement, and the marker would be decoration rather than
 * a state. `inspect` and `abandon` deliberately bind through `bindRun` instead:
 * reading a retired run's evidence is the whole reason it was retained, and a
 * repeat of the identical `abandon` has to stay idempotent.
 *
 * An UNREADABLE marker refuses too. A marked run whose marker cannot be parsed
 * is the case where "advance it anyway" is least defensible — the run may
 * already have a successor holding the same authority.
 */
function bindLiveRun(
  args: readonly string[],
  bind: RunDirectoryBinder = openRunDirectory,
): Readonly<{ ok: true; value: RunBinding }> | HookResult {
  const bound = bindRun(args, bind);
  if (!isBound(bound)) return bound;
  const abandoned = abandonedRunRefusal(bound.value.handle);
  return abandoned === null ? bound : { kind: "error", message: abandoned };
}

// ---------------------------------------------------------------------------
// inspect / abandon
// ---------------------------------------------------------------------------

/** Run a throwing read into an `ObservedFact`, carrying the cause rather than a default. */
async function observing<T>(read: () => Promise<T>, subject: string): Promise<ObservedFact<T>> {
  try {
    return observed(await read());
  } catch (error) {
    return unavailable(`${subject} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const factOf = <T>(
  result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: Readonly<{ message: string }> }>,
): ObservedFact<T> => result.ok ? observed(result.value) : unavailable(result.error.message);

function observeCaptureRejections(
  handle: RunDirHandle,
  requests: ReturnType<RunDirHandle["readIssuedRequests"]>,
): ObservedFact<ReadonlyMap<string, string>> {
  if (!requests.ok) return unavailable(requests.error.message);
  const markers = new Map<string, string>();
  for (const authority of requests.value) {
    const rejection = handle.readCaptureRejection(authority);
    if (!rejection.ok) return unavailable(rejection.error.message);
    if (rejection.value !== null) markers.set(authority.requestId, rejection.value);
  }
  return observed(markers);
}

/** Who answered each issued request, for the ones the run says something of (ADR-0195). */
function observeBackends(
  handle: RunDirHandle,
  requests: ReturnType<RunDirHandle["readIssuedRequests"]>,
): RunInspectionObservation["backends"] {
  return new Map((requests.ok ? requests.value : []).flatMap((request) => {
    const backend = readAttemptBackend(handle, request);
    return backend === null ? [] : [[request.requestId, backend] as const];
  }));
}

async function observeStandaloneReview(
  handle: RunDirHandle,
  registration: RegisteredStandaloneProgram,
): Promise<Readonly<{ checkpoint: ObservedFact<string | null>; reviewSummary: string | null }>> {
  const inspected = await inspectStandaloneFacade(handle, registration);
  if (!inspected.ok) return { checkpoint: unavailable(inspected.message), reviewSummary: null };
  return {
    checkpoint: observed(serializeStandaloneReviewMachineState(inspected.value)),
    reviewSummary: inspected.value.kind === "done" ? renderStandaloneReviewSummary(inspected.value.result) : null,
  };
}

/**
 * Read one run directory into the observation the projection folds.
 *
 * Every read is independent and every failure is carried, so a run with a
 * corrupt event log still reports its program, state, and slots — the partial
 * answer is exactly what an operator deciding "recoverable or stale?" needs,
 * and a single throw would have withheld all of it.
 */
async function observeRun(handle: RunDirHandle): Promise<RunInspectionObservation & Readonly<{ reviewSummary: string | null }>> {
  const authority = handle.readAuthority();
  const programRegistration = handle.readProgramRegistration(STANDALONE_LINEAGE_LIMITS.retainedBytes);
  const disposition = programRegistration.ok && typeof programRegistration.value === "object" && programRegistration.value !== null &&
    (programRegistration.value as Record<string, unknown>).kind === "standalone-disposition";
  const requests = handle.readIssuedRequests(disposition ? STANDALONE_LINEAGE_LIMITS.retainedBytes : undefined, disposition ? 128 : undefined);
  let remediationOutcome: ObservedFact<RemediationInspectionLabel | null> = observed(null);
  let checkpoint = await observing(() => handle.readCheckpoint(disposition ? STANDALONE_LINEAGE_LIMITS.retainedBytes : undefined), "checkpoint");
  let reviewSummary: string | null = null;
  let eventPolicy: Parameters<RunDirHandle["readEvents"]>[0] = disposition ? STANDALONE_DISPOSITION_EVENT_RESOURCE_POLICY : undefined;
  if (programRegistration.ok && programRegistration.value !== null) {
    const parsed = parseRegisteredFacadeProgram(programRegistration.value);
    if (parsed.kind === "registered" && parsed.program.kind === "standalone-disposition") {
      const inspected = await inspectStandaloneDispositionFacade(handle, parsed.program);
      checkpoint = inspected.ok ? observed(JSON.stringify(inspected.value)) : unavailable(inspected.message);
    } else if (parsed.kind === "invalid" && typeof programRegistration.value === "object" &&
        programRegistration.value !== null && ["standalone-disposition", "standalone-review"].includes(String((programRegistration.value as Record<string, unknown>).kind))) {
      checkpoint = unavailable(parsed.message);
    } else if (parsed.kind === "registered" && parsed.program.kind === "standalone-review") {
      ({ checkpoint, reviewSummary } = await observeStandaloneReview(handle, parsed.program));
    } else if (parsed.kind === "invalid" &&
        typeof programRegistration.value === "object" && programRegistration.value !== null &&
        (programRegistration.value as Record<string, unknown>)["kind"] === "remediation") {
      remediationOutcome = unavailable(parsed.message);
      eventPolicy = REMEDIATION_EVENT_RESOURCE_POLICY;
    } else if (parsed.kind === "registered" && parsed.program.kind === "remediation") {
      eventPolicy = parsed.program.schemaVersion === 2 ? REMEDIATION_EVENT_RESOURCE_POLICY : undefined;
      const projected = await inspectRemediationFacade(handle, parsed.program);
      remediationOutcome = projected.ok ? observed(projected.label) : unavailable(projected.message);
    }
  }
  const markerRejections = observeCaptureRejections(handle, requests);

  return Object.freeze({
    runId: handle.runId,
    runsRoot: handle.identity.runsRoot,
    runDirectory: handle.runDirectory,
    // The authority's CONTENT is the identity already carried above; only its
    // readability is news, so the fact's payload is deliberately empty.
    authority: authority.ok ? observed<null>(null) : unavailable<null>(authority.error.message),
    programRegistration: factOf(programRegistration),
    checkpoint,
    reviewSummary,
    remediationOutcome,
    requests: factOf(requests),
    capturedAttempts: factOf(handle.readCapturedAttempts()),
    markerRejections,
    events: await observing<readonly InspectedEvent[]>(() => handle.readEvents(eventPolicy), "event log"),
    abandonment: factOf(handle.readAbandonment()),
    backends: observeBackends(handle, requests),
  });
}

async function inspectLineageOperation(args: readonly string[]): Promise<HookResult> {
  const root = argumentValue(args, "--runs-root");
  const run = argumentValue(args, "--run");
  if (root === null || run === null) return { kind: "error", message: "source inspection requires --runs-root and --run" };
  const locator = argumentValue(args, "--disposition");
  const runId = argumentValue(args, "--disposition-run");
  const dispositionDigest = argumentValue(args, "--disposition-digest");
  const selected = locator === null && runId === null && dispositionDigest === null ? null
    : standalonePublicationReferenceSchema.safeParse({ locator, runId, resultDigest: dispositionDigest });
  if (selected !== null && !selected.success) return { kind: "error", message: "policy inspection requires exact --disposition, --disposition-run and --disposition-digest" };
  const source = await readAuthenticatedStandaloneLineageSource(root, run);
  if (!source.ok) return { kind: "error", message: source.message };
  let selection: StandaloneDispositionSelection = { kind: "historical-decision-unavailable" };
  if (selected !== null && selected.success) {
    const publication = readSelectedStandaloneDisposition(source.value, { locator: selected.data.locator,
      runId: selected.data.runId, dispositionDigest: selected.data.resultDigest });
    if (!publication.ok) return { kind: "error", message: publication.message };
    selection = { kind: "selected-record", disposition: publication.value };
  }
  const projection = projectStandaloneLineageSource(source.value, selection);
  if (!projection.ok) return { kind: "error", message: projection.error.message };
  process.stdout.write(`${JSON.stringify(projection.value, null, 2)}\n`);
  return { kind: "allow" };
}

/**
 * The repository a branch's Fix Rounds are read, blamed and recorded in (ADR-0161):
 * `--repo`, resolved against the working directory, or the working directory
 * itself, where the operator runs `/review-and-fix`.
 */
function fixRoundRepository(args: readonly string[]): Readonly<{ ok: true; root: string }> | Readonly<{ ok: false; result: HookResult }> {
  if (!hasFlag(args, "--repo")) return { ok: true, root: process.cwd() };
  const repository = argumentValue(args, "--repo");
  if (repository === null) return { ok: false, result: { kind: "error", message: "--repo requires the repository the Fix Rounds reviewed" } };
  return { ok: true, root: resolve(repository) };
}

/**
 * A branch's Fix Rounds (loom#412): each `--round` names one completed
 * standalone review under `--runs-root`, oldest first. Git runs in the
 * repository `fixRoundRepository` names.
 */
async function inspectConvergenceOperation(args: readonly string[]): Promise<HookResult> {
  const root = argumentValue(args, "--runs-root");
  const rounds = argumentValues(args, "--round");
  if (root === null || rounds === null || !isNonEmpty(rounds)) {
    return { kind: "error", message: "convergence inspection requires --runs-root and at least one --round, oldest first" };
  }
  if (["--run", "--lineage", "--replay", "--json"].some(flag => hasFlag(args, flag))) {
    return { kind: "error", message: "convergence inspection takes --round, not --run, and combines with no other inspection" };
  }
  const repository = fixRoundRepository(args);
  if (!repository.ok) return repository.result;
  const report = await readFixRoundConvergence(root, rounds, { git: spawnGit, root: repository.root });
  if (!report.ok) return { kind: "error", message: report.message };
  process.stdout.write(`${JSON.stringify(report.value, null, 2)}\n`);
  return { kind: "allow" };
}

async function inspectOperation(args: readonly string[]): Promise<HookResult> {
  if (hasFlag(args, "--convergence")) return inspectConvergenceOperation(args);
  if (hasFlag(args, "--replay")) {
    const bound = bindRun(args, openRegisteredRunDirectory);
    if (!isBound(bound)) return bound;
    const stored = bound.value.handle.readProgramRegistration(STANDALONE_LINEAGE_LIMITS.retainedBytes);
    if (!stored.ok) return { kind: "error", message: stored.error.message };
    const registration = parseRegisteredFacadeProgram(stored.value);
    if (registration.kind !== "registered" || registration.program.kind !== "standalone-review") return { kind: "error", message: "evidence replay requires registered standalone authority" };
    const replay = await replayStandaloneCapturedEvidence(bound.value.handle, registration.program);
    if (!replay.ok) return { kind: "error", message: replay.message };
    process.stdout.write(`${JSON.stringify({ kind: "standalone-evidence-replay", digest: replay.digest, json: replay.json })}\n`);
    return { kind: "allow" };
  }
  if (hasFlag(args, "--lineage")) return inspectLineageOperation(args);
  if (["--disposition", "--disposition-run", "--disposition-digest"].some(flag => argumentValue(args, flag) !== null)) {
    return { kind: "error", message: "disposition selection requires --lineage inspection" };
  }
  const bound = bindRun(args);
  if (!isBound(bound)) return bound;
  const observation = await observeRun(bound.value.handle);
  const inspection = deriveRunInspection(observation);
  const asJson = hasFlag(args, "--json");
  const rendered = asJson
    ? renderRunInspectionJson(inspection)
    : renderRunInspectionHuman(inspection);
  // Presentation is derived only after published-result replay, never from raw
  // checkpoint partitions or model-authored counts. No summary artifact exists.
  process.stdout.write(`${rendered}${!asJson && observation.reviewSummary !== null
    ? `\n\n${summaryWithUnanswered(bound.value.handle, observation.reviewSummary)}` : ""}\n`);
  return { kind: "allow" };
}

/**
 * Tombstone the Wave Gate registration that names this run, if the protected
 * graph carries one.
 *
 * The run-directory marker alone never lifted the state's active authority, so
 * an abandoned Wave Gate run kept owning its Wave forever: `start` refused any
 * successor with "already owns wave" and the only sanctioned escape was the
 * exceptional spec-trace retirement. Stamping the SAME terminal decision — the
 * marker's own runId/reason/supersededBy, re-proven by the state parser — into
 * the registration under the TaskGraph lock closes that loop while keeping
 * history: the tombstone stays in place until a successor start supersedes it
 * or explicit spec-trace retirement clears it; the retirement path can still
 * prove the abandoned run before clearing that active scope.
 *
 * The receipt is emitted before this runs — the marker is already immutable on
 * disk — so a stamp failure cannot unreport the abandonment; the returned
 * error tells the operator to repeat the identical command, which replays the
 * marker idempotently and retries the stamp.
 */
export type WaveGateAbandonmentStampOutcome =
  | Readonly<{ kind: "no-graph" }>
  | ActiveWaveGateAbandonmentResult
  | Readonly<{ kind: "stamp-failed"; message: string }>;

async function stampAbandonedWaveGateRegistration(
  runsRoot: string,
  marker: RunAbandonment,
): Promise<WaveGateAbandonmentStampOutcome> {
  const manager = StateManager.fromPath(TASK_GRAPH_PATH);
  if (manager === null) return Object.freeze({ kind: "no-graph" });
  const abandonment = parseWaveGateAbandonment({
    runsRoot,
    runId: marker.runId,
    reason: marker.reason,
    supersededBy: marker.supersededBy,
  });
  if (!abandonment.ok) {
    return Object.freeze({
      kind: "stamp-failed",
      message: `run abandonment was recorded in the Run Directory, but its marker cannot tombstone the protected Wave Gate registration: ${abandonment.error}`,
    });
  }
  try {
    return await manager.updateAndReturn((state) => abandonWaveGateRegistration(state, abandonment.value));
  } catch (error) {
    return Object.freeze({
      kind: "stamp-failed",
      message: "run abandonment was recorded in the Run Directory, but the protected Wave Gate registration could not be tombstoned: " +
        `${error instanceof Error ? error.message : String(error)} — repeat the identical abandon command to retry the state stamp`,
    });
  }
}

/**
 * Record that an operator is finished with a run, and by what it was replaced.
 *
 * The replacement is proven to exist as a real direct child of the SAME
 * runs-root before the marker is written. The marker is immutable once placed,
 * so a typo'd or cross-root pointer would be frozen into the run forever —
 * worse than no pointer, because it reads as authoritative.
 */
async function abandonOperation(args: readonly string[]): Promise<HookResult> {
  const bound = bindRun(args);
  if (!isBound(bound)) return bound;
  const reason = argumentValue(args, "--reason");
  if (reason === null) return { kind: "error", message: "abandon requires --reason <text>" };
  const runsRoot = argumentValue(args, "--runs-root");
  const requested = argumentValue(args, "--superseded-by");
  let supersededBy: string | null = null;
  if (requested !== null) {
    if (runsRoot === null) return { kind: "error", message: "both --runs-root and --run are required" };
    const inspected = inspectRunDirectoryEntry(runsRoot, requested);
    if (!inspected.ok) return { kind: "error", message: `superseding run: ${inspected.error.message}` };
    if (inspected.value.kind !== "directory") {
      return {
        kind: "error",
        message: `superseding run ${requested} is not an existing run directory under ${runsRoot}`,
      };
    }
    supersededBy = inspected.value.reference.runId;
  }
  return asTheRunsOneCall(bound.value, "abandon", (run) => abandonBoundRun(run, { supersededBy, reason }));
}

async function abandonBoundRun({ handle }: Claimed<RunBinding>, input: Parameters<RunDirHandle["abandonRun"]>[0]): Promise<HookResult> {
  const abandoned = await handle.abandonRun(input);
  if (!abandoned.ok) return { kind: "error", message: abandoned.error.message };
  process.stdout.write(`${JSON.stringify(abandoned.value, null, 2)}\n`);
  const stamp = await stampAbandonedWaveGateRegistration(handle.identity.runsRoot, abandoned.value);
  if (stamp.kind === "not-targeted") {
    process.stderr.write(
      `orchestration abandon: run ${abandoned.value.runId} was marked abandoned, but no protected Wave Gate registration was tombstoned (${stamp.reason})\n`,
    );
  }
  return stamp.kind === "stamp-failed"
    ? { kind: "error", message: stamp.message }
    : { kind: "allow" };
}

/**
 * Publish a spawn batch's SESSION RUN BINDING into the announced parent's
 * session (`AnnouncedParent`, resolved once at the composition root), or say
 * why it cannot be. Each harness's subagent hooks learn which run a spawned
 * agent belongs to from this durable binding, never from the environment of
 * the agent itself; Claude Code's hooks receive the session id
 * `CLAUDE_CODE_SESSION_ID` names as the payload `session_id`.
 *
 * The binding is built from the batch's one parse (`batch`), so it records
 * only authority the stored-request parser admits for this run, never the
 * in-memory value; a batch that was not admitted is refused with the parse's
 * own message.
 */
async function publishSpawnBinding(
  bindingDir: string,
  session: AnnouncedParent,
  handle: RunDirHandle,
  batch: ParsedSpawnBatch,
): Promise<string | null> {
  const { sessionId } = session;
  const label = HARNESS_LABEL[session.harness];
  if (sessionId === null) return `${label} orchestration spawn publication requires ${SESSION_VARIABLE[session.harness]}`;
  if (!batch.ok) return batch.message;
  if (batch.requests.length === 0) return `${label} orchestration spawn action has no request authority`;
  const registered = await registerSessionRunBinding(bindingDir, sessionId, Object.freeze({
    runId: handle.runId,
    runsRoot: dirname(handle.runDirectory),
    runDirectory: handle.runDirectory,
    requestIds: Object.freeze(batch.requests.map(({ requestId }) => requestId)),
    resultDigest: null,
  }), session.harness);
  return registered.ok ? null : `cannot publish ${label} orchestration capture authority: ${registered.message}`;
}

/** Complete the announced parent's session run binding with a done action's published result, or say why it cannot be. */
async function publishCompletionBinding(
  bindingDir: string,
  session: AnnouncedParent,
  handle: RunDirHandle,
  action: Extract<FacadeAction, Readonly<{ kind: "done" }>>,
): Promise<string | null> {
  const { sessionId } = session;
  const label = HARNESS_LABEL[session.harness];
  // Only a done action whose outcome is the run's published `result.json`
  // artifact completes a session binding; every other outcome binds nothing.
  const outcome = action.outcome;
  if (typeof outcome !== "object" || !("slot" in outcome) || outcome.slot.kind !== "fixed-artifact-slot" ||
      outcome.slot.path !== "result.json" || !/^[0-9a-f]{64}$/.test(outcome.digest)) return null;
  const resultDigest = outcome.digest;
  if (sessionId === null) return `${label} orchestration completion publication requires ${SESSION_VARIABLE[session.harness]}`;
  const bindings = readSessionRunBindings(bindingDir, sessionId, session.harness);
  if (!bindings.ok) return `cannot read ${label} orchestration completion authority: ${bindings.message}`;
  const binding = bindings.value.find(({ runId, runDirectory }) =>
    runId === handle.runId && runDirectory === handle.runDirectory);
  if (binding === undefined) return `cannot bind completed result for unregistered ${label} run ${handle.runId}`;
  const registered = await registerSessionRunBinding(
    bindingDir, sessionId, Object.freeze({ ...binding, resultDigest }), session.harness);
  return registered.ok ? null : `cannot publish ${label} orchestration completion authority: ${registered.message}`;
}

/**
 * Where a run-advancing operation prints what it emits (`stdout`) — an
 * action, or the receipt of an operation that advanced no program — and
 * reports an emitted action's route events (`stderr`).
 */
export type EmissionOutput = Readonly<{ stdout: (text: string) => void; stderr: (text: string) => void }>;

/**
 * What one façade invocation emits with: the environment resolved at the
 * composition root (`processEmission`), the reader of a Pi parent's
 * route-gate facts — called only when the gate asks for them, i.e. for a Pi
 * spawn batch whose requests were admitted — the route probe port and the output
 * channel every run-advancing operation prints through, and the parent
 * harnesses whose spawn boundary expands a `LOOM_REVIEW_REQUEST` marker
 * (loom#258; production: `REVIEW_REQUEST_EXPANDING_HARNESSES`), and the
 * observer of the repository's files a batch is compared by (ADR-0181). Tests
 * construct each — a resolved environment, a fact reader, a fake probe, a
 * recording output, the expanders and the tree under test — instead of
 * mutating the process environment or its streams.
 */
export type Emission = Readonly<{
  environment: EmissionEnvironment;
  routeGateFacts: () => PiRouteGateFacts;
  probe: RouteProbePort;
  output: EmissionOutput;
  reviewRequestExpanders: ReadonlySet<Harness>;
  observeTree: ObserveTree;
}>;

/** The production emission: this process's environment and streams, its Pi route-gate facts read on demand, and the HTTP route probe. */
function processEmission(): Emission {
  return Object.freeze({
    environment: resolveEmissionEnvironment({ env: process.env, bindingDir: SUBAGENT_DIR }),
    routeGateFacts: () => readPiRouteGateFacts({ env: process.env, home: homedir() }),
    probe: httpRouteProbe(),
    output: Object.freeze({
      stdout: (text: string) => { process.stdout.write(text); },
      stderr: (text: string) => { process.stderr.write(text); },
    }),
    reviewRequestExpanders: REVIEW_REQUEST_EXPANDING_HARNESSES,
    observeTree: observeRepositoryTree,
  });
}

/**
 * Gate a Pi parent's spawn batch through the pure emission gate
 * (`gateEmission`), reading the route-gate facts and observing the launch
 * routes only when it asks to: the only I/O here is the `model-routing.json`
 * and `models.json` reads and the probe.
 */
async function gateSpawnBatch(spawn: PiSpawnBatch, emission: Emission): Promise<EmissionVerdict> {
  const step = gateEmission(spawn);
  if (step.kind === "decided") return step.verdict;
  const routed = step.gate(emission.routeGateFacts());
  return routed.kind === "decided"
    ? routed.verdict
    : routed.decide(await observeRouteReachability(routed.launch, routed.agentDir, emission.probe));
}

/** The gate an announced parent's spawn batch passes before its session
 *  binding is published: a Pi parent's batch is gated on its routes
 *  (ADR-0023); a Claude Code parent's is ungated. */
const spawnGate = (announced: AnnouncedParent, batch: ParsedSpawnBatch, emission: Emission): Promise<EmissionVerdict> =>
  announced.harness === "pi" ? gateSpawnBatch(Object.freeze({ parent: announced, batch }), emission) : Promise.resolve(UNGATED);

/** Print one emitted value as the façade's JSON output. */
function printed(output: EmissionOutput, value: unknown): HookResult {
  output.stdout(`${JSON.stringify(value, null, 2)}\n`);
  return { kind: "allow" };
}

/** `verdict`, unless publication refused with `failure`. */
const publishedUnder = (verdict: EmissionVerdict, failure: string | null): EmissionVerdict =>
  failure === null ? verdict : refusal(failure);

/**
 * Emit one façade action, decided by one match on the parent and the action.
 * A process that announces no parent harness emits it as is: nothing gates it
 * and it has no session to publish into. Under an announced parent a spawn
 * batch's request authorities are parsed once for this run
 * (`parseSpawnBatch`), for both the gate and the session binding, and the
 * batch passes its parent's gate (`spawnGate`: only a Pi parent's batch is
 * gated on its routes, ADR-0023) before its session binding is published —
 * the gate is the only difference between the parents; a done action
 * completes the session binding. Only then is the action printed, annotated
 * with the routes the gate admitted unverified, which are also reported on
 * stderr as `loom-route-unverified` events. A gate refusal or a publication
 * failure prints and reports nothing, so a later `resume` re-emits the same
 * batch. Under a parent whose spawn boundary expands it, each licensed
 * request's task is printed as its `LOOM_REVIEW_REQUEST` marker
 * (`projectReviewRequestMarkers`, loom#258), so the issued text never passes
 * through the orchestrator; the gate and the binding judged the authorities,
 * which the marker does not change. Every printed spawn batch carries its
 * parent's Spawn Width and its ordered Spawn Chunks (`sizedSpawnBatch`,
 * ADR-0156), so the parent sends one chunk at a time and never more
 * subagents than its harness takes.
 *
 * Every program's `done` passes here, so this is also where a completed review
 * or disposition leaves its record, in the ledger of `repository` (loom#425).
 * One that could not be kept is said on stderr; the action stands.
 *
 * It is also where a batch leaves and comes back, for every program and every
 * harness, so here the repository's files are kept as a batch goes out and
 * compared with them on the run's next action (`withTreeChanges`, ADR-0181).
 */
/** Attach non-persisted `agy` spawn hints (`TypeName`, `Model`) to emitted `spawn-batch` requests under an `agy` parent. */
function withAgySpawnHints(action: FacadeAction, parent: EmissionParent): DomainResult<FacadeAction, string> {
  if (parent.harness !== "agy" || action.kind !== "spawn-batch") return { ok: true, value: action };
  const routing = loadAgyModelRouting();
  if (!routing.ok) return { ok: false, error: `cannot load agy model routing config: ${routing.error}` };
  const requests = [];
  for (const request of action.requests) {
    const binding = resolveEffectiveAgyBinding(request.authority.role, routing.value);
    if (!binding.ok) return { ok: false, error: binding.error };
    requests.push(Object.freeze({ ...request, agy: Object.freeze({ TypeName: request.authority.role, Model: binding.value.model }) }));
  }
  return { ok: true, value: Object.freeze({ ...action, requests: Object.freeze(requests) }) as FacadeAction };
}

export async function emitRunAction(handle: RunDirHandle, action: FacadeAction, emission: Emission, repository: string = process.cwd()): Promise<HookResult> {
  const { bindingDir, parent } = emission.environment;
  const verdict = await match({ parent, action })
    .returnType<Promise<EmissionVerdict>>()
    .with({ parent: { harness: P.union("pi", "claude-code", "agy") }, action: { kind: "spawn-batch" } }, async ({ parent: announced, action: spawn }) => {
      const batch = parseSpawnBatch(HARNESS_LABEL[announced.harness], handle.runId, spawn.requests.map(({ authority }) => authority));
      const gated = await spawnGate(announced, batch, emission);
      return gated.kind === "refuse" ? gated : publishedUnder(gated, await publishSpawnBinding(bindingDir, announced, handle, batch));
    })
    .with({ parent: { harness: P.union("pi", "claude-code", "agy") }, action: { kind: "done" } }, async ({ parent: announced, action: done }) =>
      publishedUnder(UNGATED, await publishCompletionBinding(bindingDir, announced, handle, done)))
    .otherwise(async () => UNGATED);
  if (verdict.kind === "refuse") return { kind: "error", message: verdict.message };
  const hinted = withAgySpawnHints(action, parent);
  if (!hinted.ok) return { kind: "error", message: hinted.error };
  for (const event of verdict.events) emission.output.stderr(`${JSON.stringify(event)}\n`);
  const notKept = await keepCompletion(handle, hinted.value, repository);
  if (notKept !== null) {
    const retry = "resume this Run with --repo <the repository it reviewed>";
    emission.output.stderr(`${JSON.stringify({ kind: "branch-review-not-recorded", runId: handle.runId, reason: notKept, retry })}\n`);
  }
  const reported = await withTreeChanges(handle, hinted.value, emission, repository);
  return printed(
    emission.output,
    reportUnverifiedRoutes(withSpawnChunks(withReviewRequestMarkers(withUnansweredFindings(handle, reported), parent, emission), parent), verdict.unverified),
  );
}

/** A path in the repository a run's agents read: a Wave Gate's own, wherever it is resumed from, and for any other program `repository`. */
function batchRepository(handle: RunDirHandle, repository: string): DomainResult<string, string> {
  const stored = handle.readProgramRegistration(STANDALONE_LINEAGE_LIMITS.retainedBytes);
  if (!stored.ok) return { ok: false, error: stored.error.message };
  return match(parseRegisteredFacadeProgram(stored.value))
    .returnType<DomainResult<string, string>>()
    .with({ kind: "invalid" }, ({ message }) => ({ ok: false, error: message }))
    .with({ kind: "registered", program: { kind: "wave-gate" } }, () => ({ ok: true, value: handle.runDirectory }))
    .with({ kind: P.union("registered", "unclaimed") }, () => ({ ok: true, value: repository }))
    .exhaustive();
}

const printedStep = (action: FacadeAction): PrintedStep =>
  match(action)
    .returnType<PrintedStep>()
    .with({ kind: "spawn-batch" }, ({ requests }) => {
      const sent = nonEmpty(requests.map(({ authority: { requestId, role } }) => ({ requestId, role })));
      return sent === null ? { kind: "waits" } : { kind: "sends", requests: sent };
    })
    .with({ kind: "done" }, () => ({ kind: "finishes" }))
    .with({ kind: P.union("await-user", "blocked") }, () => ({ kind: "waits" }))
    .exhaustive();

/**
 * `action` as printed, with what changed in the repository since the run's last
 * batch went out, when anything did (ADR-0181). An entry that could not be kept
 * is said on stderr too; the action stands.
 */
async function withTreeChanges(
  handle: RunDirHandle,
  action: FacadeAction,
  emission: Emission,
  repository: string,
): Promise<FacadeAction & Readonly<{ treeChanges?: TreeChangeReport }>> {
  const { report, notKept } = await settleBatchTree(handle, printedStep(action), () => batchRepository(handle, repository), emission.observeTree);
  if (notKept !== null) emission.output.stderr(`${JSON.stringify({ kind: "batch-tree-not-recorded", runId: handle.runId, reason: notKept })}\n`);
  return report === null ? action : { ...action, treeChanges: report };
}

/** `action` as printed to `parent`: a spawn batch also carries `parent`'s
 *  Spawn Width and its requests' ids cut into ordered Spawn Chunks of at most
 *  that width (ADR-0156). */
function withSpawnChunks(action: FacadeAction, parent: EmissionParent): FacadeAction {
  return action.kind === "spawn-batch"
    ? sizedSpawnBatch(action, ({ authority }) => authority.requestId, parent)
    : action;
}

/** `action` as printed to `parent`: a spawn batch's licensed requests carry
 *  their marker instead of their text when the parent expands it. */
function withReviewRequestMarkers(action: FacadeAction, parent: EmissionParent, emission: Emission): FacadeAction {
  if (action.kind !== "spawn-batch") return action;
  const harness = parent.harness === "unannounced" ? null : parent.harness;
  return Object.freeze({ ...action, requests: projectReviewRequestMarkers(action.requests, harness, emission.reviewRequestExpanders) });
}

/** The Run Directory a start names: both `--runs-root` and `--run`, or the
 *  program's exact usage refusal. */
function startRunLocation(
  args: readonly string[],
  usage: string,
): Readonly<{ ok: true; runsRoot: string; run: string }> | Readonly<{ ok: false; result: HookResult }> {
  const runsRoot = argumentValue(args, "--runs-root");
  const run = argumentValue(args, "--run");
  return runsRoot === null || run === null
    ? { ok: false, result: { kind: "error", message: usage } }
    : { ok: true, runsRoot, run };
}

/** The one start tail: create and bind the live Run Directory, drive the
 *  program the start prepared, and emit its action. Each start arm differs only
 *  in its usage and prepare step and hands its driver here. */
async function driveCreatedRun(
  args: readonly string[],
  emission: Emission,
  drive: (handle: RunDirHandle) => Promise<FacadeDriveResult>,
  repository: string = process.cwd(),
): Promise<HookResult> {
  const bound = bindLiveRun(args, createRunDirectory);
  if (!isBound(bound)) return bound;
  return asTheRunsOneCall(bound.value, "start", async ({ handle }) => emitDriven(handle, await drive(handle), emission, repository));
}

/** Emit the action a driven run stopped at, or say why it could not be driven. */
const emitDriven = async (handle: RunDirHandle, driven: FacadeDriveResult, emission: Emission, repository?: string): Promise<HookResult> =>
  driven.ok ? emitRunAction(handle, driven.action, emission, repository) : { kind: "error", message: driven.message };

/** The one parse boundary for a start's program input: a decoder that throws
 *  is reported as invalid JSON, in one wording for every program. */
function decodeProgramInput(decode: () => ProgramParse<unknown>): ProgramParse<unknown> {
  try {
    return decode();
  } catch (error) {
    return { ok: false, message: `program input is invalid JSON: ${describeCause(error)}` };
  }
}

const parseProgramJson = (stdin: string): ProgramParse<unknown> =>
  decodeProgramInput(() => ({ ok: true, value: JSON.parse(stdin) as unknown }));

/**
 * How one program starts: parse its input from stdin, prepare it, and only
 * then claim the Run Directory (`driveCreatedRun`).
 *
 * Parsing and preparing BEFORE the run is bound is what keeps `start` from
 * claiming a Run Directory it then refuses to use. Binding writes the fixed
 * layout and an exclusive `authority.json`, so a payload rejected after that
 * point left a claimed directory behind with no façade action to release it —
 * and, because `registerProgram` admits only a byte-identical re-registration,
 * the operator could not simply correct the payload and retry the same name.
 * Every start below reaches `driveCreatedRun` only with a parsed, prepared
 * program.
 */
type ProgramStart = (stdin: string, args: readonly string[], emission: Emission) => Promise<HookResult>;

async function startStandaloneReview(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const raw = decodeProgramInput(() => {
    const decoded = parseBoundedReviewerJson(Buffer.from(stdin), STANDALONE_LINEAGE_LIMITS.retainedBytes);
    return decoded.ok ? { ok: true, value: decoded.value } : { ok: false, message: decoded.error.message };
  });
  if (!raw.ok) return { kind: "error", message: raw.message };
  const input = parseStandaloneStartInput(raw.value);
  if (!input.ok) return { kind: "error", message: input.message };
  const startInput = input.value;
  if ("since" in startInput) {
    const ledger = repositoryLedger(process.cwd());
    if (!ledger.ok) return { kind: "error", message: ledger.error };
    const prepared = await prepareFixReviewStart(startInput, ledger.value, process.cwd());
    if (!prepared.ok) return { kind: "error", message: prepared.message };
    return driveCreatedRun(args, emission, (handle) => startPreparedFixReview(handle, prepared.value));
  }
  if (!("schemaVersion" in startInput)) {
    if (startInput.kind !== CONTRACT_REVIEW_KIND) return driveCreatedRun(args, emission, (handle) => startStandaloneFacade(handle, startInput));
    const prepared = prepareContractReviewStart(startInput);
    if (!prepared.ok) return { kind: "error", message: prepared.message };
    return driveCreatedRun(args, emission, (handle) => startPreparedContractReview(handle, prepared.value));
  }
  const location = startRunLocation(args, "successor start requires --runs-root and --run");
  if (!location.ok) return location.result;
  const prepared = await prepareStandaloneSuccessorFacadeStart(location.runsRoot, location.run, startInput);
  if (!prepared.ok) return { kind: "error", message: prepared.message };
  return driveCreatedRun(args, emission, (handle) => startPreparedStandaloneSuccessor(handle, prepared.value));
}

async function startRemediation(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const raw = parseProgramJson(stdin);
  if (!raw.ok) return { kind: "error", message: raw.message };
  const input = parseRemediationStartInput(raw.value);
  if (!input.ok) return { kind: "error", message: input.message };
  const location = startRunLocation(args, "remediation start requires --runs-root and --run");
  if (!location.ok) return location.result;
  const prepared = await prepareRemediationFacadeStart({
    ...input.value,
    observeGate: remediationGateOver(changeGateReceiptDir()),
    repositoryStartPath: process.cwd(),
    remediationRunsRoot: location.runsRoot,
    remediationRun: location.run,
  });
  if (!prepared.ok) return { kind: "error", message: prepared.message };
  return driveCreatedRun(args, emission, (handle) => startRemediationFacade(handle, prepared.value.registration));
}

async function startWaveGate(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const raw = parseProgramJson(stdin);
  if (!raw.ok) return { kind: "error", message: raw.message };
  const input = parseWaveGateStartInput(raw.value);
  if (!input.ok) return { kind: "error", message: input.message };
  const location = startRunLocation(args, "wave-gate start requires --runs-root and --run");
  if (!location.ok) return location.result;
  // `--fresh-review` carries nothing from the run this start succeeds (ADR-0091).
  const prepared = prepareWaveGateFacadeStart(input.value, location.runsRoot, location.run,
    { freshReview: hasFlag(args, "--fresh-review") });
  if (!prepared.ok) return { kind: "error", message: prepared.message };
  return driveCreatedRun(args, emission, (handle) => startWaveGateFacade(handle, prepared.value));
}

async function startStandaloneDisposition(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  if (Buffer.byteLength(stdin) > STANDALONE_LINEAGE_LIMITS.retainedBytes) return { kind: "error", message: "disposition input exceeds byte budget" };
  const input = parseStandaloneDispositionStartBytes(Buffer.from(stdin));
  if (!input.ok) return { kind: "error", message: input.error.message };
  const location = startRunLocation(args, "disposition start requires --runs-root and --run");
  if (!location.ok) return location.result;
  // The rounds are read, blamed and recorded in the repository `inspect --convergence` reads them in.
  const repository = fixRoundRepository(args);
  if (!repository.ok) return repository.result;
  const earlier = await earlierRoundRefusal(input.value, repository.root);
  if (earlier !== null) return { kind: "error", message: earlier };
  const prepared = await prepareStandaloneDispositionFacadeStart(input.value, location.runsRoot, location.run, { git: spawnGit, root: repository.root });
  if (!prepared.ok) return { kind: "error", message: prepared.message };
  return driveCreatedRun(args, emission, (handle) => startStandaloneDispositionFacade(handle, prepared.value), repository.root);
}

/** `start security-verification` (ADR-0067): the audit is authenticated and
 *  the briefs derived BEFORE the run directory is claimed. */
async function startSecurityVerification(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const raw = parseProgramJson(stdin);
  if (!raw.ok) return { kind: "error", message: raw.message };
  const input = parseSecurityVerificationStart(raw.value);
  if (!input.ok) return { kind: "error", message: input.error };
  const location = startRunLocation(args, "security-verification start requires --runs-root and --run");
  if (!location.ok) return location.result;
  const prepared = prepareSecurityVerificationFacadeStart(input.value, location.runsRoot, location.run);
  if (!prepared.ok) return { kind: "error", message: prepared.message };
  return driveCreatedRun(args, emission, (handle) => startSecurityVerificationFacade(handle, prepared.value));
}

/** `start architecture-panel` (ADR-0213): the panel run is read whole BEFORE the
 *  judging run is claimed inside it. */
async function startPanelJudging(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const raw = parseProgramJson(stdin);
  if (!raw.ok) return { kind: "error", message: raw.message };
  const input = parsePanelJudgingStart(raw.value);
  if (!input.ok) return { kind: "error", message: input.error };
  const location = startRunLocation(args, "architecture-panel start requires --runs-root and --run");
  if (!location.ok) return location.result;
  const prepared = preparePanelJudgingFacadeStart(input.value, location.runsRoot, location.run);
  if (!prepared.ok) return { kind: "error", message: prepared.message };
  return driveCreatedRun(args, emission, (handle) => startPanelJudgingFacade(handle, prepared.value));
}

/** Every program `start` accepts, one row each, type-checked exhaustively
 *  against `OrchestrationStartProgram` so a new name in
 *  `ORCHESTRATION_START_PROGRAMS` must be added here too. The runtime usage
 *  line and the refusal interpolate `ORCHESTRATION_START_PROGRAMS`. */
const START_PROGRAMS = Object.freeze({
  "standalone-review": startStandaloneReview,
  "wave-gate": startWaveGate,
  "remediation": startRemediation,
  "standalone-disposition": startStandaloneDisposition,
  "security-verification": startSecurityVerification,
  "architecture-panel": startPanelJudging,
} satisfies Record<OrchestrationStartProgram, ProgramStart>);

async function startOperation(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const program = parseOrchestrationStartProgram(args[0]);
  if (program === null) {
    return { kind: "error", message: `start requires ${ORCHESTRATION_START_PROGRAMS.join(", ")}` };
  }
  return START_PROGRAMS[program](stdin, args.slice(1), emission);
}

async function recoverOrphanOperation(args: readonly string[], emission: Emission): Promise<HookResult> {
  const runsRoot = argumentValue(args, "--runs-root");
  const runId = argumentValue(args, "--run-id");
  const waveRaw = argumentValue(args, "--wave");
  const authorityDigest = argumentValue(args, "--digest");
  const nextRunDirectory = argumentValue(args, "--new-run");
  if (runsRoot === null || runId === null || waveRaw === null || authorityDigest === null || nextRunDirectory === null) {
    return {
      kind: "error",
      message: "recover-orphan requires --runs-root, --run-id, --wave, --digest, and --new-run",
    };
  }
  if (!/^\d+$/.test(waveRaw) || !Number.isSafeInteger(Number(waveRaw)) || Number(waveRaw) < 1) {
    return { kind: "error", message: "recover-orphan --wave must be a positive safe integer" };
  }
  const next = createRunDirectory(runsRoot, nextRunDirectory);
  if (!next.ok) return { kind: "error", message: `cannot bind replacement run directory: ${next.error.message}` };
  const expected = { runId, wave: Number(waveRaw), authorityDigest };
  return asTheRunsOneCall({ handle: next.value }, "recover-orphan", async ({ handle }) =>
    emitDriven(handle, await recoverOrphanedWaveGateFacade(runsRoot, expected, handle), emission));
}

/** The two programs with a restart: a Wave Gate goes on in a new run (ADR-0089), a standalone review in its own (ADR-0204). */
type RestartableProgram = Extract<FacadeRegistration, { kind: "wave-gate" | "standalone-review" }>;

function restartableProgram(handle: RunDirHandle): ProgramParse<RestartableProgram> {
  const stored = handle.readProgramRegistration(STANDALONE_LINEAGE_LIMITS.retainedBytes);
  if (!stored.ok) return { ok: false, message: stored.error.message };
  const parsed = parseRegisteredFacadeProgram(stored.value);
  if (parsed.kind === "invalid") return { ok: false, message: `registered orchestration program is invalid: ${parsed.message}` };
  return parsed.kind === "registered" && (parsed.program.kind === "wave-gate" || parsed.program.kind === "standalone-review")
    ? { ok: true, value: parsed.program }
    : { ok: false, message: "restart requires a registered Wave Gate run or standalone review" };
}

async function restartOperation(args: readonly string[], emission: Emission): Promise<HookResult> {
  const previous = bindLiveRun(args);
  if (!isBound(previous)) return previous;
  const program = restartableProgram(previous.value.handle);
  if (!program.ok) return { kind: "error", message: program.message };
  return match(program.value)
    .with({ kind: "standalone-review" }, (registration) => restartInItsOwnRun(previous.value, registration, args, emission))
    .with({ kind: "wave-gate" }, (registration) => restartInANewRun(previous.value, registration, args, emission))
    .exhaustive();
}

async function restartInItsOwnRun(
  bound: RunBinding,
  registration: Extract<RestartableProgram, { kind: "standalone-review" }>,
  args: readonly string[],
  emission: Emission,
): Promise<HookResult> {
  if (args.includes("--new-run")) {
    return { kind: "error", message: "a standalone review is restarted in its own run, so restart takes no --new-run for it: its accepted answers are bound to the run they were given in (ADR-0204)" };
  }
  return asTheRunsOneCall(bound, "restart", async ({ handle }) =>
    emitDriven(handle, await restartStandaloneFacade(handle, registration), emission));
}

async function restartInANewRun(
  previous: RunBinding,
  registration: Extract<RestartableProgram, { kind: "wave-gate" }>,
  args: readonly string[],
  emission: Emission,
): Promise<HookResult> {
  const runsRoot = argumentValue(args, "--runs-root");
  const nextRunDirectory = argumentValue(args, "--new-run");
  if (runsRoot === null || nextRunDirectory === null) {
    return { kind: "error", message: "restart requires --runs-root, --run, and --new-run" };
  }
  return asTheRunsOneCall(previous, "restart", (run) => restartInto(run, registration, runsRoot, nextRunDirectory, emission));
}

/** Replace `previous` by the run `nextRunDirectory` names, and drive that one as its one call too. */
async function restartInto(
  { handle: previous }: Claimed<RunBinding>,
  registration: Extract<RestartableProgram, { kind: "wave-gate" }>,
  runsRoot: string,
  nextRunDirectory: string,
  emission: Emission,
): Promise<HookResult> {
  const next = createRunDirectory(runsRoot, nextRunDirectory);
  if (!next.ok) return { kind: "error", message: `cannot bind replacement run directory: ${next.error.message}` };
  const drive = async (): Promise<HookResult> =>
    emitDriven(next.value, await restartWaveGateFacade(previous, next.value, registration), emission);
  // This call already has `previous`, and the driver refuses a restart into the run itself.
  return next.value.runId === previous.runId ? drive() : asTheRunsOneCall({ handle: next.value }, "restart", drive);
}

/**
 * Resume is idempotent and never silently spawns or decides policy: it reports
 * what the run's durable evidence already says. A run whose authority cannot
 * be read is reported as such rather than restarted, because restarting would
 * discard the very evidence that explains the failure.
 */
function unregisteredReviewerProblem(handle: RunDirHandle, requests: readonly AgentRequestAuthority[]): string | null {
  for (const request of requests) {
    if (!isReviewAgent(request.role)) continue;
    const packet = handle.readContext(request.contextDigest);
    if (!packet.ok) return `unregistered reviewer context authority unavailable: ${packet.error.message}`;
    if (packet.value.schemaVersion === 2) {
      return "current reviewer requires registered program authority; historical fallback refused";
    }
  }
  return null;
}

/** The panel programs ADR-0096 retired with their registered driver. */
const RETIRED_PANEL_PROGRAMS: ReadonlySet<string> = new Set(["architecture", "refutation"]);

/**
 * Why a stored registration that no facade program claims cannot be driven.
 * A Run Directory written by the retired registered panel driver still names
 * its program: that run is well-formed but unsupported, so the refusal names
 * the retirement and the way out (`abandon` binds without reading the
 * registration). Any other unclaimed record is malformed.
 */
function unclaimedRegistrationRefusal(raw: unknown): string {
  const kind = typeof raw === "object" && raw !== null && "kind" in raw ? raw.kind : undefined;
  return typeof kind === "string" && RETIRED_PANEL_PROGRAMS.has(kind)
    ? `registered orchestration program "${kind}" is a legacy panel program this engine no longer drives (ADR-0096); ` +
      "abandon the run with `helper orchestration abandon --runs-root <root> --run <run-directory> --reason <text>` " +
      "and start a fresh one"
    : "registered orchestration program is malformed";
}

async function resumeOperation(args: readonly string[], emission: Emission): Promise<HookResult> {
  const repository = fixRoundRepository(args);
  if (!repository.ok) return repository.result;
  const bound = bindLiveRun(args);
  if (!isBound(bound)) return bound;
  return asTheRunsOneCall(bound.value, "resume", (run) => resumeBoundRun(run, emission, repository.root));
}

async function resumeBoundRun({ handle }: Claimed<RunBinding>, emission: Emission, repository: string): Promise<HookResult> {
  const authority = handle.readAuthority();
  if (!authority.ok) return { kind: "error", message: authority.error.message };
  const stored = handle.readProgramRegistration(STANDALONE_LINEAGE_LIMITS.retainedBytes);
  if (!stored.ok) return { kind: "error", message: stored.error.message };
  if (stored.value !== null) {
    const facadeParse = parseRegisteredFacadeProgram(stored.value);
    if (facadeParse.kind === "invalid") {
      return { kind: "error", message: `registered orchestration program is invalid: ${facadeParse.message}` };
    }
    if (facadeParse.kind === "registered") {
      const facadeRegistration = facadeParse.program;
      const driven = await match(facadeRegistration)
        .with({ kind: "standalone-review" }, (registration) =>
          resumeStandaloneFacade(handle, registration))
        .with({ kind: "remediation" }, (registration) =>
          resumeRemediationFacade(handle, registration))
        .with({ kind: "standalone-disposition" }, (registration) =>
          resumeStandaloneDispositionFacade(handle, registration))
        .with({ kind: "wave-gate" }, (registration) =>
          resumeWaveGateFacade(handle, registration))
        .with({ kind: "security-verification" }, (registration) =>
          resumeSecurityVerificationFacade(handle, registration))
        .with({ kind: "architecture-panel" }, (registration) =>
          resumePanelJudgingFacade(handle, registration))
        .exhaustive();
      return emitDriven(handle, driven, emission, repository);
    }
    return { kind: "error", message: unclaimedRegistrationRefusal(stored.value) };
  }

  const issued = handle.readIssuedRequests();
  if (!issued.ok) return { kind: "error", message: issued.error.message };
  const problem = unregisteredReviewerProblem(handle, issued.value);
  if (problem !== null) return { kind: "error", message: problem };

  // Historical run without a program registration: retain the read-only v1
  // compatibility response, but never manufacture lifecycle progress.
  return printed(emission.output, {
    kind: "resumed",
    runId: authority.value.runId,
    runDirectory: authority.value.runDirectory,
  });
}

/**
 * Accept one semantic result's exact bytes into its reserved transcript slot.
 *
 * The bytes arrive on stdin and are written verbatim — never trimmed, joined,
 * or re-encoded — so the stored artifact is byte-identical to what the harness
 * produced. The slot is exclusive, so a duplicate or late submission for an
 * attempt that already landed never overwrites accepted evidence.
 *
 * Submitting an attempt that is ALREADY captured is therefore not an error: it
 * is the expected outcome on a harness that captures transcripts itself, where
 * the parent's follow-up submit confirms what the extension already stored. The
 * stored bytes stay authoritative and the run's current action is emitted, the
 * same as every other submit — so an auto-capturing harness walks the one façade
 * path whose happy-path output used to be a bare sentence on stderr and an
 * exit code indistinguishable from a genuine failure.
 */
type FacadeRegistration = Extract<ReturnType<typeof parseRegisteredFacadeProgram>, { kind: "registered" }>["program"];

/** The parent's CLI paths that write into a reserved request's slot. */
type SlotWriteOperation = "submit" | "correlate";

/**
 * The run's program registration as a CLI slot write sees it: none at all, or
 * the stored record's CLI-bindable facade parse, which can never be a
 * security-verification program. An unclaimed record carries the refusal that
 * names it (`unclaimedRegistrationRefusal`).
 */
type SlotWriteRegistration =
  | Readonly<{ kind: "unregistered" }>
  | Exclude<CliBindableRegistrationParse, Readonly<{ kind: "native-capture-only" | "unclaimed" }>>
  | Readonly<{ kind: "unclaimed"; refusal: string }>;

const UNREGISTERED: SlotWriteRegistration = Object.freeze({ kind: "unregistered" });

/** A reserved request, resolved from its id, with the run's stored program
 *  registration read once beside it. */
type ReservedRequestBinding = Readonly<{
  issued: readonly AgentRequestAuthority[];
  reserved: AgentRequestAuthority;
  registration: SlotWriteRegistration;
}>;

/**
 * A security verifier slot (ADR-0067) is filled ONLY by native capture: the
 * harness process that captures the verifier's transcript also writes the
 * capture attestation `verify --from` requires. `submit` and `correlate` are
 * the parent's paths for harnesses WITHOUT native capture; into a verifier
 * slot they would let any caller of this CLI write bytes or a correlator no
 * harness observed.
 */
const verifierSlotRefusal = (operation: SlotWriteOperation): HookResult => ({
  kind: "error",
  message: `orchestration ${operation} refused: security-verification verifier output is captured natively only ` +
    "(Claude Code SubagentStop, the Pi extension, or Antigravity CLI Child Stop), never written through the CLI (ADR-0067)",
});

/**
 * The ONE request-binding step every CLI slot write shares: resolve a request
 * id to the authority this run reserved for it, and read the run's program
 * registration. It is also the one enforcement point of "a verifier slot is
 * native-capture only" — a request issued by the security-verification
 * program, or any request of a run registered as one
 * (`parseCliBindableFacadeProgram`'s `native-capture-only`), is refused here,
 * so an operation that binds a request inherits the refusal and the bound
 * registration's type cannot be a security-verification run.
 */
function bindReservedRequest(
  handle: RunDirHandle,
  requestId: string,
  operation: SlotWriteOperation,
): Readonly<{ ok: true; value: ReservedRequestBinding }> | Readonly<{ ok: false; result: HookResult }> {
  const issued = handle.readIssuedRequests();
  if (!issued.ok) return { ok: false, result: { kind: "error", message: issued.error.message } };
  const reserved = issued.value.find((request) => request.requestId === requestId);
  if (reserved === undefined) {
    return { ok: false, result: { kind: "error", message: `request ${requestId} was never reserved in this run` } };
  }
  if (reserved.program === "security-verification") return { ok: false, result: verifierSlotRefusal(operation) };
  const stored = handle.readProgramRegistration();
  if (!stored.ok) return { ok: false, result: { kind: "error", message: stored.error.message } };
  const bound = (registration: SlotWriteRegistration) =>
    ({ ok: true as const, value: { issued: issued.value, reserved, registration } });
  if (stored.value === null) return bound(UNREGISTERED);
  const facade = parseCliBindableFacadeProgram(stored.value);
  if (facade.kind === "native-capture-only") return { ok: false, result: verifierSlotRefusal(operation) };
  return bound(facade.kind === "unclaimed"
    ? Object.freeze({ kind: "unclaimed", refusal: unclaimedRegistrationRefusal(stored.value) })
    : facade);
}

/**
 * What an accepted submission drives once its bytes are captured: the run's
 * facade program, or nothing for a run with no registration. A no-agent
 * standalone disposition accepts no submission, so it is not a target.
 */
type SubmissionTarget =
  | Readonly<{ kind: "unregistered" }>
  | Readonly<{
      kind: "registered";
      program: Exclude<CliBindableFacadeProgram, Readonly<{ kind: "standalone-disposition" }>>;
    }>;

const UNREGISTERED_TARGET: SubmissionTarget = Object.freeze({ kind: "unregistered" });

type SubmissionBinding = Readonly<{
  handle: RunDirHandle;
  requestId: string;
  attempt: 1 | 2;
  reserved: AgentRequestAuthority;
  target: SubmissionTarget;
}>;

type SubmissionBindingResult =
  | Readonly<{ ok: true; value: SubmissionBinding }>
  | Readonly<{ ok: false; result: HookResult }>;

function bindSubmission(args: readonly string[]): SubmissionBindingResult {
  const bound = bindLiveRun(args);
  if (!isBound(bound)) return { ok: false, result: bound };
  const requestId = argumentValue(args, "--request");
  const slotId = argumentValue(args, "--slot");
  const attempt = argumentValue(args, "--attempt");
  if (requestId === null || slotId === null || (attempt !== "1" && attempt !== "2")) {
    return { ok: false, result: { kind: "error", message: "--request, --slot, and --attempt (1 or 2) are required" } };
  }
  const authority = bound.value.handle.readAuthority();
  if (!authority.ok) return { ok: false, result: { kind: "error", message: authority.error.message } };
  const request = bindReservedRequest(bound.value.handle, requestId, "submit");
  if (!request.ok) return request;
  const { issued, reserved, registration } = request.value;
  if (reserved.slotId !== slotId || String(reserved.attempt) !== attempt) {
    return { ok: false, result: { kind: "error", message: `request ${requestId} is reserved for slot ${reserved.slotId} attempt ${reserved.attempt}, not ${slotId} attempt ${attempt}` } };
  }
  const bindTo = (target: SubmissionTarget): SubmissionBindingResult =>
    ({ ok: true, value: { handle: bound.value.handle, requestId, attempt: Number(attempt) as 1 | 2, reserved, target } });
  if (registration.kind === "unregistered") {
    const problem = unregisteredReviewerProblem(bound.value.handle, issued);
    return problem === null ? bindTo(UNREGISTERED_TARGET) : { ok: false, result: { kind: "error", message: problem } };
  }
  if (registration.kind === "invalid") {
    return { ok: false, result: { kind: "error", message: `registered orchestration program is invalid: ${registration.message}` } };
  }
  if (registration.kind === "unclaimed") {
    return { ok: false, result: { kind: "error", message: registration.refusal } };
  }
  const { program } = registration;
  if (program.kind === "standalone-disposition") {
    return { ok: false, result: { kind: "error", message: "no-agent standalone disposition publication does not accept submissions" } };
  }
  return bindTo(Object.freeze({ kind: "registered", program }));
}

type CapturedSubmission = Readonly<{ semanticRaw: string; artifact: unknown; alreadyCaptured: boolean }>;

async function captureSubmission(
  binding: Claimed<SubmissionBinding>,
  stdin: string,
): Promise<Readonly<{ ok: true; value: CapturedSubmission }> | Readonly<{ ok: false; result: HookResult }>> {
  const attempts = binding.handle.readCapturedAttempts();
  if (!attempts.ok) return { ok: false, result: { kind: "error", message: attempts.error.message } };
  const alreadyCaptured = attempts.value.has(captureKey(binding.reserved.slotId, binding.reserved.attempt));
  if (alreadyCaptured) {
    const existing = binding.handle.readTranscriptBytes(binding.reserved);
    return existing.ok
      ? { ok: true, value: { semanticRaw: Buffer.from(existing.value).toString("utf-8"), artifact: null, alreadyCaptured } }
      : { ok: false, result: { kind: "error", message: existing.error.message } };
  }
  const effectId = parseEffectId(`effect:capture:${createHash("sha256").update(`${binding.requestId}:${binding.attempt}`).digest("hex")}`);
  if (!effectId.ok) return { ok: false, result: { kind: "error", message: effectId.error.message } };
  const captureIntent: Extract<EffectIntent, { kind: "capture-raw-transcript" }> = {
    kind: "capture-raw-transcript", effectId: effectId.value, runId: binding.reserved.runId,
    request: binding.reserved, bytes: [...Buffer.from(stdin, "utf-8")],
  };
  const captured = await runDirectoryEffectRunner(binding.handle)(captureIntent);
  if (!captured.ok) return { ok: false, result: { kind: "error", message: captured.error.message } };
  return captured.value.kind === "raw-transcript-captured"
    ? { ok: true, value: { semanticRaw: stdin, artifact: captured.value, alreadyCaptured } }
    : { ok: false, result: { kind: "error", message: "transcript capture reconciled to the wrong receipt kind" } };
}

async function dispatchSubmission(binding: Claimed<SubmissionBinding>, capture: CapturedSubmission, emission: Emission): Promise<HookResult> {
  const { target, handle, requestId, reserved } = binding;
  const reportCaptured = (): HookResult => printed(emission.output, capture.alreadyCaptured
    ? { kind: "already-captured", requestId, slotId: reserved.slotId, attempt: reserved.attempt }
    : { kind: "captured", requestId, artifact: capture.artifact });
  if (target.kind === "unregistered") return reportCaptured();
  return match(target.program)
    .with({ kind: "standalone-review" }, async (program): Promise<HookResult> =>
      emitDriven(handle, await resumeStandaloneFacade(handle, program), emission))
    .with({ kind: "wave-gate" }, async (program): Promise<HookResult> => {
      if (reserved.program === "wave-gate") {
        const applied = await applyWaveFacadeSubmission(handle, reserved, capture.semanticRaw);
        if (!applied.ok) return { kind: "error", message: applied.message };
      }
      return emitDriven(handle, await resumeWaveGateFacade(handle, program), emission);
    })
    .with({ kind: "architecture-panel" }, async (program): Promise<HookResult> =>
      emitDriven(handle, await resumePanelJudgingFacade(handle, program), emission))
    .with({ kind: "remediation" }, reportCaptured)
    .exhaustive();
}

/**
 * The tool outputs a non-capturing harness delivered to the reviewer, read
 * from `--tool-outputs PATH` (a JSON array of strings, in delivery order), or
 * null when none were supplied. They pass through the SAME page verification
 * native capture uses (ADR-0022): a string counts only where it is an exact
 * reader page of the frozen diff, so this input grants no credit native
 * capture would not.
 */
function submittedToolOutputs(args: readonly string[]): Readonly<{ ok: true; value: readonly string[] | null }> | Readonly<{ ok: false; message: string }> {
  const path = argumentValue(args, "--tool-outputs");
  if (path === null) return { ok: true, value: null };
  let raw: unknown;
  try {
    const bytes = readRunBytesNoFollow(path, 64 * 1024 * 1024);
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (cause) {
    return { ok: false, message: `--tool-outputs ${path} is unreadable: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  return Array.isArray(raw) && raw.every((entry) => typeof entry === "string")
    ? { ok: true, value: Object.freeze([...raw as string[]]) }
    : { ok: false, message: "--tool-outputs must be a JSON array of strings" };
}

/** Record the submitted attempt's read-coverage observation before its transcript, when the Run requires one. */
async function recordSubmittedReadCoverage(binding: Claimed<SubmissionBinding>, toolOutputs: readonly string[] | null): Promise<string | null> {
  if (binding.target.kind !== "registered" || binding.target.program.kind !== "standalone-review" ||
      binding.reserved.program !== "standalone-review") return null;
  const attempts = binding.handle.readCapturedAttempts();
  if (!attempts.ok) return attempts.error.message;
  if (attempts.value.has(captureKey(binding.reserved.slotId, binding.reserved.attempt))) return null;
  const policy = runReadCoverage(binding.handle);
  if (!policy.ok) return policy.error;
  if (policy.value === null) return toolOutputs === null ? null : "--tool-outputs applies only to a read-coverage standalone review";
  const recorded = await recordReadCoverageObservation(binding.handle, binding.reserved, toolOutputs);
  return recorded.ok ? null : recorded.error;
}

async function submitOperation(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const binding = bindSubmission(args);
  if (!binding.ok) return binding.result;
  const toolOutputs = submittedToolOutputs(args);
  if (!toolOutputs.ok) return { kind: "error", message: toolOutputs.message };
  return asTheRunsOneCall(binding.value, "submit", (claimed) => submitBound(claimed, toolOutputs.value, stdin, emission));
}

async function submitBound(binding: Claimed<SubmissionBinding>, toolOutputs: readonly string[] | null, stdin: string, emission: Emission): Promise<HookResult> {
  const coverage = await recordSubmittedReadCoverage(binding, toolOutputs);
  if (coverage !== null) return { kind: "error", message: coverage };
  const captured = await captureSubmission(binding, stdin);
  return captured.ok ? dispatchSubmission(binding, captured.value, emission) : captured.result;
}

async function correlateOperation(args: readonly string[]): Promise<HookResult> {
  const bound = bindLiveRun(args);
  if (!isBound(bound)) return bound;
  const requestId = argumentValue(args, "--request");
  const harness = argumentValue(args, "--harness");
  const nativeId = argumentValue(args, "--native-id");
  if (requestId === null || !isCaptureHarness(harness) || nativeId === null) {
    return { kind: "error", message: "--request, --harness (pi, claude, or agy), and --native-id are required" };
  }
  const bindingResult = bindReservedRequest(bound.value.handle, requestId, "correlate");
  if (!bindingResult.ok) return bindingResult.result;
  const request = bindingResult.value.reserved;
  const agent = argumentValue(args, "--agent");
  if (agent === null || agent !== request.role) {
    return { kind: "error", message: `--agent must match reserved request role ${request.role}` };
  }
  const recorded = await bound.value.handle.recordHarnessCorrelator({
    schemaVersion: 1,
    harness,
    nativeId,
    requestId: request.requestId,
    role: request.role,
    attempt: request.attempt,
  });
  if (!recorded.ok) return { kind: "error", message: recorded.error.message };
  process.stdout.write(`${JSON.stringify({
    kind: "correlator-recorded",
    harness,
    nativeId,
    requestId: request.requestId,
    attempt: request.attempt,
  }, null, 2)}\n`);
  return { kind: "allow" };
}

/**
 * Record a genuine user decision. The decision is durable evidence like any
 * other result, so it lands in the run directory rather than being applied
 * from memory — a crash between the decision and its effect re-reads it on
 * resume instead of losing it.
 */
type DecisionBinding = Readonly<{
  handle: RunDirHandle;
  decisionId: string;
  registration: Extract<FacadeRegistration, { kind: "wave-gate" }> | null;
}>;

function bindDecision(args: readonly string[]): Readonly<{ ok: true; value: DecisionBinding }> |
  Readonly<{ ok: false; result: HookResult }> {
  const bound = bindLiveRun(args);
  if (!isBound(bound)) return { ok: false, result: bound };
  const registered = bound.value.handle.readProgramRegistration();
  if (!registered.ok) return { ok: false, result: { kind: "error", message: registered.error.message } };
  const parsed = registered.value === null ? null : parseRegisteredFacadeProgram(registered.value);
  if (parsed?.kind === "invalid") {
    return { ok: false, result: { kind: "error", message: `registered orchestration program is invalid: ${parsed.message}` } };
  }
  const facade = parsed?.kind === "registered" ? parsed.program : null;
  if (registered.value !== null && facade?.kind !== "wave-gate") {
    return { ok: false, result: { kind: "error", message: "this registered program does not accept user decisions" } };
  }
  const decisionId = argumentValue(args, "--request");
  return decisionId === null
    ? { ok: false, result: { kind: "error", message: "--request <decision-id> is required" } }
    : { ok: true, value: { handle: bound.value.handle, decisionId,
        registration: facade?.kind === "wave-gate" ? facade : null } };
}

/** The protected graph a Wave Gate decision is judged against, once its
 *  authority matches this run; null for a run with no Wave Gate registration. */
function waveDecisionAuthority(binding: DecisionBinding):
  Readonly<{ ok: true; graph: TaskGraph | null }> | Readonly<{ ok: false; result: HookResult }> {
  if (binding.registration === null) return { ok: true, graph: null };
  let graphRaw: unknown;
  try {
    graphRaw = JSON.parse(readFileSync(TASK_GRAPH_PATH, "utf8"));
  } catch (error) {
    return { ok: false, result: { kind: "error", message: `cannot read protected Wave authority: ${error instanceof Error ? error.message : String(error)}` } };
  }
  const graph = parseTaskGraph(graphRaw);
  if (!graph.ok) return { ok: false, result: { kind: "error", message: `protected Wave authority is invalid: ${graph.error}` } };
  const mismatch = waveGateDecisionMismatch(
    graph.value, binding.registration, binding.handle.runId, binding.decisionId,
  );
  return mismatch === null ? { ok: true, graph: graph.value } : { ok: false, result: { kind: "error", message: mismatch } };
}

async function decideOperation(stdin: string, args: readonly string[], emission: Emission): Promise<HookResult> {
  const binding = bindDecision(args);
  if (!binding.ok) return binding.result;
  return asTheRunsOneCall(binding.value, "decide", (claimed) => decideBoundRun(stdin, claimed, emission));
}

async function decideBoundRun(stdin: string, binding: Claimed<DecisionBinding>, emission: Emission): Promise<HookResult> {
  const authority = waveDecisionAuthority(binding);
  if (!authority.ok) return authority.result;
  const decision = parseUserDecision(stdin, binding.registration === null ? "unregistered-run" : "wave-gate");
  if (!decision.ok) return { kind: "error", message: decision.error };
  const { handle, decisionId, registration } = binding;
  // A Wave Gate's one decision is approval, and it is refused while an
  // advisory the request issued has no disposition (ADR-0090). Checked before
  // the event is appended, so a refused approval records nothing.
  const refusal = registration === null || authority.graph === null
    ? null
    : waveAdvisoryApprovalRefusal(authority.graph, registration);
  if (refusal !== null) return { kind: "error", message: refusal };
  await handle.appendEvent({
    schemaVersion: 1, sequence: 0,
    dedupKey: `decision:${createHash("sha256").update(decisionId).digest("hex")}`,
    recordedAtMs: Date.now(), event: { kind: "user-decision-recorded", decisionId, decision: decision.value },
  });
  if (registration !== null) return emitDriven(handle, await resumeWaveGateFacade(handle, registration), emission);
  return printed(emission.output, { kind: "decision-recorded", decisionId });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The audited operator operations on the TaskGraph itself that take only their flags, by name. */
const TASK_GRAPH_OPERATIONS = Object.freeze({
  remediate: remediateOperation,
  attest: attestOperation,
  "reopen-task": reopenTaskOperation,
  "rescope-task": rescopeTaskOperation,
  "rescope-reopening": rescopeReopeningOperation,
  "answer-report": answerReportOperation,
  "hand-report": handReportOperation,
  "add-dependency": addDependencyOperation,
  "amend-export-binding": amendExportBindingOperation,
  "relocate-phase-artifacts": relocatePhaseArtifactsOperation,
  "add-task": addTaskOperation,
  "withdraw-task": withdrawTaskOperation,
  "raise-time-limit": raiseTimeLimitOperation,
  "adopt-engine-run-tests": adoptEngineRunTestsOperation,
  "adopt-engine-revision": adoptEngineRevisionOperation,
  "adopt-red-window-waivers": adoptRedWindowWaiversOperation,
  "refresh-skeletons": refreshSkeletonsOperation,
} as const satisfies Readonly<Record<string, (args: readonly string[]) => Promise<HookResult>>>);

type TaskGraphOperation = keyof typeof TASK_GRAPH_OPERATIONS;

/** Whether `operation` is one of `TASK_GRAPH_OPERATIONS`: an own key, so no inherited name dispatches. */
const isTaskGraphOperation = (operation: OrchestrationOperation): operation is TaskGraphOperation =>
  Object.hasOwn(TASK_GRAPH_OPERATIONS, operation);

/**
 * The façade's entry point, composed over how each run-advancing operation
 * obtains its `Emission`: the process's own (`processEmission`) in
 * production, a constructed one in tests.
 */
export function orchestrationHandler(emission: () => Emission): HookHandler {
  return async (stdin, args) => {
    const operation = parseOrchestrationOperation(args[0]);
    if (operation === null) return usage();
    const rest = args.slice(1);
    if (isTaskGraphOperation(operation)) return TASK_GRAPH_OPERATIONS[operation](rest);

    switch (operation) {
      case "status":
        return argumentValue(rest, "--run") === null ? statusOperation(rest) : inspectOperation(rest);
      case "inspect":
        return inspectOperation(rest);
      case "brief":
        return briefOperation(rest);
      case "abandon":
        return abandonOperation(rest);
      case "start":
        return startOperation(stdin, rest, emission());
      case "restart":
        return restartOperation(rest, emission());
      case "recover-orphan":
        return recoverOrphanOperation(rest, emission());
      case "resume":
        return resumeOperation(rest, emission());
      case "submit":
        return submitOperation(stdin, rest, emission());
      case "correlate":
        return correlateOperation(rest);
      case "decide":
        return decideOperation(stdin, rest, emission());
      case "disposition":
        return advisoryDispositionOperation(stdin);
    }
  };
}

export default orchestrationHandler(processEmission);
