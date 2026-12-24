/**
 * Populate task graph with decompose output.
 * Merges existing phase tracking with new tasks.
 *
 * Usage: bun cli.ts helper populate-task-graph [--issue N] [--repo OWNER/REPO] [--force]
 * Reads decompose JSON from stdin: the decompose agent's reply, unchanged. It
 * is installed only when its digest is the TaskGraph's admitted
 * `decompose_capture` and it passes the same admission again (ADR-0129); it is
 * never repaired. `--force` permits replacing Tasks that have already left
 * pending; without it both the pre-lock and locked guards refuse.
 */

import { sep } from "node:path";
import { engineRevisionOf, engineRevisionPinAtPopulation, isSelfHosted, type EngineRevisionObservation } from "../../core/engine-revision-pin";
import type { HookHandler, HookResult, TaskGraph } from "../../types";
import { taskGraphPath } from "../../config";
import { runningEngineIdentity, StateManager } from "../../state-manager";
import { productionModelBindingDeps, type ParsedPlan, type PlanBindingDeps } from "./validate-model-bindings";
import { admitDecomposition, observeRecordedPlan, renderAdmissionFailure } from "./decompose-admission";
import { renderWorktreesDefault } from "../../core/attempt-worktrees-setting";
import { observeWorktreesDefault } from "../../orchestration/attempt-worktrees-default";
import { observePopulationAuthority, type CanonicalGitRootObservation, type PopulationAuthority } from "./population-authority";
import { populationPlanDesignRequirement } from "../../core/plan-design-review";
import { argumentValue, hasFlag } from "./cli-args";
import {
  VERIFICATION_MANIFEST_SOURCE_PATH,
  deriveProjectVerificationCoverage,
  isolatingAttemptsByDefault,
  renderProjectVerificationCoverage,
  type FrozenVerificationManifest,
  type I6EraVerificationManifest,
} from "../../core/verification-manifest";
import { observeSpecIndex } from "../../orchestration/spec-index-observation";
import { specIndexUnavailableMessage } from "../../core/requirement-coverage";
import { captureDeclaredArtifactBaselineAtRevision } from "../../utils/declared-artifact-snapshot";
import { observeExactHead } from "../../utils/git";
import { renderProofBoundaryNotice } from "../../core/proof-boundary-observation";
import { unjudgedWavesNotice } from "../../core/contract-status";
import { acceptanceObservationProblem } from "../../core/acceptance-contract";
import { distillPlanNote, isDistillTask } from "../../core/distill-task";
import type { DecomposeInput } from "../../core/decompose-payload";
import { decomposeReplyFrom, populationCaptureRefusal, type DecomposeReply, type DecompositionDigest } from "../../core/decompose-capture";
import {
  parseAuthoredTaskRoster,
  populateTaskGraph,
  resolvedSpecFile,
  type AuthoredTask,
  type PopulationProofBoundary,
  type TaskGraphPopulationCommand,
  type TaskGraphPopulationResult,
} from "../../core/task-graph-population";
import { testEvidenceModeNotice } from "../../core/test-evidence-authority";
import { affectedRunnerHintFor } from "../../core/runner-presets";
import { observeRunnerFacts } from "../../utils/repository-runner-facts";
import { materializationNotice, materializeRunningEngine, type MaterializePinnedEngine } from "../../engine-materialization";

export { resolvedSpecFile };

/** Absent is a distinct fact from captured: the degraded case leaves the first
 *  dispatch stamping its own boundary instead of inventing one here, and the
 *  graph persists its cause as `proof_boundary_observation`, which the
 *  population result renders so the weaker boundary stays visible. */
const proofBoundaryAbsent = (cause: string): PopulationProofBoundary => Object.freeze({ kind: "absent", cause });

/** An unreadable Git object or declared artifact, which baseline capture
 *  reports as a plain `Error` (including a failed `git` child) — as opposed to
 *  a programming defect inside capture (a non-`Error` throw, or a `TypeError`,
 *  `ReferenceError`, `RangeError` or `SyntaxError`). A defect must not pass as
 *  a benign absence, so only this class degrades the boundary. */
const isUnreadableCaptureSource = (error: unknown): error is Error =>
  error instanceof Error && !(error instanceof TypeError || error instanceof ReferenceError ||
    error instanceof RangeError || error instanceof SyntaxError);

/** Capture each Task's declared-artifact proof boundary from GIT at the exact
 *  repository HEAD, BEFORE any work exists, so the boundary always predates the
 *  Task's production (INV-DF1). Degraded to absent when Git, the exact HEAD, or
 *  a declared artifact is unreadable — the first dispatch then stamps its own
 *  boundary rather than a partially captured one. A defect inside capture
 *  propagates and fails population instead. */
function captureProofBoundary(
  repositoryRoot: CanonicalGitRootObservation,
  tasks: readonly [AuthoredTask, ...AuthoredTask[]],
): PopulationProofBoundary {
  if (repositoryRoot.kind !== "repository") {
    return proofBoundaryAbsent(`no Git repository root: ${repositoryRoot.cause}`);
  }
  const head = observeExactHead(repositoryRoot.root);
  if (!head.ok) return proofBoundaryAbsent(head.error);
  try {
    return Object.freeze({
      kind: "captured",
      baselines: new Map(tasks.map((task) => [
        task.id,
        captureDeclaredArtifactBaselineAtRevision(repositoryRoot.root, head.headSha, task.file_list),
      ])),
      revision: head.headSha,
    });
  } catch (error) {
    if (!isUnreadableCaptureSource(error)) throw error;
    return proofBoundaryAbsent(error.message);
  }
}

/** Validated CLI authority supplied to the population shell. */
type PopulateArgs = Readonly<{
  issue?: number;
  repo?: string;
  force: boolean;
}>;

type ParsedPopulateArgs =
  | Readonly<{ ok: true; value: PopulateArgs }>
  | Readonly<{ ok: false; error: string }>;

function parseArgs(args: string[]): ParsedPopulateArgs {
  const issueFlagPresent = hasFlag(args, "--issue");
  const rawIssue = argumentValue(args, "--issue");
  if (issueFlagPresent && rawIssue === null) {
    return { ok: false, error: "--issue requires a positive integer value" };
  }
  if (rawIssue !== null && !/^[1-9]\d*$/.test(rawIssue)) {
    return { ok: false, error: `--issue must be a positive integer, got '${rawIssue}'` };
  }
  const issue = rawIssue === null ? undefined : Number(rawIssue);
  if (issue !== undefined && !Number.isSafeInteger(issue)) {
    return { ok: false, error: `--issue must be a safe positive integer, got '${rawIssue}'` };
  }
  if (hasFlag(args, "--fix")) {
    return {
      ok: false,
      error: "--fix is refused: a decompose payload is never repaired, because a repair would install answers the " +
        "decompose agent never gave (ADR-0129). Re-spawn decompose-agent with the refusal's defects instead",
    };
  }
  const repo = argumentValue(args, "--repo");
  return {
    ok: true,
    value: {
      ...(issue === undefined ? {} : { issue }),
      ...(repo === null ? {} : { repo }),
      force: hasFlag(args, "--force"),
    },
  };
}

/** A population the plan design gate and `populateTaskGraph` both allowed, or the first refusal. */
type LockedPopulation =
  | Extract<TaskGraphPopulationResult, { ok: true }>
  | Readonly<{ ok: false; message: string }>;

/** Port: the one read population makes of the plan, the binding check's own. */
type ReadPlan = PlanBindingDeps["readPlan"];

/** What population wrote: the roster size, the engine-added distill passes among it, and the Waves. */
function populationSummary({ state, waves }: Extract<TaskGraphPopulationResult, { ok: true }>["value"]): string {
  const distill = state.tasks.filter(isDistillTask).map(({ id }) => id);
  const added = distill.length === 0 ? "" : ` (${distill.length} engine-added distill pass: ${distill.join(", ")})`;
  return `Task graph populated: ${state.tasks.length} tasks${added}, waves: ${waves.join(", ")}`;
}

/**
 * Decompose stdin is agent-controlled text: it may DESCRIBE work (the
 * decompose Task fields) but never carry execution state. A payload that
 * pre-stamps `test_result`, `status` or `review_status` is refused by name at
 * admission (ADR-0129): trusted verdicts exist only via the evidence ledger,
 * mirroring the refusal in store-test-evidence.
 */
async function populateFromDecompose(
  readPlan: ReadPlan,
  materialize: () => MaterializePinnedEngine,
  openStore: OpenPopulationStore,
  stdin: string,
  args: string[],
): Promise<HookResult> {
  // Resolved at call time (not import time) so env re-pointing is honored.
  const statePath = taskGraphPath();
  const store = openStore(statePath);
  if (!store) return { kind: "error", message: `No task graph at ${statePath}` };

  const parsedArgs = parseArgs(args);
  if (!parsedArgs.ok) return { kind: "error", message: `populate-task-graph: ${parsedArgs.error}` };

  const piped = parseStdinReply(stdin);
  if (!piped.ok) return piped.result;
  const reply = piped.value;
  const existing = loadExistingState(store, statePath);
  if (!existing.ok) return existing.result;
  // Only the decompose agent's own admitted answer is installed (ADR-0129).
  // Checked first, so a hand-edited payload is refused as that, not by its defects.
  const captureProblem = populationCaptureRefusal(existing.value.decompose_capture, reply.digest);
  if (captureProblem !== null) return { kind: "error", message: `populate-task-graph: ${captureProblem}` };
  const authority = observePopulationAuthority(statePath);
  if (!authority.ok) return { kind: "error", message: authority.error };
  const bindingDeps = { ...productionModelBindingDeps, readPlan };
  const plan = observeRecordedPlan(existing.value, readPlan);
  if (plan.kind === "unavailable") return { kind: "error", message: `Decompose admission unavailable: ${plan.cause}` };
  // Admitted again here, not trusted from the capture: the plan or the
  // repository may have moved since the agent answered.
  const admission = admitDecomposition(reply, {
    plan,
    testFileSuffixes: authority.value.manifest.testFiles.suffixes,
    projectRoot: authority.value.projectRoot,
    bindingDeps,
  });
  if (admission.kind !== "admitted") return { kind: "error", message: renderAdmissionFailure(admission) };
  const { manifest, notice } = settleAttemptWorktrees(authority.value.manifest, statePath);
  const prepared = preparePopulation({ ...authority.value, manifest }, existing.value, admission.decompose, admission.plan, parsedArgs.value);
  if (!prepared.ok) return prepared.result;
  const applied = await applyPopulation(
    store, existing.value, prepared.value.command, admission.plan, reply.digest, prepared.value.runnerHint,
  );
  if (!applied.ok) return applied.result;
  announcePinnedEngine(applied.value.state, materialize);
  return populatedResult(applied.value, prepared.value.manifest, notice);
}

/**
 * Materialize the engine the populated graph is pinned to (ADR-0115), so its
 * hooks keep running this revision after the plugin checkout moves, and say
 * where. The pin is the running engine's: the write boundary refused any
 * other. A self-hosted or unpinned graph runs the checkout, so it has no copy.
 */
function announcePinnedEngine(state: TaskGraph, materialize: () => MaterializePinnedEngine): void {
  const pin = state.engine_revision;
  if (pin?.kind !== "pinned") return;
  process.stderr.write(`${materializationNotice(materialize()(pin.revision), pin.revision)}\n`);
}

/** One step of population: its value, or the result that ends the run. */
type PopulationStep<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; result: HookResult }>;

const refusal = (message: string): PopulationStep<never> => ({ ok: false, result: { kind: "error", message } });

/** The decompose reply stdin carried; a JSON parse error is kept, so the operator sees its position. */
function parseStdinReply(stdin: string): PopulationStep<DecomposeReply> {
  let raw: unknown;
  try {
    raw = JSON.parse(stdin);
  } catch (e) {
    return refusal(`Invalid JSON on stdin: ${e instanceof Error ? e.message : String(e)}`);
  }
  const reply = decomposeReplyFrom(raw);
  return reply.ok ? reply : refusal(`stdin is not JSON data: ${reply.error}`);
}

function loadExistingState(store: PopulationStore, statePath: string): PopulationStep<TaskGraph> {
  try {
    return { ok: true, value: store.load() };
  } catch (error) {
    return refusal(`Cannot read task graph at ${statePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

type PreparedPopulation = Readonly<{
  command: TaskGraphPopulationCommand;
  manifest: FrozenVerificationManifest;
  /**
   * How to declare an affectedRunner, read from the repository only when a
   * refusal names Tasks without one; null outside a Git repository.
   */
  runnerHint: () => string | null;
}>;

/**
 * Everything the locked transform stamps, observed once in the repository
 * shell before lock acquisition: operator command authority (the verification
 * manifest), the Spec Index and each Task's proof boundary. The locked
 * transform carries these prepared values; it never re-reads mutable source
 * bytes and never consults decompose input.
 */
function preparePopulation(
  { repositoryRoot, manifest }: PopulationAuthority,
  existingState: TaskGraph,
  decompose: DecomposeInput,
  plan: ParsedPlan,
  args: PopulateArgs,
): PopulationStep<PreparedPopulation> {
  const observationProblem = acceptanceObservationProblem(plan.models.contracts, manifest.projectChecks);
  if (observationProblem !== null) return refusal(observationProblem);

  const observedSpecFile = resolvedSpecFile(existingState.spec_file, decompose.spec_file);
  const specIndex = observeAnnouncedSpecIndex(observedSpecFile);

  const taskRoster = parseAuthoredTaskRoster(decompose.tasks);
  if (!taskRoster.ok) return refusal(taskRoster.error);

  // The graph is created at planning BEFORE any work exists, so the proof
  // boundary always predates production.
  const proofBoundary = captureProofBoundary(repositoryRoot, taskRoster.value);
  return { ok: true, value: {
    manifest,
    runnerHint: () => repositoryRoot.kind === "repository"
      ? affectedRunnerHintFor(observeRunnerFacts(repositoryRoot.root), VERIFICATION_MANIFEST_SOURCE_PATH)
      : null,
    command: populationCommand(decompose, plan, args, {
      tasks: taskRoster.value, verificationManifest: manifest, specIndex, observedSpecFile, proofBoundary,
      engineRevision: observeEngineRevision(repositoryRoot),
    }),
  } };
}

/**
 * The Spec Index for `observedSpecFile`. The transform refuses a declared spec
 * it cannot index and any Requirement id the index does not define; only a
 * plan with no spec_file and no Requirement trace reaches the warning here.
 */
function observeAnnouncedSpecIndex(observedSpecFile: string | null): ReturnType<typeof observeSpecIndex> {
  const specIndex = observeSpecIndex(observedSpecFile);
  if (specIndex.kind === "unavailable") {
    process.stderr.write(
      `Requirement content hashes NOT recorded: ${specIndexUnavailableMessage(specIndex.reason)}\n` +
      "If a later Wave Gate projects the Spec, drift will be unverifiable; continued projection unavailability blocks settlement.\n",
    );
  }
  return specIndex;
}

/** The values observed in the shell for one population command. */
type ObservedPopulation = Pick<
  TaskGraphPopulationCommand,
  "tasks" | "verificationManifest" | "specIndex" | "observedSpecFile" | "proofBoundary" | "engineRevision"
>;

/**
 * The engine revision to record (loom#198, Cause 4): the running engine's
 * content-addressed revision, or self-hosted when the orchestrated repository
 * holds the engine package itself (each Wave would change the engine it runs on).
 */
export function observeEngineRevision(
  repositoryRoot: CanonicalGitRootObservation,
  identity: Readonly<{ packageRoot: string; revision: string }> = runningEngineIdentity(),
): EngineRevisionObservation {
  const selfHosted = repositoryRoot.kind === "repository" && isSelfHosted(identity.packageRoot, repositoryRoot.root, sep);
  return Object.freeze({ kind: "observed" as const, pin: engineRevisionPinAtPopulation(engineRevisionOf(identity.revision), selfHosted) });
}

function populationCommand(
  decompose: DecomposeInput,
  plan: ParsedPlan,
  { issue, repo, force }: PopulateArgs,
  observed: ObservedPopulation,
): TaskGraphPopulationCommand {
  return Object.freeze({
    ...observed,
    planTitle: decompose.plan_title,
    validatedPlanFile: plan.path,
    authoredSpecFile: decompose.spec_file,
    force,
    ...(issue === undefined ? {} : { issue }),
    ...(repo === undefined ? {} : { repo }),
    contracts: plan.models.contracts,
    // Validated by checkPlanModelBindings (exemptions included), so the
    // locked transform stamps Owner Obligations from proven plan data.
    invariants: plan.models.invariants,
    // Validated by checkPlanModelBindings from the same plan bytes;
    // population re-validates them against the roster before stamping.
    exportBindings: plan.exportBindings,
  });
}

type PopulatedGraph = Extract<TaskGraphPopulationResult, { ok: true }>["value"];

/**
 * The capture binding (ADR-0129) and the plan design gate (ADR-0070) are asked here too, not only on the
 * decompose spawn: first population is the transition that cuts Tasks from
 * the plan, whoever wrote the payload. It is asked of the graph as it is
 * before the lock and again of the graph read under it.
 */
async function applyPopulation(
  store: PopulationStore,
  existingState: TaskGraph,
  command: TaskGraphPopulationCommand,
  plan: ParsedPlan,
  digest: DecompositionDigest,
  runnerHint: () => string | null,
): Promise<PopulationStep<PopulatedGraph>> {
  const populate = (existing: TaskGraph): LockedPopulation => {
    const captureProblem = populationCaptureRefusal(existing.decompose_capture, digest);
    if (captureProblem !== null) return { ok: false, message: `populate-task-graph: ${captureProblem}` };
    const designRequirement = populationPlanDesignRequirement(existing, plan.sha256, plan.path);
    if (designRequirement !== null) {
      return { ok: false, message: `populate-task-graph: TaskGraph population requires ${designRequirement}` };
    }
    const transition = populateTaskGraph(existing, command);
    if (transition.ok) return transition;
    // A refusal naming Tasks with no engine runner carries the runner to declare.
    const runnerless = (transition.error.problems ?? []).some(({ kind }) => kind === "no-engine-runner");
    const hintText = runnerless ? runnerHint() : null;
    const hint = hintText === null ? "" : `\n${hintText}`;
    return { ok: false, message: `${transition.error.message}${hint}` };
  };
  const preflight = populate(existingState);
  if (!preflight.ok) return refusal(preflight.message);

  let applied: LockedPopulation;
  try {
    applied = await store.updateAndReturn<LockedPopulation>((existing) => {
      const transition = populate(existing);
      return transition.ok
        ? { state: transition.value.state, value: transition }
        : { state: existing, value: transition };
    });
  } catch (error) {
    return refusal(error instanceof Error ? error.message : String(error));
  }
  return applied.ok ? { ok: true, value: applied.value } : refusal(applied.message);
}

/**
 * The manifest to freeze, with where attempts work settled for good (ADR-0167),
 * and what to tell an operator who did not declare it, null when they did.
 */
function settleAttemptWorktrees(
  manifest: I6EraVerificationManifest,
  statePath: string,
): Readonly<{ manifest: I6EraVerificationManifest; notice: string | null }> {
  if (manifest.attemptWorktrees !== undefined) return { manifest, notice: null };
  const decided = observeWorktreesDefault(statePath);
  return { manifest: decided.use === "on" ? isolatingAttemptsByDefault(manifest) : manifest, notice: renderWorktreesDefault(decided) };
}

/** What population reports: the summary and notices on stderr, the frozen verification coverage to the session. */
function populatedResult(populated: PopulatedGraph, manifest: FrozenVerificationManifest, worktrees: string | null): HookResult {
  process.stderr.write(`${populationSummary(populated)}\n`);
  // Rendered from the persisted observation, the one record later readers see.
  const observation = populated.state.proof_boundary_observation;
  const boundaryNotice = observation === undefined ? null : renderProofBoundaryNotice(observation);
  if (boundaryNotice !== null) process.stderr.write(`${boundaryNotice}\n`);
  // A roster the planner gave no distill pass for a reason the operator did
  // not choose says so, beside the summary that shows none was added.
  const distillNote = distillPlanNote(populated.distillPlan);
  if (distillNote !== null) process.stderr.write(`${distillNote}\n`);
  if (worktrees !== null) process.stderr.write(`${worktrees}\n`);
  const evidenceNotice = testEvidenceModeNotice(populated.state.test_evidence, manifest);
  process.stderr.write(`${evidenceNotice}\n`);
  const unjudgedNotice = unjudgedWavesNotice(populated.state).map((line) => `${line}.`);
  for (const line of unjudgedNotice) process.stderr.write(`${line}\n`);

  return {
    kind: "passthrough",
    systemMessage: renderProjectVerificationCoverage(deriveProjectVerificationCoverage(manifest)) +
      ` Install ${VERIFICATION_MANIFEST_SOURCE_PATH} before population to configure project checks; ` +
      "later source edits do not change this TaskGraph's frozen authority." +
      (boundaryNotice === null ? "" : ` ${boundaryNotice}`) +
      (distillNote === null ? "" : ` ${distillNote}`) +
      (worktrees === null ? "" : ` ${worktrees}`) +
      ` ${[evidenceNotice, ...unjudgedNotice].join(" ")}`,
  };
}

/** The TaskGraph store population reads before the lock and writes under it. */
export type PopulationStore = Readonly<{
  load(): TaskGraph;
  updateAndReturn<T>(mutate: (state: TaskGraph) => Readonly<{ state: TaskGraph; value: T }>): Promise<T>;
}>;

/** Opens the store at a TaskGraph path, or null when there is no graph there. */
export type OpenPopulationStore = (statePath: string) => PopulationStore | null;

/**
 * The populate helper over `readPlan`, the one read it makes of the plan,
 * `materialize`, the engine store write it makes, and `openStore`, the
 * TaskGraph it reads and writes under the lock; production reads the file,
 * materializes the running package and opens the StateManager.
 */
export const createPopulateTaskGraphHandler = (
  readPlan: ReadPlan = productionModelBindingDeps.readPlan,
  materialize: () => MaterializePinnedEngine = () => materializeRunningEngine(runningEngineIdentity().packageRoot),
  openStore: OpenPopulationStore = (statePath) => StateManager.fromPath(statePath),
): HookHandler =>
  (stdin, args) => populateFromDecompose(readPlan, materialize, openStore, stdin, args);

export default createPopulateTaskGraphHandler();
