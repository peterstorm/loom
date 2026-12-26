/**
 * The Wave Gate's round policy (ADR-0190, loom#256): which review round a
 * Wave is in, when its advisories default to `deferred`, where that sends
 * them, and what the disposition operation and approval make of it.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { openAdvisories, taskAdvisoryObligations } from "../../src/core/advisory-disposition";
import { dispositionWorkspaceTasks, parseDispositionInput, recordAdvisoryDispositions, type DispositionEntry } from "../../src/core/advisory-disposition-record";
import { advisoryDefault, fixStands, type AdvisoryDefault } from "../../src/core/advisory-fix-round";
import { nonEmpty, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { parseTaskId } from "../../src/core/task-id";
import { reopenedTaskIds } from "../../src/core/task-revalidation";
import { waveAdvisoryApprovalRefusal } from "../../src/core/wave-gate-membership";
import type { Finding, TaskGraph, TaskReopeningAudit } from "../../src/types";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { ADVISORY, DIGEST, ELSEWHERE, LEGACY, SPEC_HIGH, deferredTo, disposition, fixed, observe, task } from "../fixtures/advisory-disposition";
import { storedDisposition } from "../fixtures/stored-disposition";
import { dispositionCount } from "../fixtures/disposition-count";
import { findingFixture } from "../fixtures/finding";
import { refusal, value } from "../fixtures/parse-result";
import { activeWaveGateFixture, graphFixture } from "../fixtures/task-lifecycle";

/** A reopening of T1 that retired `run` (null: an earlier one of its round did), for `findings`, after `seen` decisions. */
const reopening = (run: string | null, findings: readonly Finding[], seen = 0, wave = 1): TaskReopeningAudit => {
  const taskId = value(parseTaskId("T1"));
  const named = nonEmpty(findings.map(({ id }) => ({ taskId, findingId: id })));
  return {
    schemaVersion: 1, kind: "implemented-tasks-reopened", wave, ...value(reopenedTaskIds([taskId], [])), reason: "r",
    abandonedRunId: run === null ? null : value(parseOrchestrationRunId(run)),
    ...(named === null ? {} : { findings: named, ...(seen === 0 ? {} : { dispositionsSeen: dispositionCount(seen) }) }),
  };
};

const GATE = activeWaveGateFixture({ runId: "run.wave-1-second", wave: 1, authorityDigest: "a".repeat(64), revision: 1 });
const FIRST_ROUND = [reopening("run.first", [ADVISORY])];

/** Wave 1 with T1's two advisories; T3 to T5 pend in later Waves, T4 owning README.md in Wave 2 and T3 in Wave 3. */
const wave = (extra: Partial<TaskGraph> = {}): TaskGraph => ({
  ...graphFixture([
    task("T1", [ADVISORY, ELSEWHERE]),
    task("T3", [], { wave: 3, status: "pending", file_list: ["README.md", "src/t1.ts"] }),
    task("T4", [], { wave: 2, status: "pending", file_list: ["README.md"] }),
    task("T5", [], { wave: 2, status: "implemented", file_list: ["src/t1.ts"] }),
  ]),
  ...extra,
});
/** The same Wave under its second gate, one fix round spent. */
const later = (extra: Partial<TaskGraph> = {}): TaskGraph => wave({ task_reopening_history: FIRST_ROUND, active_wave_gate: GATE, ...extra });

describe("advisoryDefault: the round a Wave is in, read from its reopenings", () => {
  const SECOND_ROUND = [...FIRST_ROUND, reopening("run.second", [ELSEWHERE], 3)];
  it.each<[string, TaskGraph, number | null]>([
    ["no reopening", wave({ active_wave_gate: GATE }), null],
    ["the first round's own reopenings, before a fresh gate", wave({ task_reopening_history: [...FIRST_ROUND, reopening(null, [ELSEWHERE], 2)] }), null],
    ["a fresh gate after the first round", later(), 2],
    ["the second round's own reopenings", wave({ task_reopening_history: SECOND_ROUND }), 2],
    ["a third gate", wave({ task_reopening_history: SECOND_ROUND, active_wave_gate: GATE }), 3],
    ["a run abandoned before its reviews, whose reopening named no Finding", later({ task_reopening_history: [reopening("run.suite", [])] }), null],
    ["a reopening of a round that named a Finding only later", later({ task_reopening_history: [reopening("run.first", []), reopening(null, [ADVISORY])] }), 2],
    ["another Wave's rounds", later({ task_reopening_history: [reopening("run.first", [ADVISORY], 0, 2)] }), null],
    ["an open critical", later({ tasks: [task("T1", [ADVISORY, findingFixture("code-reviewer-3", "critical")])] }), null],
    ["a critical of another Wave", later({ tasks: [task("T1", [ADVISORY]), task("T2", [findingFixture("code-reviewer-3", "critical")], { wave: 2 })] }), 2],
    ["only blank critical claims", later({ tasks: [task("T1", undefined, { critical_findings: [" "] })] }), 2],
    ["an open spec-check critical", later({ spec_check: capturedSpecCheck({ wave: 1, runAt: "t", criticalFindings: ["FR-1 missing"], highFindings: [] }) }), null],
    ["a spec-check critical this round's first reopening cleared",
      wave({ task_reopening_history: [...FIRST_ROUND, { ...reopening("run.second", []), specCheckCritical: true }] }), null],
    ["a spec-check critical an earlier round had", later({ task_reopening_history: [{ ...reopening("run.first", [ADVISORY]), specCheckCritical: true }] }), 2],
    ["another Wave's spec-check critical", later({ spec_check: capturedSpecCheck({ wave: 2, runAt: "t", criticalFindings: ["FR-1 missing"], highFindings: [] }) }), 2],
    ["a spec-check without criticals", later({ spec_check: capturedSpecCheck({ wave: 1, runAt: "t", criticalFindings: [], highFindings: [SPEC_HIGH] }) }), 2],
  ])("%s", (_label, graph, round) => {
    const standard = advisoryDefault(graph, 1);
    expect(standard.kind === "deferred" ? standard.round : null).toBe(round);
  });

  it("counts a decision as this round's from the last one an earlier round saw", () => {
    expect(advisoryDefault(later(), 1)).toMatchObject({ decidedFrom: 0 });
    expect(advisoryDefault(later({ task_reopening_history: [reopening("run.first", [ADVISORY], 1), reopening(null, [ELSEWHERE], 4)] }), 1))
      .toMatchObject({ decidedFrom: 4 });
    // The second round's own reopening does not move it.
    expect(advisoryDefault(wave({ task_reopening_history: [reopening("run.first", [ADVISORY], 1), reopening("run.second", [ELSEWHERE], 4)] }), 1))
      .toMatchObject({ decidedFrom: 1 });
  });

  it("never lowers the round as reopenings are appended under one gate (property)", () => {
    const step = fc.record({ retires: fc.boolean(), names: fc.boolean() });
    fc.assert(fc.property(fc.array(step, { maxLength: 6 }), (steps) => {
      const audits = steps.map(({ retires, names }, at) => reopening(retires ? `run.${at}` : null, names ? [ADVISORY] : []));
      const rounds = audits.map((_audit, at) => {
        const standard = advisoryDefault(later({ task_reopening_history: audits.slice(0, at + 1) }), 1);
        return standard.kind === "deferred" ? standard.round : 1;
      });
      expect(rounds).toEqual([...rounds].sort((left, right) => left - right));
      expect(rounds.every((round) => round <= audits.length + 1)).toBe(true);
    }));
  });
});

const WORD = "yes, fix that one too";
const ordered = (advisory?: unknown) => disposition({ ...(advisory === undefined ? {} : { advisory }), decision: "fixed", target: null, anchor: null, instruction: WORD });

describe("fixStands: whether an advisory's fix still counts", () => {
  const FROM_ONE: AdvisoryDefault = { kind: "deferred", wave: 1, round: 2, decidedFrom: 1 };
  it.each<[string, AdvisoryDefault, readonly AdvisoryDisposition[], boolean]>([
    ["any fix where the operator decides each", { kind: "decide-each" }, [fixed()], true],
    ["no fix where it was deferred since", { kind: "decide-each" }, [fixed(), deferredTo("T4")], false],
    ["a fix of this round that quotes the operator", FROM_ONE, [fixed(), ordered()], true],
    ["one an earlier round acted on", FROM_ONE, [ordered()], false],
    ["one that quotes nobody", FROM_ONE, [fixed(), fixed()], false],
    ["one deferred since", FROM_ONE, [fixed(), ordered(), deferredTo("T4")], false],
    ["another advisory's", FROM_ONE, [fixed(), ordered({ kind: "finding", taskId: "T1", findingId: "code-reviewer-2" })], false],
    ["a version 1 fix", FROM_ONE, [fixed(), storedDisposition({ ...LEGACY, decision: "fixed", target: null, anchor: null })], false],
  ])("%s", (_label, standard, records, expected) => {
    expect(fixStands({ advisory_dispositions: records }, standard, "T1:code-reviewer-1")).toBe(expected);
  });
  it("is no for a graph without records", () => {
    expect(fixStands({}, { kind: "decide-each" }, "T1:code-reviewer-1")).toBe(false);
  });
});

describe("the brief of a Task in a later round", () => {
  const obligations = (graph: TaskGraph) => taskAdvisoryObligations(graph, graph.tasks[0]!).fixed.map(({ identity }) => identity);
  it("leaves out a fix an earlier round spent, and carries one the operator ordered in this round", () => {
    const history = [reopening("run.first", [ADVISORY], 1)];
    expect(obligations(wave({ task_reopening_history: history, advisory_dispositions: [fixed()] }))).toEqual(["T1:code-reviewer-1"]);
    expect(obligations(later({ task_reopening_history: history, advisory_dispositions: [fixed()] }))).toEqual([]);
    expect(obligations(later({ task_reopening_history: history, advisory_dispositions: [fixed(), ordered()] }))).toEqual(["T1:code-reviewer-1"]);
  });
});

const REMAINING = { decision: "deferred", reason: "round 2: comment wording" };
const parse = (input: unknown) => parseDispositionInput(JSON.stringify(input));
const workspaces = [observe("T1", { "src/t1.ts": "one\ntwo" })];
const operate = (graph: TaskGraph, input: unknown) => recordAdvisoryDispositions(graph, value(parse(input)), workspaces);
const fix = (extra: Partial<DispositionEntry> = {}) => ({ dispositions: [{ finding: "T1:code-reviewer-1", decision: "fixed", reason: "a real bug", ...extra }] });

describe("the disposition operation in a later round", () => {
  it("records a fix freely in the first round, and only with the operator's word in a later one", () => {
    expect(value(operate(wave({ active_wave_gate: GATE }), fix())).recorded).toEqual([fixed()].map((record) => ({ ...record, reason: "a real bug" })));
    const owed = refusal(operate(later(), fix()));
    expect(owed.kind).toBe("instruction-owed");
    expect(owed.message).toContain("T1:code-reviewer-1: this is review round 2 of Wave 1");
    expect(value(operate(later(), fix({ instruction: WORD }))).recorded).toMatchObject([{ decision: "fixed", instruction: WORD }]);
  });

  it("asks no word to defer or dismiss one", () => {
    expect(value(operate(later(), fix({ decision: "dismissed" }))).recorded).toHaveLength(1);
    expect(value(operate(later(), fix({ decision: "deferred", target: "T3" }))).recorded).toHaveLength(1);
  });

  it("repeats a word given in this round, and records one of an earlier round anew", () => {
    const once = value(operate(later(), fix({ instruction: WORD }))).graph;
    expect(value(operate(once, fix({ instruction: WORD })))).toMatchObject({ recorded: [], unchanged: ["T1:code-reviewer-1"] });
    const next = { ...once, task_reopening_history: [...FIRST_ROUND, reopening("run.second", [ADVISORY], 1)] };
    expect(value(operate(next, fix({ instruction: WORD }))).recorded).toHaveLength(1);
  });

  it("repeats a deferral of an earlier round without recording it again", () => {
    const deferral = fix({ decision: "deferred", target: "T3" });
    const once = value(operate(later(), deferral)).graph;
    const next = { ...once, task_reopening_history: [reopening("run.first", [ELSEWHERE], 1)] };
    expect(value(operate(next, deferral))).toMatchObject({ recorded: [], unchanged: ["T1:code-reviewer-1"] });
  });

  it("defers everything still open with one entry, after the named ones", () => {
    const outcome = value(operate(later(), { ...fix({ instruction: WORD }), remaining: REMAINING }));
    expect(outcome.recorded).toMatchObject([
      { decision: "fixed" },
      { decision: "deferred", reason: REMAINING.reason, target: { kind: "task", taskId: "T4" } },
    ]);
    const all = value(operate(later(), { dispositions: [], remaining: REMAINING })).graph;
    expect(openAdvisories(all, 1)).toEqual([]);
    expect(value(operate(all, { dispositions: [], remaining: REMAINING }))).toMatchObject({ recorded: [], unchanged: [] });
  });

  it("sends each to the first pending Task of a later Wave that lists its file, whatever the Task order, else past the run", () => {
    const targets = (graph: TaskGraph) => value(operate(graph, { dispositions: [], remaining: REMAINING })).recorded.map(({ target }) => target);
    // T5 owns src/t1.ts in Wave 2 but has settled, so T3 takes it.
    expect(targets(later())).toEqual([{ kind: "task", taskId: "T3" }, { kind: "task", taskId: "T4" }]);
    const sameWave = task("T2", [], { status: "pending", file_list: ["src/t1.ts"] });
    expect(targets(later({ tasks: [task("T1", [ADVISORY]), sameWave] }))).toEqual([{ kind: "after-run" }]);
    const listless = task("T4", [], { wave: 2, status: "pending", file_list: undefined });
    expect(targets(later({ tasks: [task("T1", undefined, { advisory_findings: ["old claim"] }), listless] }))).toEqual([{ kind: "after-run" }]);
  });

  it("closes a deferral an earlier Wave routed here and a spec-check HIGH as well", () => {
    const graph: TaskGraph = {
      ...later({ task_reopening_history: [reopening("run.first", [ELSEWHERE], 1, 2)], advisory_dispositions: [deferredTo("T4")] }),
      current_wave: 2,
      active_wave_gate: activeWaveGateFixture({ runId: "run.wave-2-second", wave: 2, authorityDigest: "a".repeat(64), revision: 1 }),
      spec_check: capturedSpecCheck({ wave: 2, runAt: "t", criticalFindings: [], highFindings: [SPEC_HIGH] }),
    };
    expect(dispositionWorkspaceTasks(graph, value(parse({ dispositions: [], remaining: REMAINING }))).map(({ id }) => id)).toEqual(["T1"]);
    const outcome = value(operate(graph, { dispositions: [], remaining: REMAINING }));
    expect(outcome.recorded).toMatchObject([
      { wave: 2, advisory: { kind: "finding", taskId: "T1" }, target: { kind: "task", taskId: "T3" } },
      { wave: 2, advisory: { kind: "spec-check-high", claim: SPEC_HIGH }, target: { kind: "after-run" }, anchor: null },
    ]);
    expect(openAdvisories(outcome.graph, 2)).toEqual([]);
  });

  it("leaves a fix the operator ordered in this round standing, and defers one an earlier round spent", () => {
    const once = value(operate(later(), fix({ instruction: WORD }))).graph;
    const rest = value(operate(once, { dispositions: [], remaining: REMAINING }));
    expect(rest.recorded.map((record) => record.schemaVersion === 2 && record.advisory)).toEqual([{ kind: "finding", taskId: "T1", findingId: "code-reviewer-2" }]);
    expect(openAdvisories(rest.graph, 1)).toMatchObject([{ reason: "fixed-unresolved" }]);
    const next = { ...once, task_reopening_history: [...FIRST_ROUND, reopening("run.second", [ADVISORY], 1)] };
    expect(value(operate(next, { dispositions: [], remaining: REMAINING })).recorded).toHaveLength(2);
  });

  it("refuses to defer the rest where every advisory is the operator's to decide", () => {
    expect(refusal(operate(wave({ active_wave_gate: GATE }), { dispositions: [], remaining: REMAINING }))).toMatchObject({ kind: "no-default" });
    const { current_wave: _wave, ...idle } = later();
    expect(refusal(operate(idle, { dispositions: [], remaining: REMAINING }))).toMatchObject({ kind: "not-executing" });
  });

  it.each<[string, unknown]>([
    ["nothing at all", { dispositions: [] }],
    ["a default that is no deferral", { dispositions: [], remaining: { ...REMAINING, decision: "dismissed" } }],
    ["a default naming its own target", { dispositions: [], remaining: { ...REMAINING, target: "T4" } }],
    ["a default without a reason", { dispositions: [], remaining: { decision: "deferred" } }],
    ["a default with a blank reason", { dispositions: [], remaining: { ...REMAINING, reason: " " } }],
    ["a default that is no object", { dispositions: [], remaining: "deferred" }],
    ["a default without the named list", { remaining: REMAINING }],
    ["input that is no object", null],
    ["a field it does not know", { ...fix(), rest: REMAINING }],
  ])("refuses %s, with the usage", (_label, input) => {
    expect(refusal(parse(input))).toContain("Usage: helper orchestration disposition");
  });

  it("carries the operator's word as given", () => {
    expect(value(parse({ ...fix({ instruction: WORD }), remaining: REMAINING }))).toEqual({
      named: [{ identity: "T1:code-reviewer-1", decision: "fixed", reason: "a real bug", target: null, instruction: WORD }],
      remaining: { reason: REMAINING.reason },
    });
  });
});

describe("approval in a later round", () => {
  const registration = { schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: DIGEST } as const;
  it("says what the open advisories default to, and says nothing of it in the first round", () => {
    const refused = waveAdvisoryApprovalRefusal(later(), registration);
    expect(refused).toContain("T1:code-reviewer-1: no disposition");
    expect(refused).toContain("this is review round 2 of Wave 1 and no critical is open, so advisories default to deferred");
    expect(waveAdvisoryApprovalRefusal(wave({ active_wave_gate: GATE }), registration)).not.toContain("default to deferred");
  });
});
