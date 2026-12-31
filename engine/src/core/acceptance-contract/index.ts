/**
 * Acceptance Contracts: the plan's `## Contracts`, made executable.
 *
 * A contract's **contract Task** writes a declarations-only types file, the
 * dedicated acceptance test files, and compiling stubs. Its Wave Gate must
 * observe every acceptance testcase FAIL (RED) — collected, so a file that
 * never loads is not a behavioral RED. That gate then stamps the **Acceptance
 * Freeze**: the frozen paths' bytes and the roster of testcases observed red.
 *
 * Each testcase names the Requirements it decides (`AS-003: …`; the rule is
 * `anchor-rule.ts`), and each
 * Requirement has exactly one completion Wave, so a testcase is **due** once
 * the Wave completing all its anchors gates: from then on every Wave Gate needs
 * it present and passing (GREEN). Before that it is **pending**, and its
 * failure is excused — nothing else is. A gate whose report fails outside the
 * acceptance files, or fails a due testcase, is never excused. The I7
 * affected stop check excuses and refuses exactly the same testcases, through
 * the gate's one per-testcase classifier (`classifyReportTestcase`).
 *
 * Tasks run between the contract Wave and the last Wave completing one of its
 * anchors see pending testcases fail in any full-suite run, so their
 * task-level regression obligation is waived by the engine
 * (`acceptance-red-window`, `redWindowPolicy`) and the Wave Gate's engine-run
 * suite, which knows which failures are pending, is their regression
 * authority. That holds for a Task `add-task` appends as for a populated one.
 *
 * Pure: the shell supplies the JUnit projection, report digests and frozen
 * path digests; this module decides and returns data.
 */

// The curated public surface: what callers outside these modules use. The
// sub-modules export more than this file re-exports, for their siblings; only
// this file is the interface. The red-window waiver reason belongs to the
// verification-policy vocabulary and is imported from there.
export {
  CONTRACT_ID,
  COVERABLE_ANCHOR,
  type AcceptanceContract,
  type AcceptanceTestcase,
  type ContractAcceptanceFile,
  type ContractDeclaration,
  type ContractProblem,
  type ContractRevision,
  type ContractTaskView,
  type ContractTypes,
  type FrozenPathDigest,
  type FrozenPathObservation,
  type FrozenPathObservations,
  type LateContractReason,
  type PlanContract,
  type RuntimeSeam,
  type RuntimeSeamDeferral,
} from "./model";
export {
  acceptanceContractsFromPlan,
  acceptanceObservationProblem,
  contractClaimants,
  contractRole,
  contractWave,
  contractWriter,
  coveredAnchors,
  dueWaves,
  frozenPaths,
  pendingAcceptanceFiles,
  redWindowPolicy,
  redWindowTaskIds,
  settledTypesPath,
  writerFrozenPaths,
  type ContractWriterProblem,
} from "./tasks";
export {
  acceptanceExpectation,
  acceptanceObservation,
  classifyReportTestcase,
  emptyAcceptanceExpectation,
  graphAcceptanceExpectation,
  isExpectedRedAcceptanceFailure,
  isFailedReportTestcase,
  judgeAcceptance,
  observeAcceptanceFacts,
  owesAcceptance,
  recordedAcceptanceVerdict,
  suspectReports,
  renderAcceptanceFailure,
  testcaseAcceptanceFile,
  unprojectableFacts,
  type AcceptanceExpectation,
  type AcceptanceFailure,
  type AcceptanceObservation,
  type AcceptanceReportFacts,
  type FailedReportTestcase,
  type RecordedAcceptanceVerdict,
  type ReportTestcaseClass,
} from "./gate";
export {
  ANCHOR_FORM,
  ANCHOR_MENTION_SOURCE,
  ANCHOR_RULE_BRIEF,
  decidesAnchor,
  isUnanchored,
  testcaseAnchors,
  unanchoredReason,
} from "./anchor-rule";
export {
  frozenPathDigests,
  frozenPathDrift,
  frozenPathsToObserve,
  renderFrozenPathDrift,
  renderFrozenPathProblems,
  stampAcceptanceFreezes,
} from "./freeze";
export {
  applyRuntimeSeamDecision,
  decideRuntimeSeams,
  gateRuntimeSeamCheck,
  gateRuntimeSeamJudgements,
  renderRuntimeSeamGaps,
  runtimeSeamGaps,
  runtimeSeamPreflight,
  type RuntimeSeamCheck,
  type RuntimeSeamPreflight,
  type SeamOwnerTaskView,
} from "./runtime-seams";
export { acceptanceSupportModules, type ModuleText } from "./support-modules";
export { parseAcceptanceContracts, parseAcceptanceExpectation, parseAcceptanceReportFacts } from "./wire";
export { contractDeclarationErrors, contractRosterErrors, type ContractBindingTask } from "./binding";
export {
  judgeStopCheck,
  renderStopCheckBlock,
  stopCheckExpectation,
  type OwedAcceptance,
  type OwedStopCheck,
} from "./stop-check";
export {
  acceptanceTrend,
  renderAcceptanceStanding,
  renderUnjudgedWaves,
  unjudgedWaves,
  type AcceptanceStanding,
  type GateAcceptanceFacts,
  type UnjudgedWaves,
} from "./trend";
export {
  isLate,
  lateContractProblems,
  parseLateContractReasons,
  renderLateContractProblem,
} from "./late-contract";
export {
  pendingFreezeAdvisories,
  renderPendingFreezeAdvisories,
} from "./freeze-notice";
