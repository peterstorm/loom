/**
 * A May-Change File from decompose to settlement (loom#366, ADR-0174): what
 * population stores, what the brief says, and that the commands a settlement
 * prints for files rightly left alone are ones the engine takes. The parses
 * and the Proof's rule are pinned in `may-change-files.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { armImplementationAttestation } from "../../src/core/implementation-lifecycle";
import { observedByteScope, settleImplementationAttempt } from "../../src/core/implementation-completion";
import { derivePendingTaskProof } from "../../src/core/proof-obligations";
import { settlementRemedy } from "../../src/core/settlement-remedy";
import { taskArtifactScope } from "../../src/core/task-artifact-expectation";
import { parseAuthoredTaskRoster, populateTaskGraph, type AuthoredTask } from "../../src/core/task-graph-population";
import { parseExportBindings } from "../../src/core/skeleton/bindings";
import { mayStayUnchanged } from "../../src/core/may-change-files";
import { parseTaskRescopeArgs, rescopeTask } from "../../src/core/task-rescope";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { taskVerificationPolicy } from "../../src/core/verification-policy";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task, TaskGraph } from "../../src/types";
import { renderI6Brief } from "../fixtures/i6-brief";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { NO_REPORTS } from "../fixtures/problem-report";
import { attemptAuthority, observedImplementation } from "../fixtures/settlement-attempt";
import { indexedSpec, specDefining } from "../fixtures/spec-index-fixture";
import { protectedGraphFixture, shownRedThenGreen, trustedPassEvidence } from "../fixtures/task-lifecycle";

const FILES = ["src/a.ts", "src/a.test.ts", "bun.lock"];

const authored = (extra: Partial<AuthoredTask> = {}): AuthoredTask => ({
  id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [], spec_anchors: ["FR-001", "AS-001"],
  spec_contributions: [], verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } }, file_list: FILES,
  ...extra,
});

function populated(task: AuthoredTask): TaskGraph {
  const roster = parseAuthoredTaskRoster([task]);
  if (!roster.ok) throw new Error(roster.error);
  const result = populateTaskGraph({
    current_phase: "decompose", phase_artifacts: {}, skipped_phases: [], spec_file: "spec.md", plan_file: "plan.md", tasks: [], wave_gates: {},
  }, {
    planTitle: "may change", validatedPlanFile: "plan.md", tasks: roster.value, verificationManifest: i6RunnerManifest(),
    specIndex: indexedSpec("spec.md", specDefining(["FR-001"], ["AS-001"])), observedSpecFile: "spec.md", force: false,
    proofBoundary: { kind: "absent", cause: "fixture" }, engineRevision: { kind: "not-observed", cause: "fixture" },
    contracts: [], invariants: [], exportBindings: parseExportBindings(""),
  });
  if (!result.ok) throw new Error(result.error.message);
  const loaded = parseTaskGraph(JSON.parse(JSON.stringify(result.value.state)));
  if (!loaded.ok) throw new Error(`the populated graph does not load back: ${loaded.error}`);
  return result.value.state;
}
const byId = (graph: TaskGraph, id: string): Task => {
  const found = graph.tasks.find((task) => task.id === id);
  if (found === undefined) throw new Error(`no ${id}`);
  return found;
};
const marked = (task: Task) => mayStayUnchanged(task.proof.obligations);

describe("population", () => {
  it("stores the declaration and marks it in the Proof, and the graph loads back", () => {
    const task = byId(populated(authored({ may_change_files: ["bun.lock"] })), "T1");
    expect(task.may_change_files).toEqual(["bun.lock"]);
    expect(marked(task)).toEqual(["bun.lock"]);
  });

  it.each([[undefined], [[]]])("stores no field for none (%j)", (may_change_files) => {
    const task = byId(populated(authored({ may_change_files })), "T1");
    expect("may_change_files" in task).toBe(false);
    expect(marked(task)).toEqual([]);
  });
});

describe("the brief", () => {
  it("marks each file the Task may leave as it is, and only those", () => {
    const prompt = renderI6Brief(i6PlanTask("T1", 1, [...FILES, "src/old.ts"], { may_change_files: ["bun.lock"], deleted_files: ["src/old.ts"] }));
    expect(prompt).toContain([
      "- src/a.ts",
      "- src/a.test.ts",
      "- bun.lock — may stay unchanged (May-Change File: edit it only if the work needs it; never make a change just to have one)",
      "- src/old.ts — delete this file (Declared Deletion: the Task removes it from the repository)",
    ].join("\n"));
  });

  it("does not say so where the Proof asks for a change: a Test-File Task owes one of its test files", () => {
    const declared = i6PlanTask("T1", 1, ["src/a.test.ts", "src/b.test.ts"], { may_change_files: ["src/b.test.ts"] });
    const proof = derivePendingTaskProof({
      verificationPolicy: taskVerificationPolicy(declared), declaredArtifacts: declared.file_list ?? [], redThenGreen: "owed-if-new-tests",
      ...taskArtifactScope(declared, ["src/a.test.ts", "src/b.test.ts"]),
    });
    expect(renderI6Brief(declared)).toContain("- src/b.test.ts — may stay unchanged");
    expect(renderI6Brief({ ...declared, status: "pending", proof })).not.toContain("may stay unchanged");
  });
});

describe("an attempt that did its work and left bun.lock alone", () => {
  const graph = protectedGraphFixture({
    spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
    current_wave: 1, executing_tasks: [], verification_manifest: i6RunnerManifest(), tasks: [i6PlanTask("T1", 1, FILES)], wave_gates: { "1": newWaveGate() },
  });
  const attempt = attemptAuthority(1, "lifecycle-1", "2026-12-24T00:00:00.000Z");
  const settled = settleImplementationAttempt(
    { id: "T1", status: "pending", proof: byId(graph, "T1").proof, active_implementation_attempt: attempt, implementation_attempt_history: [] },
    attempt, attempt,
    {
      ...observedImplementation("2026-12-24T00:01:00.000Z", true),
      evidence: trustedPassEvidence(["src/a.ts", "src/a.test.ts"], { redThenGreen: shownRedThenGreen("src/a.ts") }),
    },
    observedByteScope([]),
  );
  if (!settled.ok || settled.value.kind !== "retry-required" || settled.value.basis !== "judged") throw new Error(JSON.stringify(settled));
  const transition = settled.value;
  const after: TaskGraph = {
    ...graph,
    // As registration stamps a lineage and settlement appends to it.
    tasks: [{
      ...byId(graph, "T1"), proof: transition.proof, implementation_attempt_history: [transition.receipt],
      implementation_retry_protocol: 2, implementation_retry_history_start: 0,
    } as Task],
  };

  it("is told two commands, and the engine takes both: the finished work needs no second implementation", () => {
    const remedy = settlementRemedy("T1", { state: after, transition, reports: NO_REPORTS }) ?? "";
    const [, rescope = "", attest = ""] = /(rescope-task .*'); then .*(attest .*')$/.exec(remedy) ?? [];
    const operands = (command: string) => [...command.matchAll(/(--[a-z-]+) '([^']*)'/g)].flatMap(([, flag = "", value = ""]) => [flag, value]);
    const request = parseTaskRescopeArgs(operands(rescope));
    if (!request.ok) throw new Error(request.error);
    const marking = rescopeTask(after, request.value, null);
    if (!marking.ok || marking.value.kind !== "rescoped") throw new Error(JSON.stringify(marking));
    const task = byId(marking.value.graph, "T1");
    expect(task.may_change_files).toEqual(["bun.lock"]);
    expect(operands(attest)).toEqual(["--task", "T1", "--reason", "<why the work is complete>"]);
    expect(armImplementationAttestation(task, { executing: false })).toMatchObject({ ok: true });
  });

  it("is told neither when the file left alone is one the Task declared deleted: the engine would refuse to mark it", () => {
    const deleting = { ...after, tasks: after.tasks.map((task): Task => ({ ...task, deleted_files: ["bun.lock"] })) };
    expect(settlementRemedy("T1", { state: deleting, transition, reports: NO_REPORTS })).toBeNull();
    const request = parseTaskRescopeArgs(["--task", "T1", "--may-change-file", "bun.lock", "--reason", "why"]);
    if (!request.ok) throw new Error(request.error);
    expect(rescopeTask(deleting, request.value, null)).toMatchObject({ ok: false, error: { kind: "path-not-may-change" } });
  });
});
