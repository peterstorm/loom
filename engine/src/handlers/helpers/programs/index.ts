/**
 * Curated Public Surface for parent-facing program drivers.
 *
 * Owning volumes may export internal pure helpers for sibling volumes and
 * focused tests. That does not make those helpers part of this caller seam.
 */

export {
  parseCliBindableFacadeProgram,
  parseRegisteredFacadeProgram,
  parseRemediationStartInput,
  parseStandaloneStartInput,
  parseWaveGateStartInput,
  type CliBindableFacadeProgram,
  type CliBindableRegistrationParse,
  type RegisteredFacadeProgram,
  type RegisteredStandaloneProgram,
} from './registration';
export type { RegisteredRemediationProgram, RemediationStartInputV2 } from './remediation-registration';
export type { FacadeAction, FacadeDriveResult, ProgramParse } from './program-result';
// Parent-side spawn admission must prove publication, not trust prompt markers.
export { publishedReviewerRequest } from './durable-requests';
// The retry appendix observers: the one reading of each program's durable
// rejection record, shared by the drives that re-issue a retry and by Pi's
// dispatch check, so both name the same defect the same way.
// `observeIssuedRetryAppendix` is Pi's per-request dispatch answer; it reads
// its run-observed words through the same function the marker expansion uses
// (`observeRunRetryAppendix`, internal to this volume), so the two boundaries
// recompose a retry the same way.
export {
  observeIssuedRetryAppendix,
  observeRefutationRetry,
  observeSpecCheckRetry,
  observeStandaloneRetry,
  observeWaveReviewerRetry,
} from './retry-appendix-observation';
// ADR-0195: what a run of any review program registered and accepted, read for the comparison of backends.
export { readReviewRunAuthority } from './review-run-authority';
export { reviewerProtocolResolver } from './reviewer-protocol-resolution';
// loom#258: the one expansion of a `LOOM_REVIEW_REQUEST` spawn marker into the
// text the engine issued, recomposed from the run — the expansion each
// harness's spawn boundary is to call.
export {
  describeReviewRequestRefusal,
  expandReviewRequest,
  type ReviewRequestExpansion,
  type ReviewRequestExpansionInput,
  type ReviewRequestRefusal,
} from './review-request';
// `renderExtractionOnlyTask` is the render without a supplied authority: its
// input type has no emission authority at all, so a caller cannot
// select or supply the route — whether a render carries a descriptor is decided
// by the durable registration and the Pi-parent environment, never by caller
// input. `renderIssuedRequestHead` is that render's appendix-less head, the
// comparison value of Pi's dispatch check. The program-path seam
// (`renderIssuedRequestTask`, whose `emissionAuthority` is a required
// `RegisteredReviewProgram | null`, and `publishReviewInitialBatch`) is
// deliberately NOT on this surface — descriptor/route projection is internal
// to the programs volume, and publication without an explicit route decision is
// unrepresentable for callers (FR-001/FR-020; the curated surface stays
// parent-caller operations).
export { renderExtractionOnlyTask, renderIssuedRequestHead } from './spawn-task';
export {
  inspectStandaloneFacade,
  prepareStandaloneSuccessorFacadeStart,
  startPreparedStandaloneSuccessor,
  replayStandaloneCapturedEvidence,
  readStandaloneReviewedSource,
  replayStandaloneResultFromEvidence,
  resumeStandaloneFacade,
  startPreparedContractReview,
  startPreparedFixReview,
  startStandaloneFacade,
} from './standalone';
export { restartStandaloneFacade } from './standalone-restart';
// loom#425: the Fix Review's preflight, and the ledger record each completed review and disposition leaves.
export { prepareFixReviewStart } from './fix-review-start';
// ADR-0170, ADR-0222: the contract review's preflight, and the contract reviews found owed.
export { observeOwedContractReviews, observeOwedRevisionReviews, prepareContractReviewStart } from './contract-review';
export { earlierRoundRefusal, keepCompletion } from './branch-review-record';
export { judgeBranchAt } from './branch-review-judgment';
// ADR-0070: a completed plan-design review read as the evidence its acceptance is judged on.
export { readPlanDesignEvidence } from './plan-design-evidence';
// ADR-0157: a branch's Fix Rounds read back as completed reviews, for `inspect --convergence`.
export { readFixRoundConvergence } from './fix-round-evidence';
export { resumeWaveGateFacade } from './wave-gate';
export { prepareWaveGateFacadeStart, startWaveGateFacade } from './wave-gate-start';
export { recoverOrphanedWaveGateFacade, restartWaveGateFacade } from './wave-gate-replacement';
export { applyWaveFacadeSubmission } from './wave-gate-submission';
export { waveAdvisoryDecisionRequestId } from './wave-advisory-decision';
export {
  inspectRemediationFacade,
  prepareRemediationFacadeStart,
  resumeRemediationFacade,
  startRemediationFacade,
  type PreparedRemediationFacadeStart,
} from './remediation';
// ADR-0213: the architecture panel's judges.
export { preparePanelJudgingFacadeStart, resumePanelJudgingFacade, startPanelJudgingFacade } from './panel-judging';
// ADR-0067: the security audit's verification program — its façade driver,
// and the evidence replay `verify --from` and the Pi witness prove result.json by.
export {
  prepareSecurityVerificationFacadeStart,
  replayVerificationOutcome,
  replayVerificationResult,
  resumeSecurityVerificationFacade,
  startSecurityVerificationFacade,
  type AuditBinding,
  type VerificationReplay,
} from './security-verification';
