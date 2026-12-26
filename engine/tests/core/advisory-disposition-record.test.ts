/**
 * `helper orchestration disposition` as a pure operation (ADR-0090,
 * ADR-0131): its stdin, and how it appends one typed record per advisory or
 * refuses the whole request.
 */
import { describe, expect, it } from "vitest";
import { deferralsTargeting, openAdvisories, taskAdvisoryObligations } from "../../src/core/advisory-disposition";
import { dispositionAnchor } from "../../src/core/advisory-anchor";
import { parseDispositionInput, recordAdvisoryDispositions } from "../../src/core/advisory-disposition-record";
import { specCheckHighIdentity } from "../../src/core/advisory-disposition-wire";
import { capturedSpecCheck } from "../../src/core/spec-check";
import type { TaskGraph } from "../../src/types";
import { value } from "../fixtures/parse-result";
import { ADVISORY, SPEC_HIGH, atWave, observe, task, twoWaves } from "../fixtures/advisory-disposition";

describe("parseDispositionInput: the operation's stdin", () => {
  it("reads each entry by the identity the decision request names, defaulting an absent target to null", () => {
    const spec = specCheckHighIdentity(SPEC_HIGH);
    expect(parseDispositionInput(JSON.stringify({ dispositions: [
      { finding: "T1:code-reviewer-1", decision: "deferred", reason: "later", target: "T4" },
      { finding: spec, decision: "dismissed", reason: "false positive" },
    ] }))).toEqual({ ok: true, value: { remaining: null, named: [
      { identity: "T1:code-reviewer-1", decision: "deferred", reason: "later", target: "T4" },
      { identity: spec, decision: "dismissed", reason: "false positive", target: null },
    ] } });
  });

  it.each<[string, string]>([
    ["text that is not JSON", "{"],
    ["another top-level shape", JSON.stringify({ dispositions: [], extra: 1 })],
    ["an empty list", JSON.stringify({ dispositions: [] })],
    ["an entry naming no Task", JSON.stringify({ dispositions: [{ finding: "code-reviewer-1", decision: "fixed", reason: "r" }] })],
    ["an unknown entry field", JSON.stringify({ dispositions: [{ finding: "T1:a-1", decision: "fixed", reason: "r", note: 1 }] })],
    ["one advisory named twice", JSON.stringify({ dispositions: [
      { finding: "T1:a-1", decision: "fixed", reason: "r" }, { finding: "T1:a-1", decision: "dismissed", reason: "r" }] })],
  ])("refuses %s, with the usage", (_label, stdin) => {
    const parsed = parseDispositionInput(stdin);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("Usage: helper orchestration disposition");
  });
});

describe("recordAdvisoryDispositions: the pure operation", () => {
  const LINES = "one\ntwo\nthree";
  const workspaces = [observe("T1", { "src/t1.ts": LINES }), observe("T2", { "src/t2.ts": "b" })];
  const entries = (...list: readonly Record<string, unknown>[]) =>
    value(parseDispositionInput(JSON.stringify({ dispositions: list.map((entry) => ({ reason: "decided", ...entry })) }))).named;
  const run = (graph: TaskGraph, ...list: readonly Record<string, unknown>[]) => recordAdvisoryDispositions(graph, entries(...list), workspaces);

  it("appends one typed record per advisory, anchored to the region observed now; a fix carries no anchor", () => {
    const outcome = value(run(twoWaves(),
      { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" },
      { finding: "T1:code-reviewer-2", decision: "fixed" },
      { finding: "T2:legacy-advisory-1", decision: "deferred", target: "after-run" },
      { finding: "T2:legacy-advisory-2", decision: "dismissed" }));
    expect(outcome.unchanged).toEqual([]);
    expect(outcome.recorded.map((record) => record.schemaVersion === 2 && [record.decision, record.target, record.anchor?.kind ?? null])).toEqual([
      ["deferred", { kind: "task", taskId: "T4" }, "lines"],
      ["fixed", null, null],
      ["deferred", { kind: "after-run" }, "task"],
      ["dismissed", null, "task"],
    ]);
    expect(outcome.recorded[0]).toMatchObject({ anchor: dispositionAnchor(ADVISORY, workspaces[0]!.artifacts) });
    expect(outcome.graph.advisory_dispositions).toEqual(outcome.recorded);
    expect(deferralsTargeting(outcome.graph, "T4")).toEqual(["T1:code-reviewer-1"]);
  });

  it("is idempotent, and a changed decision appends a record that then stands", () => {
    const first = value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "dismissed" }));
    expect(value(run(first.graph, { finding: "T1:code-reviewer-1", decision: "dismissed" })))
      .toEqual({ graph: first.graph, recorded: [], unchanged: ["T1:code-reviewer-1"] });
    const changed = value(run(first.graph, { finding: "T1:code-reviewer-1", decision: "fixed" }));
    expect(changed.graph.advisory_dispositions?.map(({ decision }) => decision)).toEqual(["dismissed", "fixed"]);
  });

  it("decides a spec-check HIGH with no anchor and no workspace, and a routed deferral in its target Wave", () => {
    const spec = twoWaves({ spec_check: capturedSpecCheck({ wave: 1, runAt: "t", criticalFindings: [], highFindings: [SPEC_HIGH] }) });
    const decided = value(recordAdvisoryDispositions(spec, entries({ finding: specCheckHighIdentity(SPEC_HIGH), decision: "deferred", target: "T5" }), []));
    expect(decided.recorded).toEqual([expect.objectContaining({ advisory: { kind: "spec-check-high", claim: SPEC_HIGH }, anchor: null })]);
    const routed = atWave(value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" })).graph, 2);
    const redecided = value(run(routed, { finding: "T1:code-reviewer-1", decision: "dismissed", reason: "T4 replaced the codec" }));
    expect(redecided.recorded).toEqual([expect.objectContaining({ wave: 2, decision: "dismissed" })]);
    expect(openAdvisories(redecided.graph, 2)).toEqual([]);
  });

  it("routes the target Task's obligations into its brief, and its own fixed advisories", () => {
    const routed = value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" })).graph;
    const t4 = routed.tasks.find(({ id }) => id === "T4")!;
    expect(taskAdvisoryObligations(routed, t4).deferred.map(({ identity }) => identity)).toEqual(["T1:code-reviewer-1"]);
    const fixing = value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "fixed", reason: "rename the codec" })).graph;
    expect(taskAdvisoryObligations(fixing, fixing.tasks[0]!).fixed).toEqual([
      { identity: "T1:code-reviewer-1", file: "src/t1.ts", line: 1, claim: ADVISORY.claim, reason: "rename the codec" },
    ]);
  });

  it.each<[string, () => ReturnType<typeof recordAdvisoryDispositions>, string]>([
    ["outside the execute phase", () => run(twoWaves({ current_phase: "decompose" }), { finding: "T1:code-reviewer-1", decision: "fixed" }), "not-executing"],
    ["a critical", () => run(twoWaves(), { finding: "T1:code-reviewer-3", decision: "fixed" }), "unknown-advisory"],
    ["an advisory of another Wave", () => run(atWave(twoWaves(), 2), { finding: "T1:code-reviewer-1", decision: "fixed" }), "unknown-advisory"],
    ["a deferral without a target", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred" }), "invalid-disposition"],
    ["a prose target", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "Wave 2 codec follow-up" }), "invalid-target"],
    ["a phantom Task", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T28" }), "invalid-target"],
    ["a Task of the same Wave", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T2" }), "invalid-target"],
    ["a Task that is no longer pending", () => run({ ...twoWaves(), tasks: [...twoWaves().tasks.filter(({ id }) => id !== "T4"), task("T4", [], { wave: 2 })] },
      { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" }), "invalid-target"],
    ["fixed on a routed deferral", () => run(atWave(value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" })).graph, 2),
      { finding: "T1:code-reviewer-1", decision: "fixed" }), "invalid-disposition"],
    ["an unobserved workspace", () => recordAdvisoryDispositions(twoWaves(), entries({ finding: "T1:code-reviewer-1", decision: "dismissed" }), []), "workspace-unobserved"],
    ["a workspace observed over another scope", () => recordAdvisoryDispositions(twoWaves(), entries({ finding: "T1:code-reviewer-1", decision: "dismissed" }),
      [observe("T1", { "src/t1.ts": "a", "src/other.ts": "c" })]), "workspace-unobserved"],
    ["a target on a dismissal", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "dismissed", target: "T4" }), "invalid-disposition"],
    ["a legacy claim deferred to a Task", () => run(twoWaves(), { finding: "T2:legacy-advisory-1", decision: "deferred", target: "T4" }), "invalid-target"],
  ])("refuses %s, recording nothing", (_label, attempt, kind) => {
    const outcome = attempt();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe(kind);
  });
});
