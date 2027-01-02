/**
 * Shell for the engine-rendered implementation brief: reads the protected
 * graph, the Spec Index, the active Loom package's binding rules and brief
 * template, then delegates every decision to the pure renderer. Shared by the
 * `helper orchestration brief` CLI and the Pi extension's brief-marker
 * expansion, so both harnesses spawn byte-identical briefs.
 *
 * The brief's Frozen Signatures section reads the skeleton paths through
 * `observeSkeletons` (`skeleton-observation.ts`), the observation
 * `helper orchestration status` reads too, so the two observe a path the same
 * way. A brief is refused while the plan's export bindings have drifted from
 * the TaskGraph stamp, because its frozen duties would then come from
 * bindings the plan no longer holds; a stamped graph that records no plan
 * renders, and its brief says the agreement could not be checked.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  invariantOwnershipSourceOf,
  PLAN_BINDINGS_AGREE,
  renderImplementationBrief,
  restoreSourceFor,
  ruleDocumentsFor,
  type FrozenSignaturesInput,
  type PlanBindingCheck,
  type ImplementationBrief,
  type ImplementationBriefRequest,
  type RuleDocument,
} from "../core/implementation-brief";
import { taskAdvisoryObligations } from "../core/advisory-disposition";
import { reopenedFindings } from "../core/reopening-findings";
import type { RestoreSourceRead } from "../core/i6-restore-scope";
import { runGit } from "../utils/git-execution-policy";
import { captureDeclaredArtifactBaselineAtRevision } from "../utils/declared-artifact-snapshot";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import { dispatchHoldMessage, dispatchHoldOf } from "../core/dispatch-holds";
import { loomCommands, type LoomPackageRoot } from "../core/loom-cli-command";
import type { DomainResult } from "../core/orchestration-contract";
import { bindingStampAgreement, replayExportBindingAmendments } from "../core/skeleton/bindings";
import { deriveTaskImplementationDispatch } from "../core/task-implementation-dispatch";
import { taskOwnerDuty } from "../core/owner-verification/obligations";
import { foreignDocumentsRefusal } from "../core/phase-artifact-relocation";
import { parsePlanExportBindings, parsePlanModels } from "../core/parse-plan-models";
import { StateManager } from "../state-manager";
import type { PlanInvariant, Task, TaskGraph } from "../types";
import { captureNextAttemptBaseline } from "./attempt-worktree-readiness";
import { observeBriefCodeContext } from "./brief-code-context";
import { observeSkeletons } from "./skeleton-observation";
import { locateInProject, observeGraphProject } from "./graph-project";
import { observeSpecIndex } from "./spec-index-observation";

/** The check a stamped graph that records no plan gets: nothing to compare the stamp with, said aloud. */
export const NO_PLAN_TO_CHECK: PlanBindingCheck = Object.freeze({
  kind: "unchecked",
  reason: "The TaskGraph stamps export bindings but records no plan_file",
});

/**
 * Whether the recorded plan's export bindings, replayed with the TaskGraph's
 * audited `export-binding-amended` edits (`wave_plan_edits`, through
 * `replayExportBindingAmendments`, ADR-0105), still agree with the TaskGraph
 * stamp (`bindingStampAgreement`). A graph with no stamp has nothing to drift
 * from; a stamped graph with no recorded plan cannot be checked, which the
 * brief states (`NO_PLAN_TO_CHECK`); a plan that cannot be read, or that
 * drifted, refuses.
 */
function planBindingCheck(graph: TaskGraph, planFile: string | null): DomainResult<PlanBindingCheck, string> {
  if (graph.export_bindings === undefined) return { ok: true, value: PLAN_BINDINGS_AGREE };
  if (planFile === null) return { ok: true, value: NO_PLAN_TO_CHECK };
  let text: string;
  try {
    text = readFileSync(planFile, "utf8");
  } catch (error) {
    return { ok: false, error: `cannot read the plan ${planFile} for its export bindings: ${error instanceof Error ? error.message : String(error)}` };
  }
  const amendments = (graph.wave_plan_edits ?? []).flatMap((edit) => (edit.kind === "export-binding-amended" ? [edit] : []));
  const planned = replayExportBindingAmendments(parsePlanExportBindings(text).bindings, amendments);
  const agreement = bindingStampAgreement(planned, graph.export_bindings);
  return agreement.ok ? { ok: true, value: PLAN_BINDINGS_AGREE } : agreement;
}

/** The brief's Frozen Signatures observation of one Task, or why it cannot be made. */
function frozenSignaturesOf(projectRoot: string, graph: TaskGraph, task: Task, planFile: string | null): DomainResult<FrozenSignaturesInput, string> {
  const planBindings = planBindingCheck(graph, planFile);
  if (!planBindings.ok) return planBindings;
  const observed = observeSkeletons(projectRoot, graph, [task], [task]);
  if (!observed.ok) return { ok: false, error: `cannot observe its skeleton paths: ${observed.error}` };
  return { ok: true, value: Object.freeze({ graph, ...observed.value, planBindings: planBindings.value }) };
}

/**
 * The commit the I6 repair restores the Task's own files from, read before a
 * brief that renders the repair (ADR-0158; `restoreSourceFor` decides when):
 * the Task's `start_sha`, or the commit `HEAD` names now when none was
 * recorded, so the brief's command names the commit its decision read. Its
 * declared-artifact snapshot of the Task's files is hashed as
 * `artifact_baseline` is, so the pure repair compares the two. A read that
 * fails is carried as `unread` with why: the repair then restores nothing
 * from a commit, so a failed read can never cost a file.
 */
export function readRestoreSource(root: ResolvedBaseDirectory, task: Pick<Task, "start_sha" | "file_list">): RestoreSourceRead {
  try {
    const revision = task.start_sha ?? runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { output: "text", cwd: root }).trim();
    return Object.freeze({ kind: "read", revision, files: captureDeclaredArtifactBaselineAtRevision(root, revision, task.file_list ?? []) });
  } catch (error) {
    return Object.freeze({ kind: "unread", reason: error instanceof Error ? error.message : String(error) });
  }
}

/** The brief template, relative to the active Loom package root. */
export const IMPLEMENTATION_BRIEF_TEMPLATE = join("commands", "templates", "impl-agent-context.md");

/**
 * The invariants the recorded plan declares; none when the graph records no
 * plan. Plan population validated the plan, so one that cannot be read now
 * refuses the brief rather than silently dropping its invariant ownership.
 */
function planInvariants(planFile: string | null): DomainResult<readonly PlanInvariant[], string> {
  if (planFile === null) return { ok: true, value: [] };
  try {
    return { ok: true, value: parsePlanModels(readFileSync(planFile, "utf8")).invariants };
  } catch (error) {
    return { ok: false, error: `cannot read the plan ${planFile} for its invariant ownership: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Render the brief `request` asks for (its Task of the graph at `graphPath`,
 * with its operator notes), using the binding rules and template of the Loom
 * package at `packageRoot`, whose CLI the brief's commands name. Refusals name
 * the exact cause; nothing here writes.
 */
export function renderTaskImplementationBrief(
  graphPath: string,
  packageRoot: LoomPackageRoot,
  request: ImplementationBriefRequest,
): DomainResult<ImplementationBrief, string> {
  const { taskId } = request;
  try {
    const graph = new StateManager(graphPath).load();
    const task = graph.tasks.find(({ id }) => id === taskId);
    if (task === undefined) return { ok: false, error: `Task ${taskId} is not in the TaskGraph at ${graphPath}` };
    // A reopened Task (helper orchestration reopen-task) is `pending` again and
    // renders like any other owed dispatch.
    if (task.status === "implemented") {
      return {
        ok: false,
        error: `Task ${taskId} is implemented; it is owed no implementation dispatch until it is reopened ` +
          `(abandon the Wave Gate run, then helper orchestration reopen-task --wave ${task.wave} --task ${taskId} --reason "<why>", with --finding for each open Finding it is for, or --no-finding ${taskId})`,
      };
    }
    if (task.status === "completed") {
      return { ok: false, error: `Task ${taskId} is completed; it is owed no implementation dispatch` };
    }
    // A held Task (a withheld Distill Task, ADR-0068, or a Task waiting for a
    // same-Wave dependency) is owed no dispatch yet: status does not offer it and
    // registration refuses it, by this same rule.
    const hold = dispatchHoldOf(graph, new Set(graph.executing_tasks ?? []), task);
    if (hold !== null) return { ok: false, error: dispatchHoldMessage(taskId, hold) };
    const derivation = deriveTaskImplementationDispatch(task, graph);
    if (derivation.kind === "escalated") {
      return { ok: false, error: `Task ${taskId} reached terminal implementation escalation (${derivation.failureKinds.join(", ")}); it is owed no dispatch` };
    }
    if (derivation.kind === "invalid-retry") {
      return { ok: false, error: `Task ${taskId} has invalid implementation retry authority: ${derivation.errors.join("; ")}` };
    }
    if (derivation.kind === "invalid-attestation") {
      return { ok: false, error: `Task ${taskId} cannot derive its attestation context: ${derivation.error}` };
    }
    const observed = observeGraphProject(graphPath);
    if (!observed.ok) return { ok: false, error: `Task ${taskId}: ${observed.error}` };
    const project = observed.value;
    const projectRoot = project.root;
    // A run moved from another checkout names documents that are not here;
    // say how to re-anchor them rather than fail on the first read (ADR-0107).
    const foreign = foreignDocumentsRefusal(graph, projectRoot);
    if (foreign !== null) return { ok: false, error: `Task ${taskId}: ${foreign}` };
    const inProject = (path: string | null | undefined): string | null =>
      path === null || path === undefined ? null : locateInProject(project, path);
    const specFile = inProject(graph.spec_file);
    const planFile = inProject(graph.plan_file);
    // A stamped graph needs no plan read; a pre-feature one (plan AD-10: owed no owner duty) renders the plan's Invariants.
    const ownership = invariantOwnershipSourceOf(taskOwnerDuty(graph, task.file_list ?? []), () => planInvariants(planFile));
    if (!ownership.ok) return { ok: false, error: `Task ${taskId}: ${ownership.error}` };
    const frozenSignatures = frozenSignaturesOf(projectRoot, graph, task, planFile);
    if (!frozenSignatures.ok) return { ok: false, error: `Task ${taskId}: ${frozenSignatures.error}` };
    const rules = new Map<RuleDocument, string>(ruleDocumentsFor(task.file_list ?? []).map((name) =>
      [name, readFileSync(join(packageRoot, "rules", name), "utf8")] as const));
    const rendered = renderImplementationBrief({
      template: readFileSync(join(packageRoot, IMPLEMENTATION_BRIEF_TEMPLATE), "utf8"),
      task,
      dispatch: derivation.dispatch,
      planFile: graph.plan_file ?? null,
      spec: observeSpecIndex(specFile, project),
      rules,
      roster: graph.tasks,
      ownership: ownership.value,
      contracts: graph.acceptance_contracts ?? [],
      verificationManifest: graph.verification_manifest,
      ...(graph.test_evidence === undefined ? {} : { testEvidence: graph.test_evidence }),
      repositoryRoot: projectRoot,
      i6Repair: restoreSourceFor(task, graph, {
        startCommit: () => readRestoreSource(projectRoot, task),
        // Unreadable, it refuses the brief: registration needs the same bytes and would refuse the attempt.
        nextAttempt: () => captureNextAttemptBaseline(projectRoot, graphPath, graph, task),
      }),
      commands: loomCommands(packageRoot),
      operatorNotes: request.operatorNotes,
      advisories: taskAdvisoryObligations(graph, task),
      reopenedFindings: reopenedFindings(graph, task),
      frozenSignatures: frozenSignatures.value,
      codeContext: observeBriefCodeContext(projectRoot, task, graph.verification_manifest),
    });
    return rendered.ok ? rendered : { ok: false, error: rendered.error.message };
  } catch (error) {
    return { ok: false, error: `cannot render Task ${taskId}'s implementation brief: ${error instanceof Error ? error.message : String(error)}` };
  }
}
