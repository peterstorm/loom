/**
 * Decompose admission: the one judgement of a decompose agent's answer, run
 * where the answer is produced (the decompose agent's SubagentStop) and again
 * where it is installed (populate-task-graph), so both read it alike
 * (ADR-0129, loom#328, loom#300).
 *
 * A decomposition is admitted only when every obligation the engine issued is
 * answered, and every defect is named together:
 *
 * 1. the payload shape: exact top-level and Task fields, every field answered,
 *    each waiver agreeing with its paths' classes, the trace, Judged Paths,
 *    coupled sets and Wave rules (`validateFull`, decompose scope);
 * 2. the plan's executable-model bindings (`checkPlanModelBindings`);
 * 3. the plan's obligations: one ADR Task per `AD-N`, one codegen Task and one
 *    Task per pipeline node (`planObligationProblems`);
 * 4. the pinning tests: each declared file that a test references travels with
 *    one of those tests, or the pair is waived (`pinningTestProblems`).
 *
 * Steps 2 to 4 read the parsed roster, so they run only when step 1 admitted
 * it; a plan that cannot be read, or a repository that cannot be scanned, is
 * the engine's failure, never the agent's, and is reported as unavailable.
 */

import { match } from "ts-pattern";
import { parseDecomposeEnvelope, parseDecomposeInput, type DecomposeEnvelope, type DecomposeInput } from "../../core/decompose-payload";
import { decompositionDigest } from "../../core/decompose-capture";
import type { ArtifactDigest, NonEmpty } from "../../core/orchestration-contract/identity";
import { planObligationProblems, renderPlanObligationProblem } from "../../core/plan-obligations";
import { declaredNonTestPaths, pinningTestProblems, renderPinningProblem } from "../../core/pinning-tests";
import { isRecord } from "../../core/plain-record";
import type { TaskGraph } from "../../types";
import { scanPinningTests } from "../../utils/pinning-test-scan";
import { checkPlanModelBindings, type ParsedPlan, type PlanBindingDeps } from "./validate-model-bindings";
import { validateFull } from "./validate-task-graph";

export type DecompositionAdmission =
  | Readonly<{
      kind: "admitted";
      envelope: DecomposeEnvelope;
      decompose: DecomposeInput;
      plan: ParsedPlan;
      digest: ArtifactDigest;
    }>
  | Readonly<{ kind: "refused"; defects: NonEmpty<string> }>
  | Readonly<{ kind: "unavailable"; cause: string }>;

/** What admission reads besides the payload: the plan, the test-file classification, and the repository to scan. */
export type AdmissionAuthority = Readonly<{
  state: Pick<TaskGraph, "plan_file" | "phase_artifacts">;
  testFileSuffixes: readonly string[];
  projectRoot: string;
  bindingDeps: PlanBindingDeps;
}>;

const refused = (defects: readonly string[]): DecompositionAdmission | null => {
  const distinct = [...new Set(defects)];
  const [first, ...rest] = distinct;
  return first === undefined ? null : { kind: "refused", defects: [first, ...rest] };
};

/**
 * The plan population binds to: evidence-derived state first (the plan the
 * architecture agent wrote, then the recorded architecture artifact), and the
 * payload's own `plan_file` only when the run recorded none, so an agent
 * cannot re-point the plan at a model-free file.
 */
export const admissionPlanFile = (state: AdmissionAuthority["state"], decompose: Pick<DecomposeInput, "plan_file">): string | undefined =>
  state.plan_file ?? state.phase_artifacts?.architecture ?? decompose.plan_file;

/** Admit one decompose answer, given as the JSON value the agent replied with. */
export function admitDecomposition(raw: unknown, authority: AdmissionAuthority): DecompositionAdmission {
  const context = { testFileSuffixes: authority.testFileSuffixes };
  const envelope = parseDecomposeEnvelope(raw);
  if (!envelope.ok) return refused(envelope.errors) ?? { kind: "unavailable", cause: "invariant: an envelope refusal named no defect" };
  const shape = validateFull(envelope.value, "decompose-payload", context);
  const decoded = parseDecomposeInput(envelope.value, context);
  if (!shape.ok || !decoded.ok) {
    return refused([...(shape.ok ? [] : shape.errors), ...(decoded.ok ? [] : decoded.errors)])
      ?? { kind: "unavailable", cause: "invariant: a decompose refusal named no defect" };
  }
  const decompose = decoded.value;
  const bindings = checkPlanModelBindings(
    admissionPlanFile(authority.state, decompose),
    envelope.value.tasks.filter(isRecord),
    authority.bindingDeps,
  );
  if (bindings.kind === "plan-unavailable") return { kind: "unavailable", cause: bindings.errors.join("; ") };
  const plan = bindings.plan;
  const bindingDefects = bindings.ok ? [] : bindings.errors.map((error) => `Executable-model binding: ${error}`);

  const obligationDefects = planObligationProblems(
    { decisions: plan.decisions, pipeline: plan.models.pipeline === null ? null : { nodes: plan.models.pipeline.declaredNodes } },
    decompose.tasks.map((task) => ({ id: task.id, agent: task.agent, dependsOn: task.depends_on, answers: task.plan_obligations })),
  ).map(renderPlanObligationProblem);

  const pinningRoster = decompose.tasks.map((task) => ({
    id: task.id,
    wave: task.wave,
    fileList: task.file_list,
    waivers: task.pinning_waivers,
  }));
  const scan = scanPinningTests(authority.projectRoot, declaredNonTestPaths(pinningRoster, authority.testFileSuffixes), authority.testFileSuffixes);
  if (!scan.ok) return { kind: "unavailable", cause: `pinning-test scan failed: ${scan.error}` };
  const pinningDefects = pinningTestProblems(pinningRoster, scan.value).map(renderPinningProblem);

  return refused([...bindingDefects, ...obligationDefects, ...pinningDefects]) ?? {
    kind: "admitted",
    envelope: envelope.value,
    decompose,
    plan,
    digest: decompositionDigest(raw),
  };
}

/** The operator-facing text of a refusal or an unavailable admission. */
export const renderAdmissionFailure = (admission: Exclude<DecompositionAdmission, { kind: "admitted" }>): string =>
  match(admission)
    .with({ kind: "refused" }, ({ defects }) =>
      `Decompose admission refused (${defects.length} defect${defects.length === 1 ? "" : "s"}):\n${defects.map((defect) => `  - ${defect}`).join("\n")}`)
    .with({ kind: "unavailable" }, ({ cause }) => `Decompose admission unavailable: ${cause}`)
    .exhaustive();
