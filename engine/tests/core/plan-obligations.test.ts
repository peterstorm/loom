import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  answerRoleErrors,
  parsePlanObligationRefs,
  planObligationProblems,
  renderPlanObligationProblem,
  type ObligationTaskView,
  type PlanObligationRef,
} from "../../src/core/plan-obligations";
import { parsePlanDecisions } from "../../src/core/parse-plan-models";

const decisionIds = fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: 0, maxLength: 5 }).map((ns) => ns.map((n) => `AD-${n}`));
const nodeNames = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z-]{0,8}$/), { minLength: 1, maxLength: 4 });

/** A roster that answers every issued obligation exactly once, the node Tasks after the codegen Task. */
function answeringRoster(decisions: readonly string[], nodes: readonly string[] | null): ObligationTaskView[] {
  const adr = decisions.map((id, index) => ({
    id: `T${index + 1}`,
    agent: "adr-writer-agent",
    dependsOn: [],
    answers: [{ kind: "decision", id } as const],
  }));
  if (nodes === null) return adr;
  const codegenId = `T${adr.length + 1}`;
  return [
    ...adr,
    { id: codegenId, agent: "code-implementer-agent", dependsOn: [], answers: [{ kind: "pipeline-codegen" } as const] },
    ...nodes.map((node, index) => ({
      id: `T${adr.length + 2 + index}`,
      agent: "code-implementer-agent",
      dependsOn: [codegenId],
      answers: [{ kind: "pipeline-node", node } as const],
    })),
  ];
}

const issuedOf = (decisions: readonly string[], nodes: readonly string[] | null) => ({
  decisions: decisions.map((id) => ({ id, title: `Decision ${id}` })),
  pipeline: nodes === null ? null : { nodes },
});

describe("parsePlanDecisions", () => {
  it("reads every AD-N block of the Architectural Decisions section, in plan order, and nothing in a fence", () => {
    const plan = [
      "# Plan", "", "## Architectural Decisions", "", "### AD-2: Hono", "Choice: Hono", "", "### AD-1: Postgres", "",
      "```markdown", "### AD-9: quoted", "```", "", "## File Structure", "### AD-7: not a decision here",
    ].join("\n");
    expect(parsePlanDecisions(plan)).toEqual([{ id: "AD-2", title: "Hono" }, { id: "AD-1", title: "Postgres" }]);
  });

  it("reads no decision from a plan without the section", () => {
    expect(parsePlanDecisions("# Plan\n\n### AD-1: stray\n")).toEqual([]);
  });
});

describe("parsePlanObligationRefs", () => {
  it("admits each typed reference, and an explicit empty array", () => {
    const refs: readonly PlanObligationRef[] = [
      { kind: "decision", id: "AD-3" },
      { kind: "pipeline-codegen" },
      { kind: "pipeline-node", node: "fetch-order" },
    ];
    expect(parsePlanObligationRefs(refs, "Task T1")).toEqual({ ok: true, value: refs });
    expect(parsePlanObligationRefs([], "Task T1")).toEqual({ ok: true, value: [] });
  });

  it("refuses an omitted list, free text, an unknown kind, a surplus key and a repeat, each by name", () => {
    expect(parsePlanObligationRefs(undefined, "Task T1")).toEqual({
      ok: false,
      errors: ["Task T1: missing required 'plan_obligations' (use [] when the Task answers no plan obligation)"],
    });
    const refused = parsePlanObligationRefs(
      ["AD-1", { kind: "decision", id: "ad-1" }, { kind: "pipeline-codegen", node: "x" }, { kind: "lifecycle" },
        { kind: "pipeline-node", node: "a" }, { kind: "pipeline-node", node: "a" }],
      "Task T1",
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.errors).toEqual([
      "Task T1: plan_obligations[0] must be an object {kind, ...}, got \"AD-1\"",
      "Task T1: plan_obligations[1] decision id must match AD-<n>, got \"ad-1\"",
      "Task T1: plan_obligations[2] {kind:'pipeline-codegen'} carries no other key; found 'node'",
      "Task T1: plan_obligations[3] kind must be 'decision', 'pipeline-codegen' or 'pipeline-node', got \"lifecycle\"",
      "Task T1: plan_obligations repeats pipeline node 'a'",
    ]);
  });
});

describe("answerRoleErrors", () => {
  it("binds a decision to the ADR writer and the ADR writer to exactly one decision", () => {
    expect(answerRoleErrors("adr-writer-agent", [{ kind: "decision", id: "AD-1" }], "Task T4")).toEqual([]);
    expect(answerRoleErrors("code-implementer-agent", [{ kind: "decision", id: "AD-1" }], "Task T4")).toEqual([
      "Task T4: answers decision AD-1, but only an adr-writer-agent Task writes an ADR; give AD-1 its own adr-writer-agent Task",
    ]);
    expect(answerRoleErrors("adr-writer-agent", [], "Task T4")).toEqual([
      "Task T4: an adr-writer-agent Task answers exactly one plan decision; name it in plan_obligations as {\"kind\":\"decision\",\"id\":\"AD-<n>\"}",
    ]);
  });
});

describe("planObligationProblems", () => {
  it("is empty for every roster that answers each issued obligation exactly once", () => {
    fc.assert(fc.property(decisionIds, fc.option(nodeNames, { nil: null }), (decisions, nodes) => {
      expect(planObligationProblems(issuedOf(decisions, nodes), answeringRoster(decisions, nodes))).toEqual([]);
    }));
  });

  it("names every issued obligation no Task answers", () => {
    fc.assert(fc.property(decisionIds, fc.option(nodeNames, { nil: null }), fc.nat(), (decisions, nodes, seed) => {
      const roster = answeringRoster(decisions, nodes);
      fc.pre(roster.length > 0);
      const dropped = roster[seed % roster.length];
      const problems = planObligationProblems(issuedOf(decisions, nodes), roster.filter((task) => task !== dropped));
      const unanswered = problems.filter((problem) => problem.kind === "unanswered").map((problem) => problem.obligation);
      expect(unanswered).toEqual(expect.arrayContaining([...dropped.answers]));
      for (const problem of problems) expect(renderPlanObligationProblem(problem)).toMatch(/Task|plan/);
    }));
  });

  it("refuses an answer the plan never issued, an obligation answered twice, and a node Task that does not wait for codegen", () => {
    const issued = issuedOf(["AD-1"], ["fetch"]);
    const roster: ObligationTaskView[] = [
      { id: "T1", agent: "code-implementer-agent", dependsOn: [], answers: [{ kind: "pipeline-codegen" }] },
      { id: "T2", agent: "code-implementer-agent", dependsOn: [], answers: [{ kind: "pipeline-node", node: "fetch" }] },
      { id: "T3", agent: "adr-writer-agent", dependsOn: ["T1"], answers: [{ kind: "decision", id: "AD-1" }] },
      { id: "T4", agent: "adr-writer-agent", dependsOn: ["T1"], answers: [{ kind: "decision", id: "AD-1" }] },
      { id: "T5", agent: "adr-writer-agent", dependsOn: ["T1"], answers: [{ kind: "decision", id: "AD-9" }] },
    ];
    expect(planObligationProblems(issued, roster).map(renderPlanObligationProblem)).toEqual([
      "Plan decision AD-1 is answered by more than one Task (T3, T4); exactly one adr-writer-agent Task writes its ADR",
      "Task T5 answers decision AD-9, which the plan's ## Architectural Decisions does not declare; remove it, or fix the id",
      "Task T2 fills pipeline node 'fetch' but does not depend on the codegen Task T1; a node body is written into generated code, so it must depend on T1, directly or transitively",
    ]);
  });

  it("refuses a pipeline answer when the plan declares no pipeline", () => {
    const roster: ObligationTaskView[] = [
      { id: "T1", agent: "code-implementer-agent", dependsOn: [], answers: [{ kind: "pipeline-codegen" }] },
    ];
    expect(planObligationProblems(issuedOf([], null), roster).map(renderPlanObligationProblem)).toEqual([
      "Task T1 answers the pipeline codegen, but the plan declares no ## Pipeline; remove it",
    ]);
  });

  it("names the codegen obligation and each node when the plan's pipeline has no Tasks", () => {
    expect(planObligationProblems(issuedOf([], ["fetch", "enrich"]), []).map(renderPlanObligationProblem)).toEqual([
      "Plan obligation unanswered: the pipeline codegen has no Task; add the wave-1 codegen Task (decompose rule 8) with plan_obligations [{\"kind\":\"pipeline-codegen\"}]",
      "Plan obligation unanswered: pipeline node 'fetch' has no Task; add the Task that fills its body (decompose rule 8) with plan_obligations [{\"kind\":\"pipeline-node\",\"node\":\"fetch\"}]",
      "Plan obligation unanswered: pipeline node 'enrich' has no Task; add the Task that fills its body (decompose rule 8) with plan_obligations [{\"kind\":\"pipeline-node\",\"node\":\"enrich\"}]",
    ]);
  });

  it("names a decision without its ADR Task", () => {
    expect(planObligationProblems(issuedOf(["AD-2"], null), []).map(renderPlanObligationProblem)).toEqual([
      "Plan obligation unanswered: decision AD-2 (\"Decision AD-2\") has no ADR Task; add one adr-writer-agent Task (decompose rule 6) with plan_obligations [{\"kind\":\"decision\",\"id\":\"AD-2\"}]",
    ]);
  });
});
