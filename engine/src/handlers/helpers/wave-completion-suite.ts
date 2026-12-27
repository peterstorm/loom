import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canonicalJson, parseJsonValue } from "../../core/review-packet";
import { parsePlanModels } from "../../core/parse-plan-models";
import { waveOwnerDuty, type WaveOwnerDuty } from "../../core/owner-verification/obligations";
import { planModelsIntegrityFailure } from "../../core/owner-verification/plan-integrity";
import { ownerObservationDecision } from "../../core/owner-verification/owed-verification";
import { authorizeGraphCompletionSuite } from "../../core/owner-verification/suite-authority";
import type { OwnerInfrastructureFailure, OwnerVerificationObservation } from "../../core/owner-verification/types";
import {
  runOwnerVerification as productionRunOwnerVerification,
  type OwnerVerificationInput,
} from "../../orchestration/owner-verification-runner";
import {
  acceptanceObservation,
  frozenPathDrift,
  gateRuntimeSeamJudgements,
  graphAcceptanceExpectation,
  frozenPathsToObserve,
  observeAcceptanceFacts,
  owesAcceptance,
  renderAcceptanceFailure,
  renderFrozenPathDrift,
  runtimeSeamPreflight,
  unprojectableFacts,
  type AcceptanceExpectation,
  type AcceptanceObservation,
  type FrozenPathObservations,
  type RuntimeSeamPreflight,
} from "../../core/acceptance-contract";
import { parseJunitTestcasesUnder } from "../../core/report-run-root";
import type { JunitTestcasesResult } from "../../core/structured-test-report";
import { sha256Bytes } from "../../core/digest";
import { settledClaimantLines, settledSuiteBlock } from "../../core/settled-claimants";
import type { ArtifactDigest, DomainResult } from "../../core/orchestration-contract";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import { observeAcceptanceContracts, observeFrozenDigests } from "../../orchestration/frozen-path-observation";
import { observeSettledConformance } from "../../orchestration/settled-conformance-observation";
import {
  FULL_TIER_LINT_CHECK_ID_TEXT,
  boundedFailureMessage,
  classLevelErrorLines,
  classLevelErrorsOf,
  evaluateWaveCompletionSuite,
  ownerCheckOf,
  engineCheckResult,
  ownerCheckResult,
  ownerVerificationFindingLines,
  parseAcceptedWaveCompletionReceipt,
  parseCompletionCheckId,
  parseWaveCompletionSuiteResult,
  publicationSlotOf,
  rejectionFailures,
  timedOutLines,
  withClassLevelErrors,
  type AcceptedWaveCompletionReceipt,
  type ClassLevelErrorFailure,
  type AuthorizedWaveCompletionCheck,
  type AuthorizedWaveCompletionSuite,
  type CompletionCheckId,
  type CompletionCheckResult,
  type OwnerVerificationCheck,
  type PassingReport,
  type RejectedCompletionSuite,
  type ReusedCheckResult,
  type WaveCompletionSuiteResult,
} from "../../core/completion-suite";
import {
  answeredResults,
  checkInputs,
  overtakenChecks,
  passesAfter,
  type CheckInput,
  type CompletionCheckPass,
  type ReportDigests,
} from "../../core/completion-check-passes";
import { parseManifestedTaskGraph, type ManifestedTaskGraph } from "../../core/manifested-task-graph";
import { canonicalStructuralEquals } from "../../core/orchestration-contract";
import {
  runCompletionCheck as productionRunCompletionCheck,
  type CompletionCheckRunnerResult,
} from "../../orchestration/completion-check-runner";
import type { RunDirHandle } from "../../orchestration/run-directory-handle";
import type { StateManager } from "../../state-manager";
import type {
  HookResult,
  TaskGraph,
  WaveCompletionResultObservation,
  WaveWorkspaceObservation,
} from "../../types";
import {
  observeWorkspaceContents,
  resolveCanonicalGitRepositoryRoot,
  workspaceFailureMessage,
  type CanonicalRepositoryRoot,
  type WorkspaceContents,
} from "../../utils/workspace-digest";
import { describeCause } from "../../utils/describe-cause";
import { runFullTierWaveLint } from "./lint-wave-gate";
import { followSuite, STDERR_FOLLOWER, type SuiteFollower, type SuiteFollowerPorts } from "./wave-suite-follower";

export type WaveCompletionSuiteFailureCategory =
  | "authority"
  | "infrastructure"
  | "semantic"
  | "workspace"
  | "artifact"
  | "state";

export type WaveCompletionSuiteDiagnostic = Readonly<{
  kind: "wave-completion-suite-blocked";
  categories: readonly WaveCompletionSuiteFailureCategory[];
  checkIds: readonly CompletionCheckId[];
  message: string;
}>;

export type EnsureWaveCompletionSuiteResult =
  | Readonly<{
      ok: true;
      value: Readonly<{
        disposition: "reused" | "installed";
        currentWaveWorkspace: WaveWorkspaceObservation;
      }>;
    }>
  | Readonly<{
      ok: false;
      error: Readonly<{
        diagnostic: WaveCompletionSuiteDiagnostic;
        currentWaveWorkspace: WaveWorkspaceObservation;
      }>;
    }>;

type WaveCompletionRegistration = Readonly<{
  input: Readonly<{ wave: number | null }>;
  taskIds: readonly string[];
  authorityDigest: string;
}>;

type ProjectCommandCheck = Extract<AuthorizedWaveCompletionCheck, { readonly kind: "project-command" }>;

/** Narrow process I/O port used by the Wave completion shell. */
export type RunCompletionCheck = (
  check: ProjectCommandCheck,
  repositoryRoot: CanonicalRepositoryRoot,
) => Promise<CompletionCheckRunnerResult>;

/** Narrow owner-verification port: the production runner, or a test's fake. */
export type RunOwnerVerification = (input: OwnerVerificationInput) => Promise<OwnerVerificationObservation>;

export type EnsureWaveCompletionSuiteInput = Readonly<{
  handle: RunDirHandle;
  manager: StateManager;
  graph: ManifestedTaskGraph;
  registration: WaveCompletionRegistration;
  runCompletionCheck?: RunCompletionCheck;
  runOwnerVerification?: RunOwnerVerification;
  /** The clock and the writer of the suite's progress lines; stderr when omitted. */
  followerPorts?: SuiteFollowerPorts;
}>;

/** A suite that did not pass, with what blocked it. */
type BlockedSuite = Extract<EnsureWaveCompletionSuiteResult, { readonly ok: false }>;

type ObservedWorkspace = Extract<WaveWorkspaceObservation, { readonly kind: "observed" }>;

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const freezeArray = <T>(values: readonly T[]): readonly T[] => Object.freeze([...values]);

function completionReportPaths(graph: TaskGraph): readonly string[] {
  return freezeArray(graph.verification_manifest?.projectChecks.flatMap((check) =>
    check.reportPolicy.kind === "required-file" ? [check.reportPolicy.path] : []) ?? []);
}

/** The workspace a suite is authorized for, still open to a digest of part of it. */
type SuiteWorkspace = Readonly<{ before: ObservedWorkspace; digestWithout: WorkspaceContents["digestWithout"] }>;

function observeSuiteWorkspace(
  graph: TaskGraph,
  authorityStartPath: string,
): DomainResult<SuiteWorkspace, Exclude<WaveWorkspaceObservation, ObservedWorkspace>> {
  const observed = observeWorkspaceContents(authorityStartPath, { completionReportPaths: completionReportPaths(graph) });
  if (!observed.ok) return freeze({ ok: false, error: freeze({ kind: "unavailable", reason: workspaceFailureMessage(observed.error) }) });
  const { digest, digestWithout } = observed.value;
  return freeze({ ok: true, value: freeze({ before: freeze({ kind: "observed", workspaceDigest: digest }), digestWithout }) });
}

/** Observe the current Git-visible workspace from caller-supplied repository authority. */
export function observeCurrentWaveWorkspace(
  graph: TaskGraph,
  authorityStartPath: string,
): WaveWorkspaceObservation {
  const observed = observeSuiteWorkspace(graph, authorityStartPath);
  return observed.ok ? observed.value.before : observed.error;
}

type ParsedPersistedCompletionResult = Extract<
  WaveCompletionResultObservation,
  { readonly kind: "observed" | "unavailable" }
>;

function parsePersistedCompletionResultBytes(
  bytes: Uint8Array,
  subject: string,
): ParsedPersistedCompletionResult {
  let raw: unknown;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    raw = JSON.parse(json) as unknown;
  } catch (cause) {
    return freeze({
      kind: "unavailable",
      reason: `${subject} is not valid UTF-8 JSON: ${describeCause(cause)}`,
    });
  }
  const parsed = parseWaveCompletionSuiteResult(raw);
  return parsed.ok
    ? freeze({ kind: "observed", result: parsed.value })
    : freeze({
        kind: "unavailable",
        reason: `${subject} is malformed: ${parsed.error.errors.join("; ")}`,
      });
}

/** Read, but never execute, the exact persisted result selected by current
 * protected registration, manifest, and already-observed workspace authority. */
export function observeCurrentWaveCompletionResult(
  handle: RunDirHandle,
  graph: TaskGraph,
  workspace: WaveWorkspaceObservation,
): WaveCompletionResultObservation {
  const active = graph.active_wave_gate;
  const manifested = parseManifestedTaskGraph(graph);
  if (active === undefined || active.terminalOutcome !== null || !manifested.ok) {
    return freeze({
      kind: "unavailable",
      reason: "current persisted completion result requires modern nonterminal active Wave authority",
    });
  }
  if (handle.runId !== active.runId) {
    return freeze({
      kind: "unavailable",
      reason: `Run Directory ${handle.runId} does not match active Wave Gate run ${active.runId}`,
    });
  }
  if (workspace.kind === "unavailable") {
    return freeze({
      kind: "unavailable",
      reason: `current workspace authority is unavailable: ${workspace.reason}`,
    });
  }
  const authorized = authorizeGraphCompletionSuite(manifested.value, workspace.workspaceDigest);
  if (!authorized.ok) {
    return freeze({ kind: "unavailable", reason: authorized.error.errors.join("; ") });
  }
  const slot = readResultSlot(handle, authorized.value, graphAcceptanceExpectation(graph, active.wave));
  if (!slot.ok) {
    return freeze({
      kind: "unavailable",
      reason: `completion result artifact ${slot.error.path} is unreadable: ${slot.error.message}`,
    });
  }
  return slot.value.bytes === null
    ? freeze({ kind: "absent" })
    : parsePersistedCompletionResultBytes(
        slot.value.bytes,
        `completion result artifact ${slot.value.path}`,
      );
}

function diagnostic(
  categories: readonly WaveCompletionSuiteFailureCategory[],
  checkIds: readonly CompletionCheckId[],
  message: string,
): WaveCompletionSuiteDiagnostic {
  return freeze({
    kind: "wave-completion-suite-blocked",
    categories: freezeArray([...new Set(categories)]),
    checkIds: freezeArray([...new Set(checkIds)]),
    message,
  });
}

function blocked(
  currentWaveWorkspace: WaveWorkspaceObservation,
  categories: readonly WaveCompletionSuiteFailureCategory[],
  checkIds: readonly CompletionCheckId[],
  message: string,
): BlockedSuite {
  return freeze({
    ok: false,
    error: freeze({
      diagnostic: diagnostic(categories, checkIds, message),
      currentWaveWorkspace,
    }),
  });
}

function accepted(
  disposition: "reused" | "installed",
  currentWaveWorkspace: WaveWorkspaceObservation,
): EnsureWaveCompletionSuiteResult {
  return freeze({
    ok: true,
    value: freeze({ disposition, currentWaveWorkspace }),
  });
}

function lintCheckId(): CompletionCheckId {
  const parsed = parseCompletionCheckId(FULL_TIER_LINT_CHECK_ID_TEXT);
  if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
  return parsed.value;
}

/** The lint check's stored result, and the refusal it produced. The result
 *  keeps only the exit code; the refusal reaches the operator's diagnostic. */
type ObservedLint = Readonly<{ result: CompletionCheckResult; refusal: string | null }>;

function observedLintResult(
  graph: TaskGraph,
  wave: number,
  repositoryRoot: string,
): ObservedLint {
  const checkId = lintCheckId();
  const waveTasks = graph.tasks.filter((task) => task.wave === wave);
  const previousCwd = process.cwd();
  const previousProjectDir = process.env.CLAUDE_PROJECT_DIR;
  let lint: ReturnType<typeof runFullTierWaveLint>;
  try {
    process.chdir(repositoryRoot);
    process.env.CLAUDE_PROJECT_DIR = repositoryRoot;
    lint = runFullTierWaveLint(waveTasks);
  } finally {
    process.chdir(previousCwd);
    if (previousProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = previousProjectDir;
  }
  return freeze({ result: lintCheckResult(checkId, lint), refusal: lint.kind === "block" ? lint.message : null });
}

/** How the lint refusal reads when the gate has no fresh refusal to show (a replayed result). */
const LINT_REFUSAL_UNAVAILABLE =
  "the stored completion result keeps only the lint's exit code; run `helper lint-wave-gate` for the refusal";

/**
 * The diagnostic `shown` for a rejection, with the full-tier lint's refusal
 * attached when the lint failed (bounded like any stored failure), or, for a
 * replayed result, the command that reproduces it. The rejection is asked, as
 * the diagnostic of an infrastructure failure does not name every failed check.
 */
function withLintRefusal(
  shown: WaveCompletionSuiteDiagnostic,
  rejection: RejectedCompletionSuite,
  refusal: string | null,
): WaveCompletionSuiteDiagnostic {
  const { infrastructure, semantic } = rejectionFailures(rejection);
  if (![...infrastructure, ...semantic].some(({ checkId }) => checkId === lintCheckId())) return shown;
  const detail = refusal === null ? LINT_REFUSAL_UNAVAILABLE : boundedFailureMessage(refusal, NO_LINT_RESULT);
  return diagnostic(shown.categories, shown.checkIds, `${shown.message}\n${FULL_TIER_LINT_CHECK_ID_TEXT}: ${detail}`);
}

const NO_LINT_RESULT = "full-tier lint returned no terminal result";

/**
 * The full-tier lint's verdict as the reserved check's result: allow is exit
 * 0, a rule block is exit 1, and anything else (a lint engine error, a result
 * with no verdict) is a spawn failure whose message is bounded to what a
 * completion result may store, so the suite result still parses and the gate
 * reports the lint failure rather than a parser refusal. Pure.
 */
export function lintCheckResult(checkId: CompletionCheckId, lint: HookResult): CompletionCheckResult {
  if (lint.kind === "allow") return engineCheckResult(checkId, 0);
  const message = "message" in lint ? lint.message : NO_LINT_RESULT;
  if (lint.kind === "block" && !message.includes("LINT ENGINE ERROR")) return engineCheckResult(checkId, 1);
  return freeze({
    checkId,
    scope: "wave",
    outcome: freeze({ kind: "spawn-failed", message: boundedFailureMessage(message, NO_LINT_RESULT) }),
  });
}

// ---------------------------------------------------------------------------
// The owner-verification check (G5b AD-1, AD-2)
// ---------------------------------------------------------------------------

/** The owner check's stored result and the observation its exit code reflects. */
type ObservedOwnerCheck = Readonly<{ result: CompletionCheckResult; observation: OwnerVerificationObservation }>;

const ownerUnavailable = (failure: OwnerInfrastructureFailure): OwnerVerificationObservation =>
  freeze({ kind: "unavailable", failure: freeze(failure) });

/** Re-read the plan the graph names and prove it still derives the stamp (FR-002); null when it does. */
function planIntegrityFailure(
  graph: TaskGraph,
  duty: WaveOwnerDuty,
  repositoryRoot: CanonicalRepositoryRoot,
): OwnerInfrastructureFailure | null {
  const planFile = graph.plan_file;
  if (typeof planFile !== "string" || planFile.trim().length === 0) {
    return { kind: "plan-unreadable", detail: "the TaskGraph carries owner_obligations but names no plan_file to re-read them from" };
  }
  const planPath = isAbsolute(planFile) ? planFile : join(repositoryRoot, planFile);
  let text: string;
  try {
    text = readFileSync(planPath, "utf-8");
  } catch (cause) {
    return { kind: "plan-unreadable", detail: `plan ${planPath} cannot be read: ${describeCause(cause)}` };
  }
  return planModelsIntegrityFailure(planPath, parsePlanModels(text), duty);
}

/** The real workspace's digest, as the owner run observes it before and after it runs. */
const workspaceDigestOf = (graph: TaskGraph, repositoryRoot: CanonicalRepositoryRoot) =>
  (): DomainResult<ArtifactDigest, string> => {
    const observed = observeCurrentWaveWorkspace(graph, repositoryRoot);
    return observed.kind === "observed"
      ? freeze({ ok: true as const, value: observed.workspaceDigest })
      : freeze({ ok: false as const, error: observed.reason });
  };

/**
 * The owner check's observation. Whenever the check is authorized (the graph
 * carries the stamp, an empty one included) the plan is re-read first, and
 * `ownerObservationDecision` decides from that, the owed obligations and the
 * authorized check: unavailable, `verified []` for a Wave owing nothing, or
 * the owner run over the owed obligations. The production run never throws
 * (`runOwnerVerification` guards itself); this shell still keeps a
 * last-resort catch for the injected port, turning a throw into the
 * `unexpected-error` infrastructure failure that blocks and never counts as
 * a kill. The workspace check is not skipped on that path: `runSuiteChecks` compares the workspace digest after every
 * check, the owner check included, whatever this observation is.
 */
async function ownerVerificationObservation(
  context: SuiteContext,
  check: OwnerVerificationCheck,
): Promise<OwnerVerificationObservation> {
  const { graph, repositoryRoot, wave } = context;
  const manifest = graph.verification_manifest;
  const duty = waveOwnerDuty(graph, wave);
  const decision = ownerObservationDecision({
    integrity: planIntegrityFailure(graph, duty, repositoryRoot),
    owed: duty.owed,
    authority: check,
  });
  if (decision.kind === "unavailable") return ownerUnavailable(decision.failure);
  if (decision.kind === "verified-empty") return decision.observation;
  try {
    return await context.runOwnerVerification({
      root: repositoryRoot,
      graph,
      wave,
      owed: decision.owed,
      manifest,
      observeWorkspace: workspaceDigestOf(graph, repositoryRoot),
    });
  } catch (cause) {
    return ownerUnavailable({ kind: "unexpected-error", detail: `owner verification threw before it decided: ${describeCause(cause)}` });
  }
}

/** The owner check's result when the suite authorizes it; null otherwise. */
async function observeOwnerCheck(
  context: SuiteContext,
  authorized: AuthorizedWaveCompletionSuite,
): Promise<ObservedOwnerCheck | null> {
  const check = ownerCheckOf(authorized);
  if (check === undefined) return null;
  const observation = await context.follower.run(
    check.checkId, () => ownerVerificationObservation(context, check), (observed) => ownerCheckResult(check, observed).outcome);
  return freeze({ result: ownerCheckResult(check, observation), observation });
}

type CompletionRepositoryAuthority =
  | Readonly<{ ok: true; repositoryRoot: CanonicalRepositoryRoot }>
  | Readonly<{ ok: false; category: "authority" | "workspace"; reason: string }>;

function completionRepositoryAuthority(
  handle: RunDirHandle,
  manager: StateManager,
): CompletionRepositoryAuthority {
  const runRepository = resolveCanonicalGitRepositoryRoot(handle.runDirectory);
  if (!runRepository.ok) {
    return freeze({
      ok: false,
      category: "workspace",
      reason: `Run Directory repository authority is unavailable: ${workspaceFailureMessage(runRepository.error)}`,
    });
  }
  const stateRepository = resolveCanonicalGitRepositoryRoot(dirname(resolve(manager.getPath())));
  if (!stateRepository.ok) {
    return freeze({
      ok: false,
      category: "authority",
      reason: `protected TaskGraph repository authority is unavailable: ${workspaceFailureMessage(stateRepository.error)}`,
    });
  }
  if (stateRepository.value !== runRepository.value) {
    return freeze({
      ok: false,
      category: "authority",
      reason: `Run Directory repository ${runRepository.value} differs from protected TaskGraph repository ${stateRepository.value}`,
    });
  }
  return freeze({ ok: true, repositoryRoot: runRepository.value });
}

function exactActiveAuthorityProblem(
  graph: TaskGraph,
  handle: RunDirHandle,
  registration: WaveCompletionRegistration,
): string | null {
  const active = graph.active_wave_gate;
  if (registration.input.wave === null || active === undefined || active.terminalOutcome !== null) {
    return "completion suite requires one exact nonterminal active Wave Gate registration";
  }
  if (handle.runId !== active.runId || registration.input.wave !== active.wave ||
      registration.authorityDigest !== active.authorityDigest) {
    return "completion suite run/Wave/authority differs from protected active Wave Gate authority";
  }
  const registeredIds = registration.taskIds;
  const currentIds = graph.tasks.filter((task) => task.wave === active.wave).map((task) => task.id);
  return registeredIds.length === currentIds.length && registeredIds.every((id, index) => id === currentIds[index])
    ? null
    : "completion suite registered Task roster differs from the protected current-Wave roster";
}

/**
 * One produced report, read back once and bound to the digest the runner
 * recorded: a report that changed after the check is unreadable, never
 * re-read as a different run.
 */
type ReadBackReport = Readonly<{
  checkId: CompletionCheckId;
  digest: ArtifactDigest;
  read: Readonly<{ ok: true; projection: JunitTestcasesResult }> | Readonly<{ ok: false; reason: string }>;
}>;

function readBackReports(root: CanonicalRepositoryRoot, checks: readonly CompletionCheckResult[]): readonly ReadBackReport[] {
  return checks.flatMap((check): ReadBackReport[] => {
    if (check.outcome.kind !== "observed" || check.outcome.report.kind !== "produced") return [];
    const report = check.outcome.report;
    const readBack = (read: ReadBackReport["read"]): ReadBackReport[] => [freeze({ checkId: check.checkId, digest: report.digest, read })];
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(readRunBytesNoFollow(join(root, report.path)));
    } catch (cause) {
      return readBack({ ok: false, reason: `report ${report.path} could not be read back: ${describeCause(cause)}` });
    }
    if (sha256Bytes(bytes) !== report.digest) return readBack({ ok: false, reason: `report ${report.path} changed after the check produced it` });
    // The suite runs every project check in the repository, so a runner that names files absolutely names them beneath it.
    return readBack({ ok: true, projection: parseJunitTestcasesUnder(bytes, root) });
  });
}

/** The acceptance facts of every read-back report. Absent when the gate owes no contract anything. */
function observeAcceptance(expectation: AcceptanceExpectation, reports: readonly ReadBackReport[]): AcceptanceObservation | undefined {
  if (!owesAcceptance(expectation)) return undefined;
  return acceptanceObservation(expectation, reports.map(({ checkId, digest, read }) => read.ok
    ? observeAcceptanceFacts(expectation, checkId, digest, read.projection)
    : unprojectableFacts(checkId, digest, read.reason)));
}

/** The class-level errors every read-back report holds, one entry per check that holds any (ADR-0111). */
const observeClassLevelErrors = (reports: readonly ReadBackReport[]): readonly ClassLevelErrorFailure[] =>
  reports.flatMap(({ checkId, read }) => {
    const errors = read.ok ? classLevelErrorsOf(checkId, read.projection) : null;
    return errors === null ? [] : [errors];
  });

/**
 * The bytes of every frozen path, and of each acceptance file's support
 * modules for the runtime-seam check (ADR-0109), for the completion commit to
 * stamp the Acceptance Freeze from (`GateDeps.currentFrozenPaths`). A
 * repository that cannot be resolved leaves every frozen path unreadable,
 * which refuses a stamp that needs one. Readiness callers take it through
 * `observeWaveCompletionWorkspace`, which orders it before the workspace
 * observation.
 */
export function observeCompletionFrozenPaths(graph: TaskGraph, authorityStartPath: string): FrozenPathObservations {
  const contracts = graph.acceptance_contracts ?? [];
  const paths = frozenPathsToObserve(contracts);
  if (paths.length === 0) return new Map();
  const repository = resolveCanonicalGitRepositoryRoot(authorityStartPath);
  if (repository.ok) return observeAcceptanceContracts(repository.value, contracts);
  const reason = `repository authority is unavailable: ${workspaceFailureMessage(repository.error)}`;
  return new Map(paths.map((path) => [path, freeze({ kind: "unreadable" as const, reason })]));
}

/**
 * The Wave Gate start's runtime-seam preflight (ADR-0140): what the gate's
 * completion would decide about every contract's runtime seams, judged now,
 * over the same observation the completion stamps from and the same
 * per-contract judgement, so a refusal surfaces before any reviewer spawns.
 * The completion judges again at its commit, because the bytes may change in
 * between.
 */
export function preflightWaveGateRuntimeSeams(graph: TaskGraph, wave: number, authorityStartPath: string): RuntimeSeamPreflight {
  const contracts = graph.acceptance_contracts ?? [];
  const judgements = contracts.length === 0
    ? []
    : gateRuntimeSeamJudgements(contracts, graphAcceptanceExpectation(graph, wave), graph.tasks, observeCompletionFrozenPaths(graph, authorityStartPath));
  return runtimeSeamPreflight(wave, judgements);
}

/**
 * The modern Wave's readiness observations, in the one safe order: the frozen
 * paths first, then the workspace readiness compares with the suite receipt's
 * workspace digest. That digest covers the frozen paths, so a byte changed
 * between the two reads makes the workspace stale and fails readiness rather
 * than being frozen; the reverse order could freeze bytes no receipt judged.
 */
export function observeWaveCompletionWorkspace(
  graph: TaskGraph,
  authorityStartPath: string,
): Readonly<{ currentFrozenPaths: FrozenPathObservations; currentWaveWorkspace: WaveWorkspaceObservation }> {
  const currentFrozenPaths = observeCompletionFrozenPaths(graph, authorityStartPath);
  const currentWaveWorkspace = observeCurrentWaveWorkspace(graph, authorityStartPath);
  return freeze({ currentFrozenPaths, currentWaveWorkspace });
}

function reusableReceipt(
  graph: ManifestedTaskGraph,
  workspace: Extract<WaveWorkspaceObservation, { readonly kind: "observed" }>,
  expectation: AcceptanceExpectation,
): AcceptedWaveCompletionReceipt | null {
  const active = graph.active_wave_gate;
  const rawReceipt = graph.active_wave_completion_suite;
  if (active === undefined || rawReceipt === undefined) return null;
  const receipt = parseAcceptedWaveCompletionReceipt(rawReceipt);
  if (!receipt.ok) return null;
  const authority = authorizeGraphCompletionSuite(graph, workspace.workspaceDigest);
  if (!authority.ok) return null;
  const { kind: _acceptedKind, resultDigest: _resultDigest, ...resultAuthority } = receipt.value;
  const evaluation = evaluateWaveCompletionSuite(authority.value, {
    kind: "wave-completion-suite-result",
    ...resultAuthority,
  }, expectation);
  return evaluation.kind === "accepted" ? receipt.value : null;
}

function withoutActiveReceipt(graph: TaskGraph): TaskGraph {
  const { active_wave_completion_suite: _stale, ...withoutReceipt } = graph;
  return withoutReceipt;
}

/** What identifies the suite a run authorized; its receipt carries the same digests. */
type SuiteIdentity = Pick<AuthorizedWaveCompletionSuite, "manifestDigest" | "suiteDigest" | "workspaceDigest">;

/**
 * Whether the State File still holds the gate of `graph` and still authorizes
 * `suite`. A limit raised while the suite ran changes its digest, so its result
 * has no authority and a resume runs it again (ADR-0200). The suite digest
 * covers only the checks; the manifest digest covers what else is frozen.
 */
function holdsSuiteAuthority(locked: TaskGraph, graph: TaskGraph, suite: SuiteIdentity): boolean {
  const manifested = parseManifestedTaskGraph(locked);
  const authorized = manifested.ok ? authorizeGraphCompletionSuite(manifested.value, suite.workspaceDigest) : manifested;
  return authorized.ok &&
    canonicalStructuralEquals(locked.active_wave_gate, graph.active_wave_gate) &&
    authorized.value.manifestDigest === suite.manifestDigest &&
    authorized.value.suiteDigest === suite.suiteDigest;
}

const SUITE_AUTHORITY_CHANGED = "protected Wave registration, verification manifest, time limits or owner obligations changed";

async function clearStaleReceipt(
  manager: StateManager,
  graph: TaskGraph,
  expectedReceipt: AcceptedWaveCompletionReceipt,
): Promise<void> {
  await manager.update((locked) => {
    if (!holdsSuiteAuthority(locked, graph, expectedReceipt)) {
      throw new Error(`${SUITE_AUTHORITY_CHANGED} before stale receipt clearing`);
    }
    if (locked.active_wave_completion_suite === undefined) return locked;
    if (!canonicalStructuralEquals(locked.active_wave_completion_suite, expectedReceipt)) {
      throw new Error("a concurrent completion receipt replaced the stale receipt before clearing");
    }
    return withoutActiveReceipt(locked);
  });
}

/**
 * The digest of each of `reports` as it is on disk now. One that cannot be read
 * has none, like one that is gone: its check runs again, and the runner says
 * what is wrong with the path.
 */
function reportsOnDisk(root: CanonicalRepositoryRoot, reports: readonly PassingReport[]): ReportDigests {
  const paths = reports.flatMap((report) => report.kind === "produced" ? [report.path] : []);
  return new Map([...observeFrozenDigests(root, paths)].flatMap(([path, seen]): [string, ArtifactDigest][] =>
    seen.kind === "digest" ? [[path, seen.sha256]] : []));
}

/**
 * Replace the passes the suite started from with those that hold after it, in
 * the State File it ran under. Null on success, else what was not recorded and
 * why: a pass another suite recorded meanwhile is never overwritten.
 */
async function recordPasses(
  { manager, graph }: SuiteContext,
  suite: SuiteIdentity,
  passes: readonly CompletionCheckPass[],
): Promise<string | null> {
  const startedFrom = graph.completion_check_passes ?? [];
  if (canonicalStructuralEquals(startedFrom, passes)) return null;
  try {
    await manager.update((locked) => {
      if (!holdsSuiteAuthority(locked, graph, suite)) throw new Error(`${SUITE_AUTHORITY_CHANGED} meanwhile`);
      const { completion_check_passes: recorded = [], ...others } = locked;
      if (!canonicalStructuralEquals(recorded, startedFrom)) throw new Error("another suite recorded passes meanwhile");
      return passes.length === 0 ? others : { ...others, completion_check_passes: passes };
    });
    return null;
  } catch (cause) {
    return `the passes of the completion checks were not recorded: ${describeCause(cause)}`;
  }
}

/** A blocked suite whose passes could not be recorded either: what blocked it comes first. */
function alsoUnrecorded(rejected: BlockedSuite, unrecorded: string | null): BlockedSuite {
  if (unrecorded === null) return rejected;
  const { diagnostic: { categories, checkIds, message }, currentWaveWorkspace } = rejected.error;
  return blocked(currentWaveWorkspace, [...categories, "state"], checkIds, `${message}\n${unrecorded}`);
}

/**
 * Run each check, except one that is `answered` already. A check that runs can
 * replace or remove the report an answer rests on; the overtaken check then runs
 * too, until every answer left still has its report. The results keep the order
 * of `checks`.
 */
async function executeProjectChecks(
  checks: readonly ProjectCommandCheck[],
  answered: readonly ReusedCheckResult[],
  { repositoryRoot, runCompletionCheck, follower }: SuiteContext,
): Promise<Readonly<{ ok: true; results: readonly CompletionCheckResult[] }> |
  Readonly<{ ok: false; checkId: CompletionCheckId; message: string }>> {
  answered.forEach(follower.reused);
  const results = new Map<CompletionCheckId, CompletionCheckResult>(answered.map((reused) => [reused.checkId, reused]));
  let standing = answered;
  let due = checks.filter(({ checkId }) => !results.has(checkId));
  while (due.length > 0) {
    for (const check of due) {
      const execution = await follower.run(check.checkId, () => runCompletionCheck(check, repositoryRoot), (ran) =>
        ran.ok ? ran.value.checkResult.outcome : { kind: "no-outcome", reason: ran.error.kind });
      if (!execution.ok) {
        return {
          ok: false,
          checkId: check.checkId,
          message: `${execution.error.kind}: ${execution.error.message}`,
        };
      }
      results.set(check.checkId, execution.value.checkResult);
    }
    const overtaken = overtakenChecks(standing, reportsOnDisk(repositoryRoot, standing.map(({ outcome }) => outcome.report)));
    standing = standing.filter(({ checkId }) => !overtaken.includes(checkId));
    due = checks.filter(({ checkId }) => overtaken.includes(checkId));
  }
  return { ok: true, results: freezeArray(checks.flatMap(({ checkId }) => results.get(checkId) ?? [])) };
}

type ReplayedCompletionResult =
  | Readonly<{ kind: "accepted"; receipt: AcceptedWaveCompletionReceipt }>
  | Readonly<{ kind: "semantic-rejected"; diagnostic: WaveCompletionSuiteDiagnostic }>
  | Readonly<{ kind: "artifact-conflict"; checkIds: readonly CompletionCheckId[]; message: string }>;

/** What acceptance and the owner check hold against the Wave, in full: each acceptance failure with the settled Tasks that can repair it, then the owner check's findings. */
const decidedFailureLines = (graph: TaskGraph, rejection: RejectedCompletionSuite): readonly string[] => [
  ...rejectionFailures(rejection).semantic.flatMap((failure) => failure.kind === "acceptance-rejected"
    ? [...failure.failures.map(renderAcceptanceFailure), ...settledClaimantLines(graph, failure.failures)]
    : []),
  ...ownerVerificationFindingLines(rejection),
];

function evaluationDiagnostic(graph: TaskGraph, evaluation: RejectedCompletionSuite): WaveCompletionSuiteDiagnostic {
  const { authority, infrastructure, semantic } = rejectionFailures(evaluation);
  const categories: WaveCompletionSuiteFailureCategory[] = [];
  if (authority.length > 0) categories.push("authority");
  if (infrastructure.length > 0) categories.push("infrastructure");
  if (semantic.length > 0) categories.push("semantic");
  const checkIds = [
    ...infrastructure.map((failure) => failure.checkId),
    ...semantic.map((failure) => failure.checkId),
    ...authority.flatMap((failure) => {
      switch (failure.kind) {
        case "missing-check-results":
        case "surplus-check-results":
        case "duplicate-check-results":
          return failure.checkIds;
        case "unauthorized-reuse":
        case "wrong-check-scope":
        case "timeout-without-limit":
        case "report-policy-mismatch":
        case "owner-verification-mismatch":
          return [failure.checkId];
        default:
          return [];
      }
    }),
  ];
  const failureKinds = [
    ...authority.map((failure) => failure.kind),
    ...infrastructure.map((failure) => failure.kind),
    ...semantic.map((failure) => failure.kind),
  ];
  const mismatches = authority.flatMap((failure) =>
    failure.kind === "owner-verification-mismatch" ? [`${failure.checkId}: ${failure.reason}`] : []);
  return diagnostic(
    categories,
    checkIds,
    `Wave completion suite rejected: ${failureKinds.join(", ")}` + detailLines([...mismatches, ...decidedFailureLines(graph, evaluation)]),
  );
}

const detailLines = (lines: readonly string[]): string =>
  lines.length === 0 ? "" : `\n${lines.map((line) => `  - ${line}`).join("\n")}`;

function infrastructureEvaluationDiagnostic(graph: TaskGraph, evaluation: RejectedCompletionSuite): WaveCompletionSuiteDiagnostic {
  const { infrastructure } = rejectionFailures(evaluation);
  return diagnostic(
    ["infrastructure"],
    infrastructure.map((failure) => failure.checkId),
    `Wave completion suite infrastructure failure: ${infrastructure
      .map((failure) => failure.kind)
      .join(", ")}` + detailLines([...timedOutLines(evaluation), ...classLevelErrorLines(evaluation), ...decidedFailureLines(graph, evaluation)]),
  );
}

/** Where the suite's result at this workspace is published, and what is there now. */
type ResultSlot = Readonly<{ path: string; bytes: Uint8Array | null }>;
type UnreadableSlot = Readonly<{ path: string; message: string }>;

function readSlotAt(handle: RunDirHandle, path: string): DomainResult<ResultSlot, UnreadableSlot> {
  const read = handle.readArtifactBytes(path);
  return read.ok
    ? freeze({ ok: true, value: freeze({ path, bytes: read.value }) })
    : freeze({ ok: false, error: freeze({ path, message: read.error.message }) });
}

/** Whether `bytes` are the authorized suite's result, and a check in it ran out of time. */
function holdsTimedOutResult(bytes: Uint8Array, authority: AuthorizedWaveCompletionSuite, expectation: AcceptanceExpectation): boolean {
  const parsed = parsePersistedCompletionResultBytes(bytes, "persisted completion result");
  const evaluation = parsed.kind === "observed" ? evaluateWaveCompletionSuite(authority, parsed.result, expectation) : null;
  return evaluation?.kind === "rejected" && rejectionFailures(evaluation).infrastructure.some(({ kind }) => kind === "timed-out");
}

/** What the paths of every result of the authorized suite at this workspace begin with. */
const resultBase = ({ suiteDigest, workspaceDigest }: AuthorizedWaveCompletionSuite): string => `completion-suites/${suiteDigest}/${workspaceDigest}`;

/**
 * The suite's result slot at this workspace. An engine from before ADR-0200
 * published there also a suite in which a check ran out of time. That result
 * decided nothing and its bytes are never replaced, so a second slot beside it
 * takes the result of the next run.
 */
function readResultSlot(
  handle: RunDirHandle,
  authority: AuthorizedWaveCompletionSuite,
  expectation: AcceptanceExpectation,
): DomainResult<ResultSlot, UnreadableSlot> {
  const slot = readSlotAt(handle, `${resultBase(authority)}.json`);
  return slot.ok && slot.value.bytes !== null && holdsTimedOutResult(slot.value.bytes, authority, expectation)
    ? readSlotAt(handle, `${resultBase(authority)}.after-timeout.json`)
    : slot;
}

/**
 * Where a result whose owner check could not decide is recorded: beside the
 * result slot, named by its own bytes, so the slot stays free for a retry and
 * an identical repeated failure re-publishes the identical record.
 */
function ownerAttemptArtifactPath(authority: AuthorizedWaveCompletionSuite, bytes: readonly number[]): string {
  return `${resultBase(authority)}.owner-infrastructure/${sha256Bytes(Uint8Array.from(bytes))}.json`;
}

function replayCompletionResult(
  bytes: Uint8Array,
  graph: TaskGraph,
  authority: AuthorizedWaveCompletionSuite,
  expectation: AcceptanceExpectation,
): ReplayedCompletionResult {
  const parsed = parsePersistedCompletionResultBytes(bytes, "persisted completion result");
  if (parsed.kind === "unavailable") {
    return freeze({
      kind: "artifact-conflict",
      checkIds: freezeArray([]),
      message: parsed.reason,
    });
  }
  const evaluation = evaluateWaveCompletionSuite(authority, parsed.result, expectation);
  if (evaluation.kind === "accepted") {
    return freeze({ kind: "accepted", receipt: evaluation.receipt });
  }
  const rejectedDiagnostic = evaluationDiagnostic(graph, evaluation);
  const conflict = (): ReplayedCompletionResult => freeze({
    kind: "artifact-conflict",
    checkIds: rejectedDiagnostic.checkIds,
    message: `persisted completion result conflicts with current authority: ${rejectedDiagnostic.message}`,
  });
  // The slot holds only what `publicationSlotOf` sends there: anything else found in it is a conflict.
  return publicationSlotOf(evaluation) === "result-slot"
    ? freeze({ kind: "semantic-rejected", diagnostic: withLintRefusal(rejectedDiagnostic, evaluation, null) })
    : conflict();
}

/**
 * The result's canonical bytes. It is serialised first so that an `undefined`
 * field is dropped as JSON drops it, then parsed as JSON data. A result that
 * does not survive that as JSON data cannot be published, which is an engine
 * defect and not an outcome of the suite.
 */
function canonicalResultBytes(result: WaveCompletionSuiteResult): readonly number[] {
  const wire: unknown = JSON.parse(JSON.stringify(result));
  const json = parseJsonValue(wire, "completion result");
  if (!json.ok) throw new Error(`completion result is not JSON data: ${json.errors.join("; ")}`);
  return freezeArray([...new TextEncoder().encode(canonicalJson(json.value))]);
}

/**
 * Install the receipt, and only the receipt. The Acceptance Freeze it observed
 * is stamped by the completion commit (`commitWaveGateCompletion`), after the
 * advisory decision: until then the contract Task can still be reopened and the
 * frozen paths fixed. The contracts must be the ones the receipt was judged
 * under, or its acceptance expectation no longer describes them.
 */
async function installAcceptedReceipt(
  manager: StateManager,
  graph: TaskGraph,
  receipt: AcceptedWaveCompletionReceipt,
): Promise<void> {
  const expectedContracts = graph.acceptance_contracts;
  await manager.update((locked) => {
    if (!holdsSuiteAuthority(locked, graph, receipt)) {
      throw new Error(`${SUITE_AUTHORITY_CHANGED} before receipt installation`);
    }
    if (!canonicalStructuralEquals(locked.acceptance_contracts, expectedContracts)) {
      throw new Error("protected acceptance contracts changed before receipt installation");
    }
    if (locked.active_wave_completion_suite !== undefined) {
      if (canonicalStructuralEquals(locked.active_wave_completion_suite, receipt)) return locked;
      throw new Error("a conflicting completion receipt already occupies the active Wave authority");
    }
    return { ...locked, active_wave_completion_suite: receipt };
  });
}

async function installAcceptedReceiptAndVerifyWorkspace(
  manager: StateManager,
  graph: TaskGraph,
  receipt: AcceptedWaveCompletionReceipt,
  repositoryRoot: CanonicalRepositoryRoot,
  currentWorkspace: Extract<WaveWorkspaceObservation, { readonly kind: "observed" }>,
): Promise<EnsureWaveCompletionSuiteResult> {
  try {
    await installAcceptedReceipt(manager, graph, receipt);
  } catch (cause) {
    return blocked(currentWorkspace, ["state"], [], describeCause(cause));
  }

  const installedWorkspace = observeCurrentWaveWorkspace(graph, repositoryRoot);
  if (installedWorkspace.kind === "unavailable") {
    return blocked(
      installedWorkspace,
      ["workspace"],
      [],
      `accepted receipt installed but current Wave workspace is unavailable: ${installedWorkspace.reason}`,
    );
  }
  if (installedWorkspace.workspaceDigest !== receipt.workspaceDigest) {
    return blocked(
      installedWorkspace,
      ["workspace"],
      [],
      `accepted receipt became stale after installation: ${receipt.workspaceDigest} -> ${installedWorkspace.workspaceDigest}`,
    );
  }
  return accepted("installed", installedWorkspace);
}

/** What `ensureWaveCompletionSuite` proves before it authorizes the suite. */
type ProvenSuiteInputs = SuiteWorkspace & Readonly<{
  handle: RunDirHandle;
  manager: StateManager;
  graph: ManifestedTaskGraph;
  repositoryRoot: CanonicalRepositoryRoot;
  expectation: AcceptanceExpectation;
  runCompletionCheck: RunCompletionCheck;
  runOwnerVerification: RunOwnerVerification;
  followerPorts: SuiteFollowerPorts;
}>;

/** Everything one suite execution reads, fixed once the suite is authorized: the Wave, where its result is published and who follows it included. */
type SuiteContext = ProvenSuiteInputs & Readonly<{
  wave: number;
  resultPath: string;
  follower: SuiteFollower;
}>;

/**
 * What blocks a suite before it runs: a frozen path drifted, or the code
 * completed Waves settled does not hold to a contract revised since
 * (ADR-0197). Null when neither does. Drift comes first: settled code is
 * judged only by contract files that hold their frozen bytes.
 */
function blockedByContractFiles(repositoryRoot: CanonicalRepositoryRoot, graph: TaskGraph, before: ObservedWorkspace): BlockedSuite | null {
  const contracts = graph.acceptance_contracts ?? [];
  const drift = frozenPathDrift(contracts, observeFrozenDigests(repositoryRoot, frozenPathsToObserve(contracts)));
  if (drift.length > 0) return blocked(before, ["artifact"], [], renderFrozenPathDrift(drift));
  const block = settledSuiteBlock(observeSettledConformance(repositoryRoot, graph));
  return block === null ? null : blocked(before, [block.category], [], block.message);
}

/**
 * Observe, execute, evaluate, publish, and install one modern Wave completion suite.
 * The interface is deliberately deep: callers receive only current workspace
 * authority plus an accepted/rejected disposition, never subprocess details.
 */
export async function ensureWaveCompletionSuite(
  input: EnsureWaveCompletionSuiteInput,
): Promise<EnsureWaveCompletionSuiteResult> {
  const { handle, manager, registration } = input;
  let graph = input.graph;
  const repository = completionRepositoryAuthority(handle, manager);
  if (!repository.ok) {
    const unavailable = freeze({ kind: "unavailable" as const, reason: repository.reason });
    return blocked(unavailable, [repository.category], [], repository.reason);
  }
  const repositoryRoot = repository.repositoryRoot;
  const activeProblem = exactActiveAuthorityProblem(graph, handle, registration);
  if (activeProblem !== null) {
    const current = observeCurrentWaveWorkspace(graph, repositoryRoot);
    return blocked(current, ["authority"], [], activeProblem);
  }

  const observed = observeSuiteWorkspace(graph, repositoryRoot);
  if (!observed.ok) {
    return blocked(observed.error, ["workspace"], [], `current Wave workspace unavailable: ${observed.error.reason}`);
  }
  const { before, digestWithout } = observed.value;
  // `exactActiveAuthorityProblem` proved the registration names this Wave.
  const wave = registration.input.wave;
  if (wave === null) return blocked(before, ["authority"], [], "Wave Gate registration names no Wave");
  const expectation = graphAcceptanceExpectation(graph, wave);
  const unfit = blockedByContractFiles(repositoryRoot, graph, before);
  if (unfit !== null) return unfit;
  if (reusableReceipt(graph, before, expectation) !== null) return accepted("reused", before);

  const stale = graph.active_wave_completion_suite;
  if (stale !== undefined) {
    try {
      await clearStaleReceipt(manager, graph, stale);
    } catch (cause) {
      return blocked(before, ["state"], [], describeCause(cause));
    }
    // The clear proved the locked manifest unchanged; the reload re-proves it.
    const reloaded = parseManifestedTaskGraph(manager.load());
    if (!reloaded.ok) return blocked(before, ["state"], [], reloaded.error);
    graph = reloaded.value;
  }

  return runAuthorizedSuite({
    handle, manager, graph, repositoryRoot, before, digestWithout, expectation,
    runCompletionCheck: input.runCompletionCheck ?? productionRunCompletionCheck,
    runOwnerVerification: input.runOwnerVerification ?? productionRunOwnerVerification,
    followerPorts: input.followerPorts ?? STDERR_FOLLOWER,
  });
}

/** Authorize the Wave's suite, then replay its persisted result or execute it afresh. */
async function runAuthorizedSuite(proven: ProvenSuiteInputs): Promise<EnsureWaveCompletionSuiteResult> {
  const { handle, manager, graph, repositoryRoot, before, expectation } = proven;
  const active = graph.active_wave_gate;
  if (active === undefined) {
    return blocked(before, ["authority"], [], "completion authority disappeared before suite execution");
  }
  const authorized = authorizeGraphCompletionSuite(graph, before.workspaceDigest);
  if (!authorized.ok) {
    return blocked(before, ["authority"], [], authorized.error.errors.join("; "));
  }
  const slot = readResultSlot(handle, authorized.value, expectation);
  if (!slot.ok) {
    return blocked(
      before,
      ["artifact"],
      [],
      `completion result artifact ${slot.error.path} is occupied but unreadable: ${slot.error.message}`,
    );
  }
  const { path: resultPath, bytes } = slot.value;
  if (bytes === null) {
    const follower = followSuite(authorized.value, proven.followerPorts);
    return executeSuite(freeze({ ...proven, wave: active.wave, resultPath, follower }), authorized.value);
  }
  const replayed = replayCompletionResult(bytes, graph, authorized.value, expectation);
  if (replayed.kind === "accepted") {
    return installAcceptedReceiptAndVerifyWorkspace(manager, graph, replayed.receipt, repositoryRoot, before);
  }
  if (replayed.kind === "semantic-rejected") {
    const { categories, checkIds, message } = replayed.diagnostic;
    return blocked(before, categories, checkIds, message);
  }
  return blocked(before, ["artifact"], replayed.checkIds, `${resultPath}: ${replayed.message}`);
}

/**
 * The suite's checks, run outside the protected-state lock, the result they
 * observed, and the class-level errors their reports hold (ADR-0111).
 */
type ExecutedSuite = Readonly<{
  result: WaveCompletionSuiteResult;
  lintRefusal: string | null;
  classLevel: readonly ClassLevelErrorFailure[];
  inputs: readonly CheckInput[];
}>;

/**
 * Run every authorized check against an unchanged workspace: the reserved
 * lint, the project checks a recorded pass does not answer (ADR-0194), and the
 * owner check when the suite authorizes it.
 */
async function runSuiteChecks(
  context: SuiteContext,
  authorized: AuthorizedWaveCompletionSuite,
): Promise<DomainResult<ExecutedSuite, EnsureWaveCompletionSuiteResult>> {
  const { graph, repositoryRoot, before, expectation, wave } = context;
  const inputs = checkInputs(authorized, graph.acceptance_contracts ?? [], context.digestWithout);
  const passes = graph.completion_check_passes ?? [];
  const answered = answeredResults(passes, inputs, reportsOnDisk(repositoryRoot, passes.map(({ report }) => report)));
  const lint = await context.follower.run(lintCheckId(), () => observedLintResult(graph, wave, repositoryRoot), ({ result }) => result.outcome);
  const projectChecks = authorized.checks.filter((check): check is ProjectCommandCheck => check.kind === "project-command");
  const projectResults = await executeProjectChecks(projectChecks, answered, context);
  if (!projectResults.ok) {
    return freeze({ ok: false, error: blocked(
      before,
      ["infrastructure"],
      [projectResults.checkId],
      `completion check ${projectResults.checkId} infrastructure failure: ${projectResults.message}`,
    ) });
  }
  const owner = await observeOwnerCheck(context, authorized);
  const drift = unchangedWorkspace(graph, repositoryRoot, before);
  if (drift !== null) return freeze({ ok: false, error: drift });
  const reports = readBackReports(repositoryRoot, projectResults.results);
  const acceptance = observeAcceptance(expectation, reports);
  const parsedResult = parseWaveCompletionSuiteResult({
    kind: "wave-completion-suite-result",
    runId: authorized.runId,
    wave: authorized.wave,
    revision: authorized.revision,
    authorityDigest: authorized.authorityDigest,
    manifestDigest: authorized.manifestDigest,
    suiteDigest: authorized.suiteDigest,
    workspaceDigest: authorized.workspaceDigest,
    checks: freezeArray([lint.result, ...(owner === null ? [] : [owner.result]), ...projectResults.results]),
    ...(acceptance === undefined ? {} : { acceptance }),
    ...(owner === null ? {} : { ownerVerification: owner.observation }),
  });
  if (!parsedResult.ok) return freeze({ ok: false, error: blocked(before, ["authority"], [], parsedResult.error.errors.join("; ")) });
  return freeze({ ok: true, value: freeze({
    result: parsedResult.value, lintRefusal: lint.refusal, classLevel: observeClassLevelErrors(reports), inputs,
  }) });
}

/**
 * The workspace after the checks ran must be the very workspace they were
 * authorized for: null when it is, else the blocked result naming the drift
 * or why the workspace could not be observed.
 */
function unchangedWorkspace(
  graph: TaskGraph,
  repositoryRoot: CanonicalRepositoryRoot,
  before: ObservedWorkspace,
): EnsureWaveCompletionSuiteResult | null {
  const after = observeCurrentWaveWorkspace(graph, repositoryRoot);
  if (after.kind === "unavailable") {
    return blocked(after, ["workspace"], [], `post-suite Wave workspace unavailable: ${after.reason}`);
  }
  return after.workspaceDigest === before.workspaceDigest
    ? null
    : blocked(
        after,
        ["workspace"],
        [],
        `Wave workspace drifted during completion checks: ${before.workspaceDigest} -> ${after.workspaceDigest}`,
      );
}

/** Publish the result bytes at `relativePath` in the Run Directory; null on success, else why publication failed. */
async function publishResult(handle: RunDirHandle, relativePath: string, bytes: readonly number[]): Promise<string | null> {
  const published = await handle.publishArtifactSet([{ relativePath, bytes }]);
  return published.ok ? null : `completion result artifact publication failed: ${published.error.message}`;
}

/**
 * Execute, evaluate and publish the suite, then install an accepted receipt.
 * The result slot holds every terminal result, accepted or rejected; only a
 * rejection whose sole failures are the owner check's undecided findings
 * (`owner-undecided`) is published as an attempt record beside the slot: the
 * evidence persists, and a retry at the same workspace runs the check again.
 * A rejection beside a report's class-level errors is infrastructure
 * (`withClassLevelErrors`): it is never published, so `resume` runs the suite
 * again once the class's environment is fixed (ADR-0111). So is one with a
 * check that ran out of time, which decided nothing (ADR-0200). Accepted or
 * rejected, each clean pass of a reusable check that the suite holds nothing
 * against (`passesAfter`) is recorded, so a later suite need not repeat a check
 * that nothing changed since could affect (ADR-0194).
 */
async function executeSuite(
  context: SuiteContext,
  authorized: AuthorizedWaveCompletionSuite,
): Promise<EnsureWaveCompletionSuiteResult> {
  const { handle, manager, graph, repositoryRoot, before, expectation, resultPath } = context;
  const executed = await runSuiteChecks(context, authorized);
  if (!executed.ok) return executed.error;
  const { result, lintRefusal, classLevel, inputs } = executed.value;
  const evaluation = evaluateWaveCompletionSuite(authorized, result, expectation);
  const unrecorded = await recordPasses(context, authorized, passesAfter({ runId: authorized.runId, inputs, results: result.checks, evaluation, classLevel }));
  if (evaluation.kind === "rejected") {
    return alsoUnrecorded(await rejectSuite(context, authorized, withClassLevelErrors(evaluation, classLevel), result, lintRefusal), unrecorded);
  }
  if (unrecorded !== null) return blocked(before, ["state"], [], unrecorded);
  const failed = await publishResult(handle, resultPath, canonicalResultBytes(result));
  if (failed !== null) return blocked(before, ["artifact"], [], failed);
  return installAcceptedReceiptAndVerifyWorkspace(manager, graph, evaluation.receipt, repositoryRoot, before);
}

/** Block on a rejected result, publishing it first where its cause says it belongs. */
async function rejectSuite(
  context: SuiteContext,
  authorized: AuthorizedWaveCompletionSuite,
  rejection: RejectedCompletionSuite,
  result: WaveCompletionSuiteResult,
  lintRefusal: string | null,
): Promise<BlockedSuite> {
  const { handle, graph, before, resultPath } = context;
  const shown = rejection.cause === "infrastructure" ? infrastructureEvaluationDiagnostic(graph, rejection) : evaluationDiagnostic(graph, rejection);
  const { categories, checkIds, message } = withLintRefusal(shown, rejection, lintRefusal);
  const rejected = blocked(before, categories, checkIds, message);
  const slot = publicationSlotOf(rejection);
  if (slot === "none") return rejected;
  const bytes = canonicalResultBytes(result);
  const destination = slot === "owner-attempt" ? ownerAttemptArtifactPath(authorized, bytes) : resultPath;
  const failed = await publishResult(handle, destination, bytes);
  return failed === null ? rejected : blocked(before, ["artifact"], [], failed);
}
