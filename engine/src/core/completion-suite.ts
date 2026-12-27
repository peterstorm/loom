/**
 * Pure completion-suite domain kernel.
 *
 * The shell observes processes and supplies data to this module. This module
 * performs no process, filesystem, clock, or network I/O.
 */

import { COMPLETION_REPORT_ROOT } from "./engine-owned-paths";
import { match } from "ts-pattern";
import { compareStrings } from "./ordering";
import {
  parseArtifactDigest,
  parseOrchestrationRunId,
  type ArtifactDigest,
  type DomainResult,
  type NonEmpty,
  type OrchestrationRunId,
} from "./orchestration-contract";
import {
  canonicalJson,
  parseReviewPath,
  type JsonValue,
  type ReviewPath,
} from "./review-packet";
import { sha256Hex } from "./digest";
import {
  acceptanceObservation,
  emptyAcceptanceExpectation,
  parseAcceptanceExpectation,
  parseAcceptanceReportFacts,
  recordedAcceptanceVerdict,
  suspectReports,
  type AcceptanceExpectation,
  type AcceptanceFailure,
  type AcceptanceObservation,
  type AcceptanceReportFacts,
} from "./acceptance-contract";
import { allOk, canonicalStructuralEquals, concatNonEmpty, isNonEmpty, mapNonEmpty, nonEmpty, nonEmptyOf } from "./orchestration-contract";
import {
  collectDenseArray,
  exactRecordErrors,
  isPlainRecord,
  parseExactRecord,
  toElementResult,
  type UnknownRecord,
} from "./plain-record";
import { describeMissingReport, parseFoundInstead, type CommandEnd, type FoundInstead, type MissingReport } from "./missing-report";
import { parseUnaffectedBy, type UnaffectedPath } from "./unaffected-paths";
import type { InvariantId } from "./invariant-id";
import { parseOwedInvariantIds, parseOwnerVerificationObservation, type OwnerVerificationParseError } from "./owner-verification/parse";
import { ownerVerificationFailures, renderOwnerVerificationFailure } from "./owner-verification/verdict";
import type { OwnerVerificationFailure, OwnerVerificationObservation } from "./owner-verification/types";
import { classLevelErrorOf, describeClassLevelError, type ClassLevelError, type JunitTestcasesResult } from "./structured-test-report";

const CHECK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
const RESERVED_CHECK_PREFIX = "loom:";
export const FULL_TIER_LINT_CHECK_ID_TEXT = "loom:full-tier-lint" as const;
/** The engine-reserved owner-verification check (G5b AD-1). */
export const OWNER_VERIFICATION_CHECK_ID_TEXT = "loom:owner-verification" as const;
const OPERATOR_VERIFICATION_MANIFEST_PATH = ".loom/verification-manifest.json" as const;

/** Task ownership must never include operator command authority or engine report artifacts. */
export function isProtectedVerificationPath(path: string): boolean {
  return path === OPERATOR_VERIFICATION_MANIFEST_PATH ||
    path.startsWith(`${COMPLETION_REPORT_ROOT}/`);
}

const COMPLETION_SIGNALS = Object.freeze([
  "SIGABRT", "SIGALRM", "SIGBREAK", "SIGBUS", "SIGCHLD", "SIGCONT", "SIGFPE",
  "SIGHUP", "SIGILL", "SIGINFO", "SIGINT", "SIGIO", "SIGIOT", "SIGKILL",
  "SIGLOST", "SIGPIPE", "SIGPOLL", "SIGPROF", "SIGPWR", "SIGQUIT", "SIGSEGV",
  "SIGSTKFLT", "SIGSTOP", "SIGSYS", "SIGTERM", "SIGTRAP", "SIGTSTP", "SIGTTIN",
  "SIGTTOU", "SIGURG", "SIGUSR1", "SIGUSR2", "SIGVTALRM", "SIGWINCH", "SIGXCPU",
  "SIGXFSZ",
] as const);
const COMPLETION_SIGNAL_SET: ReadonlySet<string> = new Set(COMPLETION_SIGNALS);

/** The longest failure message a completion result may store; the at-rest parser refuses longer ones. */
export const MAX_FAILURE_MESSAGE_LENGTH = 4_096;
export const MIN_COMPLETION_CHECK_TIMEOUT_MS = 1 as const;
export const MAX_COMPLETION_CHECK_TIMEOUT_MS = 86_400_000 as const;

declare const COMPLETION_CHECK_ID: unique symbol;
declare const WAVE_NUMBER: unique symbol;
declare const REGISTRATION_REVISION: unique symbol;
declare const COMPLETION_TIMEOUT_MS: unique symbol;

export type CompletionCheckId = string & { readonly [COMPLETION_CHECK_ID]: true };
export type WaveNumber = number & { readonly [WAVE_NUMBER]: true };
export type RegistrationRevision = number & { readonly [REGISTRATION_REVISION]: true };
export type CompletionTimeoutMs = number & { readonly [COMPLETION_TIMEOUT_MS]: true };
export type CompletionSignal = (typeof COMPLETION_SIGNALS)[number];
export type RepositoryRelativePath = ReviewPath | ".";
/** A storable failure message: not blank, and at most `MAX_FAILURE_MESSAGE_LENGTH`
 *  characters. Minted only by `parseFailureMessage` and `boundedFailureMessage`. */
export type FailureMessage = string & { readonly __failureMessage: true };

/** The one brand: every caller below has already proved the text non-blank and bounded. */
const asFailureMessage = (text: string): FailureMessage => text as FailureMessage;

const isStorableFailureMessage = (raw: unknown): raw is string =>
  typeof raw === "string" && raw.trim().length > 0 && raw.length <= MAX_FAILURE_MESSAGE_LENGTH;

/** A failure message as stored, or null when it is blank, too long, or not a string. */
export function parseFailureMessage(raw: unknown): FailureMessage | null {
  return isStorableFailureMessage(raw) ? asFailureMessage(raw) : null;
}

const UNSPECIFIED_FAILURE_MESSAGE = asFailureMessage("completion check failed without a message");

/**
 * Fit any text into a storable failure message: its first
 * `MAX_FAILURE_MESSAGE_LENGTH` characters, or `fallback` when that is blank.
 * Total: a blank fallback yields a fixed message, never an unstorable one.
 */
export function boundedFailureMessage(text: string, fallback: string): FailureMessage {
  return parseFailureMessage(text.slice(0, MAX_FAILURE_MESSAGE_LENGTH)) ??
    parseFailureMessage(fallback.slice(0, MAX_FAILURE_MESSAGE_LENGTH)) ??
    UNSPECIFIED_FAILURE_MESSAGE;
}

export type ReportPolicy =
  | Readonly<{ kind: "not-required" }>
  | Readonly<{ kind: "required-file"; path: ReviewPath }>;
export type CompletionReportOutcome =
  | Readonly<{ kind: "not-required" }>
  | Readonly<{
      kind: "produced";
      path: ReviewPath;
      digest: ArtifactDigest;
      byteLength: number;
    }>
  | Readonly<{ kind: "missing"; path: ReviewPath; found?: FoundInstead }>
  | Readonly<{ kind: "unreadable"; path: ReviewPath; message: FailureMessage }>;
export type CompletionScope = "task" | "wave";

/**
 * The reserved checks are engine authority; project checks come from frozen
 * manifest authority. The owner-verification check exists only when suite
 * authorization was handed an owner check authority (a graph carrying the
 * `owner_obligations` stamp): it binds the stamp's digest and the ids of the
 * owned Invariants the Wave owes coverage and mutation for, in plan order,
 * possibly none.
 */
export type AuthorizedWaveCompletionCheck =
  | Readonly<{
      kind: "engine-full-tier-lint";
      checkId: CompletionCheckId;
      scope: "wave";
      reportPolicy: Readonly<{ kind: "not-required" }>;
    }>
  | Readonly<{
      kind: "engine-owner-verification";
      checkId: CompletionCheckId;
      scope: "wave";
      reportPolicy: Readonly<{ kind: "not-required" }>;
      obligationsDigest: ArtifactDigest;
      owed: readonly InvariantId[];
    }>
  | Readonly<{
      kind: "project-command";
      checkId: CompletionCheckId;
      scope: "wave";
      executable: string;
      args: readonly string[];
      cwd: RepositoryRelativePath;
      timeoutMs: CompletionTimeoutMs;
      reportPolicy: ReportPolicy;
      /** The paths the operator declared cannot affect it: its pass outlives a
       *  change to them alone (ADR-0194). Absent, it runs in every suite. */
      unaffectedBy?: NonEmpty<UnaffectedPath>;
    }>;

/** Spawn failure cannot be confused with facts observed from a spawned process. */
export type CompletionProcessOutcome =
  | Readonly<{ kind: "spawn-failed"; message: FailureMessage }>
  | Readonly<{
      kind: "observed";
      exitCode: number | null;
      timedOut: boolean;
      signal: CompletionSignal | null;
      report: CompletionReportOutcome;
    }>;

/** The report of a check that passed: none was required, or it was produced. */
export type PassingReport = Extract<CompletionReportOutcome, Readonly<{ kind: "not-required" | "produced" }>>;

/** A process that ran to its end and exited 0, its report neither missing nor unreadable. Whether that
 *  is the report its policy asks for is judged against the authorized roster. */
export type CleanPass = Readonly<{ kind: "observed"; exitCode: 0; timedOut: false; signal: null; report: PassingReport }>;

/** The result of a check the suite ran itself. */
export type ExecutedCheckResult = Readonly<{
  checkId: CompletionCheckId;
  scope: CompletionScope;
  outcome: CompletionProcessOutcome;
}>;

/** An earlier clean pass that answered the check in the suite's place (ADR-0194). */
export type ReusedCheckResult = Readonly<{
  checkId: CompletionCheckId;
  scope: CompletionScope;
  outcome: CleanPass;
  /** The Wave Gate run whose clean pass this is. */
  reusedFrom: OrchestrationRunId;
}>;

export type CompletionCheckResult = ExecutedCheckResult | ReusedCheckResult;

type WaveCheckResult = CompletionCheckResult & Readonly<{ scope: "wave" }>;

/** A clean pass but for its exit code, which stays open: acceptance excuses the non-zero exit of a check
 *  whose only failures are acceptance tests expected to fail. */
type AcceptedOutcome = Omit<CleanPass, "exitCode"> & Readonly<{ exitCode: number }>;

/** A check's result as an accepted receipt records it. */
export type AcceptedCheckResult = WaveCheckResult & Readonly<{ outcome: AcceptedOutcome }>;

export const isPassingReport = (report: CompletionReportOutcome): report is PassingReport =>
  report.kind === "not-required" || report.kind === "produced";

export const isCleanPass = (outcome: CompletionProcessOutcome): outcome is CleanPass =>
  outcome.kind === "observed" && outcome.exitCode === 0 && !outcome.timedOut && outcome.signal === null && isPassingReport(outcome.report);

/** A project check whose operator declared what cannot affect it: the only kind an earlier pass may answer (ADR-0194). */
export type ReusableCheck = Extract<AuthorizedWaveCompletionCheck, Readonly<{ kind: "project-command" }>> &
  Readonly<{ unaffectedBy: NonEmpty<UnaffectedPath> }>;

export const isReusableCheck = (check: AuthorizedWaveCompletionCheck): check is ReusableCheck =>
  check.kind === "project-command" && check.unaffectedBy !== undefined;

/** False only for a reused result of a check that declares no `unaffectedBy`, which no earlier pass may answer.
 *  It compares neither check ids nor digests. */
const isReuseAllowed = (check: AuthorizedWaveCompletionCheck, result: CompletionCheckResult): boolean =>
  !("reusedFrom" in result) || isReusableCheck(check);

export type AuthorizedWaveCompletionSuite = Readonly<{
  kind: "authorized-wave-completion-suite";
  runId: OrchestrationRunId;
  wave: WaveNumber;
  revision: RegistrationRevision;
  authorityDigest: ArtifactDigest;
  manifestDigest: ArtifactDigest;
  suiteDigest: ArtifactDigest;
  workspaceDigest: ArtifactDigest;
  checks: NonEmpty<AuthorizedWaveCompletionCheck>;
}>;

export type WaveCompletionSuiteResult = Readonly<{
  kind: "wave-completion-suite-result";
  runId: OrchestrationRunId;
  wave: WaveNumber;
  revision: RegistrationRevision;
  authorityDigest: ArtifactDigest;
  manifestDigest: ArtifactDigest;
  suiteDigest: ArtifactDigest;
  workspaceDigest: ArtifactDigest;
  checks: readonly CompletionCheckResult[];
  acceptance?: AcceptanceObservation;
  /** Present exactly when the suite authorizes the owner-verification check. */
  ownerVerification?: OwnerVerificationObservation;
}>;

export type CompletionSuiteParseError = Readonly<{
  kind: "invalid-completion-suite";
  errors: NonEmpty<string>;
}>;

export type CompletionAuthorityFailure =
  | Readonly<{ kind: "invalid-result"; errors: NonEmpty<string> }>
  | Readonly<{ kind: "stale-result"; mismatchedFields: NonEmpty<CompletionAuthorityField> }>
  | Readonly<{ kind: "missing-check-results"; checkIds: NonEmpty<CompletionCheckId> }>
  | Readonly<{ kind: "surplus-check-results"; checkIds: NonEmpty<CompletionCheckId> }>
  | Readonly<{ kind: "duplicate-check-results"; checkIds: NonEmpty<CompletionCheckId> }>
  /** A result says an earlier pass answered a check the suite must run. */
  | Readonly<{ kind: "unauthorized-reuse"; checkId: CompletionCheckId }>
  | Readonly<{ kind: "wrong-check-scope"; checkId: CompletionCheckId; actualScope: CompletionScope }>
  /** A result says a check ran out of time that its authority gives no time limit. */
  | Readonly<{ kind: "timeout-without-limit"; checkId: CompletionCheckId }>
  | Readonly<{
      kind: "report-policy-mismatch";
      checkId: CompletionCheckId;
      expected: ReportPolicy;
      actual: CompletionReportOutcome;
    }>
  /** The result was judged under a different acceptance expectation than the
   *  protected graph now derives for this gate. */
  | Readonly<{ kind: "acceptance-expectation-mismatch" }>
  /** Acceptance facts name a check whose produced report has another digest. */
  | Readonly<{ kind: "unbound-acceptance-facts"; checkIds: NonEmpty<string> }>
  /** The owner-verification observation is not the one the authorized owner
   *  check binds: absent, unauthorized, verified against other obligations or
   *  other Invariants, or contradicted by the check's own exit. */
  | Readonly<{ kind: "owner-verification-mismatch"; checkId: CompletionCheckId; reason: string }>;

/** An owner-verification finding that could not decide: never a kill, never a pass. */
export type OwnerInfrastructureFinding = Extract<OwnerVerificationFailure, { readonly kind: "infrastructure" }>;
/** An owner-verification finding the matrix test decided: missing siblings, a red baseline, a survivor. */
export type OwnerSemanticFinding = Exclude<OwnerVerificationFailure, { readonly kind: "infrastructure" }>;

export type CompletionAuthorityField =
  | "runId"
  | "wave"
  | "revision"
  | "authorityDigest"
  | "manifestDigest"
  | "suiteDigest"
  | "workspaceDigest";

export type CompletionInfrastructureFailure =
  | Readonly<{ kind: "spawn-failed"; checkId: CompletionCheckId; message: FailureMessage }>
  | Readonly<{ kind: "incomplete-process-observation"; checkId: CompletionCheckId }>
  | Readonly<{
      kind: "report-unreadable";
      checkId: CompletionCheckId;
      path: ReviewPath;
      message: FailureMessage;
    }>
  | Readonly<{ kind: "owner-verification-infrastructure"; checkId: CompletionCheckId; failures: NonEmpty<OwnerInfrastructureFinding> }>
  | CheckTimedOutFailure
  | ClassLevelErrorFailure;

/**
 * A project check stopped at its time limit, so it decided nothing (ADR-0200).
 * How its process ended and what became of its report follow from the stop and
 * are no failures of their own.
 */
type CheckTimedOutFailure = Readonly<{ kind: "timed-out"; checkId: CompletionCheckId; timeoutMs: CompletionTimeoutMs }>;

/**
 * A project check whose report holds Surefire class-level errors: classes that
 * failed outside any one test (a container that did not start, a Spring
 * context that did not load, a failing `@AfterAll`), each with its class and
 * exception, rendered only at the edge (`classLevelErrorLines`). Such a class
 * may have run none, or only some, of its tests, so its report is not a
 * trustworthy verdict on the Wave: a retry at the same workspace runs the
 * suite again (ADR-0111).
 */
export type ClassLevelErrorFailure = Readonly<{ kind: "class-level-error"; checkId: CompletionCheckId; errors: NonEmpty<ClassLevelError> }>;

export type CompletionSemanticFailure =
  | Readonly<{ kind: "signal-termination"; checkId: CompletionCheckId; signal: CompletionSignal }>
  | Readonly<{ kind: "non-zero-exit"; checkId: CompletionCheckId; exitCode: number }>
  /** `end` is how the check's process ended: it decides whether the report's path or the check's own output is what to look at. */
  | Readonly<{ kind: "missing-report"; checkId: CompletionCheckId; report: MissingReport; end: CommandEnd }>
  /** `checkId` is only the check it is reported against; the rejection's `suspects` are those it can come from. */
  | Readonly<{ kind: "acceptance-rejected"; checkId: CompletionCheckId; failures: NonEmpty<AcceptanceFailure> }>
  | Readonly<{ kind: "owner-verification-rejected"; checkId: CompletionCheckId; failures: NonEmpty<OwnerSemanticFinding> }>;

export type AcceptedWaveCompletionReceipt = Readonly<{
  kind: "accepted-wave-completion-suite";
  runId: OrchestrationRunId;
  wave: WaveNumber;
  revision: RegistrationRevision;
  authorityDigest: ArtifactDigest;
  manifestDigest: ArtifactDigest;
  suiteDigest: ArtifactDigest;
  workspaceDigest: ArtifactDigest;
  checks: NonEmpty<AcceptedCheckResult>;
  acceptance?: AcceptanceObservation;
  /** The passing owner-verification observation, when the suite authorizes the check. */
  ownerVerification?: OwnerVerificationObservation;
  resultDigest: ArtifactDigest;
}>;

/** The owner check's undecided findings: the one infrastructure failure a retry at the same workspace may still clear. */
export type OwnerUndecidedFailure = Extract<CompletionInfrastructureFailure, { readonly kind: "owner-verification-infrastructure" }>;

type AcceptanceRejectedFailure = Extract<CompletionSemanticFailure, { readonly kind: "acceptance-rejected" }>;

/**
 * What was decided beside an infrastructure failure, and whether that is all
 * acceptance has to say:
 * - `judged`: its failures are among the decided ones, and none there means
 *   that acceptance holds nothing against the Wave (or the gate owes none);
 * - `unjudged`: a check that must write a report ran out of time, so a testcase
 *   no report holds says nothing yet, and acceptance decided nothing.
 */
type DecidedBeside =
  | Readonly<{ acceptance: "judged"; semanticFailures: readonly CompletionSemanticFailure[] }>
  | Readonly<{ acceptance: "unjudged"; semanticFailures: readonly Exclude<CompletionSemanticFailure, AcceptanceRejectedFailure>[] }>;

/**
 * A rejected suite, classified once by what decided it (#132). Every case
 * carries at least one failure, so a rejection with nothing to say cannot be
 * written:
 * - `authority`: the result is not the one the suite authorizes;
 * - `infrastructure`: a check other than the owner check could not run to its
 *   end (`infrastructureFailures` holds only those); the owner check's undecided
 *   findings (`ownerUndecided`) and any decided failures may sit beside them;
 * - `owner-undecided`: only the owner check could not decide, and nothing else
 *   failed, so a retry at the same workspace may still decide;
 * - `semantic`: some check decided against the Wave; an undecided owner check
 *   beside it (`ownerUndecided`) cannot rescue it, so the rejection is final
 *   at this workspace.
 *
 * `suspects` are the checks that finished and whose report an acceptance
 * failure can come from, whether acceptance was judged or not.
 */
export type RejectedCompletionSuite =
  | Readonly<{ kind: "rejected"; cause: "authority"; authorityFailures: NonEmpty<CompletionAuthorityFailure> }>
  | (DecidedBeside & Readonly<{
      kind: "rejected";
      cause: "infrastructure";
      infrastructureFailures: NonEmpty<Exclude<CompletionInfrastructureFailure, OwnerUndecidedFailure>>;
      ownerUndecided: OwnerUndecidedFailure | null;
      suspects: readonly CompletionCheckId[];
    }>)
  | Readonly<{ kind: "rejected"; cause: "owner-undecided"; ownerUndecided: OwnerUndecidedFailure }>
  | Readonly<{
      kind: "rejected";
      cause: "semantic";
      semanticFailures: NonEmpty<CompletionSemanticFailure>;
      ownerUndecided: OwnerUndecidedFailure | null;
      suspects: readonly CompletionCheckId[];
    }>;

export type CompletionSuiteEvaluation =
  | Readonly<{ kind: "accepted"; receipt: AcceptedWaveCompletionReceipt }>
  | RejectedCompletionSuite;

/** Every failure of a rejection by category, for the diagnostics that list them all; the owner check's undecided findings count as infrastructure. */
export type RejectionFailures = Readonly<{
  authority: readonly CompletionAuthorityFailure[];
  infrastructure: readonly CompletionInfrastructureFailure[];
  semantic: readonly CompletionSemanticFailure[];
}>;

export const rejectionFailures = (rejection: RejectedCompletionSuite): RejectionFailures =>
  match(rejection)
    .with({ cause: "authority" }, ({ authorityFailures }): RejectionFailures => ({ authority: authorityFailures, infrastructure: [], semantic: [] }))
    .with({ cause: "infrastructure" }, ({ infrastructureFailures, ownerUndecided, semanticFailures }): RejectionFailures =>
      ({ authority: [], infrastructure: ownerUndecided === null ? infrastructureFailures : [...infrastructureFailures, ownerUndecided], semantic: semanticFailures }))
    .with({ cause: "owner-undecided" }, ({ ownerUndecided }): RejectionFailures => ({ authority: [], infrastructure: [ownerUndecided], semantic: [] }))
    .with({ cause: "semantic" }, ({ semanticFailures, ownerUndecided }): RejectionFailures =>
      ({ authority: [], infrastructure: ownerUndecided === null ? [] : [ownerUndecided], semantic: semanticFailures }))
    .exhaustive();

/**
 * The owner check's findings in a rejection, one line each (the Invariant,
 * its evidence and the remedy), undecided findings before decided ones: the
 * one wording the gate's diagnostic and status's next action share.
 */
export const ownerVerificationFindingLines = (rejection: RejectedCompletionSuite): readonly string[] => {
  const { infrastructure, semantic } = rejectionFailures(rejection);
  return [...infrastructure, ...semantic].flatMap((failure) =>
    failure.kind === "owner-verification-infrastructure" || failure.kind === "owner-verification-rejected"
      ? failure.failures.map(renderOwnerVerificationFailure)
      : []);
};

/**
 * Where a rejected result is published, decided once from its cause:
 * - `result-slot`: a terminal rejection (`semantic`) fills the workspace's
 *   result slot and is replayed there;
 * - `owner-attempt`: an `owner-undecided` rejection is recorded beside the
 *   slot, which stays free so a retry at the same workspace runs the owner
 *   check again; the slot therefore never holds one;
 * - `none`: an `authority` or `infrastructure` rejection is not the
 *   authorized result and is never published.
 */
export type PublicationSlot = "result-slot" | "owner-attempt" | "none";

export const publicationSlotOf = (rejection: RejectedCompletionSuite): PublicationSlot =>
  match(rejection.cause)
    .with("semantic", (): PublicationSlot => "result-slot")
    .with("owner-undecided", (): PublicationSlot => "owner-attempt")
    .with("authority", "infrastructure", (): PublicationSlot => "none")
    .exhaustive();

/**
 * A rejection read beside the class-level errors the checks' reports hold: an
 * `authority` rejection, and any rejection when no report holds one, is
 * unchanged; otherwise the errors are infrastructure failures and the
 * rejection becomes `infrastructure`, which is never published, so a retry at
 * the same workspace runs the suite again. The failures already decided stay
 * listed beside them (ADR-0111).
 */
export function withClassLevelErrors(
  rejection: RejectedCompletionSuite,
  classLevel: readonly ClassLevelErrorFailure[],
): RejectedCompletionSuite {
  if (!isNonEmpty(classLevel)) return rejection;
  // Neither cause is reached with acceptance unjudged: a check that ran out of time makes the rejection `infrastructure`.
  const judged = { cause: "infrastructure", infrastructureFailures: classLevel, acceptance: "judged" } as const;
  return match(rejection)
    .returnType<RejectedCompletionSuite>()
    .with({ cause: "authority" }, (authority) => authority)
    .with({ cause: "infrastructure" }, (infrastructure) =>
      freeze({ ...infrastructure, infrastructureFailures: concatNonEmpty(infrastructure.infrastructureFailures, classLevel) }))
    .with({ cause: "owner-undecided" }, (undecided) => freeze({ ...undecided, ...judged, semanticFailures: freezeArray([]), suspects: freezeArray([]) }))
    .with({ cause: "semantic" }, (semantic) => freeze({ ...semantic, ...judged }))
    .exhaustive();
}

/** The class-level errors one project check's report holds; null when it holds none or does not parse. */
export function classLevelErrorsOf(checkId: CompletionCheckId, projection: JunitTestcasesResult): ClassLevelErrorFailure | null {
  if (!projection.ok) return null;
  const errors = nonEmpty(projection.value.flatMap((testcase) => testcase.kind === "class-level-error" ? [classLevelErrorOf(testcase)] : []));
  return errors === null ? null : freeze({ kind: "class-level-error", checkId, errors });
}

/** One line per class-level error a rejection holds, each prefixed by its check: the diagnostic's detail lines. */
export const classLevelErrorLines = (rejection: RejectedCompletionSuite): readonly string[] =>
  rejectionFailures(rejection).infrastructure.flatMap((failure) =>
    failure.kind === "class-level-error" ? failure.errors.map((error) => `${failure.checkId}: ${describeClassLevelError(error)}`) : []);

/** One line per check that left no new report: what is at its path instead, and what to do. */
export const missingReportLines = (rejection: RejectedCompletionSuite): readonly string[] =>
  rejectionFailures(rejection).semantic.flatMap((failure) =>
    failure.kind === "missing-report" ? [`${failure.checkId}: ${describeMissingReport(failure.report, failure.end)}`] : []);

const TIMED_OUT_REMEDY = "a check that ran out of time blocks the gate until it finishes: free the machine of other work, then resume this run, " +
  "which runs the suite again";

const ACCEPTANCE_UNJUDGED = "the acceptance tests were not judged, because a check that must write a report did not finish";

/** What to do when a free machine does not help: the limit is the operator's, so the command that raises it needs their yes. */
const raiseRemedy = ({ checkId, timeoutMs }: CheckTimedOutFailure): string =>
  `${checkId}: if a free machine does not help and the check does not hang, ask the user to raise its limit, then resume this run: ` +
  `helper orchestration raise-time-limit --check ${checkId} --timeout-ms <more than ${timeoutMs}> --reason '<why>'`;

/**
 * What the diagnostic says of the checks that ran out of time: each with its
 * limit, what helps, how each limit is raised, the failures decided beside
 * them, which a resume alone may not clear, and whether acceptance is still to
 * be judged. None when no check did.
 */
export function timedOutLines(rejection: RejectedCompletionSuite): readonly string[] {
  const { infrastructure, semantic } = rejectionFailures(rejection);
  const stopped = infrastructure.flatMap((failure) => failure.kind === "timed-out" ? [failure] : []);
  if (stopped.length === 0) return [];
  const isUnjudged = rejection.cause === "infrastructure" && rejection.acceptance === "unjudged";
  return [
    ...stopped.map(({ checkId, timeoutMs }) => `${checkId}: stopped at its time limit of ${timeoutMs} ms, so it decided nothing`),
    TIMED_OUT_REMEDY,
    ...stopped.map(raiseRemedy),
    ...semantic.map(({ checkId, kind }) => `${checkId}: failed beside it (${kind}), and is judged again too`),
    ...(isUnjudged ? [ACCEPTANCE_UNJUDGED] : []),
  ];
}

type Parsed<T> = DomainResult<T, CompletionSuiteParseError>;

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const freezeArray = <T>(values: readonly T[]): readonly T[] => Object.freeze([...values]);
const success = <T>(value: T): Parsed<T> => freeze({ ok: true, value });
const failure = <T>(errors: readonly string[]): Parsed<T> => freeze({
  ok: false,
  error: freeze({
    kind: "invalid-completion-suite",
    errors: nonEmpty(errors) ?? nonEmptyOf("completion suite is invalid"),
  }),
});

function total<T>(parse: () => Parsed<T>): Parsed<T> {
  try {
    return parse();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "unknown parser failure";
    return failure([`completion suite input could not be inspected: ${message.slice(0, 256)}`]);
  }
}

/** An owner-verification wire parse as this module's parse result: the same diagnostics, under the suite's error kind. */
const fromOwnerVerification = <T>(parsed: DomainResult<T, OwnerVerificationParseError>): Parsed<T> =>
  parsed.ok ? success(parsed.value) : failure(parsed.error.errors);

function exactRecord(raw: unknown, fields: readonly string[], path: string): Parsed<UnknownRecord> {
  const record = parseExactRecord(raw, fields, path);
  return record.ok ? success(record.value) : failure(exactRecordErrors(record, path, "an object"));
}

function collect<T>(results: readonly Parsed<T>[]): Parsed<readonly T[]> {
  const errors = results.flatMap((result) => result.ok ? [] : result.error.errors);
  return errors.length === 0
    ? success(freezeArray(results.map((result) => (result as { ok: true; value: T }).value)))
    : failure(errors);
}

function parseDigest(raw: unknown, path: string): Parsed<ArtifactDigest> {
  const parsed = parseArtifactDigest(raw);
  return parsed.ok ? success(parsed.value) : failure([`${path}: ${parsed.error.message}`]);
}

function parseRunId(raw: unknown, path: string): Parsed<OrchestrationRunId> {
  const parsed = parseOrchestrationRunId(raw);
  return parsed.ok ? success(parsed.value) : failure([`${path}: ${parsed.error.message}`]);
}

function parseWave(raw: unknown, path: string): Parsed<WaveNumber> {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1
    ? success(raw as WaveNumber)
    : failure([`${path} must be a positive safe integer`]);
}

function parseRevision(raw: unknown, path: string): Parsed<RegistrationRevision> {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? success(raw as RegistrationRevision)
    : failure([`${path} must be a non-negative safe integer`]);
}

function digest(value: JsonValue): ArtifactDigest {
  return sha256Hex(canonicalJson(value)) as ArtifactDigest;
}

export function parseCompletionCheckId(raw: unknown, path = "checkId"): Parsed<CompletionCheckId> {
  return total(() => typeof raw === "string" && CHECK_ID_PATTERN.test(raw)
    ? success(raw as CompletionCheckId)
    : failure([`${path} must be a non-empty canonical check id`]));
}

/** A reserved check id, parsed once at module load: a reserved id the parser refuses is a broken engine, never data. */
function reservedCheckId(text: string): CompletionCheckId {
  const parsed = parseCompletionCheckId(text);
  if (!parsed.ok) throw new Error(`reserved check id ${text} is not canonical`);
  return parsed.value;
}

/** The engine-reserved id of the full-tier lint, which every suite runs, parsed. */
export const FULL_TIER_LINT_CHECK_ID: CompletionCheckId = reservedCheckId(FULL_TIER_LINT_CHECK_ID_TEXT);

/** The engine-reserved owner-verification check id, parsed (G5b AD-1). */
export const OWNER_VERIFICATION_CHECK_ID: CompletionCheckId = reservedCheckId(OWNER_VERIFICATION_CHECK_ID_TEXT);

/** Parse one signal from the completion domain's closed portable allowlist. */
export function parseCompletionSignal(raw: unknown, path = "signal"): Parsed<CompletionSignal> {
  return total(() => typeof raw === "string" && COMPLETION_SIGNAL_SET.has(raw)
    ? success(raw as CompletionSignal)
    : failure([`${path} must be a recognized completion signal`]));
}

export function parseWaveNumber(raw: unknown, path = "wave"): Parsed<WaveNumber> {
  return total(() => parseWave(raw, path));
}

function parseWorkingDirectory(raw: unknown, path: string): Parsed<RepositoryRelativePath> {
  if (raw === ".") return success(".");
  const parsed = parseReviewPath(raw, path);
  return parsed.ok ? success(parsed.value) : failure(parsed.errors);
}

function parseReportPath(raw: unknown, path: string): Parsed<ReviewPath> {
  const parsed = parseReviewPath(raw, path);
  return parsed.ok ? success(parsed.value) : failure(parsed.errors);
}

const EXECUTABLE_TOKEN_PATTERN = /^[A-Za-z0-9@%_+=:,.-]+(?:\/[A-Za-z0-9@%_+=:,.-]+)*$/;
const PACKAGE_SCRIPT_SUBCOMMANDS = new Set(["build", "check", "run", "run-script", "test"]);
const DIRECT_TOOL_EXECUTABLES = new Set([
  "biome", "cargo", "cmake", "deno", "dotnet", "eslint", "gcc", "g++", "go", "gradle", "gradlew",
  "java", "javac", "jest", "make", "mvn", "mvnw", "ninja", "node", "npm", "perl", "pnpm", "pytest",
  "ruby", "rustc", "tsc", "vitest", "yarn",
]);
const PYTHON_EXECUTABLES = new Set([
  "python", "python3", "python3.10", "python3.11", "python3.12", "python3.13", "python3.14",
  "pypy3",
]);
const ALLOWED_EXECUTABLE_BASENAMES = new Set([
  ...DIRECT_TOOL_EXECUTABLES,
  ...PYTHON_EXECUTABLES,
  "bun",
]);
const PROJECT_SCRIPT_PATTERN = /^(?!-)(?:[A-Za-z0-9@%_+=:,.-]+\/)*[A-Za-z0-9@%_+=:,-]+\.(?:cjs|js|mjs|pl|py|rb|ts|tsx)$/;
const NODE_SCRIPT_EXTENSIONS = new Set(["cjs", "js", "mjs"]);
const BUN_SCRIPT_EXTENSIONS = new Set(["cjs", "js", "mjs", "ts", "tsx"]);
const PYTHON_SCRIPT_EXTENSIONS = new Set(["py"]);
const PERL_SCRIPT_EXTENSIONS = new Set(["pl"]);
const RUBY_SCRIPT_EXTENSIONS = new Set(["rb"]);
const PYTHON_MODULES = new Set(["compileall", "pytest", "unittest"]);

function executableBasename(executable: string): string {
  return executable.slice(executable.lastIndexOf("/") + 1).toLowerCase();
}

function isProjectScript(arg: string, extensions: ReadonlySet<string>): boolean {
  if (!PROJECT_SCRIPT_PATTERN.test(arg) || !parseReviewPath(arg, "runtime script").ok) return false;
  const extension = arg.slice(arg.lastIndexOf(".") + 1);
  return extensions.has(extension);
}

function packageScriptAllowed(args: readonly string[]): boolean {
  const subcommand = args[0];
  return subcommand !== undefined && PACKAGE_SCRIPT_SUBCOMMANDS.has(subcommand);
}

function runtimeInvocationAllowed(executable: string, args: readonly string[]): boolean {
  const first = args[0];
  if (first === undefined) return false;
  if (executable === "node") {
    const inlineOption = (arg: string): boolean =>
      arg === "-e" || arg === "-p" || /^-[^-]*[ep]/.test(arg) ||
      arg === "--eval" || arg.startsWith("--eval=") || arg === "--print" || arg.startsWith("--print=");
    return (first === "--test" && !args.slice(1).some(inlineOption)) ||
      (first === "--check" && args[1] !== undefined && isProjectScript(args[1], NODE_SCRIPT_EXTENSIONS)) ||
      isProjectScript(first, NODE_SCRIPT_EXTENSIONS);
  }
  if (executable === "bun") {
    return first === "build" || first === "run" || first === "test" ||
      isProjectScript(first, BUN_SCRIPT_EXTENSIONS);
  }
  if (executable === "deno") {
    return first === "check" || first === "run" || first === "task" || first === "test";
  }
  if (PYTHON_EXECUTABLES.has(executable)) {
    return isProjectScript(first, PYTHON_SCRIPT_EXTENSIONS) ||
      (first === "-m" && args[1] !== undefined && PYTHON_MODULES.has(args[1]));
  }
  if (executable === "perl") return isProjectScript(first, PERL_SCRIPT_EXTENSIONS);
  if (executable === "ruby") return isProjectScript(first, RUBY_SCRIPT_EXTENSIONS);
  return true;
}

function executablePolicyError(executable: string, args: readonly string[]): string | null {
  const basename = executableBasename(executable);
  if (!ALLOWED_EXECUTABLE_BASENAMES.has(basename)) {
    return `executable basename ${basename} is not in the verification tool allowlist`;
  }
  if (basename === "npm" || basename === "pnpm" || basename === "yarn") {
    return packageScriptAllowed(args)
      ? null
      : `${basename} must use an explicit run, test, check, or build script form`;
  }
  return runtimeInvocationAllowed(basename, args)
    ? null
    : `${basename} arguments do not select an allowed project script, test, check, build, or runtime mode`;
}

function parseExecutable(raw: unknown, path: string): Parsed<string> {
  if (typeof raw !== "string" || raw.length === 0 || raw === "." || raw === ".." ||
      !EXECUTABLE_TOKEN_PATTERN.test(raw)) {
    return failure([`${path} must be one canonical executable token without shell syntax`]);
  }
  if (raw.includes("/")) {
    const parsed = parseReviewPath(raw, path);
    if (!parsed.ok) return failure(parsed.errors);
  }
  return success(raw);
}

function parseArgs(raw: unknown, path: string): Parsed<readonly string[]> {
  if (!Array.isArray(raw)) return failure([`${path} must be an array`]);
  const args: string[] = [];
  const errors: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const arg = raw[index];
    if (typeof arg === "string" && !arg.includes("\0")) args.push(arg);
    else errors.push(`${path}[${index}] must be a string without NUL`);
  }
  return errors.length === 0 ? success(freezeArray(args)) : failure(errors);
}

export function parseCompletionTimeoutMs(raw: unknown, path: string): Parsed<CompletionTimeoutMs> {
  return typeof raw === "number" && Number.isSafeInteger(raw) &&
    raw >= MIN_COMPLETION_CHECK_TIMEOUT_MS && raw <= MAX_COMPLETION_CHECK_TIMEOUT_MS
    ? success(raw as CompletionTimeoutMs)
    : failure([
        `${path} must be an integer from ${MIN_COMPLETION_CHECK_TIMEOUT_MS} through ${MAX_COMPLETION_CHECK_TIMEOUT_MS}`,
      ]);
}

function parseReportPolicy(raw: unknown, path: string): Parsed<ReportPolicy> {
  if (!isPlainRecord(raw)) return failure([`${path} must be an object`]);
  if (raw.kind === "not-required") {
    const record = exactRecord(raw, ["kind"], path);
    return record.ok ? success(freeze({ kind: "not-required" })) : record;
  }
  if (raw.kind !== "required-file") {
    return failure([`${path}.kind must be not-required or required-file`]);
  }
  const record = exactRecord(raw, ["kind", "path"], path);
  if (!record.ok) return record;
  const reportPath = parseReportPath(record.value.path, `${path}.path`);
  return reportPath.ok
    ? success(freeze({ kind: "required-file", path: reportPath.value }))
    : reportPath;
}

type ReservedCheckEnvelope = Readonly<{ id: Parsed<CompletionCheckId>; errors: readonly string[] }>;

/**
 * The envelope every engine-reserved check shares: its id parses and equals
 * the reserved `idText`, its scope is the Wave, and it requires no report.
 * `fields` are the variant's own parsed fields; their errors follow the id's
 * and the report policy's, before the envelope's own rules, in that order.
 */
function reservedCheckEnvelope(
  record: UnknownRecord,
  path: string,
  idText: string,
  label: string,
  fields: readonly Parsed<unknown>[] = [],
): ReservedCheckEnvelope {
  const id = parseCompletionCheckId(record.checkId, `${path}.checkId`);
  const reportPolicy = parseReportPolicy(record.reportPolicy, `${path}.reportPolicy`);
  const errors = [id, reportPolicy, ...fields].flatMap((result) => result.ok ? [] : result.error.errors);
  if (record.scope !== "wave") errors.push(`${path}.scope must equal wave`);
  if (record.checkId !== idText) errors.push(`${path}.checkId must equal ${idText} for the ${label}`);
  if (reportPolicy.ok && reportPolicy.value.kind !== "not-required") {
    errors.push(`${path}.reportPolicy.kind must equal not-required for the ${label}`);
  }
  return { id, errors };
}

function parseEngineAuthorizedCheck(raw: UnknownRecord, path: string): Parsed<AuthorizedWaveCompletionCheck> {
  const record = exactRecord(raw, ["kind", "checkId", "scope", "reportPolicy"], path);
  if (!record.ok) return record;
  const { id, errors } = reservedCheckEnvelope(record.value, path, FULL_TIER_LINT_CHECK_ID_TEXT, "engine check");
  return errors.length === 0 && id.ok
    ? success(freeze({
        kind: "engine-full-tier-lint",
        checkId: id.value,
        scope: "wave",
        reportPolicy: freeze({ kind: "not-required" }),
      }))
    : failure(errors);
}

function parseProjectAuthorizedCheck(raw: UnknownRecord, path: string): Parsed<AuthorizedWaveCompletionCheck> {
  const declaresUnaffected = Object.hasOwn(raw, "unaffectedBy");
  const record = exactRecord(raw, [
    "kind", "checkId", "scope", "executable", "args", "cwd", "timeoutMs", "reportPolicy", ...(declaresUnaffected ? ["unaffectedBy"] : []),
  ], path);
  if (!record.ok) return record;
  const id = parseCompletionCheckId(record.value.checkId, `${path}.checkId`);
  const executable = parseExecutable(record.value.executable, `${path}.executable`);
  const args = parseArgs(record.value.args, `${path}.args`);
  const cwd = parseWorkingDirectory(record.value.cwd, `${path}.cwd`);
  const timeoutMs = parseCompletionTimeoutMs(record.value.timeoutMs, `${path}.timeoutMs`);
  const reportPolicy = parseReportPolicy(record.value.reportPolicy, `${path}.reportPolicy`);
  const unaffectedBy = declaresUnaffected ? parseUnaffectedBy(record.value.unaffectedBy, `${path}.unaffectedBy`) : null;
  const parsed = [id, executable, args, cwd, timeoutMs, reportPolicy];
  const errors = [
    ...parsed.flatMap((result) => result.ok ? [] : result.error.errors),
    ...(unaffectedBy === null || unaffectedBy.ok ? [] : unaffectedBy.error),
  ];
  if (record.value.scope !== "wave") errors.push(`${path}.scope must equal wave`);
  if (typeof record.value.checkId === "string" && record.value.checkId.startsWith(RESERVED_CHECK_PREFIX)) {
    errors.push(`${path}.checkId uses the reserved ${RESERVED_CHECK_PREFIX} namespace`);
  }
  if (executable.ok && args.ok) {
    const policyError = executablePolicyError(executable.value, args.value);
    if (policyError !== null) errors.push(`${path}: ${policyError}`);
  }
  return errors.length === 0 && id.ok && executable.ok && args.ok && cwd.ok && timeoutMs.ok && reportPolicy.ok
    ? success(freeze({
        kind: "project-command",
        checkId: id.value,
        scope: "wave",
        executable: executable.value,
        args: args.value,
        cwd: cwd.value,
        timeoutMs: timeoutMs.value,
        reportPolicy: reportPolicy.value,
        ...(unaffectedBy?.ok === true ? { unaffectedBy: unaffectedBy.value } : {}),
      }))
    : failure(errors);
}

function parseOwnerAuthorizedCheck(raw: UnknownRecord, path: string): Parsed<AuthorizedWaveCompletionCheck> {
  const record = exactRecord(raw, ["kind", "checkId", "scope", "reportPolicy", "obligationsDigest", "owed"], path);
  if (!record.ok) return record;
  const obligations = parseDigest(record.value.obligationsDigest, `${path}.obligationsDigest`);
  const owed = fromOwnerVerification(parseOwedInvariantIds(record.value.owed, `${path}.owed`));
  const { id, errors } = reservedCheckEnvelope(record.value, path, OWNER_VERIFICATION_CHECK_ID_TEXT, "owner check", [obligations, owed]);
  return errors.length === 0 && id.ok && obligations.ok && owed.ok
    ? success(freeze({
        kind: "engine-owner-verification",
        checkId: id.value,
        scope: "wave",
        reportPolicy: freeze({ kind: "not-required" }),
        obligationsDigest: obligations.value,
        owed: owed.value,
      }))
    : failure(errors);
}

function parseAuthorizedCheck(raw: unknown, path: string): Parsed<AuthorizedWaveCompletionCheck> {
  if (!isPlainRecord(raw)) return failure([`${path} must be an object`]);
  if (raw.kind === "engine-full-tier-lint") return parseEngineAuthorizedCheck(raw, path);
  if (raw.kind === "engine-owner-verification") return parseOwnerAuthorizedCheck(raw, path);
  return raw.kind === "project-command"
    ? parseProjectAuthorizedCheck(raw, path)
    : failure([`${path}.kind must be engine-full-tier-lint, engine-owner-verification or project-command`]);
}

/** `command` allowed to run for `limitMs` at most: never longer than it was authorized for, nor shorter than any command may be, which is also what a limit that is no number gives. */
export function shortenedTo<Command extends Readonly<{ timeoutMs: CompletionTimeoutMs }>>(command: Command, limitMs: number): Command {
  const wholeMs = limitMs >= MIN_COMPLETION_CHECK_TIMEOUT_MS ? Math.floor(limitMs) : MIN_COMPLETION_CHECK_TIMEOUT_MS;
  return Object.freeze({ ...command, timeoutMs: Math.min(command.timeoutMs, wholeMs) as CompletionTimeoutMs });
}

export function parseAuthorizedWaveCompletionCheck(
  raw: unknown,
  path = "check",
): Parsed<AuthorizedWaveCompletionCheck> {
  return total(() => parseAuthorizedCheck(raw, path));
}

/** The check ids that occur more than once, each named once, sorted. */
function repeatedCheckIds(checks: readonly Readonly<{ checkId: CompletionCheckId }>[]): readonly CompletionCheckId[] {
  const checkIds = checks.map(({ checkId }) => checkId);
  return [...new Set(checkIds.filter((checkId, index) => checkIds.indexOf(checkId) !== index))].sort(compareStrings);
}

function canonicalAuthorizedChecks(
  raw: unknown,
  path: string,
): Parsed<NonEmpty<AuthorizedWaveCompletionCheck>> {
  if (!Array.isArray(raw)) return failure([`${path} must be a non-empty array`]);
  if (raw.length === 0) return failure([`${path} must be non-empty`]);
  const parsed = collect(raw.map((check, index) => parseAuthorizedCheck(check, `${path}[${index}]`)));
  if (!parsed.ok) return parsed;
  const repeated = repeatedCheckIds(parsed.value);
  if (repeated.length > 0) return failure([`${path} repeats check ids: ${repeated.join(", ")}`]);
  if (!parsed.value.some(({ checkId }) => checkId === FULL_TIER_LINT_CHECK_ID_TEXT)) {
    return failure([`${path} must contain the reserved ${FULL_TIER_LINT_CHECK_ID_TEXT} check`]);
  }
  const sorted = nonEmpty([...parsed.value].sort((left, right) => compareStrings(left.checkId, right.checkId)));
  return sorted === null ? failure([`${path} must be non-empty`]) : success(sorted);
}

function suiteDigestOf(checks: NonEmpty<AuthorizedWaveCompletionCheck>): ArtifactDigest {
  return digest({
    kind: "wave-completion-suite-roster",
    checks,
  });
}

/** Stable digest of one authorized check: its command, limits, report policy and declarations. */
export const completionCheckDigest = (check: AuthorizedWaveCompletionCheck): ArtifactDigest => digest(check);

/** Stable digest over the canonical authorized roster. */
export function completionSuiteDigest(
  rawChecks: unknown,
): Parsed<ArtifactDigest> {
  return total(() => {
    const checks = canonicalAuthorizedChecks(rawChecks, "checks");
    return checks.ok ? success(suiteDigestOf(checks.value)) : checks;
  });
}

type AuthorityParts = Omit<AuthorizedWaveCompletionSuite, "kind" | "suiteDigest">;

function parseAuthorityParts(raw: UnknownRecord, path: string): Parsed<AuthorityParts> {
  const runId = parseRunId(raw.runId, `${path}.runId`);
  const wave = parseWave(raw.wave, `${path}.wave`);
  const revision = parseRevision(raw.revision, `${path}.revision`);
  const authorityDigest = parseDigest(raw.authorityDigest, `${path}.authorityDigest`);
  const manifestDigest = parseDigest(raw.manifestDigest, `${path}.manifestDigest`);
  const workspaceDigest = parseDigest(raw.workspaceDigest, `${path}.workspaceDigest`);
  const checks = canonicalAuthorizedChecks(raw.checks, `${path}.checks`);
  const parsed = [runId, wave, revision, authorityDigest, manifestDigest, workspaceDigest, checks];
  const errors = parsed.flatMap((result) => result.ok ? [] : result.error.errors);
  if (errors.length > 0 || !runId.ok || !wave.ok || !revision.ok || !authorityDigest.ok ||
      !manifestDigest.ok || !workspaceDigest.ok || !checks.ok) return failure(errors);
  return success(freeze({
    runId: runId.value,
    wave: wave.value,
    revision: revision.value,
    authorityDigest: authorityDigest.value,
    manifestDigest: manifestDigest.value,
    workspaceDigest: workspaceDigest.value,
    checks: checks.value,
  }));
}

/** Mint non-empty canonical suite authority from exact unknown input. */
export function createAuthorizedWaveCompletionSuite(raw: unknown): Parsed<AuthorizedWaveCompletionSuite> {
  return total(() => {
    const record = exactRecord(raw, [
      "runId", "wave", "revision", "authorityDigest", "manifestDigest", "workspaceDigest", "checks",
    ], "authorizedSuiteInput");
    if (!record.ok) return record;
    const parts = parseAuthorityParts(record.value, "authorizedSuiteInput");
    return parts.ok
      ? success(freeze({
          kind: "authorized-wave-completion-suite",
          ...parts.value,
          suiteDigest: suiteDigestOf(parts.value.checks),
        }))
      : parts;
  });
}

/** Rehydrate persisted authority and verify its declared suite digest. */
export function parseAuthorizedWaveCompletionSuite(raw: unknown): Parsed<AuthorizedWaveCompletionSuite> {
  return total(() => {
    const record = exactRecord(raw, [
      "kind", "runId", "wave", "revision", "authorityDigest", "manifestDigest", "suiteDigest",
      "workspaceDigest", "checks",
    ], "authorizedSuite");
    if (!record.ok) return record;
    if (record.value.kind !== "authorized-wave-completion-suite") {
      return failure(["authorizedSuite.kind must equal authorized-wave-completion-suite"]);
    }
    const parts = parseAuthorityParts(record.value, "authorizedSuite");
    const declaredDigest = parseDigest(record.value.suiteDigest, "authorizedSuite.suiteDigest");
    const errors = [parts, declaredDigest].flatMap((result) => result.ok ? [] : result.error.errors);
    if (errors.length > 0 || !parts.ok || !declaredDigest.ok) return failure(errors);
    const expectedDigest = suiteDigestOf(parts.value.checks);
    if (declaredDigest.value !== expectedDigest) {
      return failure(["authorizedSuite.suiteDigest does not match its canonical checks"]);
    }
    return success(freeze({
      kind: "authorized-wave-completion-suite",
      ...parts.value,
      suiteDigest: expectedDigest,
    }));
  });
}

function parseReportOutcome(raw: unknown, path: string): Parsed<CompletionReportOutcome> {
  if (!isPlainRecord(raw)) return failure([`${path} must be an object`]);
  if (raw.kind === "not-required") {
    const record = exactRecord(raw, ["kind"], path);
    return record.ok ? success(freeze({ kind: "not-required" })) : record;
  }
  if (raw.kind === "missing") {
    const saysFound = Object.hasOwn(raw, "found");
    const record = exactRecord(raw, ["kind", "path", ...(saysFound ? ["found"] : [])], path);
    if (!record.ok) return record;
    const reportPath = parseReportPath(record.value.path, `${path}.path`);
    if (!reportPath.ok) return reportPath;
    if (!saysFound) return success(freeze({ kind: "missing", path: reportPath.value }));
    const found = parseFoundInstead(record.value.found);
    return found === null
      ? failure([`${path}.found must be nothing, stale-file, or not-a-file`])
      : success(freeze({ kind: "missing", path: reportPath.value, found }));
  }
  if (raw.kind === "unreadable") {
    const record = exactRecord(raw, ["kind", "path", "message"], path);
    if (!record.ok) return record;
    const reportPath = parseReportPath(record.value.path, `${path}.path`);
    const message = parseFailureMessage(record.value.message);
    const errors = reportPath.ok ? [] : [...reportPath.error.errors];
    if (message === null) {
      errors.push(`${path}.message must be non-empty and at most ${MAX_FAILURE_MESSAGE_LENGTH} characters`);
    }
    return errors.length === 0 && reportPath.ok && message !== null
      ? success(freeze({ kind: "unreadable", path: reportPath.value, message }))
      : failure(errors);
  }
  if (raw.kind !== "produced") {
    return failure([`${path}.kind must be not-required, produced, missing, or unreadable`]);
  }
  const record = exactRecord(raw, ["kind", "path", "digest", "byteLength"], path);
  if (!record.ok) return record;
  const reportPath = parseReportPath(record.value.path, `${path}.path`);
  const reportDigest = parseDigest(record.value.digest, `${path}.digest`);
  const errors = [reportPath, reportDigest].flatMap((result) => result.ok ? [] : result.error.errors);
  if (!(typeof record.value.byteLength === "number" && Number.isSafeInteger(record.value.byteLength) &&
      record.value.byteLength >= 0)) {
    errors.push(`${path}.byteLength must be a non-negative safe integer`);
  }
  return errors.length === 0 && reportPath.ok && reportDigest.ok
    ? success(freeze({
        kind: "produced",
        path: reportPath.value,
        digest: reportDigest.value,
        byteLength: record.value.byteLength as number,
      }))
    : failure(errors);
}

export function parseCompletionReportOutcome(
  raw: unknown,
  path = "report",
): Parsed<CompletionReportOutcome> {
  return total(() => parseReportOutcome(raw, path));
}

function parseOutcome(raw: unknown, path: string): Parsed<CompletionProcessOutcome> {
  if (!isPlainRecord(raw)) return failure([`${path} must be an object`]);
  if (raw.kind === "spawn-failed") {
    const record = exactRecord(raw, ["kind", "message"], path);
    if (!record.ok) return record;
    const message = parseFailureMessage(record.value.message);
    return message !== null
      ? success(freeze({ kind: "spawn-failed", message }))
      : failure([`${path}.message must be non-empty and at most ${MAX_FAILURE_MESSAGE_LENGTH} characters`]);
  }
  if (raw.kind !== "observed") return failure([`${path}.kind must be spawn-failed or observed`]);
  const record = exactRecord(raw, ["kind", "exitCode", "timedOut", "signal", "report"], path);
  if (!record.ok) return record;
  const report = parseReportOutcome(record.value.report, `${path}.report`);
  const signal: Parsed<CompletionSignal | null> = record.value.signal === null
    ? success(null)
    : parseCompletionSignal(record.value.signal, `${path}.signal`);
  const errors = [report, signal].flatMap((result) => result.ok ? [] : result.error.errors);
  if (record.value.exitCode !== null &&
      !(typeof record.value.exitCode === "number" && Number.isSafeInteger(record.value.exitCode) && record.value.exitCode >= 0)) {
    errors.push(`${path}.exitCode must be null or a non-negative safe integer`);
  }
  if (typeof record.value.timedOut !== "boolean") errors.push(`${path}.timedOut must be a boolean`);
  return errors.length === 0 && report.ok && signal.ok
    ? success(freeze({
        kind: "observed",
        exitCode: record.value.exitCode as number | null,
        timedOut: record.value.timedOut as boolean,
        signal: signal.value,
        report: report.value,
      }))
    : failure(errors);
}

export function parseCompletionProcessOutcome(
  raw: unknown,
  path = "outcome",
): Parsed<CompletionProcessOutcome> {
  return total(() => parseOutcome(raw, path));
}

function parseExecutedAnswer(record: UnknownRecord, path: string): Parsed<Pick<ExecutedCheckResult, "outcome">> {
  const outcome = parseOutcome(record.outcome, `${path}.outcome`);
  return outcome.ok ? success({ outcome: outcome.value }) : outcome;
}

function parseReusedAnswer(record: UnknownRecord, path: string): Parsed<Pick<ReusedCheckResult, "outcome" | "reusedFrom">> {
  const outcome = parseOutcome(record.outcome, `${path}.outcome`);
  const reusedFrom = parseRunId(record.reusedFrom, `${path}.reusedFrom`);
  if (outcome.ok && reusedFrom.ok && isCleanPass(outcome.value)) {
    return success({ outcome: outcome.value, reusedFrom: reusedFrom.value });
  }
  const errors = [outcome, reusedFrom].flatMap((result) => result.ok ? [] : result.error.errors);
  if (outcome.ok && !isCleanPass(outcome.value)) errors.push(`${path}.reusedFrom is recorded only on a clean pass`);
  return failure(errors);
}

function parseCheckResult(raw: unknown, path: string): Parsed<CompletionCheckResult> {
  const isReused = isPlainRecord(raw) && Object.hasOwn(raw, "reusedFrom");
  const record = exactRecord(raw, ["checkId", "scope", "outcome", ...(isReused ? ["reusedFrom"] : [])], path);
  if (!record.ok) return record;
  const checkId = parseCompletionCheckId(record.value.checkId, `${path}.checkId`);
  const answer = isReused ? parseReusedAnswer(record.value, path) : parseExecutedAnswer(record.value, path);
  const { scope } = record.value;
  const isScope = scope === "task" || scope === "wave";
  if (checkId.ok && answer.ok && isScope) return success(freeze({ checkId: checkId.value, scope, ...answer.value }));
  const errors = [checkId, answer].flatMap((result) => result.ok ? [] : result.error.errors);
  if (!isScope) errors.push(`${path}.scope must be task or wave`);
  return failure(errors);
}

export function parseCompletionCheckResult(raw: unknown, path = "result"): Parsed<CompletionCheckResult> {
  return total(() => parseCheckResult(raw, path));
}

function parseCheckResults(raw: unknown, path: string): Parsed<readonly CompletionCheckResult[]> {
  const results = collectDenseArray(raw, path, (value, elementPath) =>
    toElementResult(parseCheckResult(value, elementPath)));
  if (results.kind === "not-array") return failure([`${path} must be an array`]);
  return results.errors.length === 0
    ? success(freezeArray([...results.values].sort((left, right) => compareStrings(left.checkId, right.checkId))))
    : failure(results.errors);
}

/** The optional `ownerVerification` field of a result or receipt envelope. */
function parseOptionalOwnerVerification(raw: unknown, path: string): Parsed<OwnerVerificationObservation | undefined> {
  if (!isPlainRecord(raw) || !Object.hasOwn(raw, "ownerVerification")) return success(undefined);
  return fromOwnerVerification(parseOwnerVerificationObservation(raw.ownerVerification, `${path}.ownerVerification`));
}

/** Parse the persisted acceptance observation: an exact expectation and one
 *  facts record per check, at most. */
function parseAcceptanceObservation(raw: unknown, path: string): Parsed<AcceptanceObservation> {
  const record = exactRecord(raw, ["expectation", "facts"], path);
  if (!record.ok) return record;
  const expectation = parseAcceptanceExpectation(record.value.expectation, `${path}.expectation`);
  if (!expectation.ok) return failure([expectation.error]);
  if (!Array.isArray(record.value.facts)) return failure([`${path}.facts must be an array`]);
  const facts: AcceptanceReportFacts[] = [];
  for (const [index, entry] of record.value.facts.entries()) {
    const parsed = parseAcceptanceReportFacts(entry, `${path}.facts[${index}]`);
    if (!parsed.ok) return failure([parsed.error]);
    facts.push(parsed.value);
  }
  const checkIds = facts.map(({ checkId }) => checkId);
  if (new Set(checkIds).size !== checkIds.length) return failure([`${path}.facts names a check more than once`]);
  const observation = acceptanceObservation(expectation.value, facts);
  return observation === undefined
    ? failure([`${path} must be absent when the gate owes no contract anything`])
    : success(observation);
}

/** The optional `acceptance` field of a result or receipt envelope. */
function parseOptionalAcceptance(raw: unknown, path: string): Parsed<AcceptanceObservation | undefined> {
  return isPlainRecord(raw) && Object.hasOwn(raw, "acceptance")
    ? parseAcceptanceObservation(raw.acceptance, `${path}.acceptance`)
    : success(undefined);
}

/** Facts whose check produced no report with the digest the facts were read from. */
function unboundFactChecks(
  checks: readonly CompletionCheckResult[],
  facts: readonly AcceptanceReportFacts[],
): readonly string[] {
  return facts.flatMap(({ checkId, reportDigest }) => {
    const check = checks.find((candidate) => candidate.checkId === checkId);
    const report = check?.outcome.kind === "observed" ? check.outcome.report : null;
    return report?.kind === "produced" && report.digest === reportDigest ? [] : [checkId];
  });
}

/** How a check ended when its time limit did not stop it. */
type EndedOutcome =
  | Extract<CompletionProcessOutcome, Readonly<{ kind: "spawn-failed" }>>
  | (Extract<CompletionProcessOutcome, Readonly<{ kind: "observed" }>> & Readonly<{ timedOut: false }>);

type EndedCheck = WaveCheckResult & Readonly<{ outcome: EndedOutcome }>;

const hasEnded = (check: WaveCheckResult): check is EndedCheck => check.outcome.kind === "spawn-failed" || !check.outcome.timedOut;

/** A check that could not be observed to its end. */
type UnobservedCheckFailure = Exclude<CompletionInfrastructureFailure, OwnerUndecidedFailure | ClassLevelErrorFailure>;
/** A check whose observed process decided against the Wave. */
type FailedCheckFailure = Exclude<CompletionSemanticFailure, Readonly<{ kind: "acceptance-rejected" | "owner-verification-rejected" }>>;
type CheckProcessFailure = UnobservedCheckFailure | FailedCheckFailure;

const IS_UNOBSERVED: Readonly<Record<UnobservedCheckFailure["kind"], true> & Record<FailedCheckFailure["kind"], false>> = freeze({
  "spawn-failed": true,
  "incomplete-process-observation": true,
  "report-unreadable": true,
  "timed-out": true,
  "signal-termination": false,
  "non-zero-exit": false,
  "missing-report": false,
});

const isUnobserved = (failure: CheckProcessFailure): failure is UnobservedCheckFailure => IS_UNOBSERVED[failure.kind];

const isFailed = (failure: CheckProcessFailure): failure is FailedCheckFailure => !isUnobserved(failure);

const refused = <E>(failures: NonEmpty<E>): DomainResult<never, NonEmpty<E>> => freeze({ ok: false, error: failures });

/** How the process ended when a receipt may record it, or each fact that forbids it as its own failure. */
function judgeTermination(
  checkId: CompletionCheckId,
  { exitCode, timedOut, signal }: Extract<EndedOutcome, Readonly<{ kind: "observed" }>>,
  isExitExcused: boolean,
): DomainResult<Omit<AcceptedOutcome, "report">, NonEmpty<CheckProcessFailure>> {
  const badExit: readonly CheckProcessFailure[] = exitCode === null || exitCode === 0 || isExitExcused
    ? []
    : [freeze({ kind: "non-zero-exit", checkId, exitCode })];
  if (signal !== null) return refused([freeze({ kind: "signal-termination", checkId, signal }), ...badExit]);
  if (exitCode === null) return refused([freeze({ kind: "incomplete-process-observation", checkId })]);
  return isNonEmpty(badExit) ? refused(badExit) : freeze({ ok: true, value: { kind: "observed", exitCode, timedOut, signal } });
}

const reportFailure = (
  checkId: CompletionCheckId,
  report: Exclude<CompletionReportOutcome, PassingReport>,
  { exitCode, signal }: CommandEnd,
): CheckProcessFailure =>
  report.kind === "missing"
    ? freeze({ kind: "missing-report", checkId, report, end: freeze({ exitCode, signal }) })
    : freeze({ kind: "report-unreadable", checkId, path: report.path, message: report.message });

/**
 * The result of a Wave check that ended, as a receipt may record it, or every
 * process fact that keeps it out: the one judgement the evaluator and the
 * receipt parser share. A reused result is a clean pass already.
 */
function acceptCheck(check: EndedCheck, isExitExcused: boolean): DomainResult<AcceptedCheckResult, NonEmpty<CheckProcessFailure>> {
  if ("reusedFrom" in check) return freeze({ ok: true, value: check });
  const { checkId, scope, outcome } = check;
  if (outcome.kind === "spawn-failed") return refused([freeze({ kind: "spawn-failed", checkId, message: outcome.message })]);
  const ended = judgeTermination(checkId, outcome, isExitExcused);
  const { report } = outcome;
  if (!isPassingReport(report)) return refused(concatNonEmpty(ended.ok ? [] : ended.error, [reportFailure(checkId, report, outcome)]));
  return ended.ok ? freeze({ ok: true, value: freeze({ checkId, scope, outcome: freeze({ ...ended.value, report }) }) }) : ended;
}

function parseAcceptedCheck(check: CompletionCheckResult, path: string, excused: ReadonlySet<string>): Parsed<AcceptedCheckResult> {
  // Judged as a Wave check whatever its scope, so a wrong scope does not hide a wrong outcome.
  const judged: WaveCheckResult = isWaveScoped(check) ? check : { ...check, scope: "wave" };
  const accepted = hasEnded(judged) ? acceptCheck(judged, excused.has(check.checkId)) : null;
  if (accepted?.ok === true && isWaveScoped(check)) return success(accepted.value);
  const errors: string[] = [];
  if (!isWaveScoped(check)) errors.push(`${path} check ${check.checkId} must have wave scope`);
  if (accepted?.ok !== true) {
    errors.push(check.outcome.kind === "spawn-failed"
      ? `${path} check ${check.checkId} must have an observed successful outcome`
      : `${path} check ${check.checkId} is not a successful completion result`);
  }
  return failure(errors);
}

function parseAcceptedChecks(
  raw: unknown,
  path: string,
  excused: ReadonlySet<string>,
): Parsed<NonEmpty<AcceptedCheckResult>> {
  const parsed = parseCheckResults(raw, path);
  if (!parsed.ok) return parsed;
  const accepted = collect(parsed.value.map((check) => parseAcceptedCheck(check, path, excused)));
  const checks = accepted.ok ? nonEmpty(accepted.value) : null;
  const errors: string[] = accepted.ok ? [] : [...accepted.error.errors];
  if (parsed.value.length === 0) errors.push(`${path} must be non-empty`);
  const repeated = repeatedCheckIds(parsed.value);
  if (repeated.length > 0) errors.push(`${path} repeats check ids: ${repeated.join(", ")}`);
  if (!parsed.value.some(({ checkId }) => checkId === FULL_TIER_LINT_CHECK_ID_TEXT)) {
    errors.push(`${path} must contain the reserved ${FULL_TIER_LINT_CHECK_ID_TEXT} check`);
  }
  return errors.length === 0 && checks !== null ? success(checks) : failure(errors);
}

type WaveCompletionEnvelope<Checks extends readonly CompletionCheckResult[], Extra extends object> =
  Readonly<{
    runId: OrchestrationRunId;
    wave: WaveNumber;
    revision: RegistrationRevision;
    authorityDigest: ArtifactDigest;
    manifestDigest: ArtifactDigest;
    suiteDigest: ArtifactDigest;
    workspaceDigest: ArtifactDigest;
    checks: Checks;
  }> & Readonly<Extra>;

type WaveCompletionEnvelopeContract<Checks extends readonly CompletionCheckResult[], Extra extends object> =
  Readonly<{
    path: string;
    expectedKind: "accepted-wave-completion-suite" | "wave-completion-suite-result";
    extraFields: readonly string[];
    parseChecks: (raw: unknown, path: string) => Parsed<Checks>;
    parseExtra: (record: UnknownRecord, path: string) => Parsed<Extra>;
  }>;

/** `acceptance` and `ownerVerification` join the exact field set only when
 *  present: results and receipts written before contracts or owner
 *  verification existed carry no such field. */
const optionalEnvelopeFields = (raw: unknown): readonly string[] =>
  isPlainRecord(raw) ? ["acceptance", "ownerVerification"].filter((field) => Object.hasOwn(raw, field)) : [];

/** The observed optional observations, spread only when present. */
const optionalObservations = (
  acceptance: AcceptanceObservation | undefined,
  ownerVerification: OwnerVerificationObservation | undefined,
) => ({
  ...(acceptance === undefined ? {} : { acceptance }),
  ...(ownerVerification === undefined ? {} : { ownerVerification }),
});

/** Parse the exact authority envelope shared by accepted receipts and observed results. */
function parseExactWaveCompletionEnvelope<
  Checks extends readonly CompletionCheckResult[],
  Extra extends object,
>(
  raw: unknown,
  contract: WaveCompletionEnvelopeContract<Checks, Extra>,
): Parsed<WaveCompletionEnvelope<Checks, Extra>> {
  const { path } = contract;
  const record = exactRecord(raw, [
    "kind", "runId", "wave", "revision", "authorityDigest", "manifestDigest", "suiteDigest",
    "workspaceDigest", "checks", ...contract.extraFields, ...optionalEnvelopeFields(raw),
  ], path);
  if (!record.ok) return record;
  const runId = parseRunId(record.value.runId, `${path}.runId`);
  const wave = parseWave(record.value.wave, `${path}.wave`);
  const revision = parseRevision(record.value.revision, `${path}.revision`);
  const authorityDigest = parseDigest(record.value.authorityDigest, `${path}.authorityDigest`);
  const manifestDigest = parseDigest(record.value.manifestDigest, `${path}.manifestDigest`);
  const suiteDigest = parseDigest(record.value.suiteDigest, `${path}.suiteDigest`);
  const workspaceDigest = parseDigest(record.value.workspaceDigest, `${path}.workspaceDigest`);
  const checks = contract.parseChecks(record.value.checks, `${path}.checks`);
  const extra = contract.parseExtra(record.value, path);
  const parsed = [runId, wave, revision, authorityDigest, manifestDigest, suiteDigest, workspaceDigest, checks, extra];
  const errors = parsed.flatMap((result) => result.ok ? [] : result.error.errors);
  if (record.value.kind !== contract.expectedKind) {
    errors.push(`${path}.kind must equal ${contract.expectedKind}`);
  }
  if (errors.length > 0 || !runId.ok || !wave.ok || !revision.ok || !authorityDigest.ok ||
      !manifestDigest.ok || !suiteDigest.ok || !workspaceDigest.ok || !checks.ok || !extra.ok) {
    return failure(errors);
  }
  return success(freeze({
    runId: runId.value,
    wave: wave.value,
    revision: revision.value,
    authorityDigest: authorityDigest.value,
    manifestDigest: manifestDigest.value,
    suiteDigest: suiteDigest.value,
    workspaceDigest: workspaceDigest.value,
    checks: checks.value,
    ...extra.value,
  }));
}

/**
 * Rehydrate only a successful, non-empty, exact accepted roster with intact
 * digest authority. A non-zero exit is successful only when the receipt's own
 * acceptance observation excuses it — the receipt proves itself, so no reader
 * has to trust the evaluator that minted it.
 */
export function parseAcceptedWaveCompletionReceipt(raw: unknown): Parsed<AcceptedWaveCompletionReceipt> {
  return total(() => {
    const acceptance = parseOptionalAcceptance(raw, "acceptedReceipt");
    if (!acceptance.ok) return acceptance;
    const ownerVerification = parseOptionalOwnerVerification(raw, "acceptedReceipt");
    if (!ownerVerification.ok) return ownerVerification;
    if (ownerVerification.value !== undefined && ownerVerificationFailures(ownerVerification.value).length > 0) {
      return failure(["acceptedReceipt.ownerVerification records findings an accepted receipt cannot carry"]);
    }
    // The receipt proves itself: its own recorded observation decides which
    // non-zero exits are excused and whether it carries failures it could
    // never have been accepted with.
    const verdict = recordedAcceptanceVerdict(acceptance.value);
    const envelope = parseExactWaveCompletionEnvelope(raw, {
      path: "acceptedReceipt",
      expectedKind: "accepted-wave-completion-suite",
      extraFields: ["resultDigest"],
      parseChecks: (checks, path) => parseAcceptedChecks(checks, path, verdict.excused),
      parseExtra: (record, path) => {
        const resultDigest = parseDigest(record.resultDigest, `${path}.resultDigest`);
        return resultDigest.ok
          ? success(freeze({
              resultDigest: resultDigest.value,
              ...optionalObservations(acceptance.value, ownerVerification.value),
            }))
          : resultDigest;
      },
    });
    if (!envelope.ok) return envelope;
    if (acceptance.value !== undefined) {
      const unbound = unboundFactChecks(envelope.value.checks, acceptance.value.facts);
      if (unbound.length > 0) return failure([`acceptedReceipt.acceptance facts are unbound for ${unbound.join(", ")}`]);
      if (verdict.failures.length > 0) {
        return failure(["acceptedReceipt.acceptance records failures an accepted receipt cannot carry"]);
      }
    }
    const ownerError = receiptOwnerError(envelope.value.checks, ownerVerification.value);
    if (ownerError !== null) return failure([ownerError]);
    const { resultDigest, ...authority } = envelope.value;
    const body = freeze({ kind: "accepted-wave-completion-suite" as const, ...authority });
    const expectedDigest = digest(body);
    return resultDigest === expectedDigest
      ? success(freeze({ ...body, resultDigest: expectedDigest }))
      : failure(["acceptedReceipt.resultDigest does not match its canonical receipt"]);
  });
}

/**
 * Why a receipt's owner observation is not the one its own roster implies, or
 * null (#132): the observation is present exactly when the roster carries the
 * owner check. The receipt proves this itself, as the evaluator proved it for
 * the result it minted the receipt from, so no reader trusts the writer. The
 * owner check's exit needs no second proof here: the receipt refuses an
 * observation with any finding, so the exit it derives is 0, and
 * `parseAcceptedChecks` already refuses any other exit (only acceptance facts
 * excuse one, and those must bind a produced report the owner check never has).
 */
function receiptOwnerError(
  checks: readonly CompletionCheckResult[],
  observation: OwnerVerificationObservation | undefined,
): string | null {
  const rosterCarriesOwner = checks.some(({ checkId }) => checkId === OWNER_VERIFICATION_CHECK_ID);
  if (rosterCarriesOwner === (observation !== undefined)) return null;
  return rosterCarriesOwner
    ? "acceptedReceipt carries loom:owner-verification without its ownerVerification observation"
    : "acceptedReceipt.ownerVerification is present, but its roster carries no loom:owner-verification check";
}

/** Parse unknown observed suite data. Roster exactness is evaluated against authority, not guessed here. */
export function parseWaveCompletionSuiteResult(raw: unknown): Parsed<WaveCompletionSuiteResult> {
  return total(() => {
    const envelope = parseExactWaveCompletionEnvelope(raw, {
      path: "suiteResult",
      expectedKind: "wave-completion-suite-result",
      extraFields: [],
      parseChecks: parseCheckResults,
      parseExtra: () => {
        const acceptance = parseOptionalAcceptance(raw, "suiteResult");
        if (!acceptance.ok) return acceptance;
        const ownerVerification = parseOptionalOwnerVerification(raw, "suiteResult");
        if (!ownerVerification.ok) return ownerVerification;
        return success(freeze(optionalObservations(acceptance.value, ownerVerification.value)));
      },
    });
    return envelope.ok
      ? success(freeze({ kind: "wave-completion-suite-result", ...envelope.value }))
      : envelope;
  });
}

function authorityRejection(failures: NonEmpty<CompletionAuthorityFailure>): RejectedCompletionSuite {
  return freeze({ kind: "rejected", cause: "authority", authorityFailures: freeze(failures) });
}

const semanticRejection = (
  semanticFailures: NonEmpty<CompletionSemanticFailure>,
  ownerUndecided: OwnerUndecidedFailure | null,
  suspects: readonly CompletionCheckId[],
): RejectedCompletionSuite => freeze({ kind: "rejected", cause: "semantic", semanticFailures: freeze(semanticFailures), ownerUndecided, suspects });

/**
 * The rejection failed checks make: `infrastructure` when one could not be
 * observed, else `semantic`. `acceptance` and `owner` are what the acceptance
 * verdict and the owner check found beside them.
 */
function checksRejection(
  failures: NonEmpty<CheckProcessFailure>,
  acceptance: AcceptanceFindings,
  owner: OwnerFindings,
): RejectedCompletionSuite {
  const deciding = failures.find(isUnobserved) ?? failures[0];
  const others = failures.filter((failure) => failure !== deciding);
  const failed = others.filter(isFailed);
  const { suspects } = acceptance;
  if (!isUnobserved(deciding)) {
    const semantic = nonEmptyOf<CompletionSemanticFailure>(deciding, ...failed, ...acceptance.decided, ...owner.decided);
    return semanticRejection(semantic, owner.undecided, suspects);
  }
  const beside: DecidedBeside = acceptance.kind === "judged"
    ? { acceptance: "judged", semanticFailures: freezeArray([...failed, ...acceptance.decided, ...owner.decided]) }
    : { acceptance: "unjudged", semanticFailures: freezeArray([...failed, ...owner.decided]) };
  return freeze({
    kind: "rejected", cause: "infrastructure", infrastructureFailures: nonEmptyOf(deciding, ...others.filter(isUnobserved)),
    ownerUndecided: owner.undecided, ...beside, suspects,
  });
}

function staleFields(
  authority: AuthorizedWaveCompletionSuite,
  result: WaveCompletionSuiteResult,
): readonly CompletionAuthorityField[] {
  const fields: readonly CompletionAuthorityField[] = [
    "runId", "wave", "revision", "authorityDigest", "manifestDigest", "suiteDigest", "workspaceDigest",
  ];
  return fields.filter((field) => authority[field] !== result[field]);
}

function acceptedReceipt(
  authority: AuthorizedWaveCompletionSuite,
  result: WaveCompletionSuiteResult,
  checks: NonEmpty<AcceptedCheckResult>,
): AcceptedWaveCompletionReceipt {
  const body = freeze({
    kind: "accepted-wave-completion-suite" as const,
    runId: authority.runId,
    wave: authority.wave,
    revision: authority.revision,
    authorityDigest: authority.authorityDigest,
    manifestDigest: authority.manifestDigest,
    suiteDigest: authority.suiteDigest,
    workspaceDigest: authority.workspaceDigest,
    checks,
    ...optionalObservations(result.acceptance, result.ownerVerification),
  });
  return freeze({ ...body, resultDigest: digest(body) });
}

export type OwnerVerificationCheck = Extract<AuthorizedWaveCompletionCheck, { readonly kind: "engine-owner-verification" }>;

/** The suite's owner-verification check, when its authorization was handed an owner check authority. */
export const ownerCheckOf = (authority: AuthorizedWaveCompletionSuite): OwnerVerificationCheck | undefined =>
  authority.checks.find((check): check is OwnerVerificationCheck => check.kind === "engine-owner-verification");

/** The owner check exits 1 exactly when its observation carries a blocking finding, as the reserved lint check does. */
export const ownerVerificationExitCode = (observation: OwnerVerificationObservation): 0 | 1 =>
  ownerVerificationFailures(observation).length > 0 ? 1 : 0;

/**
 * An engine-reserved check's observed result: its exit code and no report.
 * The one record the reserved lint and owner checks persist (FR-004), so the
 * two can never drift apart.
 */
export const engineCheckResult = (checkId: CompletionCheckId, exitCode: 0 | 1): CompletionCheckResult =>
  freeze({
    checkId,
    scope: "wave",
    outcome: freeze({ kind: "observed", exitCode, timedOut: false, signal: null, report: freeze({ kind: "not-required" }) }),
  });

/**
 * The owner check's result as the record stores it, and its one constructor
 * (#132): the exit is derived from the observation, never chosen, so a writer
 * cannot record an exit its findings contradict. The persisted record keeps
 * the exit field the lint check shares (FR-004); the evaluator re-derives it,
 * and the receipt parser holds it to 0 (its observation carries no finding).
 */
export const ownerCheckResult = (check: OwnerVerificationCheck, observation: OwnerVerificationObservation): CompletionCheckResult =>
  engineCheckResult(check.checkId, ownerVerificationExitCode(observation));

/** Why the observation is not the one the authorized owner check binds, or null when it is. */
function ownerVerificationMismatch(check: OwnerVerificationCheck | undefined, result: WaveCompletionSuiteResult): string | null {
  const observation = result.ownerVerification;
  if (check === undefined) {
    return observation === undefined ? null : "the result carries an owner-verification observation its suite does not authorize";
  }
  if (observation === undefined) return "the authorized owner check has no owner-verification observation";
  const outcome = result.checks.find(({ checkId }) => checkId === check.checkId)?.outcome;
  const exit = ownerVerificationExitCode(observation);
  if (outcome?.kind === "observed" && (outcome.exitCode !== exit || outcome.signal !== null)) {
    return `the owner check's observed exit ${String(outcome.exitCode)} contradicts its findings, which require exit ${exit}`;
  }
  if (observation.kind === "unavailable") return null;
  if (observation.obligationsDigest !== check.obligationsDigest) {
    return `owner verification ran against obligations ${observation.obligationsDigest}, but the suite authorizes ${check.obligationsDigest}`;
  }
  const verdictIds = observation.verdicts.map(({ invariant }) => invariant);
  return canonicalStructuralEquals(verdictIds, check.owed)
    ? null
    : `owner verification judged [${verdictIds.join(", ")}], but the suite owes [${check.owed.join(", ")}]`;
}

type OwnerFindings = Readonly<{
  undecided: OwnerUndecidedFailure | null;
  decided: readonly Extract<CompletionSemanticFailure, { readonly kind: "owner-verification-rejected" }>[];
}>;

/** The owner check's findings, split into what the matrix test decided and what could not decide: none
 *  without an observation, which a result holds exactly when its suite authorizes the check. */
function ownerFindings(observation: OwnerVerificationObservation | undefined): OwnerFindings {
  if (observation === undefined) return { undecided: null, decided: [] };
  const findings = ownerVerificationFailures(observation);
  const undecided = findings.filter((finding): finding is OwnerInfrastructureFinding => finding.kind === "infrastructure");
  const decided = findings.filter((finding): finding is OwnerSemanticFinding => finding.kind !== "infrastructure");
  const undecidedFailures = nonEmpty(undecided);
  const decidedFailures = nonEmpty(decided);
  return {
    undecided: undecidedFailures === null ? null : freeze({
      kind: "owner-verification-infrastructure", checkId: OWNER_VERIFICATION_CHECK_ID, failures: undecidedFailures,
    }),
    decided: decidedFailures === null ? [] : [freeze({
      kind: "owner-verification-rejected", checkId: OWNER_VERIFICATION_CHECK_ID, failures: decidedFailures,
    })],
  };
}

/** The check an acceptance rejection is reported against: the first whose
 *  report was observed, else the first that must write one. */
function acceptanceCheckId(
  authority: AuthorizedWaveCompletionSuite,
  facts: readonly AcceptanceReportFacts[],
): CompletionCheckId {
  const observed = authority.checks.find(({ checkId }) => facts.some((fact) => fact.checkId === checkId));
  const reporting = authority.checks.find(({ reportPolicy }) => reportPolicy.kind === "required-file");
  return (observed ?? reporting ?? authority.checks[0]).checkId;
}

type AcceptanceFindings =
  | Readonly<{ kind: "judged"; decided: readonly AcceptanceRejectedFailure[]; suspects: readonly CompletionCheckId[] }>
  | Readonly<{ kind: "unjudged"; decided: readonly []; suspects: readonly CompletionCheckId[] }>;

/**
 * What acceptance decided against the Wave, if it was judged. It is not when a
 * check that must write a report ran out of time: that report may be missing or
 * cut short, and the next run judges acceptance anew.
 */
function acceptanceFindings(
  authority: AuthorizedWaveCompletionSuite,
  answers: NonEmpty<CheckAnswer>,
  observation: AcceptanceObservation | undefined,
  found: readonly AcceptanceFailure[],
): AcceptanceFindings {
  if (observation === undefined) return { kind: "judged", decided: [], suspects: freezeArray([]) };
  const lacksReport = authority.checks.some(({ checkId, reportPolicy }) => reportPolicy.kind === "required-file" &&
    answers.some((answer) => answer.kind === "timed-out" && answer.checkId === checkId));
  const suspected = suspectReports(observation, lacksReport);
  const suspects = freeze(answers.flatMap((answer) => answer.kind === "ended" && suspected.has(answer.check.checkId) ? [answer.check.checkId] : []));
  if (lacksReport) return { kind: "unjudged", decided: [], suspects };
  const failures = nonEmpty(found);
  return {
    kind: "judged",
    decided: failures === null ? [] : [freeze({ kind: "acceptance-rejected", checkId: acceptanceCheckId(authority, observation.facts), failures })],
    suspects,
  };
}

/**
 * Evaluate one untrusted observed result against exact frozen Wave authority.
 * Authority failures never get reinterpreted as check failures. Once authority
 * matches, every independent process fact of a check that ended contributes
 * its own typed failure; a check that ran out of time contributes only that.
 *
 * Acceptance: the result must have been judged under exactly the expectation
 * the protected graph derives for this gate, and its facts must be bound to
 * the very reports the checks produced. A check's non-zero exit is excused
 * only when its report's failures are all RED or pending acceptance testcases
 * (report-derived — see `judgeAcceptance`); any acceptance failure rejects.
 */
export function evaluateWaveCompletionSuite(
  rawAuthority: AuthorizedWaveCompletionSuite,
  rawResult: unknown,
  expectation: AcceptanceExpectation,
): CompletionSuiteEvaluation {
  const authority = parseAuthorizedWaveCompletionSuite(rawAuthority);
  if (!authority.ok) {
    return authorityRejection([freeze({ kind: "invalid-result", errors: authority.error.errors })]);
  }
  const result = parseWaveCompletionSuiteResult(rawResult);
  if (!result.ok) {
    return authorityRejection([freeze({ kind: "invalid-result", errors: result.error.errors })]);
  }

  const stale = staleFields(authority.value, result.value);
  if (isNonEmpty(stale)) return authorityRejection([freeze({ kind: "stale-result", mismatchedFields: freeze(stale) })]);

  const roster = judgeRoster(authority.value, result.value);
  const observationFailures = observationAuthorityFailures(authority.value, result.value, expectation);
  if (roster.kind === "rejected") return authorityRejection(concatNonEmpty([], roster.failures, observationFailures));
  if (isNonEmpty(observationFailures)) return authorityRejection(observationFailures);

  const verdict = recordedAcceptanceVerdict(result.value.acceptance);
  // The owner check's non-zero exit is explained by its own findings, reported in its place.
  const checks = allOk(mapNonEmpty(roster.answers, (answer): DomainResult<AcceptedCheckResult, NonEmpty<CheckProcessFailure>> =>
    answer.kind === "timed-out"
      ? refused([answer])
      : acceptCheck(answer.check, verdict.excused.has(answer.check.checkId) || answer.check.checkId === OWNER_VERIFICATION_CHECK_ID)));
  const owner = ownerFindings(result.value.ownerVerification);
  const acceptance = acceptanceFindings(authority.value, roster.answers, result.value.acceptance, verdict.failures);
  if (!checks.ok) return checksRejection(flatNonEmpty(checks.error), acceptance, owner);
  const decided = [...acceptance.decided, ...owner.decided];
  if (isNonEmpty(decided)) return semanticRejection(decided, owner.undecided, acceptance.suspects);
  if (owner.undecided !== null) return freeze({ kind: "rejected", cause: "owner-undecided", ownerUndecided: owner.undecided });
  return freeze({ kind: "accepted", receipt: acceptedReceipt(authority.value, result.value, checks.value) });
}

const flatNonEmpty = <T>([head, ...tail]: NonEmpty<NonEmpty<T>>): NonEmpty<T> => concatNonEmpty([], head, tail.flat());

/** What an authorized check answered: the result of one that ended, or that its time limit stopped it. */
type CheckAnswer = Readonly<{ kind: "ended"; check: EndedCheck }> | CheckTimedOutFailure;

/** The roster judgement: a matched roster carries the answer of every
 *  authorized check. */
type RosterJudgement =
  | Readonly<{ kind: "matched"; answers: NonEmpty<CheckAnswer> }>
  | Readonly<{ kind: "rejected"; failures: NonEmpty<CompletionAuthorityFailure> }>;

/** The result's roster against the authorized roster: missing, surplus,
 *  duplicate, wrong-scope, mispoliced or wrongly reused checks, and timeouts of checks without a limit. The authorized roster is
 *  non-empty, so a result that answers none of its checks is missing every one. */
function judgeRoster(
  authority: AuthorizedWaveCompletionSuite,
  { checks }: WaveCompletionSuiteResult,
): RosterJudgement {
  const expectedById = new Map(authority.checks.map((check) => [check.checkId, check]));
  const unexpected = unexpectedResults(expectedById, checks);
  const answers = nonEmpty(checks.flatMap((check) => {
    const expected = expectedById.get(check.checkId);
    return expected === undefined ? [] : [{ expected, check }];
  }));
  if (answers === null) {
    return freeze({ kind: "rejected", failures: nonEmptyOf(missingResults(mapNonEmpty(authority.checks, ({ checkId }) => checkId)), ...unexpected) });
  }
  const answered = new Set(answers.map(({ expected }) => expected.checkId));
  const missing = nonEmpty(authority.checks.flatMap(({ checkId }) => answered.has(checkId) ? [] : [checkId]));
  const differences = missing === null ? unexpected : [missingResults(missing), ...unexpected];
  const judged = allOk(mapNonEmpty(answers, ({ expected, check }) => judgeAuthorizedCheck(expected, check)));
  if (!judged.ok) return freeze({ kind: "rejected", failures: concatNonEmpty(differences, flatNonEmpty(judged.error)) });
  return isNonEmpty(differences)
    ? freeze({ kind: "rejected", failures: differences })
    : freeze({ kind: "matched", answers: judged.value });
}

const missingResults = (checkIds: NonEmpty<CompletionCheckId>): CompletionAuthorityFailure =>
  freeze({ kind: "missing-check-results", checkIds });

/** The results the authorized roster has no place for: unknown checks, and checks answered more than once. */
function unexpectedResults(
  expectedById: ReadonlyMap<CompletionCheckId, AuthorizedWaveCompletionCheck>,
  checks: readonly CompletionCheckResult[],
): readonly CompletionAuthorityFailure[] {
  const checkIds = new Set(checks.map(({ checkId }) => checkId));
  const surplus = nonEmpty([...checkIds].filter((checkId) => !expectedById.has(checkId)).sort(compareStrings));
  const repeated = nonEmpty(repeatedCheckIds(checks));
  return [
    ...(surplus === null ? [] : [freeze({ kind: "surplus-check-results", checkIds: surplus })]),
    ...(repeated === null ? [] : [freeze({ kind: "duplicate-check-results", checkIds: repeated })]),
  ];
}

/** What a Wave check's result can contradict in the check that authorizes it. */
type CheckTermsFailure = Extract<CompletionAuthorityFailure, Readonly<{ kind: "unauthorized-reuse" | "report-policy-mismatch" }>>;

const isWaveScoped = (check: CompletionCheckResult): check is WaveCheckResult => check.scope === "wave";

/** `result` as the answer of the Wave check `expected`, or why it is not one; the caller has matched their ids. */
function judgeAuthorizedCheck(
  expected: AuthorizedWaveCompletionCheck,
  result: CompletionCheckResult,
): DomainResult<CheckAnswer, NonEmpty<CompletionAuthorityFailure>> {
  const { checkId } = result;
  const failures = checkTermsFailures(expected, result);
  if (!isWaveScoped(result)) {
    return refused(nonEmptyOf<CompletionAuthorityFailure>(freeze({ kind: "wrong-check-scope", checkId, actualScope: result.scope }), ...failures));
  }
  if (isNonEmpty(failures)) return refused(failures);
  if (hasEnded(result)) return freeze({ ok: true, value: freeze({ kind: "ended", check: result }) });
  return expected.kind === "project-command"
    ? freeze({ ok: true, value: freeze({ kind: "timed-out", checkId, timeoutMs: expected.timeoutMs }) })
    : refused([freeze({ kind: "timeout-without-limit", checkId })]);
}

/** A missing or unreadable report at the expected path contradicts no terms: it is a fact of the run. */
function checkTermsFailures(
  expected: AuthorizedWaveCompletionCheck,
  result: CompletionCheckResult,
): readonly CheckTermsFailure[] {
  const { checkId, outcome } = result;
  const failures: CheckTermsFailure[] = [];
  if (!isReuseAllowed(expected, result)) failures.push(freeze({ kind: "unauthorized-reuse", checkId }));
  if (outcome.kind === "observed" && !isReportOfPolicy(expected.reportPolicy, outcome.report)) {
    failures.push(freeze({ kind: "report-policy-mismatch", checkId, expected: expected.reportPolicy, actual: outcome.report }));
  }
  return failures;
}

const isReportOfPolicy = (policy: ReportPolicy, report: CompletionReportOutcome): boolean =>
  policy.kind === "not-required"
    ? report.kind === "not-required"
    : report.kind !== "not-required" && report.path === policy.path;

/** Why an accepted receipt's checks are not the authorized ones: another roster, or one check's first failure. */
export type AcceptedRosterConflict = Readonly<{ kind: "different-roster" }> | CheckTermsFailure;

/** The first conflict of an accepted receipt's checks with the suite that
 *  authorizes them, or null. Both lists are in check-id order. */
export function acceptedRosterConflict(
  authorized: AuthorizedWaveCompletionSuite,
  checks: NonEmpty<AcceptedCheckResult>,
): AcceptedRosterConflict | null {
  if (checks.length !== authorized.checks.length) return freeze({ kind: "different-roster" });
  for (const [index, expected] of authorized.checks.entries()) {
    const actual = checks[index];
    if (actual.checkId !== expected.checkId) return freeze({ kind: "different-roster" });
    const failure = checkTermsFailures(expected, actual).at(0);
    if (failure !== undefined) return failure;
  }
  return null;
}

/** The recorded observations against the authority that judges them: the acceptance expectation and facts, and the owner check. */
function observationAuthorityFailures(
  authority: AuthorizedWaveCompletionSuite,
  result: WaveCompletionSuiteResult,
  expectation: AcceptanceExpectation,
): readonly CompletionAuthorityFailure[] {
  const recorded = result.acceptance;
  const failures: CompletionAuthorityFailure[] = [];
  if (!canonicalStructuralEquals(expectation, recorded?.expectation ?? emptyAcceptanceExpectation(result.wave))) {
    failures.push(freeze({ kind: "acceptance-expectation-mismatch" }));
  }
  const unbound = unboundFactChecks(result.checks, recorded?.facts ?? []);
  const unboundIds = nonEmpty(unbound);
  if (unboundIds !== null) failures.push(freeze({ kind: "unbound-acceptance-facts", checkIds: unboundIds }));
  const mismatch = ownerVerificationMismatch(ownerCheckOf(authority), result);
  if (mismatch !== null) failures.push(freeze({ kind: "owner-verification-mismatch", checkId: OWNER_VERIFICATION_CHECK_ID, reason: mismatch }));
  return failures;
}
