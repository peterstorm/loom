/** A Task's Reshapes judged again before its first attempt (loom#375, ADR-0168). */
import { describe, expect, it } from "vitest";
import { reshapeStartReadScope, reshapeStartRefusals, type BatchStart } from "../../src/core/reshape-start";
import { removalSources } from "../../src/core/removals";
import { reclaimFailureKinds, type JudgedReclaim, type ReclaimReason } from "../../src/core/reclaim-reason";
import { parseTaskRescopeArgs, rescopeTask } from "../../src/core/task-rescope";
import { newWaveGate } from "../../src/core/wave-gate-model";
import type { TypeReshape } from "../../src/core/type-reshapes";
import type { Task, TaskGraph } from "../../src/types";
import { functionReshape } from "../fixtures/function-reshape";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { completedWaveGateFixture, protectedGraphFixture } from "../fixtures/task-lifecycle";

const KIND = "src/kind.ts";
const kind = (over: Partial<TypeReshape> = {}): TypeReshape => ({ type: "Kind", path: KIND, change: "case", waivers: [], ...over });
const SWITCH = "switch (x as Kind) {}";
const T3 = i6PlanTask("T3", 2, [KIND, "src/kind.test.ts"], { reshaped_types: [kind()] });

/** Wave 1 is complete: its T1 wrote src/early.ts. Wave 2 holds the reshaping Task beside T4. */
const graphOf = (reshaping: Task, others: readonly Task[] = []): TaskGraph => protectedGraphFixture({
  spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
  current_wave: 2, executing_tasks: [], verification_manifest: i6RunnerManifest(),
  tasks: [i6PlanTask("T1", 1, ["src/early.ts", "src/early.test.ts"], { status: "completed" }), reshaping, i6PlanTask("T4", 2, ["src/peer.ts", "src/peer.test.ts"]), ...others],
  wave_gates: { "1": newWaveGate(), "2": newWaveGate() },
  wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
});

const starting = (...taskIds: readonly string[]): BatchStart => ({ taskIds, reclaims: new Map() });
const refusals = (graph: TaskGraph, files: Readonly<Record<string, string>>, start = starting("T3")) =>
  reshapeStartRefusals(graph, start, removalSources({ kind: "every-text-file" }, new Map(Object.entries({ [KIND]: "type Kind = 1", ...files }))));

describe("what a first attempt may start over", () => {
  it("a repository where nothing else depends on the change", () => {
    expect(refusals(graphOf(T3), { "src/uses.ts": "const k: Kind = 1", "src/kind.test.ts": SWITCH })).toBeNull();
  });

  it("not one where an earlier Wave or anyone else wrote a file that does: each is named with the flag that takes it", () => {
    expect(refusals(graphOf(T3), { "src/early.ts": SWITCH, "src/free one.ts": SWITCH })).toEqual([
      "T3 adds a case to 'Kind' in 'src/kind.ts', and src/early.ts, src/free one.ts may have to cover the new case. Nothing in T3's file_list or " +
      "its Wave's deleted_files answers for them, so its attempt could not leave them working. Take them: helper orchestration rescope-task --task T3 " +
      "--add-sealed-file 'src/early.ts' --add-file 'src/free one.ts' --reason \"<why>\". Waive a file the change cannot break with --waive-file <path> in the same command.",
    ]);
  });

  it("not one where a sibling holds the file, which the Task cannot take", () => {
    const [message, ...rest] = refusals(graphOf(T3), { "src/peer.ts": SWITCH }) ?? [];
    expect(rest).toEqual([]);
    expect(message).toContain("It cannot take these: src/peer.ts is already T4's, in the same Wave. " +
      "Waive a file the change cannot break: helper orchestration rescope-task --task T3 --waive-file <path> --reason \"<why>\".");
    expect(message).not.toContain("Take them:");
    expect(message).not.toContain("in the same command");
  });

  it("not one another Task's contract froze, even when its Wave is sealed: no flag takes it", () => {
    const base = graphOf(T3);
    const frozen = { ...base, acceptance_contracts: [{ id: "CT-1", contractTask: "T1", types: { kind: "none" }, acceptance: [{ path: "src/early.test.ts", anchors: [] }] }] } as unknown as TaskGraph;
    const [message] = refusals(frozen, { "src/early.test.ts": SWITCH }) ?? [];
    expect(message).toContain("It cannot take these: src/early.test.ts is frozen by CT-1; only its contract Task T1 lists it.");
    expect(message).not.toContain("--add-sealed-file");
  });

  it("whatever the command it prints leaves: applied, that command answers every file it names", () => {
    const files = { "src/early.ts": SWITCH, "src/free one.ts": SWITCH, "src/it's.ts": SWITCH };
    const graph = graphOf(T3);
    const [message = ""] = refusals(graph, files) ?? [];
    const command = /rescope-task (.*?) --reason/u.exec(message)?.[1] ?? "";
    // The three spellings the command quotes with: a bare word, a quoted one, and an escaped quote inside it.
    const words = [...command.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/gu)].map(([word]) => word.replace(/'([^']*)'|\\(.)/gu, "$1$2"));
    const request = parseTaskRescopeArgs([...words, "--reason", "they cover it"]);
    if (!request.ok) throw new Error(request.error);
    const outcome = rescopeTask(graph, request.value, null);
    if (!outcome.ok || outcome.value.kind !== "rescoped") throw new Error("expected the printed command to re-scope the Task");
    expect(refusals(outcome.value.graph, files)).toBeNull();
  });

  it("a waived file, one its Wave deletes, but not one a later Wave deletes", () => {
    const files = { "src/early.ts": SWITCH };
    const waiving = { ...T3, reshaped_types: [kind({ waivers: [{ path: "src/early.ts", reason: "r" }] })] } as Task;
    expect(refusals(graphOf(waiving), files)).toBeNull();
    const deleting = (wave: number) => i6PlanTask("T5", wave, ["src/early.ts", "src/five.test.ts"], { deleted_files: ["src/early.ts"] });
    expect(refusals(graphOf(T3, [deleting(2)]), files)).toBeNull();
    expect(refusals(graphOf(T3, [deleting(3)]), files)).toHaveLength(1);
  });

  it("a type that moved since: its dependents still count, and a waiver that answers nothing does not", () => {
    const moved = { ...T3, reshaped_types: [kind({ waivers: [{ path: "src/gone.ts", reason: "r" }] })] } as Task;
    expect(refusals(graphOf(moved), { [KIND]: "", "src/uses.ts": "const k: Kind = 1" })).toBeNull();
    expect(refusals(graphOf(moved), { [KIND]: "", "src/early.ts": SWITCH })).toHaveLength(1);
  });

  it("not one where an earlier Wave wrote a caller of a function whose signature the Task changes, unless it waives it (loom#530)", () => {
    const reshaping = (waivers: TypeReshape["waivers"]) => i6PlanTask("T3", 2, [KIND, "src/kind.test.ts"], { reshaped_types: [functionReshape("Kind.of", KIND, waivers)] });
    const files = { [KIND]: "export const of = 1", "src/early.test.ts": "Kind.of(1)" };
    expect(refusals(graphOf(reshaping([])), files)).toEqual([
      expect.stringMatching(/^T3 changes how to call 'Kind\.of' in 'src\/kind\.ts', and src\/early\.test\.ts may call it the old way\. .*--add-sealed-file 'src\/early\.test\.ts'/u),
    ]);
    expect(refusals(graphOf(reshaping([{ path: "src/early.test.ts", reason: "r" }])), files)).toBeNull();
  });

  it("a function whose owner no file spells: admission judges the declaration, a start only the files that depend on it", () => {
    const misspelt = i6PlanTask("T3", 2, [KIND, "src/kind.test.ts"], { reshaped_types: [functionReshape("Knid.of", KIND)] });
    expect(refusals(graphOf(misspelt), { [KIND]: "export const of = 1", "src/early.ts": "Kind.of(1)" })).toBeNull();
  });

  it("names a file two reshapes break once in the command", () => {
    const both = { ...T3, reshaped_types: [kind(), kind({ change: "construction" })] } as Task;
    const [message] = refusals(graphOf(both), { "src/free.ts": SWITCH }) ?? [];
    expect(message).toContain("may have to cover the new case; it also changes how to construct 'Kind' in 'src/kind.ts', and src/free.ts may construct it the old way.");
    expect(message?.split("--add-file 'src/free.ts'")).toHaveLength(2);
  });
});

describe("which starts are judged", () => {
  const files = { "src/free.ts": SWITCH };
  const after = (...attempts: ReadonlyArray<readonly string[]>) =>
    ({ ...T3, implementation_attempt_history: attempts.map((failureKinds) => ({ failureKinds })) }) as unknown as Task;
  const reclaimed = (reason: ReclaimReason) => reclaimFailureKinds(reason);
  const reopened = { ...T3, reopen_scope: { needs: "tests" } } as unknown as Task;

  it.each<[string, Task, readonly string[], number]>([
    ["a first attempt", T3, ["T3"], 1],
    ["another Task's", T3, ["T4"], 0],
    ["a later attempt", after(["regression-failed"]), ["T3"], 0],
    ["a later attempt, once an agent ran and was lost", after(reclaimed("unclaimed"), reclaimed("agent-aborted")), ["T3"], 0],
    ["the first an agent runs, after a spawn withdrawn, one nobody claimed and one that never started", after(reclaimed("spawn-withdrawn"), reclaimed("unclaimed"), reclaimed("agent-never-started")), ["T3"], 1],
    ["a reopening by scope", reopened, ["T3"], 0],
  ])("%s", (_label, task, taskIds, judged) => {
    const base = graphOf(T3);
    const graph: TaskGraph = { ...base, tasks: base.tasks.map((stored) => (stored.id === "T3" ? task : stored)) };
    const start = starting(...taskIds);
    expect(refusals(graph, files, start) ?? []).toHaveLength(judged);
    expect(reshapeStartReadScope(graph, start)).toEqual({ kind: "families", families: new Set(judged === 1 ? ["ecmascript"] : []) });
  });

  it.each<[string, JudgedReclaim, number]>([
    ["took a turn", "agent-aborted", 0],
    ["never started", "agent-never-started", 1],
    ["never claimed it", "unclaimed", 1],
  ])("the one that reclaims a reservation whose agent %s", (_label, reason, judged) => {
    const start: BatchStart = { taskIds: ["T3"], reclaims: new Map([["T3", reason]]) };
    expect(refusals(graphOf(T3), files, start) ?? []).toHaveLength(judged);
    expect(refusals(graphOf(T3), files, { ...start, reclaims: new Map([["T4", reason]]) })).toHaveLength(1);
  });

  it("each Task of a batch for itself", () => {
    const other = i6PlanTask("T6", 2, ["src/six.ts", "src/six.test.ts"], { reshaped_types: [kind({ path: "src/six.ts" })] });
    expect(refusals(graphOf(T3, [other]), files, starting("T3", "T6"))?.map((message) => message.slice(0, 2))).toEqual(["T3", "T6"]);
  });
});
