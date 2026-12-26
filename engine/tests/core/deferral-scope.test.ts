/**
 * The files deferred advisories name that their Task does not list, and the one
 * re-scope that gives them to it (ADR-0193), as status shows them.
 */
import { describe, expect, it } from "vitest";
import { advisoryDisposition } from "../../src/core/advisory-disposition-wire";
import { deferralScopeGaps, deferralScopeStatus, renderDeferralScope } from "../../src/core/deferral-scope";
import { deriveLoomStatusFromParsedGraph, renderLoomStatusHuman, type StatusDeps } from "../../src/core/loom-status";
import { rescopeOffer } from "../../src/core/rescope-offer";
import { parseTaskRescopeArgs, rescopeTask } from "../../src/core/task-rescope";
import type { Finding, Task, TaskGraph } from "../../src/types";
import { findingFixture } from "../fixtures/finding";
import { value } from "../fixtures/parse-result";
import { printedOperationArgs } from "../fixtures/shell-arguments";
import { activeWaveGateFixture, completedWaveGateFixture, graphFixture, taskFixture, type TaskFixtureInput } from "../fixtures/task-lifecycle";

const task = (id: string, wave: number, files: readonly string[], overrides: Partial<TaskFixtureInput> = {}): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: [], file_list: [...files], ...overrides,
});
const advice = (n: number, file: string | null): Finding => findingFixture(`code-reviewer-${n}`, "advisory", file);
/** T1's advisories: two on one file, one on its own sealed file, one on a file T3 lists, one on a file T2 lists, one naming no file. */
const FINDINGS = [advice(1, "src/it's.ts"), advice(2, "src/it's.ts"), advice(3, "src/sealed.ts"), advice(4, "src/t3.ts"), advice(5, "src/t2.ts"), advice(6, null)];
const deferred = (finding: Finding, taskId: string) => value(advisoryDisposition({
  wave: 1, advisory: { kind: "finding", taskId: "T1", findingId: finding.id }, decision: "deferred", reason: "later",
  target: { kind: "task", taskId }, anchor: { kind: "task", digest: "e".repeat(64) },
}));
/** Wave 1 is completed and Wave 2 is current; every advisory was deferred to T2. */
const graph = (t2: Partial<TaskFixtureInput> = {}, extra: Partial<TaskGraph> = {}): TaskGraph => ({
  ...graphFixture([
    task("T1", 1, ["src/sealed.ts"], { status: "completed", findings: FINDINGS, advisory_findings: FINDINGS.map(({ claim }) => claim) }),
    task("T2", 2, ["src/t2.ts"], t2),
    task("T3", 2, ["src/t3.ts"]),
  ]),
  current_wave: 2,
  wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
  advisory_dispositions: FINDINGS.map((finding) => deferred(finding, "T2")),
  ...extra,
});
const COMMAND = "helper orchestration rescope-task --task T2 --add-file 'src/it'\\''s.ts' --add-sealed-file 'src/sealed.ts' --reason '<why>'";
const BARRED = "src/t3.ts is already T3's, in the same Wave";
const GAP = { taskId: "T2", files: ["src/it's.ts", "src/sealed.ts", "src/t3.ts"], offer: { kind: "addable", command: COMMAND, waitsFor: null, barred: [BARRED] } };
/** A Wave Gate runs, so the Wave admits no re-scope. */
const gated = graph({}, { active_wave_gate: activeWaveGateFixture({ runId: "run.gate", wave: 2, authorityDigest: "a".repeat(64) }) });

const DEPS: StatusDeps = { loadPlanModels: () => ({ kind: "none" }), filePresence: () => ({ ok: true, exists: true }) };

describe("deferralScopeGaps", () => {
  it("names each file once, with one command for all that can be added and the reason for one that cannot", () => {
    expect(deferralScopeGaps(graph())).toEqual([GAP]);
  });

  it("prints a command the re-scope accepts, after which only the file that cannot be added is left", () => {
    const [gap] = deferralScopeGaps(graph());
    if (gap?.offer.kind !== "addable") throw new Error("the fixture's gap can be closed");
    const rescoped = value(rescopeTask(graph(), value(parseTaskRescopeArgs(printedOperationArgs(gap.offer.command, "rescope-task"))), null));
    if (rescoped.kind !== "rescoped") throw new Error("the printed command changes the Task's file list");
    expect(rescoped.graph.tasks.find(({ id }) => id === "T2")?.file_list).toEqual(["src/t2.ts", "src/it's.ts", "src/sealed.ts"]);
    expect(deferralScopeGaps(rescoped.graph)).toEqual([{ taskId: "T2", files: ["src/t3.ts"], offer: { kind: "barred", barred: [BARRED] } }]);
  });

  it("keeps the gap while a Wave Gate runs, and says the command waits for it", () => {
    expect(deferralScopeGaps(gated)).toEqual([{ ...GAP, offer: { ...GAP.offer, waitsFor: expect.stringContaining("run.gate") } }]);
    expect(renderDeferralScope(deferralScopeStatus({ ok: true, value: gated }))).toContainEqual(expect.stringMatching(/^ {4}add: .* \(refused for now: .*run\.gate.*\)$/u));
  });

  it("waits for exactly what refuses the printed command when it is run too soon", () => {
    const [gap] = deferralScopeGaps(gated);
    if (gap?.offer.kind !== "addable") throw new Error("the fixture's gap can be closed");
    const early = rescopeTask(gated, value(parseTaskRescopeArgs(printedOperationArgs(gap.offer.command, "rescope-task"))), null);
    expect(early).toEqual({ ok: false, error: { kind: "live-wave-gate", message: gap.offer.waitsFor } });
  });

  it.each<[string, TaskGraph]>([
    ["the Task lists every file", graph({ file_list: ["src/t2.ts"] }, { advisory_dispositions: FINDINGS.slice(4).map((finding) => deferred(finding, "T2")) })],
    ["the Task is implemented", graph({ status: "implemented" })],
    ["the Task's Wave is not current yet", graph({}, { current_wave: 1, wave_gate_history: [] })],
    ["no Wave is current", graph({}, { current_wave: undefined })],
  ])("is empty when %s", (_label, state) => {
    expect(deferralScopeGaps(state)).toEqual([]);
  });

  it("is in status as text and as data, and adds no line when there is nothing to add", () => {
    const status = (state: TaskGraph) => deriveLoomStatusFromParsedGraph({ ok: true, value: state }, DEPS);
    expect(status(graph()).deferralScope).toEqual({ kind: "observed", gaps: [GAP] });
    const lines = renderDeferralScope(status(graph()).deferralScope);
    expect(lines.slice(1)).toEqual(["  - T2: src/it's.ts, src/sealed.ts, src/t3.ts", `    add: ${COMMAND}`, `    cannot be added: ${BARRED}`]);
    expect(renderLoomStatusHuman(status(graph()))).toContain(lines.join("\n"));
    expect(renderLoomStatusHuman(status(graph({ status: "implemented" })))).not.toContain("deferralScope");
  });

  it("shows only the reason of a gap no command closes", () => {
    const barred = { taskId: "T2", files: ["src/t3.ts"], offer: { kind: "barred", barred: [BARRED] } } as const;
    expect(renderDeferralScope({ kind: "observed", gaps: [barred] }).slice(1)).toEqual(["  - T2: src/t3.ts", `    cannot be added: ${BARRED}`]);
  });

  it("says it did not look when the TaskGraph does not parse", () => {
    const status = deriveLoomStatusFromParsedGraph({ ok: false, error: "not JSON" }, DEPS);
    expect(status.deferralScope).toEqual({ kind: "not-observed", reason: "the TaskGraph did not parse" });
    expect(renderLoomStatusHuman(status)).toContain("- deferralScope: not observed (the TaskGraph did not parse)");
  });
});

describe("rescopeOffer", () => {
  it("offers nothing for a Task that is unknown or may not be re-scoped, and says why", () => {
    expect(rescopeOffer(graph(), "T9", ["a.ts"])).toEqual({ kind: "barred", barred: ["the TaskGraph holds no Task T9"] });
    expect(rescopeOffer(graph(), "T1", ["a.ts"])).toEqual({ kind: "barred", barred: [expect.stringContaining("T1 is completed; only a pending Task is re-scoped")] });
  });
});
