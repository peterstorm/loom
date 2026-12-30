/**
 * Decompose admission: the one judgement of a decompose agent's answer, run
 * where the answer is produced (the decompose agent's SubagentStop), where it
 * is installed (populate-task-graph) and where an operator checks it
 * (`validate-task-graph --decompose-payload`), so all three read it alike
 * (ADR-0129, loom#328, loom#300).
 *
 * A decomposition is admitted only when every obligation the engine issued is
 * answered, and every defect is named together. The shell here does three
 * things in order:
 *
 * 1. parse the reply once (`parseDecomposition`): the exact top-level and
 *    Task fields, every field answered, then the rules over the roster that
 *    parsed (ids, dependencies, the Spec Trace, Judged Paths, coupled sets,
 *    Waves);
 * 2. observe the run's plan and its executable-model bindings;
 * 3. answer the pure `decideDecomposition` (core), which names every remaining
 *    defect, from one observation of the repository for every rule that judges
 *    the roster by its files (`observeRepository`, loom#349).
 *
 * `admitCollectedDecomposition`, which the three callers use, then asks the
 * runner that owns each declared test file whether it collects it
 * (ADR-0175, ADR-0207). It asks only about a roster admitted otherwise, because the
 * question runs the runner, and so it looks at the repository for itself
 * (`test-collection-probe.ts`).
 *
 * A plan the run recorded but cannot read, or a repository that cannot be
 * scanned, is the engine's failure, never the agent's, and is reported as
 * unavailable. A plan the agent named itself (the run recorded none) that
 * cannot be read is the agent's defect, and is refused.
 */

import { match } from "ts-pattern";
import { decideDecomposition } from "../../core/decompose-admission";
import {
  parseDecomposeEnvelope,
  parseDecomposeInput,
  type DecomposeEnvelope,
  type DecomposeInput,
  type DecomposeParse,
  type DecomposeParseContext,
  type DecomposeTask,
} from "../../core/decompose-payload";
import { recordedPlanPath, type DecomposeReply, type PlanRecord } from "../../core/decompose-capture";
import { artifactDigestOfBytes } from "../../core/digest";
import { coupledSetGaps, describeCoupledSetGap } from "../../core/coupled-file-sets";
import { judgedPathProblems, renderJudgedPathProblem } from "../../core/judged-paths";
import { failure, nonEmpty, nonEmptyOf, success, type ArtifactDigest, type DomainResult, type NonEmpty } from "../../core/orchestration-contract/identity";
import { isRecord } from "../../core/plain-record";
import { adrWaveErrors, waveGapErrors } from "../../core/roster-waves";
import { untracedWaveErrors } from "../../core/requirement-coverage";
import { parseSpecTraceContract, specTraceDiagnosticMessages } from "../../core/spec-trace";
import { taskDependencyErrors } from "../../state-manager";
import { observeRepository, repositoryDisk, type RepositoryDisk } from "../../utils/repository-files";
import { collectingRunnerOf, declaredTests, judgeCollection } from "../../core/test-collection";
import { testFileRuleOf, type TestFileRule } from "../../core/test-file-classification";
import type { ProbeCollection } from "../../orchestration/test-collection-probe";
import type { I6EraVerificationManifest } from "../../core/verification-manifest";
import { observeGraphProject, type GraphProject } from "../../orchestration/graph-project";
import {
  checkPlanModelBindings,
  graphBindingDeps,
  plannedContractTasks,
  type GraphBindingDeps,
  type ParsedPlan,
  type PlanBindingCheck,
  type PlanBindingDeps,
} from "./validate-model-bindings";

export type DecompositionAdmission =
  | Readonly<{ kind: "admitted"; reply: DecomposeReply; decompose: DecomposeInput; plan: ParsedPlan }>
  | Readonly<{ kind: "refused"; defects: NonEmpty<string> }>
  | Readonly<{ kind: "unavailable"; cause: string }>;

/** The plan the run records, read once: its bytes and their digest. */
export type RecordedPlan = Readonly<{ kind: "recorded"; path: string; bytes: Uint8Array; sha256: ArtifactDigest }>;

/** What the run says of its plan: one it recorded and that was read, or none recorded. */
export type PlanObservation = RecordedPlan | Readonly<{ kind: "unrecorded" }>;

export type PlanObservationResult = PlanObservation | Readonly<{ kind: "unavailable"; cause: string }>;

/**
 * Read the plan the run records (`recordedPlanPath`), once. A recorded plan
 * that cannot be read is unavailable: the run's own evidence is missing.
 */
export function observeRecordedPlan(
  state: PlanRecord,
  readPlan: PlanBindingDeps["readPlan"],
): PlanObservationResult {
  const path = recordedPlanPath(state);
  if (path === null) return { kind: "unrecorded" };
  const read = readPlan(path);
  return read.ok
    ? { kind: "recorded", path, bytes: read.bytes, sha256: artifactDigestOfBytes(read.bytes) }
    : { kind: "unavailable", cause: `cannot read the run's plan '${path}': ${read.error}` };
}

/**
 * The run's plan, the reads it was made with, and the graph's project both
 * come from. The admission and the population that follow take the project
 * from here, so none of them observes another.
 */
export type GraphPlan = Readonly<{ project: GraphProject; plan: PlanObservation; bindingDeps: PlanBindingDeps }>;

/** The plan the TaskGraph at `statePath` records, read in the graph's project, observed here once; an unknown project is unavailable too. */
export function observeGraphPlan(
  state: PlanRecord,
  statePath: string,
  bindingDepsOf: GraphBindingDeps = graphBindingDeps,
): DomainResult<GraphPlan, string> {
  const project = observeGraphProject(statePath);
  if (!project.ok) return project;
  const bindingDeps = bindingDepsOf(project.value);
  const plan = observeRecordedPlan(state, bindingDeps.readPlan);
  return plan.kind === "unavailable" ? failure(plan.cause) : success({ project: project.value, plan, bindingDeps });
}

/** The digest a refusal binds to: the recorded plan's, or null when the run records none. */
export const observedPlanDigest = (plan: PlanObservation): ArtifactDigest | null =>
  plan.kind === "recorded" ? plan.sha256 : null;

/** What admission reads besides the reply: the plan, the test-file classification, and the repository to scan. */
export type AdmissionAuthority = Readonly<{
  plan: PlanObservation;
  testFiles: TestFileRule;
  projectRoot: string;
  bindingDeps: PlanBindingDeps;
}>;

/** The ids the roster names more than once, in first-repeat order. */
const duplicateIdErrors = (records: readonly Readonly<Record<string, unknown>>[]): readonly string[] => {
  const ids = records.flatMap((task) => (typeof task.id === "string" && task.id !== "" ? [task.id] : []));
  return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))].map((id) => `Duplicate task id: ${id}`);
};

/**
 * The rules over the whole authored roster. Identity, dependency and Wave
 * rules read every Task record, so a Task whose other fields are refused
 * still counts as the Task its id and Wave name; the Spec Trace, Judged Paths
 * and coupled sets read the Tasks that parsed, whose fields are proven.
 */
export function decomposeRosterErrors(envelope: DecomposeEnvelope, tasks: readonly DecomposeTask[]): readonly string[] {
  const records = envelope.tasks.filter(isRecord);
  const files = tasks.map((task) => ({ id: task.id, file_list: task.file_list }));
  return [
    ...duplicateIdErrors(records),
    ...taskDependencyErrors(records),
    ...specTraceDiagnosticMessages(parseSpecTraceContract(envelope.spec_trace_version, tasks, { requireV2: true })),
    ...judgedPathProblems(tasks.map((task) => ({
      id: task.id,
      wave: task.wave,
      fileList: task.file_list,
      judgedPaths: task.judged_paths,
    }))).map(renderJudgedPathProblem),
    // A package manifest and its lockfile belong to one Task (ADR-0082).
    ...files.flatMap((task) => coupledSetGaps(files, task).map((gap) => `Task ${task.id}: ${describeCoupledSetGap(gap)}`)),
    ...waveGapErrors(records),
    ...adrWaveErrors(records),
    ...untracedWaveErrors(tasks),
  ];
}

/** Parse a reply as a decomposition, once: the envelope, every Task, then the roster rules. */
export function parseDecomposition(reply: DecomposeReply, context: DecomposeParseContext): DecomposeParse<DecomposeInput> {
  const envelope = parseDecomposeEnvelope(reply.value);
  return envelope.ok ? parseDecomposeInput(envelope.value, context, decomposeRosterErrors) : envelope;
}

/**
 * The binding verdict of the parsed roster against the run's plan. A recorded
 * plan is checked from the bytes already read; with none recorded, the
 * payload's own `plan_file` is the plan, and one that cannot be read is the
 * payload's defect.
 */
function bindingCheck(decompose: DecomposeInput, authority: AdmissionAuthority): PlanBindingCheck {
  const tasks: readonly Readonly<Record<string, unknown>>[] = decompose.tasks;
  return match(authority.plan)
    .with({ kind: "recorded" }, ({ path, bytes }) =>
      checkPlanModelBindings(path, tasks, { ...authority.bindingDeps, readPlan: () => ({ ok: true, bytes }) }))
    .with({ kind: "unrecorded" }, () => checkPlanModelBindings(decompose.plan_file, tasks, authority.bindingDeps))
    .exhaustive();
}

/** Admit one decompose reply against the run's observed authority and one observation of the repository on `disk`. */
export function admitDecomposition(
  reply: DecomposeReply,
  authority: AdmissionAuthority,
  disk: RepositoryDisk = repositoryDisk,
): DecompositionAdmission {
  const decoded = parseDecomposition(reply, { testFiles: authority.testFiles });
  if (!decoded.ok) return { kind: "refused", defects: decoded.errors };
  const decompose = decoded.value;
  const bindings = bindingCheck(decompose, authority);
  if (bindings.kind === "plan-unavailable") {
    return authority.plan.kind === "recorded"
      ? { kind: "unavailable", cause: bindings.errors.join("; ") }
      : {
          kind: "refused",
          defects: nonEmptyOf(
            `plan_file '${decompose.plan_file}' cannot be read (${bindings.errors.join("; ")}); the run records no plan, ` +
              "so the payload's plan_file must name the readable plan this decomposition answers",
          ),
        };
  }
  const plan = bindings.plan;
  const decision = decideDecomposition(decompose, {
    bindingErrors: bindings.ok ? [] : bindings.errors,
    contracts: plan.models.contracts,
    issued: { decisions: plan.decisions, pipeline: plan.models.pipeline === null ? null : { nodes: plan.models.pipeline.declaredNodes } },
    testFiles: authority.testFiles,
  });
  const decided = observeRepository(authority.projectRoot, decision, disk);
  if (!decided.ok) return { kind: "unavailable", cause: `the repository cannot be read for the files that reference what the plan changes: ${decided.error}` };
  const verdict = decided.value;
  return verdict.ok ? { kind: "admitted", reply, decompose, plan } : { kind: "refused", defects: verdict.defects };
}

type Admitted = Extract<DecompositionAdmission, { kind: "admitted" }>;
type NotAdmitted = Exclude<DecompositionAdmission, { kind: "admitted" }>;

/** An admission whose declared test files were asked about; `notices` say what the operator must still see to. */
export type CollectedAdmission = NotAdmitted | (Admitted & Readonly<{ notices: readonly string[] }>);

/** What the callers observed before a reply is admitted. */
export type CollectedAdmissionAuthority = GraphPlan & Readonly<{ manifest: I6EraVerificationManifest }>;

/** Admit one decompose reply, each declared test file collected by the runner that owns it included. */
export async function admitCollectedDecomposition(
  reply: DecomposeReply,
  { project, plan, manifest, bindingDeps }: CollectedAdmissionAuthority,
  probe: ProbeCollection,
): Promise<CollectedAdmission> {
  const admission = admitDecomposition(reply, {
    plan, testFiles: testFileRuleOf(manifest.testFiles), projectRoot: project.root, bindingDeps,
  });
  if (admission.kind !== "admitted") return admission;
  const { tasks } = admission.decompose;
  const collecting = collectingRunnerOf(manifest, plannedContractTasks(admission.plan.models, tasks));
  const tests = collecting === null ? null : nonEmpty(declaredTests(tasks, collecting));
  if (collecting === null || tests === null) return { ...admission, notices: [] };
  const observation = await probe(project.root, collecting, tests.map(({ file }) => file));
  const { refusals, notices } = judgeCollection(tests, observation);
  const defects = nonEmpty(refusals);
  return defects === null ? { ...admission, notices } : { kind: "refused", defects };
}

/** The operator-facing text of a refusal or an unavailable admission. */
export const renderAdmissionFailure = (admission: NotAdmitted): string =>
  match(admission)
    .with({ kind: "refused" }, ({ defects }) =>
      `Decompose admission refused (${defects.length} defect${defects.length === 1 ? "" : "s"}):\n${defects.map((defect) => `  - ${defect}`).join("\n")}`)
    .with({ kind: "unavailable" }, ({ cause }) => `Decompose admission unavailable: ${cause}`)
    .exhaustive();
