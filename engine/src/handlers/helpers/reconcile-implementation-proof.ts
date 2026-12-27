import { outsideMainTree } from "../../core/attempt-worktree";
import { reopenScopeKind, type ReopenScopeKind } from "../../core/reopen-scope";
import { readFileSync } from "node:fs";
import {
  storedNewTestEvidence,
  type HookHandler,
  type RecoveredArtifactWriteEvidence,
  type Task,
  type TaskGraph,
} from "../../types";
import { newWaveGate } from "../../types";
import { observeResolvedTaskGraphProjectBoundary, taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import {
  evaluateTaskProof,
  owedTestFilesPass,
  PI_STRUCTURED_EVIDENCE_POLICY,
  showsCompletion,
  testFileTaskOfProof,
  type ContractTaskObservation,
  type RedThenGreenEra,
} from "../../core/proof-obligations";
import type { RedThenGreenObservation } from "../../core/red-then-green-types";
import { observeContractTask } from "../../orchestration/contract-task-observation";
import type { FrozenVerificationManifest } from "../../core/verification-manifest";
import { parseManifestedTaskGraph } from "../../core/manifested-task-graph";
import { describeLintFailure, type ChangedFileLint } from "../../core/changed-file-lint";
import { attributedChangedArtifacts } from "../../core/artifact-baseline";
import { artifactCovers } from "../../core/path-coverage";
import { invalidateTaskReview } from "../../core/review-output";
import {
  parseReviewPacketRecovery,
  type VerifiedReviewPacketRecovery,
} from "../../core/review-packet";
import {
  captureDeclaredArtifactBaselineAtRevision,
  changedDeclaredArtifactsSince,
  changedDeclaredArtifactsSinceRevision,
} from "../../utils/declared-artifact-snapshot";
import { canonicalRepositoryPaths, inspectRepositoryPath } from "../../utils/repository-path";
import { runGit } from "../../utils/git-execution-policy";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import {
  isWaveComplete,
  redThenGreenDuty,
  type NewTestEvidence,
} from "../../core/implementation-application";
import {
  collectNewTestEvidence,
  describeNewTestObservationError,
  realDiffDepsAt,
} from "./task-local-completion";
import { observeChangedFileLint } from "./changed-file-lint-observation";
import { parseWaveArg } from "./wave-args";
import { isExactGitSha } from "../../core/git-sha";
import { taskVerificationPolicy } from "../../core/verification-policy";
import { taskArtifactScope } from "../../core/task-artifact-expectation";
import { taskRolePolicy } from "../../core/distill-task";

export interface RecoveryPacketBinding {
  readonly taskId: string;
  readonly packetPath: string;
}

export function parseRecoveryPacketBindings(args: readonly string[]): readonly RecoveryPacketBinding[] {
  const bindings: RecoveryPacketBinding[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "--packet") continue;
    const value = args[index + 1];
    const separator = value?.indexOf("=") ?? -1;
    if (!value || separator <= 0 || separator === value.length - 1) {
      throw new Error("--packet must use TASK_ID=REPOSITORY_RELATIVE_PACKET_PATH");
    }
    bindings.push(Object.freeze({
      taskId: value.slice(0, separator),
      packetPath: value.slice(separator + 1),
    }));
  }
  const duplicate = bindings.find((binding, index) =>
    bindings.slice(0, index).some((prior) =>
      prior.taskId === binding.taskId && prior.packetPath === binding.packetPath
    )
  );
  if (duplicate) throw new Error(`duplicate --packet binding ${duplicate.taskId}=${duplicate.packetPath}`);
  return Object.freeze(bindings);
}

export function parseRecoveredBaselineSha(args: readonly string[]): string | null {
  const indexes = args.flatMap((arg, index) => arg === "--baseline-sha" ? [index] : []);
  if (indexes.length === 0) return null;
  if (indexes.length > 1) throw new Error("--baseline-sha may be supplied only once");
  const value = args[indexes[0]! + 1];
  if (!isExactGitSha(value)) {
    throw new Error("--baseline-sha must be a lowercase 40- or 64-character Git SHA");
  }
  return value;
}

interface RecoveredPacketEvidence {
  readonly modifiedPathsByTask: ReadonlyMap<string, readonly string[]>;
  readonly auditByTask: ReadonlyMap<string, readonly RecoveredArtifactWriteEvidence[]>;
}

function samePathSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

function verifyIssuedPacketRegistration(
  task: Task,
  packetPath: string,
  packet: VerifiedReviewPacketRecovery,
): void {
  const registration = (task.issued_review_packets ?? []).find((entry) => entry.packet_id === packet.packetId);
  if (registration === undefined) {
    throw new Error(`recovery packet ${packetPath} is not registered as engine-issued for ${task.id}`);
  }
  const packetScope = [...new Set([...packet.declaredPaths, ...packet.modifiedPaths])].sort();
  if (
    registration.task_id !== task.id ||
    registration.packet_path !== packetPath ||
    registration.base_sha !== packet.baseSha ||
    registration.head_sha !== packet.headSha ||
    !samePathSet(registration.scope, packetScope)
  ) {
    throw new Error(`recovery packet ${packetPath} does not exactly match its engine-issued registration`);
  }
}

/** A status-only Git assertion at the repository root: a non-zero exit throws. */
function assertGit(root: string, args: readonly string[]): void {
  runGit(args, { output: "discard", cwd: root });
}

function verifyPacketCommitRange(root: string, packet: VerifiedReviewPacketRecovery): void {
  assertGit(root, ["cat-file", "-e", `${packet.headSha}^{commit}`]);
  assertGit(root, ["merge-base", "--is-ancestor", packet.baseSha, packet.headSha]);
  assertGit(root, ["merge-base", "--is-ancestor", packet.headSha, "HEAD"]);
}

function recoverPacketEvidence(
  root: ResolvedBaseDirectory,
  state: TaskGraph,
  verificationManifest: FrozenVerificationManifest,
  wave: number,
  baselineSha: string,
  bindings: readonly RecoveryPacketBinding[],
): RecoveredPacketEvidence {
  const pathsByTask = new Map<string, string[]>();
  const auditByTask = new Map<string, RecoveredArtifactWriteEvidence[]>();
  const seenPacketIds = new Set<string>();

  for (const binding of bindings) {
    const task = state.tasks.find((candidate) => candidate.id === binding.taskId && candidate.wave === wave);
    if (!task) throw new Error(`packet binding names no Task ${binding.taskId} in wave ${wave}`);
    if (task.status === "completed" || task.proof.state === "satisfied") {
      throw new Error(`packet binding names ${binding.taskId}, which already has satisfied implementation proof`);
    }
    const attemptOnly = attemptOnlySettlement(task, verificationManifest);
    if (attemptOnly !== null) {
      throw new Error(`packet binding names ${binding.taskId}, which only its attempt can settle: ${ATTEMPT_ONLY_TEXT[attemptOnly]}`);
    }
    const inspectedPacket = inspectRepositoryPath(
      root,
      binding.packetPath,
      `recovery packet for ${binding.taskId}`,
      { mustExist: true, mustBeFile: true },
    );
    const parsed = parseReviewPacketRecovery(readFileSync(inspectedPacket.absolute, "utf-8"));
    if (!parsed.ok) throw new Error(`invalid recovery packet ${inspectedPacket.relative}: ${parsed.errors.join("; ")}`);
    const packet = parsed.value;
    if (seenPacketIds.has(packet.packetId)) throw new Error(`recovery packet id ${packet.packetId} is repeated`);
    seenPacketIds.add(packet.packetId);
    if (packet.taskId !== task.id) {
      throw new Error(`recovery packet ${inspectedPacket.relative} belongs to ${packet.taskId}, not ${task.id}`);
    }
    verifyIssuedPacketRegistration(task, inspectedPacket.relative, packet);
    if (packet.baseSha !== baselineSha) {
      throw new Error(`recovery packet ${inspectedPacket.relative} base ${packet.baseSha} does not equal ${baselineSha}`);
    }
    verifyPacketCommitRange(root, packet);

    const declared = [...canonicalRepositoryPaths(root, task.file_list ?? [], `${task.id}.file_list`)].sort();
    if (!samePathSet(declared, packet.declaredPaths)) {
      throw new Error(`recovery packet ${inspectedPacket.relative} declaredPaths do not equal ${task.id}.file_list`);
    }
    const declaredSet = new Set(declared);
    const currentChangesFromBaseline = new Set(
      changedDeclaredArtifactsSinceRevision(root, baselineSha, declared),
    );
    const recoveredPaths: string[] = [];
    for (const path of packet.modifiedPaths.filter((candidate) => declaredSet.has(candidate))) {
      if (!packet.artifacts.some((artifact) => artifactCovers(path, artifact.path))) {
        throw new Error(`recovery packet ${inspectedPacket.relative} has no artifact for ${path}`);
      }
      // A packet proves that this Task historically wrote the path. Current
      // bytes may legitimately contain later cumulative edits, so bind the
      // recovered attribution to the trusted Git baseline—not to the packet's
      // historical postimage.
      if (!currentChangesFromBaseline.has(path)) {
        throw new Error(
          `recovery packet ${inspectedPacket.relative} names ${path}, but current bytes do not differ from recovered baseline ${baselineSha}`,
        );
      }
      recoveredPaths.push(path);
    }
    if (recoveredPaths.length === 0) {
      throw new Error(`recovery packet ${inspectedPacket.relative} contributes no modified declared paths for ${task.id}`);
    }
    pathsByTask.set(task.id, [
      ...(pathsByTask.get(task.id) ?? []),
      ...recoveredPaths,
    ]);
    auditByTask.set(task.id, [
      ...(auditByTask.get(task.id) ?? []),
      Object.freeze({
        baseline_sha: baselineSha,
        packet_id: packet.packetId,
        packet_path: inspectedPacket.relative,
        modified_paths: Object.freeze([...new Set(recoveredPaths)].sort()),
      }),
    ]);
  }

  return {
    modifiedPathsByTask: new Map([...pathsByTask].map(([taskId, paths]) => [
      taskId,
      Object.freeze([...new Set(paths)].sort()),
    ])),
    auditByTask,
  };
}

/** Whether reconcile judges the Task again. Any other Task it leaves exactly as it is, and lints none of its files. */
const isRejudged = (task: Task, verificationManifest: FrozenVerificationManifest): boolean =>
  task.status !== "completed" && attemptOnlySettlement(task, verificationManifest) === null;

/**
 * The I6 judgment reconcile can stand on. It reads no ledger, so it never
 * re-judges red-then-green: a result an earlier settlement satisfied carries
 * forward as the facts it named, and anything else stays absent, which proof
 * evaluates as `ledger-unavailable`.
 */
function carriedRedThenGreen(task: Task): RedThenGreenObservation | undefined {
  const proof = task.proof;
  if (proof.state === "pending") return undefined;
  for (const result of proof.results) {
    if (result.state === "satisfied" && result.evidence.kind === "red-then-green") {
      const { red, implementationWrite, green } = result.evidence;
      return Object.freeze({ kind: "shown", red, implementationWrite, green });
    }
  }
  return undefined;
}

/**
 * The I6 era reconcile re-derives obligations under, from the one
 * `redThenGreenDuty` answer: a Task's frozen Proof decides (INV-6), so a
 * frozen red-then-green obligation is kept even when the manifest froze no
 * classification (reconcile reads no ledger and needs none).
 */
function reconcileEra(task: Task, verificationManifest: FrozenVerificationManifest): RedThenGreenEra {
  const duty = redThenGreenDuty(task, verificationManifest);
  switch (duty.kind) {
    case "not-owed":
      return "not-owed";
    case "owed":
    case "classification-unfrozen":
      return "owed-if-new-tests";
    default: {
      const unreachable: never = duty;
      return unreachable;
    }
  }
}

/**
 * Why a Task's Proof can only be derived by settling one of its attempts, so
 * reconcile leaves the Task exactly as it is: a Distill Task (ADR-0068 §9).
 *
 * Its one obligation beyond completion, `behaviour-preserved`, is a statement
 * about ONE attempt: what that attempt changed against its attempt baseline,
 * and whether the engine restored it. Settlement retires that baseline with
 * the attempt, so reconcile has nothing to re-read: current bytes against the
 * Task's first baseline are its siblings' work plus every earlier pass, and
 * re-evaluating from them would either invent an `unchanged` basis for an
 * attempt that never ran (an undispatched Distill Task) or overwrite a stored
 * `restored` or `tests-passed` basis with one. Its stored Proof stands until
 * its next attempt settles.
 *
 * A Task reopened for tests only is the same (ADR-0093): its two scope
 * obligations judge the bytes since the reopening, measured from the baseline
 * its first attempt captured. Before that attempt there is nothing to judge,
 * and after it the attempt's own settlement is the judgment; re-reading the
 * cumulative delta would count the original implementation as a production
 * write.
 *
 * So is any Task whose Proof owes `test-files-pass` (ADR-0106, ADR-0144):
 * that obligation is judged from the attempt epoch's ledger, which reconcile
 * never reads, so re-evaluating would fail a pass the attempt proved.
 *
 * And so is one whose latest attempt is not in the main tree (ADR-0167): it
 * runs in a worktree of its own, or it was not implemented and nothing of it
 * was installed. The stored evidence is about that attempt's files, and the
 * main tree holds what was there before it, so judging the two together could
 * prove a Task no attempt has done.
 *
 * The answer is why, or null for a Task reconcile may re-evaluate. Reconcile
 * prints it beside each Task it left as it was (`reconciledTaskLine`), so an
 * unchanged failed Task never reads as one reconcile judged and failed again.
 */
export type AttemptOnlySettlement =
  | "distill-task"
  | "tests-only-reopening"
  | "comments-only-reopening"
  | "refactor-reopening"
  | "test-files-pass"
  | "isolated-attempt-running"
  | "isolated-attempt-not-installed";

/** The settlement each reopen scope kind is judged by: spelled out, so a new kind fails to compile until it is named here. */
const SCOPED_REOPENING_SETTLEMENT: Readonly<Record<ReopenScopeKind, AttemptOnlySettlement>> = Object.freeze({
  "tests-only": "tests-only-reopening",
  "comments-only": "comments-only-reopening",
  refactor: "refactor-reopening",
});

export function attemptOnlySettlement(task: Task, verificationManifest: FrozenVerificationManifest): AttemptOnlySettlement | null {
  if (taskRolePolicy(task).proofSettlement === "attempt-only") return "distill-task";
  if (task.reopen_scope !== undefined) return SCOPED_REOPENING_SETTLEMENT[reopenScopeKind(task.reopen_scope)];
  if (owedTestFilesPass(task.proof.obligations) !== null) return "test-files-pass";
  const outside = outsideMainTree({ verification_manifest: verificationManifest }, task);
  return outside === null ? null : `isolated-attempt-${outside}`;
}

const ATTEMPT_ONLY_TEXT: Readonly<Record<AttemptOnlySettlement, string>> = Object.freeze({
  "distill-task": "a Distill Task's behaviour-preserved is judged only by its attempt",
  "tests-only-reopening": "a tests-only reopening is judged only by its attempt",
  "comments-only-reopening": "a comments-only reopening is judged only by its attempt, against its Review Basis",
  "refactor-reopening": "a refactor reopening is judged only by its attempt, whose ledger shows its green baseline",
  "test-files-pass": "test-files-pass is judged only from its attempt's ledger, which reconcile never reads",
  "isolated-attempt-running": "its attempt is running in a worktree of its own, and reconcile reads the main tree",
  "isolated-attempt-not-installed": "its last attempt was not implemented, so the main tree does not hold the files its evidence is about",
});

/**
 * The line reconcile prints for one Task of its Wave after the update: its
 * status and Proof state, its failures, and, for an unresolved Task it left
 * as it was because only an attempt settles it, why. Pure.
 */
export function reconciledTaskLine(task: Task, verificationManifest: FrozenVerificationManifest): string {
  const unresolved = task.status !== "completed" && task.proof.state !== "satisfied";
  const skipped = unresolved ? attemptOnlySettlement(task, verificationManifest) : null;
  return `${task.id}: status=${task.status}, proof=${task.proof.state}` +
    `${task.proof.state === "failed" ? `, failures=[${failureSummary(task)}]` : ""}` +
    `${skipped === null ? "" : `, left to its attempt: ${ATTEMPT_ONLY_TEXT[skipped]}`}`;
}

/** Re-evaluate a failed aggregate from already-persisted evidence. This does
 * not invent completion or test provenance: it keeps the prior completion
 * observation, stored test result, structured writes, prior satisfied I6
 * facts, and current byte delta. `verificationManifest` is the TaskGraph's
 * frozen manifest, which every graph that holds Tasks carries; whether I6 is
 * owed is the Task's `redThenGreenDuty` under it (see `reconcileEra`).
 * `contractTask` is the shell's one observation of the Task's current bytes
 * against the Acceptance Contracts: its conformance verdict (AD-5) and the
 * frozen paths it holds (ADR-0104), and `changedFileLint` its lint of the files
 * the Task changed (ADR-0164); both required so every caller decides them. */
export function reconcileTaskFromStoredEvidence(
  task: Task,
  proofArtifactsChanged: readonly string[],
  collectedNewTests: NewTestEvidence,
  verificationManifest: FrozenVerificationManifest,
  contractTask: ContractTaskObservation,
  changedFileLint: ChangedFileLint,
): Task {
  if (!isRejudged(task, verificationManifest)) return task;
  // The ADT arrives parsed; no legacy-pair re-coercion here.
  const newTestsWritten = collectedNewTests.written;
  const newTestEvidence = collectedNewTests.evidence;
  const redThenGreen = carriedRedThenGreen(task);
  const proof = evaluateTaskProof(
    {
      verificationPolicy: taskVerificationPolicy(task),
      declaredArtifacts: task.file_list ?? [],
      // A frozen Proof is judged as it was frozen: a Test-File Task's reads back from its obligations (ADR-0144).
      ...taskArtifactScope(task, testFileTaskOfProof(task.proof.obligations)),
      redThenGreen: reconcileEra(task, verificationManifest),
    },
    {
      taskCompleted: showsCompletion(task.proof.results),
      testResult: task.test_result,
      filesModified: proofArtifactsChanged,
      newTestsWritten,
      newTestEvidence,
      ...(redThenGreen === undefined ? {} : { redThenGreen }),
      contractTask,
      changedFileLint,
    },
    PI_STRUCTURED_EVIDENCE_POLICY,
  );
  // The duplicated pending shape is load-bearing, not noise: Task's ADT makes
  // `revalidation_required: true` a literal on the satisfied arm, so the two
  // objects must be built per-arm for TS to prove the legal state. Collapsing
  // them into one ternary-carrying object fails to typecheck (TS2322).
  return proof.state === "satisfied"
    ? {
        ...task,
        status: "pending",
        proof,
        revalidation_required: true,
        ...storedNewTestEvidence(collectedNewTests),
      }
    : {
        ...task,
        status: "pending",
        proof,
        revalidation_required: task.revalidation_required,
        ...storedNewTestEvidence(collectedNewTests),
      };
}

function failureSummary(task: Task): string {
  if (task.proof.state !== "failed") return task.proof.state;
  return task.proof.failures.map((failure) => {
    if (failure.kind === "changed-files-fail-lint") return `${failure.kind}:${describeLintFailure(failure)}`;
    return failure.kind === "declared-artifact-not-changed" || failure.kind === "declared-artifact-drifted" ||
      failure.kind === "declared-artifact-contract-violated"
      ? `${failure.kind}:${failure.artifact}`
      : failure.kind;
  }).join(", ");
}

export function reconciliationFailureMessage(error: unknown): string {
  return `reconcile-implementation-proof failed without changing state: ${error instanceof Error ? error.message : String(error)}`;
}

const handler: HookHandler = async (_stdin, args) => {
  let requestedWave: number | null;
  let recoveredBaselineSha: string | null;
  let packetBindings: readonly RecoveryPacketBinding[];
  try {
    requestedWave = parseWaveArg(args);
    recoveredBaselineSha = parseRecoveredBaselineSha(args);
    packetBindings = parseRecoveryPacketBindings(args);
    if (packetBindings.length > 0 && recoveredBaselineSha === null) {
      throw new Error("--packet recovery requires --baseline-sha");
    }
    if (recoveredBaselineSha !== null && packetBindings.length === 0) {
      throw new Error("--baseline-sha recovery requires at least one --packet binding");
    }
  } catch (error) {
    return { kind: "error", message: `reconcile-implementation-proof: ${(error as Error).message}` };
  }

  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (!manager) return { kind: "error", message: `No task graph at ${statePath}` };
  // Resolved once (ADR-0116): a Task's declared files are compared with the
  // root through the one supplied-path entry point.
  const boundary = observeResolvedTaskGraphProjectBoundary(manager.getPath());
  if (!boundary.ok) return { kind: "error", message: reconciliationFailureMessage(boundary.error) };
  if (boundary.value.kind !== "git-repository") {
    return { kind: "error", message: "reconcile-implementation-proof requires a git repository" };
  }
  const root = boundary.value.root;
  const diffDeps = realDiffDepsAt(root);
  if (recoveredBaselineSha !== null) {
    try {
      assertGit(root, ["cat-file", "-e", `${recoveredBaselineSha}^{commit}`]);
      assertGit(root, ["merge-base", "--is-ancestor", recoveredBaselineSha, "HEAD"]);
    } catch (error) {
      // The three failures this conflates are operator-distinguishable: an
      // unknown revision (typo), a real but unrelated commit (not an ancestor),
      // and git infrastructure failure (corrupt repo, missing binary). The
      // corrective action differs per case, so the cause must not be thrown
      // away.
      const diagnostic = error instanceof Error
        ? error.message.trim()
        : String(error);
      return {
        kind: "error",
        message: `--baseline-sha ${recoveredBaselineSha} must identify a commit that is an ancestor of HEAD${diagnostic === "" ? "" : `: ${diagnostic}`}`,
      };
    }
  }

  let wave = requestedWave ?? 1;
  let published: Readonly<{ tasks: readonly Task[]; verificationManifest: FrozenVerificationManifest }>;
  try {
    published = await manager.updateAndReturn((state) => {
      wave = requestedWave ?? state.current_wave ?? 1;
      if (!state.tasks.some((task) => task.wave === wave)) {
        throw new Error(`Wave ${wave} has no tasks`);
      }
      // Every Task is re-derived under the graph's frozen manifest; a graph
      // without one is refused before any Task is read.
      const manifested = parseManifestedTaskGraph(state);
      if (!manifested.ok) throw new Error(`cannot reconcile: ${manifested.error}`);
      const verificationManifest = manifested.value.verification_manifest;
      const recoveredPackets = recoveredBaselineSha !== null && packetBindings.length > 0
        ? recoverPacketEvidence(root, state, verificationManifest, wave, recoveredBaselineSha, packetBindings)
        : { modifiedPathsByTask: new Map(), auditByTask: new Map() };
      let recoveredWritesApplied = false;
      const tasks = state.tasks.map((task) => {
        if (task.wave !== wave || task.status === "completed" || task.proof.state === "satisfied") return task;
        // Before any byte is read: nothing of a Task only its attempt settles is
        // in what reconcile reads, be it a baseline or the attempt's own files.
        if (attemptOnlySettlement(task, verificationManifest) !== null) return task;
        const recoveredPaths = recoveredPackets.modifiedPathsByTask.get(task.id) ?? [];
        // Historical recovery may alter only Tasks carrying engine-issued,
        // registration-verified packet evidence. Ordinary reconciliation has
        // no recovered baseline and re-evaluates every unresolved Task.
        if (recoveredBaselineSha !== null && recoveredPaths.length === 0) return task;
        if (recoveredPaths.length > 0) recoveredWritesApplied = true;
        const recoveredAudit = recoveredPackets.auditByTask.get(task.id) ?? [];
        const priorAudit = task.recovered_artifact_writes ?? [];
        const auditByPacket = new Map(priorAudit.map((entry) => [entry.packet_id, entry]));
        for (const entry of recoveredAudit) auditByPacket.set(entry.packet_id, entry);
        const recoveredTask: Task = {
          ...task,
          files_modified: [...new Set([...(task.files_modified ?? []), ...recoveredPaths])].sort(),
          ...(recoveredBaselineSha === null
            ? {}
            : {
                start_sha: recoveredBaselineSha,
                artifact_baseline: captureDeclaredArtifactBaselineAtRevision(
                  root,
                  recoveredBaselineSha,
                  task.file_list ?? [],
                ),
                artifact_baseline_recovered_from: recoveredBaselineSha,
              }),
          ...(auditByPacket.size > 0
            ? { recovered_artifact_writes: [...auditByPacket.values()] }
            : {}),
        };
        const sourceTask = recoveredPaths.length > 0
          ? invalidateTaskReview(recoveredTask)
          : recoveredTask;
        // Attestation measures drift against the ATTEMPT baseline, never the
        // population baseline: the work predates the attempt, so
        // population-relative changes ARE the attested bytes, not evidence of
        // writes. It also refuses transcript attribution — cumulative
        // files_modified from earlier attempts would otherwise read as drift
        // this attempt never produced.
        const attestation = sourceTask.implementation_attestation === true;
        if (attestation && sourceTask.attempt_artifact_baseline === undefined) {
          throw new Error(
            `attestation Task ${sourceTask.id} has no attempt_artifact_baseline to attest against; ` +
            "dispatch an attestation attempt first — the attest program only prepares the Task",
          );
        }
        const snapshotChanges = attestation
          ? []
          : changedDeclaredArtifactsSince(root, sourceTask.artifact_baseline);
        const revisionChanges = attestation || !sourceTask.start_sha
          ? []
          : changedDeclaredArtifactsSinceRevision(root, sourceTask.start_sha, sourceTask.file_list ?? []);
        const byteChanges = attestation
          ? changedDeclaredArtifactsSince(root, sourceTask.attempt_artifact_baseline)
          : [...new Set([...snapshotChanges, ...revisionChanges])];
        const proofArtifactsChanged = attestation
          ? byteChanges
          : attributedChangedArtifacts(byteChanges, sourceTask.files_modified ?? []);
        const collectedNewTests = collectNewTestEvidence(
          sourceTask.files_modified ?? [],
          taskVerificationPolicy(sourceTask).newTests,
          sourceTask.start_sha,
          diffDeps,
        );
        if (!collectedNewTests.ok) {
          throw new Error(
            `cannot collect new-test evidence for ${sourceTask.id}: ` +
            describeNewTestObservationError(collectedNewTests.error),
          );
        }
        // Conformance (INV-5 scope) and freeze holds (ADR-0104), in one read;
        // a read failure aborts the reconcile without changing state.
        const contractTask = observeContractTask(root, state, sourceTask);
        if (!contractTask.ok) {
          throw new Error(`cannot observe contract conformance for ${sourceTask.id}: ${contractTask.error}`);
        }
        const lint = observeChangedFileLint(root, sourceTask, sourceTask.files_modified ?? [], state.tasks);
        if (!lint.ok) throw new Error(`cannot lint the files ${sourceTask.id} changed: ${lint.error}`);
        return reconcileTaskFromStoredEvidence(
          sourceTask,
          proofArtifactsChanged,
          collectedNewTests.value,
          verificationManifest,
          contractTask.value,
          lint.value,
        );
      });
      const resolved: TaskGraph = {
        ...state,
        tasks,
        ...(recoveredWritesApplied && state.spec_check?.wave === wave ? { spec_check: undefined } : {}),
      };
      const stateWithGate: TaskGraph = {
        ...resolved,
        wave_gates: {
          ...resolved.wave_gates,
          [String(wave)]: {
            ...(resolved.wave_gates[String(wave)] ?? newWaveGate()),
            impl_complete: isWaveComplete(resolved, wave),
            ...(recoveredWritesApplied ? { tests_passed: null, reviews_complete: false } : {}),
          },
        },
      };
      return { state: stateWithGate, value: { tasks, verificationManifest } };
    });
  } catch (error) {
    return { kind: "error", message: reconciliationFailureMessage(error) };
  }

  const tasks = published.tasks.filter((task) => task.wave === wave);
  for (const task of tasks) process.stderr.write(`${reconciledTaskLine(task, published.verificationManifest)}\n`);
  const failed = tasks.filter((task) => task.proof.state !== "satisfied");
  return failed.length === 0
    ? { kind: "passthrough" }
    : {
        kind: "error",
        message: `Wave ${wave} still has ${failed.length} task(s) with unsatisfied implementation proof`,
      };
};

export default handler;

