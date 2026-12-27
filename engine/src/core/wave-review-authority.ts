import { match } from "ts-pattern";
import { sha256Hex } from "./digest";
import { rejudgeClaimsOf } from "./spec-rejudgement";
import type {
  Finding,
  ReviewRun,
  Task,
  TaskGraph,
  WaveSpecCheckDocumentAuthority,
  WaveReviewEpochAuthority,
  WaveSpecCheckDocumentsAuthority,
} from "../types";
export type { WaveSpecCheckDocumentAuthority, WaveSpecCheckDocumentsAuthority } from "../types";
import { parseStoredFindings } from "./findings";
import {
  frozenRedThenGreenEra,
  parseTaskProof,
  parseTaskTestResult,
  type ProofTestResult,
  type TaskProof,
} from "./proof-obligations";
import {
  classifyReviewChange,
  reviewedScopeClass,
  type ReviewChange,
  type ReviewChangeSide,
  type ReviewedScopeClass,
} from "./review-change";
import { DEFAULT_TEST_FILE_SUFFIXES } from "./test-file-classification";
import { buildContextPacket, buildReviewerContextPacket, encodeByteSection, type ByteSection, type ContextPacket } from "./context-packets";
import { parseWaveReviewerProtocolDescriptor, waveRequestProtocol, type ReviewerProtocolDescriptor } from "./reviewer-contract";
import {
  issuedRoles,
  issuedTaskReview,
  registeredCarry,
  registeredIssuance,
  waveReviewCarryOf,
  type TaskIssuance,
} from "./wave-review-carry-plan";
import type { RegisteredReviewerProtocol, WaveReviewIssuancePlan } from "./wave-gate-program";
import type { SubjectDigest } from "./findings-shape";
import { subjectDigestOf } from "./review-subject";
import { taskRolePolicy, type TaskRolePolicy } from "./distill-task";
import {
  BASE_WAVE_REVIEW_AGENTS,
  carriesTestCoverage,
  isWaveReviewRole,
  parseWaveReviewRoster,
  waveReviewRoster,
  type ArchitectureLensReasons,
  type TestCoverageReason,
  type IssuedWaveReviewRoster,
  type WaveReviewRole,
  type WaveReviewRoster,
} from "./agent-catalog-projections";
import {
  AGENT_REQUIRED_SKILLS,
  canonicalRecord,
  isNonEmpty,
  mintAgentRequestAuthority,
  parseArtifactDigest,
  canonicalStructuralEquals,
  parseOrchestrationRunId,
  parseRequestId,
  parseSlotId,
  type ArtifactDigest,
  type DomainResult,
  type InitialSpawnRequestInput,
  type MintedAgentRequestAuthority,
  type OrchestrationRunId,
} from "./orchestration-contract";
import { admitReviewedWorkspace, type ReviewedArtifact, type ReviewedWorkspaceObservation } from "./reviewed-workspace";
import { issuedPriorFindings } from "./advisory-disposition";
import { CITABLE_REQUIREMENTS_SECTION, renderCitableRequirements } from "./citable-source";
import { waveFrozenSource, WAVE_FROZEN_SOURCE_SECTION } from "./wave-frozen-source";
import { taskOwnerDuty } from "./owner-verification/obligations";
import { isOwnerMapRole, OWNER_MAP_SECTION, renderOwnerMapSection } from "./owner-verification/owner-map";
import type { OwnerObligation } from "./owner-verification/types";
import {
  CONTRACT_SURFACE_SECTION,
  isContractSurfaceRole,
  renderContractSurfaceSection,
  reviewedContractSurfaces,
  type ReviewedContractSurface,
} from "./contract-surface-section";
import { DECIDED_ADVISORIES_SECTION, renderDecidedAdvisories } from "./decided-advisories-section";
import { renderSettledTypesNotice, settledTypesSections } from "./settled-types-notice";
import {
  projectRequirementCoverage,
  renderRequirementCoverage,
  settledFloorOf,
  unprojectedFloor,
  specIndexDigest,
  specIndexPath,
  traceRoleOf,
  type CoverageTask,
  type RecordedHash,
  type SettledFloor,
  type SpecIndexAvailability,
} from "./requirement-coverage";
export type { SpecIndexAvailability } from "./requirement-coverage";
import { parseSpecContentHash } from "./parse-spec";

/**
 * One spec-check observation: the serializable document authority together with
 * the Spec Index projected from the very bytes its digest names.
 *
 * The shell produces both from a single read. `prepareWaveReviewBatch` proves
 * byte pairing for both successful and failed parses: every bytes-backed Spec
 * Index outcome carries the digest compared with document authority. Only
 * no-byte outcomes remain digest-less. Declared where the consumer lives and
 * re-exported by the shell producer so the contract has exactly one owner.
 */
export type WaveSpecCheckObservation = Readonly<{
  authority: WaveSpecCheckDocumentsAuthority;
  specIndex: SpecIndexAvailability;
}>;

export type WaveReviewRegistrationAuthority = Readonly<{
  kind: "wave-gate";
  input: Readonly<{ wave: number }>;
  taskIds: readonly string[];
  authorityDigest: string;
}> & WaveReviewIssuancePlan & RegisteredReviewerProtocol;

/**
 * The exact reviewed scope of one Task: its declared and modified paths,
 * de-duplicated and in default sort order. Batch preparation, the locked
 * install and reviewer slot membership each compare this against a persisted
 * protocol scope, so the rule has this one definition.
 */
export function taskReviewScope(task: Pick<Task, "file_list" | "files_modified">): readonly string[] {
  return [...new Set([...(task.file_list ?? []), ...(task.files_modified ?? [])])].sort();
}

/** {@link taskReviewScope} of the Task as its issued Context Packet states it: what an issued Wave subject is scoped to. */
export const issuedTaskReviewScope = ({ declaredFiles, modifiedFiles }: Readonly<{
  declaredFiles: readonly string[]; modifiedFiles: readonly string[];
}>): readonly string[] => Object.freeze(taskReviewScope({ file_list: [...declaredFiles], files_modified: [...modifiedFiles] }));

/**
 * The test-file suffixes a Wave review classes reviewed files by: the graph's
 * frozen Test-File Classification, or the engine default for a graph frozen
 * without one. Read only by the two classifications below, so no caller can
 * class a Wave Task's files by other suffixes.
 */
function reviewTestFileSuffixes(graph: Pick<TaskGraph, "verification_manifest">): readonly string[] {
  const era = frozenRedThenGreenEra(graph.verification_manifest);
  return era.kind === "owed-if-new-tests" ? era.testFiles.suffixes : DEFAULT_TEST_FILE_SUFFIXES;
}

/**
 * What `task`'s whole review scope holds (ADR-0114), classed by the graph's
 * frozen Test-File Classification: the roster derivation's one reading of it.
 */
export function reviewedScopeClassOf(
  graph: Pick<TaskGraph, "verification_manifest">,
  task: Pick<Task, "file_list" | "files_modified">,
): ReviewedScopeClass {
  return reviewedScopeClass({ paths: taskReviewScope(task), testFileSuffixes: reviewTestFileSuffixes(graph) });
}

/**
 * The Change Class (ADR-0094) between a re-reviewed Task's basis and now,
 * classed by the same frozen Test-File Classification as its roster, so a
 * first review and a re-review class each file the same way (ADR-0114).
 */
export function reviewChangeOf(
  graph: Pick<TaskGraph, "verification_manifest">,
  before: ReviewChangeSide,
  after: ReviewChangeSide,
): ReviewChange {
  return classifyReviewChange(before, after, reviewTestFileSuffixes(graph));
}

/**
 * Which priors `waveReviewPriorFindings` selects:
 * - `installed`: the priors the Task's installed Review Run issued, kept
 *   exactly; with no run installed, a fresh issuance's. The batch epoch, the
 *   Review Packet and the Review Run install read this.
 * - `fresh`: a fresh issuance's over the bytes, whatever run is installed. A
 *   restart's carry check compares an installed run's priors against it.
 */
export type PriorFindingBasis = "installed" | "fresh";

/** The prior Findings a Wave review is issued, and their ids in the same order. */
export type WaveReviewPriors = Readonly<{ findings: readonly Finding[]; ids: readonly string[] }>;

/**
 * The prior Findings a Wave review of `task` carries over `artifacts`, its
 * reviewed bytes (ADR-0090). Every site that issues or compares a Review
 * Run's priors reads this one selector, so the priors a reviewer is shown are
 * the ones its run requires it to assess, and a carried run is judged against
 * the set a fresh issuance would select. A fresh issuance is
 * `issuedPriorFindings`, so it holds an advisory a reopening was for even
 * when it had been deferred or dismissed (ADR-0176).
 */
export function waveReviewPriorFindings(
  graph: Pick<TaskGraph, "advisory_dispositions" | "task_reopening_history">,
  task: Task,
  artifacts: readonly ReviewedArtifact[],
  basis: PriorFindingBasis,
): WaveReviewPriors {
  const run = task.review_run;
  const findings = basis === "fresh" || run === undefined
    ? issuedPriorFindings(graph, task, artifacts)
    : (task.findings ?? []).filter(({ id }) => run.prior_finding_ids.includes(id));
  return Object.freeze({ findings: Object.freeze(findings), ids: Object.freeze(findings.map(({ id }) => id)) });
}

/** The Wave review packet section labels; spec-check reads both by name. */
export const WAVE_REVIEW_AUTHORITY_SECTION = "wave-review-authority";
export const REQUIREMENT_COVERAGE_SECTION = "requirement-coverage";

/** Exact protected snapshot identity used by publication and locked install. */
export function waveGateAuthorityDigest(
  wave: number,
  taskIds: readonly string[],
  graph: TaskGraph,
): string {
  return sha256Hex(JSON.stringify({ wave, taskIds, graph }));
}

export type WaveTaskRunAuthority = Readonly<{
  taskId: string;
  generation: number;
  packetId: ArtifactDigest;
  /** Existing batch epoch identity for reviewer-slot authority. */
  headSha: ArtifactDigest;
  /** Exact declared-workspace byte snapshot for completion integrity. */
  workspaceHeadSha?: ArtifactDigest;
}>;

/** One subject of a Wave review batch: the Wave's spec-check, or one reviewer
 *  role on one registered Task. */
export type WaveReviewSubject =
  | Readonly<{ role: "spec-check-invoker"; taskId: null }>
  | Readonly<{ role: WaveReviewRole; taskId: string }>;

/** One reviewed registered Task with its ordered Wave review roster. */
export type WaveTaskReviewRoster = Readonly<{ taskId: string; roster: WaveReviewRoster }>;

/**
 * The roles one reviewed Task's Review Packet issues in a batch, in roster
 * order: its whole roster, or the part a restart did not carry (ADR-0089).
 */
export type WaveTaskIssuedRoles = Readonly<{ taskId: string; roster: readonly [WaveReviewRole, ...WaveReviewRole[]] }>;

/**
 * A Wave Task that owes no Wave review, and why. Closed: a Distill Task is the
 * one exemption (ADR-0068 §6). Its Wave siblings' Review Packets read current
 * bytes, so they already review the distilled code; a packet of its own would
 * be the whole Wave's diff a second time.
 */
export type WaveReviewExempt = Readonly<{ kind: "exempt"; reason: NonNullable<TaskRolePolicy["waveReviewExemption"]> }>;

/**
 * The Wave review one Task owes: its ordered roster, or the explicit
 * exemption. "No reviewers" is never an empty roster, so nothing can issue,
 * collect or settle a zero-reviewer Review Run by accident. Both arms are
 * tagged; a persisted Review Run keeps the bare roster (`expected_agents`).
 */
export type WaveTaskReview = Readonly<{ kind: "roster"; roster: WaveReviewRoster }> | WaveReviewExempt;

/** What Wave review reads of a Task: its role's identity and its stored review status. */
type WaveReviewedTask = Pick<Task, "agent" | "review_status">;

/**
 * Where one Task stands in its Wave's review: reviewed, with whether the gate
 * still waits for its review evidence (its review has neither passed nor
 * blocked), or exempt, with the reason. An exempt Task is never outstanding,
 * whatever its stored `review_status`.
 */
export type WaveReviewStanding =
  | Readonly<{ kind: "reviewed"; outstanding: boolean }>
  | WaveReviewExempt;

/**
 * The one Wave-review rule for a single Task (`TaskRolePolicy` names the
 * exemption). The roster derivation, the completion write and every renderer
 * of one Task's review line ask here.
 */
export function waveReviewStanding(task: WaveReviewedTask): WaveReviewStanding {
  const reason = taskRolePolicy(task).waveReviewExemption;
  return Object.freeze(reason === null
    ? { kind: "reviewed", outstanding: task.review_status !== "passed" && task.review_status !== "blocked" }
    : { kind: "exempt", reason });
}

/**
 * A Wave's Tasks as its review sees them, each list in the order given:
 * - `reviewed`: the Tasks a Review Packet, a reviewed workspace and an
 *   accepted review exist for;
 * - `outstanding`: those of them whose review evidence the gate still waits
 *   for;
 * - `exempt`: the Tasks that owe no review, each with why.
 * Every Task is in exactly one of `reviewed` and `exempt`.
 */
export type WaveReviewView<T> = Readonly<{
  reviewed: readonly T[];
  outstanding: readonly T[];
  exempt: readonly Readonly<{ task: T; exemption: WaveReviewExempt }>[];
}>;

/**
 * The Wave-review view of `tasks`. Gate checks, drivers and renderers that
 * read review state of more than one Task read it through this view, so none
 * can wait on, observe or count a Task that is never reviewed.
 */
export function waveReviewView<T extends WaveReviewedTask>(tasks: readonly T[]): WaveReviewView<T> {
  const standings = tasks.map((task) => ({ task, standing: waveReviewStanding(task) }));
  return Object.freeze({
    reviewed: Object.freeze(standings.flatMap(({ task, standing }) => (standing.kind === "reviewed" ? [task] : []))),
    outstanding: Object.freeze(standings.flatMap(({ task, standing }) =>
      (standing.kind === "reviewed" && standing.outstanding ? [task] : []))),
    exempt: Object.freeze(standings.flatMap(({ task, standing }) =>
      (standing.kind === "exempt" ? [Object.freeze({ task, exemption: standing })] : []))),
  });
}

/**
 * The owner obligations a Wave reviewer packet for `task` carries as its
 * owner map (plan AD-9), and so the one home of owner-map presence: only a
 * schema-2 Wave, and only the obligations INV-3's owner says the Task's file
 * list touches (an unstamped graph touches nothing). Packet issuance renders
 * exactly these; the roster derivation below reads their presence as one of
 * the two reasons for the architecture lens.
 */
function ownerMapObligations(graph: TaskGraph, schemaVersion: 1 | 2, task: Task): readonly OwnerObligation[] {
  return schemaVersion === 2 ? taskOwnerDuty(graph, task.file_list ?? []).touched : [];
}

/**
 * What the roster derivation reads of the Review Run installed on a Task, if
 * one is: the roster it was issued and, when it was narrowed (ADR-0094), the
 * derived roster it was narrowed from.
 */
type InstalledReviewRoster =
  | (Pick<ReviewRun, "expected_agents"> & Readonly<{ narrowing?: Readonly<{ from: readonly string[] }> }>)
  | undefined;

/**
 * The derived roster the installed Review Run was issued from: the roster its
 * narrowing names as `from`, or else its whole roster. Null when no run is
 * installed or the run names no derived roster.
 */
function installedDerivedRoster(installed: InstalledReviewRoster): WaveReviewRoster | null {
  return installed === undefined ? null : parseWaveReviewRoster(installed.narrowing?.from ?? installed.expected_agents);
}

/**
 * Why `task`'s review owes test coverage (ADR-0114), or null when it owes
 * none: its reviewed scope holds a source or test file (`reviewedScopeClassOf`),
 * or its installed Review Run was derived with `pr-test-analyzer` on the
 * roster. A run derives that roster under this rule only when the scope owes
 * it, so the second reason holds only for a run installed before the rule: it
 * keeps the roster it was issued and settles as issued.
 */
function testCoverageReason(graph: TaskGraph, task: Task, installed: InstalledReviewRoster): TestCoverageReason | null {
  if (reviewedScopeClassOf(graph, task) === "behaviour") return "scope-holds-behaviour";
  const issuedFrom = installedDerivedRoster(installed);
  return issuedFrom !== null && carriesTestCoverage(issuedFrom) ? "pre-rule-run-issued-with-it" : null;
}

/**
 * What a Task's installed Review Run says about the contract-surface reason
 * (ADR-0069 §5):
 * - `derive`: no run is installed, or its roster cannot say whether its
 *   packets carried the surface; the surface is derived from the stamped
 *   contracts as usual.
 * - `issued-without-surface`: the run names the base five while no other
 *   reason puts the architecture reviewer on the roster, so it was issued
 *   before the Task's review carried the surface. It keeps that roster and
 *   those packets, and settles as issued.
 */
export type InstalledContractSurface =
  | Readonly<{ kind: "derive" }>
  | Readonly<{ kind: "issued-without-surface" }>;

const DERIVE_CONTRACT_SURFACE: InstalledContractSurface = Object.freeze({ kind: "derive" });
const ISSUED_WITHOUT_CONTRACT_SURFACE: InstalledContractSurface = Object.freeze({ kind: "issued-without-surface" });

/**
 * The one reading of an installed Review Run for the contract-surface reason.
 * `otherReasons` are the Task's architecture-lens reasons except the contract
 * surface itself. When one holds, the run's roster is six with or without the
 * surface, so it cannot tell the two apart (ADR-0069's owner-mapped known
 * limit) and the surface is derived.
 */
export function installedContractSurface(
  installed: InstalledReviewRoster,
  otherReasons: Omit<ArchitectureLensReasons, "contractSurface">,
): InstalledContractSurface {
  if (installed === undefined || otherReasons.ownerMap) return DERIVE_CONTRACT_SURFACE;
  return canonicalStructuralEquals(installed.expected_agents, BASE_WAVE_REVIEW_AGENTS)
    ? ISSUED_WITHOUT_CONTRACT_SURFACE
    : DERIVE_CONTRACT_SURFACE;
}

/**
 * The contract surfaces a Wave reviewer packet for `task` carries (ADR-0069),
 * and so the one home of contract-surface presence: only a schema-2 Wave, and
 * only the surfaces `reviewedContractSurfaces` says the Task writes, unless
 * the installed Review Run was issued without them (`installedContractSurface`).
 */
function contractSurfacesReviewed(
  graph: TaskGraph,
  schemaVersion: 1 | 2,
  task: Task,
  installed: InstalledContractSurface,
): readonly ReviewedContractSurface[] {
  if (schemaVersion !== 2 || installed.kind === "issued-without-surface") return [];
  return reviewedContractSurfaces(graph.acceptance_contracts ?? [], graph.export_bindings ?? [], task.id);
}

/**
 * One reviewed Task's roster together with the two packet sections whose
 * presence picked it: the owner-map obligations it touches and the contract
 * surfaces it writes.
 */
type WaveTaskReviewDerivation = WaveTaskReviewRoster & Readonly<{
  ownerMap: readonly OwnerObligation[];
  contractSurfaces: readonly ReviewedContractSurface[];
}>;

/**
 * The one presence-to-roster derivation (FR-022, ADR-0047, ADR-0069, ADR-0114)
 * of a reviewed Task: the base five, less `pr-test-analyzer` when the Task's
 * reviewed scope holds only documents (`testCoverageReason`), plus
 * `architecture-tech-lead` appended last when the Task's packets carry the
 * owner map or a contract surface. Issuance renders both sections from this
 * same result, so a section and the roster cannot disagree.
 */
function waveTaskReviewDerivation(
  graph: TaskGraph,
  schemaVersion: 1 | 2,
  task: Task,
  installed: InstalledReviewRoster,
): WaveTaskReviewDerivation {
  const ownerMap = ownerMapObligations(graph, schemaVersion, task);
  const ownerMapped = isNonEmpty(ownerMap);
  const contractSurfaces = contractSurfacesReviewed(
    graph, schemaVersion, task, installedContractSurface(installed, { ownerMap: ownerMapped }));
  return Object.freeze({
    taskId: task.id,
    roster: waveReviewRoster({
      ownerMap: ownerMapped,
      contractSurface: isNonEmpty(contractSurfaces),
      testCoverage: testCoverageReason(graph, task, installed),
    }),
    ownerMap,
    contractSurfaces,
  });
}

/** A Wave Task's review against a given installed Review Run: its roster, or its exemption. */
function waveTaskReview(graph: TaskGraph, schemaVersion: 1 | 2, task: Task, installed: InstalledReviewRoster): WaveTaskReview {
  const standing = waveReviewStanding(task);
  return standing.kind === "exempt"
    ? standing
    : Object.freeze({ kind: "roster", roster: waveTaskReviewDerivation(graph, schemaVersion, task, installed).roster });
}

/**
 * A Wave Task's review: its ordered reviewer roster, or its exemption.
 * Issuance, the locked install and every later roster comparison
 * (`waveRunRosterProblem`, completed-protocol verification) derive it here
 * from protected state. The only persisted roster it reads is the Task's own
 * installed Review Run, and only as `contractSurfacesReviewed` says.
 */
export function waveTaskReviewRoster(graph: TaskGraph, schemaVersion: 1 | 2, task: Task): WaveTaskReview {
  return waveTaskReview(graph, schemaVersion, task, task.review_run);
}

/**
 * A reviewed Task's review as its packets are built from it: the roster with
 * the owner-map obligations and contract surfaces that picked it.
 */
export type DerivedWaveTaskReview = Readonly<{ kind: "roster" }> & WaveTaskReviewDerivation;

/**
 * A Wave Task's review with what derived its roster, or its exemption: the
 * one derivation the carry rule and the locked install read both the roster
 * and the Subject Digest from, so neither derives it twice. Like
 * `waveTaskReviewRoster`, it reads the Task's installed Review Run.
 */
export function derivedWaveTaskReview(graph: TaskGraph, schemaVersion: 1 | 2, task: Task): DerivedWaveTaskReview | WaveReviewExempt {
  const standing = waveReviewStanding(task);
  return standing.kind === "exempt"
    ? standing
    : Object.freeze({ kind: "roster" as const, ...waveTaskReviewDerivation(graph, schemaVersion, task, task.review_run) });
}

/**
 * The Subject Digest of one reviewed Task (ADR-0091): the digest of everything
 * a Wave reviewer packet for it presents except its Findings. That is the
 * reviewer protocol and the roster, the Task's identity, description, plan
 * context, Requirement anchors and contributions, declared and modified files,
 * Review Generation, proof and test result, the owner-map obligations and
 * contract surfaces its packets carry with the plan file they cite, the
 * settled-types notice, and the reviewed workspace scope and head the frozen
 * source is read from. The notice is left out while there is none, so an
 * acceptance sealed before it existed keeps its digest (ADR-0169). Of the plan
 * it covers the path only: the digest of the plan's bytes is sealed beside
 * this one (`ReviewSeal`), so a refusal can name the plan. The install records it on the Review Run, and an acceptance seals it with its
 * Findings (`acceptedSubjectDigest`); a carry is admissible only while it is
 * unchanged. `review` is the Task's `derivedWaveTaskReview`, the derivation
 * its packets are built from.
 */
export function waveTaskSubjectDigest(
  graph: Pick<TaskGraph, "plan_file" | "acceptance_contracts">,
  task: Task,
  review: DerivedWaveTaskReview,
  protocol: ReviewerProtocolDescriptor,
  bytes: Readonly<{ scope: readonly string[]; headSha: string }>,
): SubjectDigest {
  const settledTypes = renderSettledTypesNotice(graph.acceptance_contracts ?? []);
  return subjectDigestOf({
    protocol,
    roster: review.roster,
    task: {
      id: task.id,
      agent: task.agent,
      description: task.description,
      planContext: task.plan_context ?? null,
      specAnchors: task.spec_anchors ?? [],
      specContributions: task.spec_contributions ?? [],
      declaredFiles: task.file_list ?? [],
      modifiedFiles: task.files_modified ?? [],
      reviewGeneration: task.review_generation ?? 0,
      proof: task.proof,
      testResult: task.test_result ?? null,
    },
    planFile: graph.plan_file ?? null,
    ownerMap: review.ownerMap,
    contractSurfaces: review.contractSurfaces,
    ...(settledTypes === null ? {} : { settledTypes }),
    workspace: { scope: bytes.scope, headSha: bytes.headSha },
  });
}

/**
 * Every reviewed registered Task's roster, in registration order; an exempt
 * Task contributes none. Refuses a Task the graph no longer holds.
 */
export function waveTaskReviewRosters(
  graph: TaskGraph,
  schemaVersion: 1 | 2,
  taskIds: readonly string[],
): DomainResult<readonly WaveTaskReviewRoster[], string> {
  const rosters: WaveTaskReviewRoster[] = [];
  for (const taskId of taskIds) {
    const task = graph.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined) return { ok: false, error: `registered Wave Task ${taskId} disappeared` };
    const review = waveTaskReviewRoster(graph, schemaVersion, task);
    if (review.kind === "roster") rosters.push(Object.freeze({ taskId, roster: review.roster }));
  }
  return { ok: true, value: Object.freeze(rosters) };
}

/**
 * Why a persisted Review Run does not carry its Task's exact issued roster:
 * its `expected_agents` differ, its slot authority is missing or does not
 * bind that roster's agents in order, one slot per agent, or the Task is
 * exempt from Wave review and may carry no Review Run at all.
 */
export type WaveRunRosterProblem =
  | Readonly<{ kind: "expected-agents-differ" | "slot-authority-differs"; taskId: string; roster: IssuedWaveReviewRoster }>
  | Readonly<{ kind: "task-exempt"; taskId: string; exemption: WaveReviewExempt }>;

/**
 * The one roster-versus-persisted-run check. Slot membership, exhausted-run
 * restart, the locked install's replay and reviewer retries all ask this, so
 * a run settles only with the roster the engine issues it now: the review
 * `issuance` makes of the derived roster (`issuedTaskReview`, ADR-0094). A
 * caller holding the registration passes `registeredIssuance`; slot
 * membership, which holds only the installed run, passes `runIssuance` (the
 * epoch the run is bound to commits to the registration's). A run whose
 * recorded narrowing is missing or does not fit its roster is compared with
 * the whole roster, and so refused.
 */
export function waveRunRosterProblem(
  graph: TaskGraph,
  schemaVersion: 1 | 2,
  task: Task,
  run: NonNullable<InstalledReviewRoster> & Pick<ReviewRun, "slot_authority">,
  issuance: TaskIssuance,
): WaveRunRosterProblem | null {
  const review = waveTaskReview(graph, schemaVersion, task, run);
  if (review.kind === "exempt") return Object.freeze({ kind: "task-exempt", taskId: task.id, exemption: review });
  const { roster } = issuedTaskReview(review.roster, issuance);
  if (!canonicalStructuralEquals(run.expected_agents, roster)) {
    return Object.freeze({ kind: "expected-agents-differ", taskId: task.id, roster });
  }
  const slots = run.slot_authority;
  if (slots === undefined || slots.length !== roster.length ||
      roster.some((agent, index) => slots[index]?.agent !== agent)) {
    return Object.freeze({ kind: "slot-authority-differs", taskId: task.id, roster });
  }
  return null;
}

/**
 * The canonical order of a Wave review batch, and its only definition:
 * spec-check first, then every reviewed registered Task in registration
 * order, each with every role of its own roster in roster order. Request issuance,
 * persisted batch recovery and spawn-task labelling all read this order.
 */
export function waveReviewSubjects(rosters: readonly WaveTaskIssuedRoles[]): readonly WaveReviewSubject[] {
  return Object.freeze([
    Object.freeze({ role: "spec-check-invoker" as const, taskId: null }),
    ...rosters.flatMap(({ taskId, roster }) => roster.map((role) => Object.freeze({ role, taskId }))),
  ]);
}

/**
 * The roles a run actually issues for each reviewed Task: its derived roster
 * narrowed as the registration's narrowed review states (ADR-0094), less the
 * slots the registration's carry plan carries (ADR-0089, ADR-0091), and no
 * entry at all for a Task whose whole roster carries. With neither it is
 * `rosters` itself, so every subject, slot and request keeps its identity.
 */
export function issuedWaveReviewRosters(
  rosters: readonly WaveTaskReviewRoster[],
  plan: WaveReviewIssuancePlan,
): readonly WaveTaskIssuedRoles[] {
  const carry = registeredCarry(plan);
  if (carry === undefined && plan.narrowedReviews === undefined) return rosters;
  return Object.freeze(rosters.flatMap(({ taskId, roster }): readonly WaveTaskIssuedRoles[] => {
    const issued = issuedRoles<WaveReviewRole>(issuedTaskReview(roster, registeredIssuance(plan, taskId)).roster, waveReviewCarryOf(carry, taskId));
    return isNonEmpty(issued) ? [Object.freeze({ taskId, roster: issued })] : [];
  }));
}

/** One registered narrowing a Task's derived roster no longer fits, so the Task is reviewed in full. */
export type WidenedNarrowing = Readonly<{ taskId: string; from: readonly string[]; derived: WaveReviewRoster }>;

/**
 * Every narrowed review `plan` registered whose Task is now issued its whole
 * roster (ADR-0094): the shell reports each one, so a voided narrowing is
 * never silent. A Task the graph no longer holds or that owes no review is
 * left to the batch's own refusal.
 */
export function widenedNarrowings(graph: TaskGraph, schemaVersion: 1 | 2, plan: WaveReviewIssuancePlan): readonly WidenedNarrowing[] {
  return Object.freeze((plan.narrowedReviews ?? []).flatMap(({ taskId }): readonly WidenedNarrowing[] => {
    const task = graph.tasks.find(({ id }) => id === taskId);
    const review = task === undefined ? null : waveTaskReviewRoster(graph, schemaVersion, task);
    if (review === null || review.kind !== "roster") return [];
    const issued = issuedTaskReview(review.roster, registeredIssuance(plan, taskId));
    return issued.kind === "widened" ? [Object.freeze({ taskId, from: issued.narrowing.from, derived: review.roster })] : [];
  }));
}

/** A durably issued request recovered from a Run Directory, labelled with the
 *  role and Task its own context names (`taskId` null when it names none). */
export type PersistedWaveBatchCandidate<C> = Readonly<{ role: string; taskId: string | null; value: C }>;

export type PersistedWaveBatchClassification<C> =
  /** Exactly one candidate per canonical subject, in canonical order. */
  | Readonly<{ kind: "exact"; ordered: readonly C[] }>
  /** A missing, surplus, duplicate or foreign candidate: the persisted batch is
   *  a partial prefix or differs from the canonical roster. */
  | Readonly<{ kind: "incomplete" }>;

/** Classify the current epoch's recovered attempt-1 requests against the
 *  canonical batch order. A spec-check request ranks first whatever Task its
 *  context names; a reviewer ranks by its (Task, role) subject. */
export function classifyPersistedWaveBatch<C>(
  rosters: readonly WaveTaskIssuedRoles[],
  candidates: readonly PersistedWaveBatchCandidate<C>[],
): PersistedWaveBatchClassification<C> {
  const subjects = waveReviewSubjects(rosters);
  const rank = (candidate: PersistedWaveBatchCandidate<C>): number => {
    if (candidate.role === "spec-check-invoker") return 0;
    const index = subjects.findIndex((subject) =>
      subject.taskId !== null && subject.role === candidate.role && subject.taskId === candidate.taskId);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const ranked = candidates.map((candidate) => ({ candidate, rank: rank(candidate) }))
    .sort((left, right) => left.rank - right.rank);
  return ranked.length === subjects.length && ranked.every(({ rank: position }, index) => position === index)
    ? Object.freeze({ kind: "exact", ordered: Object.freeze(ranked.map(({ candidate }) => candidate.value)) })
    : Object.freeze({ kind: "incomplete" });
}

/** One Wave review request as issued: its authority was minted against today's catalog. */
type IssuedWaveReviewRequest = InitialSpawnRequestInput & Readonly<{ authority: MintedAgentRequestAuthority }>;

export type WaveRequestBatch = Readonly<{
  batchEpoch: ArtifactDigest;
  specCheckDocuments: WaveSpecCheckDocumentsAuthority;
  /** The floor derived from the exact projection rendered into this batch's packet. */
  settledFloor: SettledFloor;
  /** `waveReviewSubjects` of the roster; `requests` and `packets` are index-aligned with it. */
  subjects: readonly WaveReviewSubject[];
  requests: readonly IssuedWaveReviewRequest[];
  packets: readonly ContextPacket[];
  taskRuns: readonly WaveTaskRunAuthority[];
}>;

export type WaveSpecCheckTaskAuthority = Readonly<{
  id: string;
  description: string;
  completionAnchors: readonly string[];
  contributions: readonly string[];
  declaredFiles: readonly string[];
  /** What the Task actually touched. Distinct from `declaredFiles`: declaring
   * nothing is a decompose defect, modifying nothing is an implementation
   * defect, and the Requirement Coverage Projection reports them separately. */
  modifiedFiles: readonly string[];
}>;

export type WaveReviewPreparationError = Readonly<{
  kind: "wave-review-preparation-rejected";
  message: string;
}>;

const failure = (message: string): DomainResult<WaveRequestBatch, WaveReviewPreparationError> =>
  canonicalRecord({ ok: false, error: canonicalRecord({ kind: "wave-review-preparation-rejected", message }) });

type WaveReviewContextBase = Readonly<{
  runId: OrchestrationRunId;
  wave: number;
  authorityDigest: ArtifactDigest;
  batchEpoch: ArtifactDigest;
  specFile: string | null;
  planFile: string | null;
  /** Null only for contexts published before byte-bound spec-check authority. */
  specCheckDocuments: WaveSpecCheckDocumentsAuthority | null;
}>;

export type WaveReviewTaskAuthority = Readonly<{
  id: string;
  description: string;
  agent: string;
  reviewGeneration: number;
  planContext: string | null;
  specAnchors: readonly string[];
  specContributions: readonly string[];
  declaredFiles: readonly string[];
  modifiedFiles: readonly string[];
  proof: TaskProof | null;
  testResult: ProofTestResult | null;
  priorFindings: readonly Finding[];
}>;

export type WaveReviewContextAuthority =
  | Readonly<WaveReviewContextBase & {
      subject: Readonly<{ role: "spec-check-invoker"; taskId: null }>;
      taskRun: null;
      task: null;
      specCheckScope: readonly WaveSpecCheckTaskAuthority[];
      packetId: null;
    }>
  | Readonly<WaveReviewContextBase & {
      subject: Readonly<{ role: WaveReviewRole; taskId: string }>;
      taskRun: WaveTaskRunAuthority;
      task: WaveReviewTaskAuthority;
      specCheckScope: null;
      packetId: ArtifactDigest;
    }>;

export type WaveReviewContextRead =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "corrupt"; message: string }>
  | Readonly<{ kind: "loaded"; value: WaveReviewContextAuthority }>;

const corruptWaveContext = (message: string): WaveReviewContextRead => ({ kind: "corrupt", message });

const exactObject = (raw: unknown, keys: readonly string[]): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) &&
  Object.keys(raw).length === keys.length && keys.every((key) => Object.hasOwn(raw, key));

const parseStringArray = (raw: unknown): readonly string[] | null =>
  Array.isArray(raw) && raw.every((entry) => typeof entry === "string")
    ? Object.freeze([...raw])
    : null;

/**
 * The ONE Wave Review Epoch Authority spec-check-documents grammar.
 *
 * This persisted authority has exactly two transports — the State File load
 * guard (state-manager.ts) and the reviewer-context decode
 * (`decodeWaveReviewContextAuthority` below) — and it used to be maintained as
 * two hand-written parsers whose acceptance agreed only by manual discipline.
 * A future single-copy edit could silently desynchronize the load boundary from
 * the context decode, so a Wave Gate could block after protected installation
 * with `wave-review-authority specCheckDocuments is invalid` about a graph the
 * loader itself accepted (or vice versa). One parser, typed rejection facts:
 * each transport decorates them with its own exact refusal prose, and
 * acceptance cannot drift because there is only one acceptance.
 *
 * Unknown fields are returned UNSORTED; the load guard sorts them for its
 * diagnostic, matching its established `exactFieldsError` shape. Missing
 * fields are returned in required-field order. Neither transport accepts an
 * optional field.
 */
export type WaveSpecCheckDocumentRejection =
  | Readonly<{ kind: "not-an-object" }>
  | Readonly<{ kind: "unknown-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "missing-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "path-not-string-or-null" }>
  | Readonly<{ kind: "path-blank" }>
  | Readonly<{ kind: "null-lockstep" }>
  | Readonly<{ kind: "invalid-digest"; message: string }>;

export type WaveSpecCheckDocumentParse =
  | Readonly<{ ok: true; value: WaveSpecCheckDocumentAuthority }>
  | Readonly<{ ok: false; rejection: WaveSpecCheckDocumentRejection }>;

export type WaveSpecCheckDocumentsRejection =
  | Readonly<{ kind: "not-an-object" }>
  | Readonly<{ kind: "unknown-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "missing-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "member"; member: "spec" | "plan"; failure: WaveSpecCheckDocumentRejection }>;

export type WaveSpecCheckDocumentsParse =
  | Readonly<{ ok: true; value: WaveSpecCheckDocumentsAuthority }>
  | Readonly<{ ok: false; rejection: WaveSpecCheckDocumentsRejection }>;

/** The three field-set rejections the two authority levels share. */
type WaveSpecCheckFieldsRejection =
  | Readonly<{ kind: "not-an-object" }>
  | Readonly<{ kind: "unknown-fields"; fields: readonly string[] }>
  | Readonly<{ kind: "missing-fields"; fields: readonly string[] }>;

const specCheckDocumentFieldRejection = (
  raw: unknown,
  required: readonly string[],
): WaveSpecCheckFieldsRejection | null => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Object.freeze({ kind: "not-an-object" });
  }
  const record = raw as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((field) => !required.includes(field));
  if (unknownFields.length > 0) return Object.freeze({ kind: "unknown-fields", fields: Object.freeze(unknownFields) });
  const missingFields = required.filter((field) => !Object.hasOwn(record, field));
  if (missingFields.length > 0) return Object.freeze({ kind: "missing-fields", fields: Object.freeze(missingFields) });
  return null;
};

export function parseWaveSpecCheckDocumentAuthority(raw: unknown): WaveSpecCheckDocumentParse {
  const shape = specCheckDocumentFieldRejection(raw, ["path", "contentDigest"]);
  if (shape !== null) return { ok: false, rejection: shape };
  const record = raw as Record<string, unknown>;
  if (record.path !== null && typeof record.path !== "string") {
    return { ok: false, rejection: Object.freeze({ kind: "path-not-string-or-null" }) };
  }
  // A blank path can never name a document: the shell mints this authority
  // from a real read at a real path, and `null` is the explicit no-document
  // state — so blank is only hand-edit or corruption, not an alternate
  // spelling of either legitimate arm.
  if (typeof record.path === "string" && record.path.trim() === "") {
    return { ok: false, rejection: Object.freeze({ kind: "path-blank" }) };
  }
  if ((record.path === null) !== (record.contentDigest === null)) {
    return { ok: false, rejection: Object.freeze({ kind: "null-lockstep" }) };
  }
  if (record.path === null) {
    return { ok: true, value: Object.freeze({ path: null, contentDigest: null }) };
  }
  const digest = parseArtifactDigest(record.contentDigest);
  return digest.ok
    ? { ok: true, value: Object.freeze({ path: record.path, contentDigest: digest.value }) }
    : { ok: false, rejection: Object.freeze({ kind: "invalid-digest", message: digest.error.message }) };
}

export function parseWaveSpecCheckDocumentsAuthority(raw: unknown): WaveSpecCheckDocumentsParse {
  const shape = specCheckDocumentFieldRejection(raw, ["spec", "plan"]);
  if (shape !== null) return { ok: false, rejection: shape };
  const record = raw as Record<string, unknown>;
  const spec = parseWaveSpecCheckDocumentAuthority(record.spec);
  if (!spec.ok) {
    return { ok: false, rejection: Object.freeze({ kind: "member", member: "spec", failure: spec.rejection } as const) };
  }
  const plan = parseWaveSpecCheckDocumentAuthority(record.plan);
  if (!plan.ok) {
    return { ok: false, rejection: Object.freeze({ kind: "member", member: "plan", failure: plan.rejection } as const) };
  }
  return { ok: true, value: Object.freeze({ spec: spec.value, plan: plan.value }) };
}

function parseWaveSpecCheckDocuments(raw: unknown): WaveSpecCheckDocumentsAuthority | null {
  const parsed = parseWaveSpecCheckDocumentsAuthority(raw);
  return parsed.ok ? parsed.value : null;
}

export function waveSpecCheckDocumentsMatch(
  left: WaveSpecCheckDocumentsAuthority | null | undefined,
  right: WaveSpecCheckDocumentsAuthority | null | undefined,
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return false;
  return left.spec.path === right.spec.path && left.spec.contentDigest === right.spec.contentDigest &&
    left.plan.path === right.plan.path && left.plan.contentDigest === right.plan.contentDigest;
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function hasBlank(values: readonly string[]): boolean {
  return values.some((value) => value.trim() === "");
}

function scopesOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((value) => right.includes(value));
}

function parseWaveSpecCheckScope(raw: unknown): readonly WaveSpecCheckTaskAuthority[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const scope: WaveSpecCheckTaskAuthority[] = [];
  for (const entry of raw) {
    // Both shapes, exactly as `specCheckDocuments` and `workspaceHeadSha` are
    // already handled elsewhere in this file: a scope entry published before
    // `modifiedFiles` existed is a schema generation behind, not damaged bytes.
    // Refusing it would report an engine's own persisted packet as corrupt and
    // block a Wave Gate that merely outlived an upgrade.
    const legacyFields = ["id", "description", "completionAnchors", "contributions", "declaredFiles"];
    if (!exactObject(entry, legacyFields) && !exactObject(entry, [...legacyFields, "modifiedFiles"])) {
      return null;
    }
    const completionAnchors = parseStringArray(entry.completionAnchors);
    const contributions = parseStringArray(entry.contributions);
    const declaredFiles = parseStringArray(entry.declaredFiles);
    const modifiedFiles = entry.modifiedFiles === undefined
      ? (Object.freeze([]) as readonly string[])
      : parseStringArray(entry.modifiedFiles);
    if (typeof entry.id !== "string" || entry.id.trim() === "" ||
        typeof entry.description !== "string" || completionAnchors === null || contributions === null ||
        declaredFiles === null || modifiedFiles === null ||
        hasDuplicates(completionAnchors) || hasDuplicates(contributions) ||
        hasDuplicates(declaredFiles) ||
        hasBlank(completionAnchors) || hasBlank(contributions) ||
        hasBlank(declaredFiles) ||
        // `modifiedFiles` is checked for blanks but NOT for duplicates. The
        // state schema validates `files_modified` only as an array of strings,
        // so a stricter decoder here would reject a packet the engine itself
        // built one step earlier from a graph the StateManager accepted.
        hasBlank(modifiedFiles) ||
        scopesOverlap(completionAnchors, contributions)) return null;
    scope.push(Object.freeze({
      id: entry.id,
      description: entry.description,
      completionAnchors,
      contributions,
      declaredFiles,
      modifiedFiles,
    }));
  }
  return new Set(scope.map(({ id }) => id)).size === scope.length ? Object.freeze(scope) : null;
}

type WaveContextParse<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; message: string }>;

function parseWaveReviewTaskAuthority(
  raw: unknown,
  taskId: string,
  generation: number,
): WaveContextParse<WaveReviewTaskAuthority> {
  if (!exactObject(raw, [
    "id", "description", "agent", "reviewGeneration", "planContext", "specAnchors", "specContributions",
    "declaredFiles", "modifiedFiles", "proof", "testResult", "priorFindings",
  ])) return { ok: false, message: "wave-review-authority task has an invalid schema" };
  const specAnchors = parseStringArray(raw.specAnchors);
  const specContributions = parseStringArray(raw.specContributions);
  const declaredFiles = parseStringArray(raw.declaredFiles);
  const modifiedFiles = parseStringArray(raw.modifiedFiles);
  const priorFindings = parseStoredFindings(raw.priorFindings);
  const proof = raw.proof === null ? null : parseTaskProof(raw.proof);
  const testResult = raw.testResult === null
    ? null
    : parseTaskTestResult(raw.testResult, "wave-review-authority task.testResult");
  if (raw.id !== taskId || raw.reviewGeneration !== generation) {
    return { ok: false, message: "wave-review-authority task identity/generation does not match Task Run authority" };
  }
  if (proof !== null && !proof.ok) {
    return { ok: false, message: `wave-review-authority task.proof is invalid: ${proof.errors.join("; ")}` };
  }
  if (testResult !== null && !testResult.ok) {
    return { ok: false, message: `wave-review-authority task.testResult is invalid: ${testResult.errors.join("; ")}` };
  }
  if (typeof raw.description !== "string" || typeof raw.agent !== "string" || raw.agent.trim() === "" ||
      (raw.planContext !== null && typeof raw.planContext !== "string") || specAnchors === null ||
      specContributions === null || declaredFiles === null || modifiedFiles === null || !Array.isArray(raw.priorFindings) ||
      priorFindings.length !== raw.priorFindings.length) {
    return { ok: false, message: "wave-review-authority task fields are invalid" };
  }
  return {
    ok: true,
    value: Object.freeze({
      id: taskId,
      description: raw.description,
      agent: raw.agent,
      reviewGeneration: generation,
      planContext: raw.planContext,
      specAnchors,
      specContributions,
      declaredFiles,
      modifiedFiles,
      proof: proof === null ? null : proof.value,
      testResult: testResult === null ? null : testResult.value,
      priorFindings: Object.freeze(priorFindings),
    }),
  };
}

function parseWaveContextBase(record: Record<string, unknown>): WaveContextParse<WaveReviewContextBase> {
  const runId = parseOrchestrationRunId(record.runId);
  const authorityDigest = parseArtifactDigest(record.authorityDigest);
  const batchEpoch = parseArtifactDigest(record.batchEpoch);
  if (!runId.ok) return { ok: false, message: `wave-review-authority runId: ${runId.error.message}` };
  if (!Number.isSafeInteger(record.wave) || (record.wave as number) < 1) {
    return { ok: false, message: "wave-review-authority wave must be a positive safe integer" };
  }
  if (!authorityDigest.ok) {
    return { ok: false, message: `wave-review-authority authorityDigest: ${authorityDigest.error.message}` };
  }
  if (!batchEpoch.ok) return { ok: false, message: `wave-review-authority batchEpoch: ${batchEpoch.error.message}` };
  if ((record.specFile !== null && typeof record.specFile !== "string") ||
      (record.planFile !== null && typeof record.planFile !== "string")) {
    return { ok: false, message: "wave-review-authority specFile/planFile is invalid" };
  }
  const specCheckDocuments = record.specCheckDocuments === undefined
    ? null
    : parseWaveSpecCheckDocuments(record.specCheckDocuments);
  if (record.specCheckDocuments !== undefined && specCheckDocuments === null) {
    return { ok: false, message: "wave-review-authority specCheckDocuments is invalid" };
  }
  return { ok: true, value: Object.freeze({
    runId: runId.value,
    wave: record.wave as number,
    authorityDigest: authorityDigest.value,
    batchEpoch: batchEpoch.value,
    specFile: record.specFile as string | null,
    planFile: record.planFile as string | null,
    specCheckDocuments,
  }) };
}

function parseWaveTaskRun(raw: unknown): WaveContextParse<WaveTaskRunAuthority | null> {
  if (raw === null) return { ok: true, value: null };
  if (!exactObject(raw, ["taskId", "generation", "packetId", "headSha"]) &&
      !exactObject(raw, ["taskId", "generation", "packetId", "headSha", "workspaceHeadSha"])) {
    return { ok: false, message: "wave-review-authority taskRun has an invalid schema" };
  }
  const packetId = parseArtifactDigest(raw.packetId);
  const headSha = parseArtifactDigest(raw.headSha);
  const workspaceHeadSha = raw.workspaceHeadSha === undefined ? null : parseArtifactDigest(raw.workspaceHeadSha);
  if (typeof raw.taskId !== "string" || !Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0 ||
      !packetId.ok || !headSha.ok || (workspaceHeadSha !== null && !workspaceHeadSha.ok)) {
    return { ok: false, message: "wave-review-authority taskRun fields are invalid" };
  }
  return { ok: true, value: Object.freeze({
    taskId: raw.taskId,
    generation: raw.generation as number,
    packetId: packetId.value,
    headSha: headSha.value,
    ...(workspaceHeadSha === null ? {} : { workspaceHeadSha: workspaceHeadSha.value }),
  }) };
}

function parseSpecCheckContext(
  record: Record<string, unknown>,
  common: WaveReviewContextBase,
  subject: Record<string, unknown>,
  taskRun: WaveTaskRunAuthority | null,
): WaveReviewContextRead {
  if (subject.taskId !== null || taskRun !== null || record.task !== null || record.packetId !== null) {
    return corruptWaveContext("wave-review-authority spec-check subject cannot carry Task authority");
  }
  const specCheckScope = parseWaveSpecCheckScope(record.specCheckScope);
  if (specCheckScope === null) {
    return corruptWaveContext("wave-review-authority spec-check subject requires a valid immutable current-Wave scope");
  }
  return { kind: "loaded", value: Object.freeze({
    ...common,
    subject: Object.freeze({ role: "spec-check-invoker" as const, taskId: null }),
    taskRun: null,
    task: null,
    specCheckScope,
    packetId: null,
  }) };
}

function parseTaskReviewerContext(
  record: Record<string, unknown>,
  common: WaveReviewContextBase,
  subject: Record<string, unknown>,
  taskRun: WaveTaskRunAuthority | null,
): WaveReviewContextRead {
  if (record.specCheckScope !== null || typeof subject.taskId !== "string" || taskRun === null ||
      subject.taskId !== taskRun.taskId || record.packetId !== taskRun.packetId) {
    return corruptWaveContext("wave-review-authority Task reviewer subject lacks matching Task authority");
  }
  const task = parseWaveReviewTaskAuthority(record.task, subject.taskId, taskRun.generation);
  if (!task.ok) return corruptWaveContext(task.message);
  return { kind: "loaded", value: Object.freeze({
    ...common,
    subject: Object.freeze({
      role: subject.role as WaveReviewRole,
      taskId: subject.taskId,
    }),
    taskRun,
    task: task.value,
    specCheckScope: null,
    packetId: taskRun.packetId,
  }) };
}

/** Parse the producer-owned wave-review-authority wire contract into branded authority. */
function decodeWaveReviewContextAuthority(raw: unknown): WaveReviewContextRead {
  const legacyFields = [
    "runId", "wave", "authorityDigest", "batchEpoch", "subject", "taskRun", "task", "specCheckScope",
    "packetId", "specFile", "planFile",
  ] as const;
  if (!exactObject(raw, legacyFields) && !exactObject(raw, [...legacyFields, "specCheckDocuments"])) {
    return corruptWaveContext("wave-review-authority section has an invalid top-level schema");
  }
  const common = parseWaveContextBase(raw);
  if (!common.ok) return corruptWaveContext(common.message);
  if (!exactObject(raw.subject, ["role", "taskId"])) {
    return corruptWaveContext("wave-review-authority subject has an invalid schema");
  }
  const subject = raw.subject;
  const isSpecCheck = subject.role === "spec-check-invoker";
  const isTaskReviewer = typeof subject.role === "string" && isWaveReviewRole(subject.role);
  if ((!isSpecCheck && !isTaskReviewer) ||
      (subject.taskId !== null && (typeof subject.taskId !== "string" || subject.taskId.trim() === ""))) {
    return corruptWaveContext("wave-review-authority subject role/taskId is invalid");
  }
  const taskRun = parseWaveTaskRun(raw.taskRun);
  if (!taskRun.ok) return corruptWaveContext(taskRun.message);
  return isSpecCheck
    ? parseSpecCheckContext(raw, common.value, subject, taskRun.value)
    : parseTaskReviewerContext(raw, common.value, subject, taskRun.value);
}

/**
 * Read one request's persisted wave-review-authority section as a tri-state.
 *
 * Absent and corrupt are OPPOSITE facts: absent means either no packet matches
 * the requested digest or the matching packet carries no Wave authority;
 * corrupt means engine-published authority bytes are damaged, and the caller
 * must fail loudly instead of silently treating captured evidence as unrelated.
 */
export function readWaveReviewContext(
  packets: readonly ContextPacket[],
  digest: string,
): WaveReviewContextRead {
  const packet = packets.find((candidate) => candidate.digest === digest);
  const section = packet?.fixedContext.find(({ label }) => label === WAVE_REVIEW_AUTHORITY_SECTION);
  if (section === undefined) return { kind: "absent" };
  try {
    const raw: unknown = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(Uint8Array.from(section.bytes)),
    );
    return decodeWaveReviewContextAuthority(raw);
  } catch (error) {
    return {
      kind: "corrupt",
      message: `wave-review-authority section is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * One shared Task→row-fields lift, consumed by both Task→row serializations.
 *
 * `waveSpecCheckScope` (packet serialization) and `coverageTasks` (projection
 * join input) differ for good reasons — description, `inCurrentWave`,
 * `completed` and `anchorHashes` diverge — but these four field expressions
 * are the same mapping written at two seams. A domain change to the Task→row shape would
 * otherwise require two edits, and a field carried by one serialization could be
 * dropped by the other. One lift makes that defect structurally impossible —
 * a new field lands here once, and both serializations derive from it.
 */
const taskRowFields = (task: Task): Readonly<{
  completionAnchors: readonly string[];
  contributions: readonly string[];
  declaredFiles: readonly string[];
  modifiedFiles: readonly string[];
}> =>
  Object.freeze({
    completionAnchors: Object.freeze([...(task.spec_anchors ?? [])]),
    contributions: Object.freeze([...(task.spec_contributions ?? [])]),
    declaredFiles: Object.freeze([...(task.file_list ?? [])]),
    modifiedFiles: Object.freeze([...(task.files_modified ?? [])]),
  });

/**
 * Immutable current-Wave spec-check scope. Only `completionAnchors` assert
 * Requirement Completion Claims. Every serialized field directly contributes
 * to Context Packet identity; complete TaskGraph bytes, including descriptions,
 * contribute to `batchEpoch` transitively through `authorityDigest`. Drift in
 * descriptions, contributions, or declared files therefore invalidates stale
 * request authority.
 */
export function waveSpecCheckScope(tasks: readonly Task[]): readonly WaveSpecCheckTaskAuthority[] {
  return Object.freeze(tasks.map((task) => Object.freeze({
    id: task.id,
    description: task.description,
    ...taskRowFields(task),
  })));
}

/**
 * Lift protected Task state into the Requirement Coverage Projection's join
 * input.
 *
 * Recorded hashes cross the boundary through `parseSpecContentHash`, and a
 * value that is not the shape `specContentHash` mints is KEPT as an unreadable
 * record rather than dropped. Dropping it made a truncated or tampered hash
 * indistinguishable from one that was never recorded — the projection then
 * stated "no hash was recorded" about a graph that did record one, and graded
 * the row down while doing it. A value no engine could have written is corrupt
 * authority, and the projection says so.
 */
const parsedAnchorHashes = (stored: Task["spec_anchor_hashes"]): ReadonlyMap<string, RecordedHash> =>
  new Map(Object.entries(stored ?? {}).map(([claim, raw]) => {
    const hash = parseSpecContentHash(raw);
    // The load boundary proves `spec_anchor_hashes`: `parseStoredTask`
    // rejects every non-string value before this lift runs, so `raw` is always
    // a string here. The unreadable arm keeps covering strings that are not the
    // shape `specContentHash` mints: a truncated or tampered hash stays
    // distinguishable from one that was never recorded, and the projection
    // says so instead of grading the row down silently.
    const recorded: RecordedHash = hash === null
      ? Object.freeze({ kind: "unreadable", stored: raw })
      : Object.freeze({ kind: "readable", hash });
    return [claim, recorded] as const;
  }));

/**
 * The projection's join input for one graph, used only where the packet is
 * built (`prepareWaveReviewBatch`). Enforcement deliberately does not re-run
 * it: a capture's settled floor is read back from the epoch that recorded it
 * (`epochSettledFloor`). Exported as the lift's own test surface.
 */
export function coverageTasks(graph: TaskGraph, currentWave: number): readonly CoverageTask[] {
  const added = new Set((graph.wave_plan_edits ?? []).flatMap((edit) => (edit.kind === "task-added" ? [edit.taskId] : [])));
  return Object.freeze(graph.tasks.map((task) => Object.freeze({
    id: task.id,
    inCurrentWave: task.wave === currentWave,
    completed: task.status === "completed",
    traceRole: traceRoleOf(task.agent, added.has(task.id) ? "plan-edit" : "decomposed"),
    ...taskRowFields(task),
    anchorHashes: parsedAnchorHashes(task.spec_anchor_hashes),
    rejudgeClaims: rejudgeClaimsOf(graph, task),
  })));
}

/**
 * Why a narrowed Task's batch would issue a prior Finding to a roster that
 * lacks its owner, or null (ADR-0094). In a narrowed run a prior Finding
 * retires only on its owner's vote, so a Finding whose owner is on the derived
 * roster but not issued could never retire in this run, however every issued
 * reviewer assessed it: the start chose the roles with the owners of the priors
 * it saw, and a batch that would leave one owner-less is refused rather than
 * issued. A Finding whose owner is on no roster (a recovered view claim, an
 * operator override) carries forward, as the role table intends.
 */
function narrowedOwnerProblem(
  graph: TaskGraph,
  admitted: readonly Readonly<{ task: Task; workspace: ReviewedWorkspaceObservation }>[],
  derivations: readonly WaveTaskReviewDerivation[],
  plan: WaveReviewIssuancePlan,
): string | null {
  for (const { task, workspace } of admitted) {
    const derived = derivations.find(({ taskId }) => taskId === task.id)?.roster;
    if (derived === undefined) continue;
    const issued = issuedTaskReview(derived, registeredIssuance(plan, task.id));
    if (issued.kind !== "narrowed") continue;
    const roles: readonly string[] = issued.roster;
    const unissued = waveReviewPriorFindings(graph, task, workspace.artifacts, "installed").findings
      .find(({ agent }) => (derived as readonly string[]).includes(agent) && !roles.includes(agent));
    if (unissued !== undefined) {
      return `Task ${task.id} narrowed review omits ${unissued.agent}, the owner of prior Finding ${unissued.id}`;
    }
  }
  return null;
}

/**
 * The specification IDs a v6 reviewer may cite (ADR-0182): one section when
 * the run is a v6 one with a Spec Index, none otherwise, so an older run's
 * packets keep their bytes. Text under a fixed label always encodes, so a
 * refusal here is an engine defect: it throws.
 */
function citableRequirementsSections(protocol: RegisteredReviewerProtocol, specIndex: SpecIndexAvailability): readonly ByteSection[] {
  if (protocol.reviewerProtocol?.version !== 6 || specIndex.kind !== "indexed") return [];
  return match(encodeByteSection(CITABLE_REQUIREMENTS_SECTION, renderCitableRequirements(specIndex.index)))
    .with({ ok: true }, ({ value }) => Object.freeze([value]))
    .otherwise((refused) => { throw new Error(`the ${CITABLE_REQUIREMENTS_SECTION} section did not encode: ${JSON.stringify(refused)}`); });
}

/**
 * The sole Wave review authority derivation.
 *
 * The shell contributes only the exact registered run and byte observations.
 * This pure function freezes the roster, packet/context bytes, model policy,
 * request/slot identities, and both Task and spec-check authority.
 *
 * The Requirement Coverage Projection deliberately stays out of `batchEpoch`,
 * and NOT because the epoch already covers its inputs — it does not. Two
 * projection inputs are absent from the epoch payload: `spec_anchor_hashes`,
 * which decides every `DriftFact`, and the `spec_anchors` of Tasks outside the
 * current Wave, which decide the unclaimed lists. (`registration.authorityDigest`
 * hashes the whole graph, but only as of gate registration, while resume
 * recomputes against a refreshed one.)
 *
 * The real argument is narrower and does not need that coverage: the projection
 * travels in packet bytes whose digest is part of Agent Request Authority, so
 * its integrity is already proven where it is consumed. Adding it to the epoch
 * would re-derive every slot id in the batch on upgrade and orphan captures
 * already written against the old ones, for a guarantee the packet digest
 * already gives.
 */
export function prepareWaveReviewBatch(
  runId: OrchestrationRunId,
  registration: WaveReviewRegistrationAuthority,
  graph: TaskGraph,
  attempt: 1 | 2,
  workspace: readonly ReviewedWorkspaceObservation[],
  specCheckObservation: WaveSpecCheckObservation,
): DomainResult<WaveRequestBatch, WaveReviewPreparationError> {
  if (registration.schemaVersion === 2) {
    const protocol = parseWaveReviewerProtocolDescriptor(registration.reviewerProtocol);
    if (!protocol.ok) return failure(protocol.error.message);
  }
  const specCheckDocuments = specCheckObservation.authority;
  const carry = registeredCarry(registration);
  const currentWaveTasks = graph.tasks.filter((task) => task.wave === registration.input.wave);
  const tasks: Task[] = [];
  for (const taskId of registration.taskIds) {
    const task = graph.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined) return failure(`registered Wave Task ${taskId} disappeared`);
    tasks.push(task);
  }
  if (tasks.some((task) => task.wave !== registration.input.wave) ||
      currentWaveTasks.length !== tasks.length || currentWaveTasks.some((task, index) => task.id !== tasks[index]?.id)) {
    return failure("registered Wave Task roster drifted from the exact protected current-Wave roster");
  }
  const observationsByTask = new Map<string, ReviewedWorkspaceObservation>();
  for (const observation of workspace) {
    if (observationsByTask.has(observation.taskId)) {
      return failure(`Task ${observation.taskId} has duplicate workspace observations`);
    }
    observationsByTask.set(observation.taskId, observation);
  }
  // A Task exempt from Wave review (ADR-0068 §6) stays on the registered
  // roster and in the spec-check scope, and contributes nothing else: no
  // workspace, no epoch entry, no Task run, no subject, packet or slot. Its
  // bytes are its reviewed siblings' and reach the epoch through them.
  const { reviewed } = waveReviewView(tasks);
  // Pairing IS the roster check: a reviewed Task without an observation is
  // refused here, so every admitted Task below carries its workspace by
  // construction; so is an observation of an exempt or foreign Task.
  const observed = reviewed.flatMap((task) => {
    const observation = observationsByTask.get(task.id);
    return observation === undefined ? [] : [Object.freeze({ task, observation })];
  });
  if (observationsByTask.size !== reviewed.length || observed.length !== reviewed.length) {
    return failure("current Wave workspace observations differ from the exact registered Task roster");
  }
  const admitted: Readonly<{ task: Task; workspace: ReviewedWorkspaceObservation }>[] = [];
  for (const { task, observation } of observed) {
    const snapshot = admitReviewedWorkspace(task.id, taskReviewScope(task), observation);
    if (!snapshot.ok) return failure(snapshot.error);
    admitted.push(Object.freeze({ task, workspace: snapshot.value }));
  }
  if (specCheckDocuments.spec.path !== (graph.spec_file ?? null) ||
      specCheckDocuments.plan.path !== (graph.plan_file ?? null)) {
    return failure("spec-check document observations do not match protected spec_file/plan_file authority");
  }
  // Prove, do not assume, that the index and the digest name the same bytes of
  // the same protected document. The path check alone would still admit an
  // observation assembled from two unrelated reads; comparing the digest the
  // index was parsed from against the document authority's own closes that.
  if (specIndexPath(specCheckObservation.specIndex) !== (graph.spec_file ?? null)) {
    return failure("Spec Index observation does not name the protected spec_file");
  }
  const observedSpecIndexDigest = specIndexDigest(specCheckObservation.specIndex);
  if (observedSpecIndexDigest !== null &&
      observedSpecIndexDigest !== specCheckDocuments.spec.contentDigest) {
    return failure("Spec Index was parsed from bytes other than the observed spec-check document");
  }

  const specCheckScope = waveSpecCheckScope(tasks);
  const requirementCoverage = projectRequirementCoverage(
    specCheckObservation.specIndex,
    coverageTasks(graph, registration.input.wave),
    graph.spec_index_observation,
  );
  const batchEpoch = parseArtifactDigest(sha256Hex(JSON.stringify({
    runId,
    wave: registration.input.wave,
    authorityDigest: registration.authorityDigest,
    tasks: admitted.map(({ task, workspace }) => ({
      id: task.id,
      generation: task.review_generation ?? 0,
      files: task.file_list ?? [],
      modified: task.files_modified ?? [],
      completionAnchors: task.spec_anchors ?? [],
      contributions: task.spec_contributions ?? [],
      priorFindingIds: waveReviewPriorFindings(graph, task, workspace.artifacts, "installed").ids,
      reviewedHeadSha: workspace.headSha,
    })),
    specFile: graph.spec_file ?? null,
    planFile: graph.plan_file ?? null,
    specCheckDocuments,
    // The registration's carry plan (a restart's or a fresh start's) and its
    // narrowed reviews decide which subjects this batch issues, so the epoch
    // commits to both. Absent, the payload is byte-identical to a batch
    // prepared before either existed (ADR-0089, ADR-0091, ADR-0094).
    ...(carry === undefined ? {} : { carried: carry.audit.carried }),
    ...(registration.narrowedReviews === undefined ? {} : { narrowed: registration.narrowedReviews }),
  })));
  if (!batchEpoch.ok) return failure(batchEpoch.error.message);

  // Only Tasks this batch issues a slot for get a Review Packet; a Task whose
  // whole roster carries keeps the acceptance its own run recorded.
  const derivations = reviewed.map((task) =>
    waveTaskReviewDerivation(graph, registration.schemaVersion, task, task.review_run));
  const issuedRosters = issuedWaveReviewRosters(derivations, registration);
  const unvoiced = narrowedOwnerProblem(graph, admitted, derivations, registration);
  if (unvoiced !== null) return failure(unvoiced);
  const issuing = admitted.filter(({ task }) => issuedRosters.some(({ taskId }) => taskId === task.id));
  const taskRuns: WaveTaskRunAuthority[] = [];
  for (const { task, workspace } of issuing) {
    const packetId = parseArtifactDigest(sha256Hex(`${batchEpoch.value}|packet|${task.id}`));
    const workspaceHeadSha = parseArtifactDigest(workspace.headSha);
    if (!packetId.ok) return failure(packetId.error.message);
    if (!workspaceHeadSha.ok) return failure(workspaceHeadSha.error.message);
    taskRuns.push(Object.freeze({
      taskId: task.id,
      generation: task.review_generation ?? 0,
      packetId: packetId.value,
      headSha: batchEpoch.value,
      workspaceHeadSha: workspaceHeadSha.value,
    }));
  }

  const frozenSourceByTask = new Map<string, ByteSection>();
  if (registration.schemaVersion === 2) {
    for (const { task, workspace } of issuing) {
      const source = encodeByteSection(WAVE_FROZEN_SOURCE_SECTION, JSON.stringify(waveFrozenSource(workspace)));
      if (!source.ok) return failure(source.error.message);
      frozenSourceByTask.set(task.id, source.value);
    }
  }

  // The owner map (plan AD-9): only reviewer packets of a schema-2 Wave over a
  // stamped graph, and only for a Task touching some owned family. Every other
  // packet keeps its exact pre-feature bytes (SC-005). The owner map is one of
  // the two reasons for the architecture lens: either reason (owner map or
  // contract surface) puts architecture-tech-lead on the Task's roster.
  const ownerMapByTask = new Map<string, ByteSection>();
  // The contract surface (ADR-0069): only reviewer packets of a schema-2 Wave,
  // and only for a Task writing an Acceptance Contract's types file. The same
  // presence puts architecture-tech-lead on the Task's roster.
  const contractSurfaceByTask = new Map<string, ByteSection>();
  for (const { taskId, ownerMap: touched, contractSurfaces } of derivations) {
    if (isNonEmpty(contractSurfaces)) {
      const contractSurface = encodeByteSection(
        CONTRACT_SURFACE_SECTION, renderContractSurfaceSection(graph.plan_file ?? null, contractSurfaces));
      if (!contractSurface.ok) return failure(contractSurface.error.message);
      contractSurfaceByTask.set(taskId, contractSurface.value);
    }
    if (!isNonEmpty(touched)) continue;
    const planFile = graph.plan_file;
    if (planFile === null || planFile === undefined) {
      return failure(`Task ${taskId} touches owned Invariants but the stamped TaskGraph records no plan_file to cite`);
    }
    const ownerMap = encodeByteSection(OWNER_MAP_SECTION, renderOwnerMapSection(planFile, touched));
    if (!ownerMap.ok) return failure(ownerMap.error.message);
    ownerMapByTask.set(taskId, ownerMap.value);
  }

  // Every subject of a schema-2 Wave reads the plan, so every packet says which
  // types files have replaced its text (ADR-0169). A freeze changes only when a
  // gate completes or in a Contract Revision, which a live gate refuses, so a
  // batch rebuilt while it collects renders the same text.
  const settledTypes = settledTypesSections(registration.schemaVersion, graph.acceptance_contracts ?? []);
  const citableRequirements = citableRequirementsSections(registration, specCheckObservation.specIndex);

  const subjects = waveReviewSubjects(issuedRosters);
  const requests: IssuedWaveReviewRequest[] = [];
  const packets: ContextPacket[] = [];
  for (const subject of subjects) {
    const taskRun = subject.taskId === null ? null : taskRuns.find(({ taskId }) => taskId === subject.taskId) ?? null;
    // Slot and request identity hash the AUTHORITY, never the registration
    // object. Spreading `registration` here made every Wave slot depend on
    // unrelated recovery bookkeeping (`restart`, `orphanRecovery`) and on the
    // caller's JSON key order — either of which re-derives every slot id in the
    // batch and orphans the captures already written against the old ones. What
    // a slot represents is the reviewed Wave: run, Wave, roster, and the
    // registration's own digest.
    const identity = JSON.stringify({
      runId,
      registration: {
        schemaVersion: subject.taskId === null ? 1 : registration.schemaVersion,
        ...(subject.taskId !== null && registration.schemaVersion === 2
          ? { reviewerProtocol: registration.reviewerProtocol } : {}),
        kind: registration.kind,
        wave: registration.input.wave,
        taskIds: registration.taskIds,
        authorityDigest: registration.authorityDigest,
      },
      batchEpoch: batchEpoch.value,
      subject,
      taskRun,
    });
    const hash = sha256Hex(identity);
    const slotId = parseSlotId(`wave-slot:${hash.slice(0, 32)}`);
    const requestId = parseRequestId(`wave-request:${hash.slice(0, 32)}:${attempt}`);
    if (!slotId.ok) return failure(slotId.error.message);
    if (!requestId.ok) return failure(requestId.error.message);
    // The packet names the role's Skill for the Agent to read; the request's
    // own profile, bindings and Skill are minted from the catalog below.
    const requiredSkill = AGENT_REQUIRED_SKILLS[subject.role];
    const reviewedTask = subject.taskId === null
      ? null
      : admitted.find(({ task: candidate }) => candidate.id === subject.taskId) ?? null;
    const task = reviewedTask?.task ?? null;
    // One list for both: the subject's prior roster is read back from the
    // section, and a v5 or v6 request carries exactly these IDs as the roster its
    // schema requires (ADR-0128).
    const priorFindings = task === null || reviewedTask === null
      ? [] : waveReviewPriorFindings(graph, task, reviewedTask.workspace.artifacts, "installed").findings;
    const section = encodeByteSection(WAVE_REVIEW_AUTHORITY_SECTION, JSON.stringify({
      runId,
      wave: registration.input.wave,
      authorityDigest: registration.authorityDigest,
      batchEpoch: batchEpoch.value,
      subject,
      taskRun,
      specCheckScope: subject.taskId === null ? specCheckScope : null,
      task: task === null ? null : {
        id: task.id,
        description: task.description,
        agent: task.agent,
        reviewGeneration: task.review_generation ?? 0,
        planContext: task.plan_context ?? null,
        specAnchors: task.spec_anchors ?? [],
        specContributions: task.spec_contributions ?? [],
        declaredFiles: task.file_list ?? [],
        modifiedFiles: task.files_modified ?? [],
        proof: task.proof,
        testResult: task.test_result ?? null,
        priorFindings,
      },
      packetId: taskRun?.packetId ?? null,
      specFile: graph.spec_file,
      planFile: graph.plan_file,
      specCheckDocuments,
    }));
    if (!section.ok) return failure(section.error.message);
    // The projection rides in its own section rather than inside the authority
    // JSON: it is rendered text the Agent consumes directly, its integrity is
    // already proven by the packet digest, and no engine control flow decodes
    // it — so widening the authority schema would buy a parser nobody calls.
    // Only the spec-check subject receives it; no reviewer has a use for it.
    const coverageSection = subject.taskId === null
      ? encodeByteSection(REQUIREMENT_COVERAGE_SECTION, renderRequirementCoverage(requirementCoverage))
      : null;
    if (coverageSection !== null && !coverageSection.ok) return failure(coverageSection.error.message);
    const sourceSection = subject.taskId === null ? null : frozenSourceByTask.get(subject.taskId) ?? null;
    const ownerMapSection = subject.taskId !== null && isOwnerMapRole(subject.role)
      ? ownerMapByTask.get(subject.taskId) ?? null
      : null;
    const contractSurfaceSection = subject.taskId !== null && isContractSurfaceRole(subject.role)
      ? contractSurfaceByTask.get(subject.taskId) ?? null
      : null;
    // Added only when a decision concerns the Task, so a packet with none keeps its bytes.
    const decidedText = task === null ? null : renderDecidedAdvisories(graph, task);
    const decidedSection = decidedText === null ? null : encodeByteSection(DECIDED_ADVISORIES_SECTION, decidedText);
    if (decidedSection !== null && !decidedSection.ok) return failure(decidedSection.error.message);
    const fixedContext = [
      section.value,
      ...(sourceSection === null ? [] : [sourceSection]),
      ...(ownerMapSection === null ? [] : [ownerMapSection]),
      ...(contractSurfaceSection === null ? [] : [contractSurfaceSection]),
      ...settledTypes,
      ...(subject.taskId === null ? [] : citableRequirements),
      ...(decidedSection === null ? [] : [decidedSection.value]),
      ...(coverageSection === null ? [] : [coverageSection.value]),
    ];
    const packetInput = {
      requestId: requestId.value,
      role: subject.role,
      requiredSkill: requiredSkill ?? "none",
      outputContract: subject.role === "spec-check-invoker"
        ? `Run the Wave ${registration.input.wave} spec alignment check and emit its exact Machine Summary.`
        : `Review Task ${subject.taskId} from the immutable packet and emit the exact Machine Summary and findings contract.`,
      fixedContext: Object.freeze(fixedContext),
      variableContext: Object.freeze([]),
    };
    const packet = subject.taskId !== null && registration.schemaVersion === 2
      ? buildReviewerContextPacket(packetInput, waveRequestProtocol(registration.reviewerProtocol, priorFindings.map(({ id }) => id)))
      : buildContextPacket(packetInput);
    if (!packet.ok) return failure(packet.error.message);
    const authority = mintAgentRequestAuthority({
      runId,
      requestId: requestId.value,
      slotId: slotId.value,
      program: "wave-gate",
      role: subject.role,
      attempt,
      contextDigest: packet.value.digest,
      outputSlot: `transcripts/${slotId.value}/attempt-${attempt}.raw`,
    });
    if (!authority.ok) {
      return failure(authority.error.violations.map(({ message }) => message).join("; "));
    }
    packets.push(packet.value);
    requests.push(Object.freeze({
      authority: authority.value,
      context: Object.freeze({
        digest: packet.value.digest,
        slot: Object.freeze({ kind: "fixed-artifact-slot" as const, path: `contexts/${packet.value.digest}.json` }),
      }),
    }));
  }

  return canonicalRecord({
    ok: true,
    value: Object.freeze({
      batchEpoch: batchEpoch.value,
      specCheckDocuments,
      // Derived from `requirementCoverage` itself—the same value the packet
      // section above renders—so the Finding identities/count recorded on the
      // epoch and those the Agent reads are one expression, not two agreeing ones.
      settledFloor: settledFloorOf(requirementCoverage),
      subjects,
      requests: Object.freeze(requests),
      packets: Object.freeze(packets),
      taskRuns: Object.freeze(taskRuns),
    }),
  });
}

/** How an installed epoch relates to the freshly prepared batch. */
export type WaveReviewEpochReplayDecision =
  | Readonly<{ kind: "exact" }>
  | Readonly<{ kind: "upgrade-floor" }>
  | Readonly<{ kind: "different" }>;

/**
 * Parse epoch replay authority into an exhaustive decision.
 *
 * Exact replay retains captured spec-check evidence. A byte/slot-identical
 * historical epoch with no floor—or with a matching count-only legacy floor—
 * is an explicit upgrade: installation writes the packet's identity-bearing
 * floor and clears prior evidence. Every other mismatch is different authority.
 */
export function decideWaveReviewEpochReplay(
  existing: WaveReviewEpochAuthority | undefined,
  batch: WaveRequestBatch,
  runId: OrchestrationRunId,
  wave: number,
  specCheckSlotId: string,
): WaveReviewEpochReplayDecision {
  if (existing === undefined || existing.runId !== runId || existing.wave !== wave ||
      existing.batchEpoch !== batch.batchEpoch ||
      !waveSpecCheckDocumentsMatch(existing.specCheckDocuments, batch.specCheckDocuments) ||
      existing.specCheckSlotAuthority?.slot_id !== specCheckSlotId) {
    return Object.freeze({ kind: "different" });
  }
  if (existing.settledSpecCheckFloor === undefined) {
    return Object.freeze({ kind: "upgrade-floor" });
  }
  if (existing.settledSpecCheckFloor.kind === "legacy-settled") {
    return batch.settledFloor.kind === "settled" &&
        existing.settledSpecCheckFloor.count === batch.settledFloor.count
      ? Object.freeze({ kind: "upgrade-floor" })
      : Object.freeze({ kind: "different" });
  }
  return canonicalStructuralEquals(existing.settledSpecCheckFloor, batch.settledFloor)
    ? Object.freeze({ kind: "exact" })
    : Object.freeze({ kind: "different" });
}

/**
 * The settled CRITICAL floor for one spec-check capture: the identities and
 * count the Agent was shown, read back from the epoch that showed them.
 *
 * Deliberately NOT a re-projection. Re-deriving at capture time reads
 * `spec_anchor_hashes` and the `spec_anchors` of Tasks outside the reviewed
 * Wave, neither of which `batchEpoch` covers, so an edit between packet and
 * capture could raise the enforced floor above the rendered one and fail a
 * report that matched everything the Agent could see. Reading it back makes
 * rendered and enforced the same value by construction rather than by argument.
 *
 * Both absences are real states, and both are stated rather than defaulted: no
 * epoch means the capture is not packet-correlated (a legacy graph, or an
 * operator override), and an epoch without the field predates its recording.
 */
export function epochSettledFloor(epoch: WaveReviewEpochAuthority | undefined): SettledFloor {
  if (epoch === undefined) {
    return unprojectedFloor("this capture is not packet-correlated, so the Agent was shown no projection");
  }
  return epoch.settledSpecCheckFloor
    ?? unprojectedFloor("this Wave review epoch predates recorded Requirement Coverage floor authority");
}
