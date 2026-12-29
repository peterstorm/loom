import { join } from "node:path";
import type { Task, TaskGraph } from "../../types";
import { observeChangedFileLint, type ObserveChangedFileLint } from "./changed-file-lint-observation";
import type { ResolvedTestEvidence } from "../../core/implementation-evidence";
import {
  describeDistillSnapshotFailure,
  distillSettlementOutcome,
  distillSnapshotScope,
  keptDistillSnapshotNote,
  type DistillSnapshotFailure,
  type DistillSnapshotPort,
} from "../../core/distill-snapshot";
import { isDistillTask } from "../../core/distill-task";
import {
  redThenGreenDuty,
  settleEnvironmentBlock,
  settleObservedImplementation,
  unavailableTaskLocalByteObservation,
  withProblemReports,
  type ImplementationSettlementApplicationResult,
  type IncomingImplementationEvidence,
  type NewTestEvidence,
  type RedThenGreenDuty,
  type ReportedSettlementApplication,
  type TaskLocalByteObservation,
} from "../../core/implementation-application";
import {
  supersededDelivery,
  type ImplementationAttemptAuthority,
  type IsoInstant,
} from "../../core/implementation-completion";
import { nonEmpty, type DomainResult, type NonEmpty } from "../../core/orchestration-contract";
import { outsideTests, reportedRepositoryPath, runnerDirectories } from "../../core/outside-tests";
import { environmentFault, type EnvironmentFault, type EnvironmentFaultKind } from "../../core/attempt-fault";
import { owedTestFilesPass, refactorScopeOfProof, type ProofEvaluationPolicy } from "../../core/proof-obligations";
import { judgeDistillBaseline } from "../../core/distill-baseline";
import { distillBaselineQuestion } from "../../core/distill-baseline-question";
import { judgeGreenBaseline } from "../../core/green-baseline";
import { installAttemptOf } from "../../orchestration/attempt-settlement";
import { discardDistillSnapshots, gitDistillSnapshots } from "../../orchestration/distill-snapshot";
import type { NewTestRunEvidence } from "../../core/new-test-observation";
import { judgeRedThenGreen } from "../../core/red-then-green";
import type { LedgerObservation } from "../../core/red-then-green-types";
import type { TestEvidencePolicy } from "../../core/test-evidence-policy";
import type { Evidence } from "../../machine/types";
import { observeTaskFiles } from "../../utils/declared-deletion-observation";
import { judgeTestFilesPass } from "../../core/test-files-pass";
import { testEvidencePolicyAt } from "../../utils/test-evidence-policy-at";
import { taskVerificationPolicy, type NewTestWaiverReason, type VerificationRequirement } from "../../core/verification-policy";
import { observeContractTask } from "../../orchestration/contract-task-observation";
import type { AttemptCodeRoot } from "../../attempt-workspace";
import type { ParsedTaskGraph } from "../../state-manager";
import { describeCause } from "../../utils/describe-cause";
import { observePathPresence } from "../../utils/path-presence";
import { canonicalRepositoryPaths } from "../../utils/repository-path";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import {
  collectNewTestEvidence,
  describeNewTestObservationError,
  observeTaskLocalCompletion,
  realDiffDepsAt,
  type NewTestObservationResult,
  type TaskLocalCompletionArgs,
} from "./task-local-completion";

export type ExactImplementationTransportFacts = Readonly<{
  transport: "Claude" | "Pi";
  authority: ImplementationAttemptAuthority;
  observedAt: IsoInstant;
  parserModifiedPaths: readonly string[];
  parserPathLabel: string;
  taskCompleted: boolean;
  /**
   * The test result this transport observed, with the evidence stored beside
   * it, or `null` when it observed none: a Pi transcript without a structured
   * verdict. Absence clears an earlier attempt's untrusted result and fails
   * the regression proof as `test-result-missing`; it never erases a trusted
   * verdict an untrusted result could not have replaced either.
   */
  test: ResolvedTestEvidence | null;
  proofEvaluationPolicy: ProofEvaluationPolicy;
  /**
   * The attempt epoch's ledger as this transport read it: Claude Code's
   * session ledger folded into the agent's epoch, or the parent ledger read
   * back under a Pi child's grant epoch. New-test observation reads it for
   * the runs of created test files (ADR-0112), and an `unreadable` one leaves
   * it to source text. Each ledger judgment (`LEDGER_JUDGMENTS`) consults it
   * only for a Task that owes it; for such a Task an `unreadable` observation
   * settles as infrastructure and never as a semantic retry.
   */
  ledger: LedgerObservation;
}>;

export type ExactSettlementRepositoryPort = Readonly<{
  /** The attempt's code root (ADR-0167), resolved once (ADR-0116): every path
   *  settlement compares with it goes through the one supplied-path entry point. */
  root: AttemptCodeRoot;
  authoritativeStatePath: string;
  observeTaskLocal: (args: TaskLocalCompletionArgs) => TaskLocalByteObservation;
}>;

export type ExactNewTestCollectionArgs = Readonly<{
  filesModified: readonly string[];
  requirement: boolean | undefined | VerificationRequirement<NewTestWaiverReason>;
  startSha?: string;
  /** The attempt epoch's ledger, or null when the transport could not read it:
   *  new tests are then observed from source text alone (ADR-0112). */
  runs: NewTestRunEvidence | null;
}>;

export type ExactSettlementNewTestPort = Readonly<{
  collect: (args: ExactNewTestCollectionArgs) => NewTestObservationResult<NewTestEvidence>;
}>;

export type ExactImplementationSettlementPorts = Readonly<{
  repository: ExactSettlementRepositoryPort;
  newTests: ExactSettlementNewTestPort;
  /** Full-tier lint over the files the Task changed (ADR-0164). */
  lint: ObserveChangedFileLint;
  /** Bring the declared files of the Task's live attempt into the main tree (ADR-0167); nothing where the attempt worked in it. */
  install: (state: TaskGraph, taskId: string) => DomainResult<null, string>;
}>;

/**
 * One exact settlement: the Oracle's application, with the attempt's Problem
 * Reports collected (ADR-0178). Why a blocked settlement was blocked is read
 * from the application itself (`environmentBlockDetail`).
 */
export type ExactImplementationSettlement = Readonly<{
  application: ReportedSettlementApplication;
}>;

/** A settlement still being decided: the attempt's Problem Reports are not collected yet. */
type DecidedSettlement = Readonly<{
  application: ImplementationSettlementApplicationResult;
}>;

export function productionExactSettlementPorts(
  repositoryRoot: AttemptCodeRoot,
  authoritativeStatePath: string,
): ExactImplementationSettlementPorts {
  return Object.freeze({
    repository: Object.freeze({
      root: repositoryRoot,
      authoritativeStatePath,
      observeTaskLocal: observeTaskLocalCompletion,
    }),
    lint: observeChangedFileLint,
    install: (state, taskId) => installAttemptOf(authoritativeStatePath, state, taskId),
    newTests: Object.freeze({
      collect: (args: ExactNewTestCollectionArgs) =>
        collectNewTestEvidence(
          args.filesModified,
          args.requirement,
          args.startSha,
          realDiffDepsAt(repositoryRoot),
          args.runs,
        ),
    }),
  });
}

function currentWaveSiblingOwnedPaths(
  state: TaskGraph,
  task: Task,
  repositoryRoot: ResolvedBaseDirectory,
): readonly string[] {
  const paths = state.tasks
    .filter((candidate) => candidate.id !== task.id && candidate.wave === task.wave)
    .flatMap((candidate) => [...(candidate.file_list ?? []), ...(candidate.files_modified ?? [])]);
  return canonicalRepositoryPaths(
    repositoryRoot,
    paths,
    `${task.id} current-Wave sibling-owned paths`,
  );
}

/**
 * The `infrastructure-blocked` settlement of an observation the environment
 * `fault` withheld (ADR-0130), with the attempt's bytes when they were
 * observed first, else the same fault's unavailable byte observation.
 */
function unavailable(
  state: TaskGraph,
  facts: ExactImplementationTransportFacts,
  fault: EnvironmentFault,
  bytes: TaskLocalByteObservation = unavailableTaskLocalByteObservation(fault),
): DecidedSettlement {
  return Object.freeze({
    application: settleEnvironmentBlock(state, facts.authority, facts.observedAt, fault, bytes),
  });
}

/** The judgments of the attempt epoch's ledger, each present exactly when the Task owes it. */
type LedgerJudgments = Pick<IncomingImplementationEvidence, "redThenGreen" | "testFilesPass" | "greenBaseline" | "distillBaseline">;

/**
 * The outcome of the judgment `Name`: that key and no other (none for a Task
 * that does not owe it), or the environment fault that kept the ledger from
 * being judged.
 */
type LedgerJudgment<Name extends keyof LedgerJudgments> = DomainResult<
  Pick<LedgerJudgments, Name> & Readonly<{ [Other in Exclude<keyof LedgerJudgments, Name>]?: never }>,
  EnvironmentFault
>;

const NOT_OWED: LedgerJudgment<never> = Object.freeze({ ok: true, value: Object.freeze({}) });
const judged = <Judgment extends LedgerJudgments>(judgment: Judgment): DomainResult<Judgment, never> => ({ ok: true, value: judgment });
const unjudgeable = (kind: EnvironmentFaultKind, reason: string): DomainResult<never, EnvironmentFault> =>
  ({ ok: false, error: environmentFault(kind, reason) });

/** The attempt epoch as every judge reads it. */
type JudgedEpoch = Readonly<{
  events: readonly Evidence[];
  root: string;
  piStructured: boolean;
  policy: TestEvidencePolicy;
}>;

/**
 * The one step every ledger judgment takes: nothing for a Task that owes none
 * (`owed` null), so its ledger is never consulted; infrastructure, never a
 * semantic failure, when the ledger it owes a judgment of is unreadable; else
 * `judge` over the epoch this attempt's transport observed.
 */
function judgeOwed<Owed, Judgment>(
  { state, task, facts, ports }: SettlementContext,
  owed: Owed | null,
  judge: (owed: Owed, epoch: JudgedEpoch) => Judgment,
): Judgment | LedgerJudgment<never> {
  if (owed === null) return NOT_OWED;
  const { ledger, transport } = facts;
  if (ledger.kind === "unreadable") {
    return unjudgeable("evidence-ledger-unreadable", `${transport} evidence ledger unreadable for ${task.id}: ${ledger.reason}`);
  }
  const { root } = ports.repository;
  return judge(owed, {
    events: ledger.events, root, piStructured: piStructuredTestResult(facts), policy: testEvidencePolicyAt(state.test_evidence, root, task),
  });
}

/** Whether the transport's test result is a Pi-structured verdict: tests ran, but no ledger run backs them. */
const piStructuredTestResult = (facts: ExactImplementationTransportFacts): boolean => {
  const result = facts.test?.result;
  return result?.verdict === "untrusted" && result.provenance === "pi-structured";
};

/**
 * The one place both harnesses split a Task's `file_list` for I6 (INV-2):
 * `observeTaskFiles`, which classifies against the frozen classification the
 * `owed` duty carries, the Task's first artifact baseline (which names the
 * files it creates, FR-007a) and the Declared Deletions observed gone
 * (ADR-0134), handed ready to the pure judge. The in-flight feedback reads the
 * same function, so it judges the files settlement will. A deletion whose
 * absence cannot be observed is infrastructure, never a semantic failure.
 */
function judgeAttemptRedThenGreen(context: SettlementContext): LedgerJudgment<"redThenGreen"> {
  const { task, duty, facts } = context;
  if (duty.kind === "classification-unfrozen") return unjudgeable("red-then-green-classification-unfrozen", duty.reason);
  return judgeOwed(context, duty.kind === "not-owed" ? null : duty, ({ testFiles }, { events, root, piStructured, policy }) => {
    const files = observeTaskFiles(root, task, testFiles);
    return files.ok
      ? judged({ redThenGreen: judgeRedThenGreen(events, files.classification, root, piStructured, policy) })
      : unjudgeable("deletion-observation-unavailable", `${facts.transport} ${files.error}`);
  });
}

/**
 * The one judge of each ledger judgment a settlement makes, in the order their
 * faults are reported: I6; test-files-pass over its obligation's own test
 * files (ADR-0106); the green baseline over a refactor scope's own files
 * (ADR-0151); and a Distill Task's baseline over its scope and its Wave's
 * files (ADR-0177).
 */
const LEDGER_JUDGMENTS: Readonly<{ [Name in keyof LedgerJudgments]-?: (context: SettlementContext) => LedgerJudgment<Name> }> = Object.freeze({
  redThenGreen: judgeAttemptRedThenGreen,
  testFilesPass: (context) => judgeOwed(context, owedTestFilesPass(context.task.proof.obligations), ({ testFiles }, { events, root, piStructured, policy }) =>
    judged({ testFilesPass: judgeTestFilesPass(events, testFiles, root, piStructured, policy) })),
  greenBaseline: (context) => judgeOwed(context, refactorScopeOfProof(context.task.proof.obligations), (scope, { events, root, piStructured, policy }) =>
    judged({ greenBaseline: judgeGreenBaseline(events, scope, root, piStructured, policy) })),
  distillBaseline: (context) => judgeOwed(context, isDistillTask(context.task) ? context.task : null, (task, { events, root, policy }) =>
    judged({ distillBaseline: judgeDistillBaseline(events, distillBaselineQuestion(context.state, task), root, policy) })),
});

/** One live attempt, proven current and owed a settlement: what every observation below reads. */
type SettlementContext = Readonly<{
  state: TaskGraph;
  task: Task;
  duty: RedThenGreenDuty;
  facts: ExactImplementationTransportFacts;
  ports: ExactImplementationSettlementPorts;
}>;

/** An observation the settlement needs, or the infrastructure settlement its failure already is. */
type Observed<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; settlement: DecidedSettlement }>;

const observed = <T>(value: T): Observed<T> => ({ ok: true, value });
const withheld = (settlement: DecidedSettlement): Observed<never> => ({ ok: false, settlement });

/** An observation that could not be made: the infrastructure settlement naming its fault, it and its cause. */
const withheldBecause = (
  { state, facts }: SettlementContext,
  kind: EnvironmentFaultKind,
  observation: string,
  cause: unknown,
  bytes?: TaskLocalByteObservation,
): Observed<never> =>
  withheld(unavailable(
    state,
    facts,
    environmentFault(kind, `${facts.transport} ${observation} unavailable: ${describeCause(cause)}`),
    bytes,
  ));

/** The attempt's bytes against its baselines, under locked Wave ownership. */
function observeAttemptBytes(context: SettlementContext): Observed<TaskLocalByteObservation> {
  const { state, task, facts, ports } = context;
  let siblingOwnedPaths: readonly string[];
  try {
    siblingOwnedPaths = currentWaveSiblingOwnedPaths(state, task, ports.repository.root);
  } catch (error) {
    return withheldBecause(context, "sibling-ownership-unavailable", "sibling ownership observation", error);
  }
  let bytes: TaskLocalByteObservation;
  try {
    bytes = ports.repository.observeTaskLocal({
      repositoryRoot: ports.repository.root,
      task,
      authority: facts.authority,
      parserModifiedPaths: facts.parserModifiedPaths,
      parserPathLabel: facts.parserPathLabel,
      siblingOwnedPaths,
      authoritativeStatePath: ports.repository.authoritativeStatePath,
      // The engine-written skeleton records (AD-4). A graph with no
      // `skeletons` field recorded none; this is the one place that absence
      // is read — every layer below takes the records as required.
      engineSkeletons: state.skeletons ?? [],
    });
  } catch (error) {
    return withheldBecause(context, "byte-observation-unavailable", "task-local observation", error);
  }
  return bytes.byteScope.kind === "observation-unavailable"
    ? withheld(unavailable(state, facts, bytes.byteScope.fault, bytes))
    : observed(bytes);
}

/** Every judgment the Task owes, or the infrastructure settlement of the first the environment withheld. */
function judgeAttemptLedger(context: SettlementContext, bytes: TaskLocalByteObservation): Observed<LedgerJudgments> {
  let judgments: LedgerJudgments = {};
  for (const judge of Object.values(LEDGER_JUDGMENTS)) {
    const judgment = judge(context);
    if (!judgment.ok) return withheld(unavailable(context.state, context.facts, judgment.error, bytes));
    judgments = { ...judgments, ...judgment.value };
  }
  return observed(judgments);
}

/** What the transport did not carry and the shell observes: new tests, the ledger judgments, the contract observation and the lint of the changed files. */
type ObservedAttemptEvidence = LedgerJudgments & Pick<IncomingImplementationEvidence, "newTests" | "contractTask" | "changedFileLint">;

/** New-test evidence, the ledger judgments and the Task's contract observation (conformance and freeze holds). */
function observeAttemptEvidence(
  context: SettlementContext,
  bytes: TaskLocalByteObservation,
): Observed<ObservedAttemptEvidence> {
  const { state, task, facts, ports } = context;
  let newTests: NewTestObservationResult<NewTestEvidence>;
  try {
    newTests = ports.newTests.collect({
      filesModified: bytes.cumulativeModifiedPaths,
      requirement: taskVerificationPolicy(task).newTests,
      startSha: task.start_sha,
      runs: facts.ledger.kind === "read"
        ? {
            events: facts.ledger.events,
            repositoryRoot: ports.repository.root,
            policy: testEvidencePolicyAt(state.test_evidence, ports.repository.root, task),
          }
        : null,
    });
  } catch (error) {
    return withheldBecause(context, "new-test-observation-unavailable", "new-test observation", error, bytes);
  }
  if (!newTests.ok) {
    return withheldBecause(context, "new-test-observation-unavailable", "new-test observation",
      describeNewTestObservationError(newTests.error), bytes);
  }
  const judgments = judgeAttemptLedger(context, bytes);
  if (!judgments.ok) return judgments;
  // Conformance against the frozen contracts (AD-5, INV-5) and the frozen
  // paths a contract writer holds (ADR-0104), in one read; a read failure is infrastructure.
  const contractTask = observeContractTask(ports.repository.root, state, task);
  if (!contractTask.ok) {
    return withheldBecause(context, "contract-observation-unavailable", "contract conformance and freeze-hold observation",
      contractTask.error, bytes);
  }
  const lint = ports.lint(ports.repository.root, task, bytes.cumulativeModifiedPaths, state.tasks);
  if (!lint.ok) {
    return withheldBecause(context, "lint-observation-unavailable", "full-tier lint of the changed files", lint.error, bytes);
  }
  return observed({
    newTests: newTests.value,
    ...judgments.value,
    contractTask: contractTask.value,
    changedFileLint: lint.value,
  });
}

/**
 * One settlement and the raw scope delta it judged
 * (`attemptScopeChangedPaths`; empty when the bytes could not be observed).
 */
type ObservedSettlement = Readonly<{
  settlement: DecidedSettlement;
  scopeChanged: readonly string[];
}>;

/**
 * Observe the attempt once and run the pure settlement over what was
 * observed. Nothing is persisted here: the settlement is a value the caller
 * commits, so a Distill Task's trial may be discarded (`settleDistillAttempt`).
 * `restoredAfter` is present exactly when the shell wrote the Task's snapshot
 * back before this observation. It reaches the evidence only when the scope
 * is back at its baseline: an observation that still shows a changed path is
 * no restored one, and its caller replaces that settlement.
 */
function observeAndSettle(context: SettlementContext, restoredAfter?: NonEmpty<string>): ObservedSettlement {
  const { state, facts } = context;
  const bytes = observeAttemptBytes(context);
  if (!bytes.ok) return { settlement: bytes.settlement, scopeChanged: [] };
  const scopeChanged = bytes.value.attemptScopeChangedPaths;
  const evidence = observeAttemptEvidence(context, bytes.value);
  if (!evidence.ok) return { settlement: evidence.settlement, scopeChanged };
  return {
    scopeChanged,
    settlement: Object.freeze({
      application: settleObservedImplementation(
        state,
        facts.authority,
        facts.observedAt,
        {
          taskCompleted: facts.taskCompleted,
          ...(facts.test === null ? {} : { testResult: facts.test.result, testEvidence: facts.test.evidence }),
          ...evidence.value,
          ...(restoredAfter === undefined || scopeChanged.length > 0 ? {} : { restoredAfter }),
        },
        facts.proofEvaluationPolicy,
        bytes.value,
      ),
    }),
  };
}

/** How many characters of the trial's failure kinds a restore problem names. */
const NAMED_RESTORE_REASON_LIMIT = 400;

/**
 * A restore that did not put the scope back is infrastructure, never a
 * semantic failure: the attempt's edits are unproven AND still on disk. The
 * reason names the snapshot the operator can still read, unless none exists.
 */
function restoreUnavailable(
  { state, facts }: SettlementContext,
  after: NonEmpty<string>,
  problem: string,
  failure?: DistillSnapshotFailure,
): DecidedSettlement {
  const kept = failure?.kind === "no-snapshot" ? "" : `; ${keptDistillSnapshotNote(facts.authority.authorityDigest)}`;
  return unavailable(
    state,
    facts,
    environmentFault(
      "distill-restore-failed",
      `${facts.transport} distill restore of ${facts.authority.taskId} ${problem}${kept} ` +
        `(restoring after ${after.join(", ").slice(0, NAMED_RESTORE_REASON_LIMIT)})`,
    ),
  );
}

/**
 * The settlement of a Distill Task attempt whose trial could not prove its
 * changed bytes: write the snapshot back, observe again, and settle on that
 * observation with `restoredAfter` set. The second settlement may still fail
 * for a reason a restore cannot fix (a write outside the scope); it stands,
 * with the scope restored.
 */
function settleRestoredDistillAttempt(
  context: SettlementContext,
  snapshots: DistillSnapshotPort<ResolvedBaseDirectory>,
  after: NonEmpty<string>,
): DecidedSettlement {
  const { task, facts, ports } = context;
  const restored = snapshots.restore(
    ports.repository.root,
    facts.authority.authorityDigest,
    distillSnapshotScope(task.attempt_artifact_baseline),
  );
  if (!restored.ok) {
    return restoreUnavailable(context, after, `failed: ${describeDistillSnapshotFailure(restored.error)}`, restored.error);
  }
  const settled = observeAndSettle(context, after);
  return settled.scopeChanged.length === 0
    ? settled.settlement
    : restoreUnavailable(context, after, `left ${settled.scopeChanged.join(", ")} differing from the attempt baseline`);
}

/**
 * A Distill Task attempt (ADR-0068 §5): settle once as a TRIAL, then let the
 * pure `distillSettlementOutcome` decide. `keep` makes the trial the result.
 * `restore` (the attempt changed its scope and the trial would settle a
 * semantic failure) discards the trial and settles again on the restored
 * bytes.
 */
function settleDistillAttempt(context: SettlementContext, snapshots: DistillSnapshotPort<ResolvedBaseDirectory>): DecidedSettlement {
  const trial = observeAndSettle(context);
  const decision = distillSettlementOutcome(trial.scopeChanged, trial.settlement.application).restore;
  switch (decision.kind) {
    case "keep":
      return trial.settlement;
    case "restore":
      return settleRestoredDistillAttempt(context, snapshots, decision.after);
    default: {
      const unreachable: never = decision;
      return unreachable;
    }
  }
}

/**
 * An implemented attempt's files reach the main tree before its settlement is
 * committed, so no Task is ever recorded as implemented without them. A crash
 * in between is repaired by settling again, which installs what is missing.
 */
function installed({ state, facts, ports }: SettlementContext, settlement: DecidedSettlement): DecidedSettlement {
  const { application } = settlement;
  if (application.kind !== "applied" || application.transition.kind !== "implemented") return settlement;
  const outcome = ports.install(state, facts.authority.taskId);
  return outcome.ok ? settlement : unavailable(state, facts, environmentFault("attempt-installation-failed", outcome.error));
}

/**
 * The failing test files `task` may not change, each by the path it has in the
 * attempt's tree (ADR-0178), or null for none. A file whose path cannot be
 * told is left out: a remedy must not name a guessed one.
 */
function observeOutsideTests({ state, task, facts, ports }: SettlementContext): NonEmpty<string> | null {
  const { root } = ports.repository;
  const directories = runnerDirectories(state.verification_manifest);
  const isPresent = (path: string): boolean => observePathPresence(join(root, path)).kind === "present";
  return nonEmpty(outsideTests(state.tasks, task, facts.test?.failingFiles ?? [], root)
    .map(({ reported }) => reportedRepositoryPath(reported, directories, root, isPresent))
    .filter((path) => path !== null));
}

/** Shared exact Claude/Pi shell. Transport adapters parse identity/transcripts
 * and render outcomes; this operation alone observes bytes/new tests and calls
 * the Oracle, without relabeling either transport's test provenance.
 *
 * It runs under a State File lock and persists nothing: the settlement is a
 * value. A transport settles through `settleAndPersistExactImplementation`,
 * which commits it and then lets the attempt's snapshot go. For a Distill Task
 * this may write the attempt's snapshot back first (`settleDistillAttempt`),
 * and for an implemented attempt it installs the files (`installed`);
 * `distillSnapshots` is the store, Git's in production. The attempt's Problem
 * Reports and the failing tests it may not change are added last (ADR-0178),
 * over a settlement already decided. */
export function settleExactImplementation(
  state: TaskGraph,
  facts: ExactImplementationTransportFacts,
  ports: ExactImplementationSettlementPorts,
  distillSnapshots: DistillSnapshotPort<ResolvedBaseDirectory> = gitDistillSnapshots,
): ExactImplementationSettlement {
  const task = state.tasks.find((candidate) => candidate.id === facts.authority.taskId);
  // A duplicate or late delivery is ignored before anything is observed, by
  // the Oracle's own rule; it is not an Attempt Fault and records no receipt.
  const superseded = supersededDelivery(task, facts.authority.authorityDigest);
  if (task === undefined || superseded !== null) {
    return Object.freeze({ application: Object.freeze({ kind: "ignored", state, reason: superseded ?? "stale" }) });
  }
  // One answer to "does this Task owe I6" (the frozen Proof, INV-6).
  const duty = redThenGreenDuty(task, state.verification_manifest);
  const context: SettlementContext = { state, task, duty, facts, ports };
  const settled = installed(context, isDistillTask(task) ? settleDistillAttempt(context, distillSnapshots) : observeAndSettle(context).settlement);
  const application = withProblemReports(settled.application, facts.authority, facts.ledger);
  const outside = observeOutsideTests(context);
  return Object.freeze({
    application: application.kind !== "applied" || outside === null ? application : Object.freeze({ ...application, outsideTests: outside }),
  });
}

/**
 * Let go of a persisted Distill Task settlement's snapshot. A semantic
 * settlement discards it; an `infrastructure-blocked`, `ignored` or `error`
 * application keeps it (`distillSettlementOutcome`). A snapshot that cannot
 * be discarded is a leftover ref, reported and never a failure of the
 * settlement.
 */
function releaseSettledDistillSnapshot(
  repositoryRoot: ResolvedBaseDirectory,
  authority: ImplementationAttemptAuthority,
  application: ImplementationSettlementApplicationResult,
  distillSnapshots: DistillSnapshotPort<ResolvedBaseDirectory>,
): void {
  const task = application.state.tasks.find((candidate) => candidate.id === authority.taskId);
  // The scope delta decides only `restore`; retention reads the settlement alone.
  if (task === undefined || !isDistillTask(task) || distillSettlementOutcome([], application).retention === "keep") return;
  discardDistillSnapshots(repositoryRoot, [authority.authorityDigest], distillSnapshots);
}

/**
 * The State File a settlement is committed to: one locked read-modify-write
 * that resolves once the produced state is persisted, and rejects when it is
 * not. `StateManager` satisfies it, and so does Pi's `TaskGraphStore`.
 */
export type ExactSettlementStatePort = Readonly<{
  updateAndReturn<T>(
    mutate: (state: ParsedTaskGraph) => Readonly<{ state: TaskGraph; value: T }>,
  ): Promise<T>;
}>;

/**
 * Settle one attempt and make the settlement durable: the entry point of both
 * transports. In order:
 *
 * 1. under the State File lock, `settleExactImplementation` settles against
 *    the locked graph (an `error` application leaves that graph as it is);
 * 2. the lock commits the settled state;
 * 3. only then is the attempt's Distill snapshot released
 *    (`releaseSettledDistillSnapshot`, ADR-0068 §5).
 *
 * The order is the invariant this function owns. Until step 2 lands, a re-run
 * of the settlement may still need the snapshot to restore from, so a commit
 * that rejects rejects here and nothing is released. A release lost after the
 * commit leaves a ref the Task's next registration drops.
 */
export async function settleAndPersistExactImplementation(
  stateFile: ExactSettlementStatePort,
  facts: ExactImplementationTransportFacts,
  ports: ExactImplementationSettlementPorts,
  distillSnapshots: DistillSnapshotPort<ResolvedBaseDirectory> = gitDistillSnapshots,
): Promise<ExactImplementationSettlement> {
  const settled = await stateFile.updateAndReturn((locked) => {
    const settlement = settleExactImplementation(locked, facts, ports, distillSnapshots);
    const { application } = settlement;
    return { state: application.kind === "error" ? locked : application.state, value: settlement };
  });
  releaseSettledDistillSnapshot(ports.repository.root, facts.authority, settled.application, distillSnapshots);
  return settled;
}
