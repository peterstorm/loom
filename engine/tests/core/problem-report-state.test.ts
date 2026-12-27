/**
 * What a TaskGraph makes of its Problem Reports (ADR-0178): which can be made,
 * which are open, what answers one, the recovery each names, and how the Wave
 * Gate, status and a settlement message show them.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { environmentFault } from "../../src/core/attempt-fault";
import { settleAttemptFault, withProblemReports as withProblemReportsApplied, type ReportedSettlementApplication } from "../../src/core/implementation-application";
import { parseIsoInstant, type ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { deriveLoomStatusFromParsedGraph, renderLoomStatusHuman, renderLoomStatusJson } from "../../src/core/loom-status";
import { problemReportPlace, type ProblemReport } from "../../src/core/problem-report";
import type { ProblemReportDecision } from "../../src/core/problem-report-record";
import type { LedgerObservation } from "../../src/core/red-then-green-types";
import { openProblemReports } from "../../src/core/problem-report-holds";
import {
  answerProblemReport,
  openProblemReportsReason,
  problemReportRecovery,
  problemReportsStatus,
  renderProblemReports,
  reportFromLiveAttempt,
  settledReportsNotice,
} from "../../src/core/problem-report-state";
import { parseTaskId } from "../../src/core/task-id";
import { deriveWaveStartReadiness, evaluateWaveGate } from "../../src/core/wave-gate-checks";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task, TaskGraph } from "../../src/types";
import { refusal, value } from "../fixtures/parse-result";
import {
  BUG, CONTRACT_WRONG, decisionOf, EMPTY_EPOCH, ledgerReporting, NO_REPORTS, problemReportArbitrary, recordOf, reportingAttempt, reportOf, SCOPE_NEED,
} from "../fixtures/problem-report";
import { awaitingRedContract, frozenContract } from "../fixtures/stop-check-plan-fixtures";
import {
  activeWaveGateFixture, completedWaveGateFixture, distillTaskFixture, graphFixture, manifestedGraphFixture, taskFixture, type TaskFixtureInput,
} from "../fixtures/task-lifecycle";

type ReportedSettlement = Extract<ReportedSettlementApplication, { kind: "applied" }>;
const T1 = value(parseTaskId("T1"));
const task = (id: string, files: readonly string[], overrides: Partial<TaskFixtureInput> = {}): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...files], test_result: { verdict: "trusted-pass" },
  test_evidence: "vitest: 5 passed", new_tests_written: true, new_test_evidence: "1 new test, 1 assertion", ...overrides,
});
const FILES = {
  id: "CT-1", types: "src/ledger-types.ts", files: [{ path: "tests/ledger.acceptance.test.ts", anchors: ["AS-001"] }],
} as const;
const FROZEN = frozenContract({ ...FILES, roster: [{ file: FILES.files[0].path, name: "AS-001: rejects", anchors: ["AS-001"] }] });

/** A graph whose T1 made `reports`, collected in order. */
const holding = (graph: TaskGraph, ...reports: readonly ProblemReport[]): TaskGraph =>
  ({ ...graph, problem_reports: reports.map((report) => recordOf(report)) });
const implemented = graphFixture([task("T1", ["src/ledger.ts"], { status: "implemented" })]);

describe("reportFromLiveAttempt", () => {
  const attempt = reportingAttempt();
  const live: TaskGraph = {
    ...graphFixture([task("T1", ["src/ledger.ts"], { active_implementation_attempt: attempt }), task("T2", [])]),
    acceptance_contracts: [FROZEN],
  };

  it("binds a report to the Task's live attempt", () => {
    for (const report of [BUG, SCOPE_NEED, CONTRACT_WRONG]) {
      expect(value(reportFromLiveAttempt(live, T1, report))).toEqual({ taskId: "T1", attempt: attempt.authorityDigest, report });
    }
  });

  it("refuses an unknown Task and one without a live attempt", () => {
    expect(refusal(reportFromLiveAttempt(live, value(parseTaskId("T7")), BUG))).toContain("holds no Task T7");
    expect(refusal(reportFromLiveAttempt(live, value(parseTaskId("T2")), BUG))).toContain("T2 has no live implementation attempt");
  });

  it("refuses a scope-need inside the Task's own list, and a contract-wrong no contract freezes", () => {
    expect(refusal(reportFromLiveAttempt(live, T1, reportOf({ ...SCOPE_NEED, file: "src/ledger.ts" })))).toContain("in the Task's own file list");
    expect(refusal(reportFromLiveAttempt(live, T1, reportOf({ ...CONTRACT_WRONG, file: "tests/other.test.ts" })))).toContain("frozen: tests/ledger.acceptance.test.ts");
    expect(refusal(reportFromLiveAttempt({ ...live, acceptance_contracts: undefined }, T1, CONTRACT_WRONG))).toContain("the TaskGraph has none");
  });
});

/** `withProblemReportsApplied` over a settlement that was applied, which stays one. */
function withProblemReports(settled: ReportedSettlement, attempt: ImplementationAttemptAuthority, ledger: LedgerObservation): ReportedSettlement {
  const reported = withProblemReportsApplied(settled, attempt, ledger);
  if (reported.kind !== "applied") throw new Error(`an applied settlement became ${reported.kind}`);
  return reported;
}

/** The production settlement of T1's attempt on a fault, as applied. */
const SETTLED: ReportedSettlement = (() => {
  const attempt = reportingAttempt();
  const applied = settleAttemptFault(
    { ...graphFixture([task("T1", ["src/ledger.ts"], { active_implementation_attempt: attempt })]), executing_tasks: ["T1"] },
    attempt, value(parseIsoInstant("2026-12-24T01:00:00.000Z")), environmentFault("agent-process-failed", "the process ended"),
    EMPTY_EPOCH,
  );
  if (applied.kind !== "applied") throw new Error(`fixture settlement is ${applied.kind}`);
  return applied;
})();

/** `graph` after a settlement of `attempt` whose epoch held `reports`. */
function collected(graph: TaskGraph, attempt: ReturnType<typeof reportingAttempt>, reports: readonly ProblemReport[]): TaskGraph {
  return withProblemReports({ ...SETTLED, state: graph }, attempt, ledgerReporting(attempt, ...reports)).state;
}

describe("collection and answers", () => {
  const first = reportingAttempt();
  const retry = reportingAttempt("T1", 1, "2026-12-24T09:00:00.000Z");
  const reports = fc.array(problemReportArbitrary, { maxLength: 6 });

  it("is idempotent, append-only, and keeps the first attempt of a repeated report", () => {
    fc.assert(fc.property(reports, reports, (before, after) => {
      const once = collected(implemented, first, before);
      expect(collected(once, first, before)).toBe(once);
      const twice = collected(once, retry, [...before, ...after]);
      const [old, all] = [once.problem_reports ?? [], twice.problem_reports ?? []];
      expect(all.slice(0, old.length)).toEqual(old);
      expect(new Set(all.map(({ id }) => id)).size).toBe(all.length);
      expect(new Set(all.map(({ report }) => JSON.stringify(report)))).toEqual(new Set([...before, ...after].map((report) => JSON.stringify(report))));
      expect(parseTaskGraph(JSON.parse(JSON.stringify(twice))).ok).toBe(true);
    }));
  });

  it("records only this attempt's own reports, and says which it left out or that it could not read any", () => {
    for (const other of [retry, { ...first, taskId: value(parseTaskId("T2")) }]) {
      const settled = withProblemReports(SETTLED, first, ledgerReporting(other, BUG));
      expect(settled.state).toBe(SETTLED.state);
      expect(settled.reports).toEqual({ kind: "collected", misbound: [{ taskId: other.taskId, attempt: other.authorityDigest, report: BUG }] });
    }
    const unread = withProblemReports(SETTLED, first, { kind: "unreadable", reason: "gone" });
    expect(unread.state).toBe(SETTLED.state);
    expect(unread.reports).toEqual({ kind: "unread", reason: "gone" });
  });

  it("changes nothing of a settlement but its reports: the transition is the one decided", () => {
    const settled = withProblemReports(SETTLED, first, ledgerReporting(first, BUG));
    expect(settled).toEqual({ ...SETTLED, state: { ...SETTLED.state, problem_reports: [recordOf(BUG, first)] }, reports: NO_REPORTS });
  });

  const answered = (graph: TaskGraph, id: string, decision: ProblemReportDecision): TaskGraph => {
    const outcome = value(answerProblemReport(graph, id, decision));
    if (outcome.kind !== "answered") throw new Error(`${id} was answered before`);
    return outcome.graph;
  };

  it("answers any subset once: the rest stay open, and a repeat by a later attempt stays dismissed", () => {
    fc.assert(fc.property(reports, fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }), (made, chosen) => {
      const graph = collected(implemented, first, made);
      const ids = (graph.problem_reports ?? []).map(({ id }) => id);
      const closed = ids.filter((_id, index) => chosen[index]);
      const after = closed.reduce((state, id) => answered(state, id, decisionOf("dismissed", "works as specified")), graph);
      const open = ids.filter((id) => !closed.includes(id));
      expect(openProblemReports(after).map(({ id }) => id)).toEqual(open);
      expect(openProblemReports(collected(after, retry, made)).map(({ id }) => id)).toEqual(open);
      expect(parseTaskGraph(JSON.parse(JSON.stringify(after))).ok).toBe(true);
    }));
  });

  it.each([decisionOf("dismissed"), decisionOf("filed", "later", "#12")])("adds nothing for a repeat of a report answered $answer", (decision) => {
    const graph = answered(collected(implemented, first, [BUG]), recordOf(BUG, first).id, decision);
    expect(collected(graph, retry, [BUG])).toBe(graph);
  });

  it("records a report again when a later attempt repeats it after a fix, once, and not for the attempt that was fixed", () => {
    const fixed = answered(collected(implemented, first, [BUG]), recordOf(BUG, first).id, decisionOf("fixed", "reopened T2"));
    expect(collected(fixed, first, [BUG])).toBe(fixed);
    const back = collected(fixed, retry, [BUG, BUG]);
    expect(back.problem_reports).toEqual([recordOf(BUG, first), recordOf(BUG, retry)]);
    expect(openProblemReports(back)).toEqual([recordOf(BUG, retry)]);
    expect(collected(back, reportingAttempt("T1", 1, "2026-12-24T10:00:00.000Z"), [BUG])).toBe(back);
  });

  it("never closes a report made after a fixed answer without a new answer, over any sequence of attempts and answers", () => {
    const pool = [BUG, SCOPE_NEED, CONTRACT_WRONG];
    const about = fc.constantFrom(0, 1, 2);
    const step = fc.oneof(
      fc.record({ kind: fc.constant("attempt" as const), made: fc.array(about, { maxLength: 4 }) }),
      fc.record({ kind: fc.constant("answer" as const), about, decision: fc.constantFrom(decisionOf("fixed"), decisionOf("dismissed"), decisionOf("filed", "later", "#12")) }),
    );
    fc.assert(fc.property(fc.array(step, { maxLength: 20 }), (steps) => {
      let graph: TaskGraph = implemented;
      /** Per content: whether it is open, and otherwise the answer that closed it last. */
      const expected = new Map<number, "open" | ProblemReportDecision["answer"]>();
      for (const [index, taken] of steps.entries()) {
        if (taken.kind === "attempt") {
          graph = collected(graph, reportingAttempt("T1", 1, new Date(Date.UTC(2026, 11, 24, 0, index)).toISOString()), taken.made.map((at) => pool[at] ?? BUG));
          for (const at of taken.made) if (expected.get(at) === undefined || expected.get(at) === "fixed") expected.set(at, "open");
        } else {
          const open = openProblemReports(graph).find(({ report }) => problemReportPlace(report) === problemReportPlace(pool[taken.about] ?? BUG));
          if (open === undefined) continue;
          graph = answered(graph, open.id, taken.decision);
          expected.set(taken.about, taken.decision.answer);
        }
        const openPlaces = openProblemReports(graph).map(({ report }) => problemReportPlace(report)).sort();
        expect(openPlaces).toEqual([...expected].filter(([, state]) => state === "open").map(([at]) => problemReportPlace(pool[at] ?? BUG)).sort());
        expect(value(parseTaskGraph(JSON.parse(JSON.stringify(graph)))).problem_reports).toEqual(graph.problem_reports);
      }
    }));
  });

  it("shows a report that came back with the fix that did not hold: at the gate, in status and in the settlement message", () => {
    const again = 'reported again: it was answered fixed before, with "reopened T2"';
    const graph = collected(answered(collected(implemented, first, [BUG]), recordOf(BUG, first).id, decisionOf("fixed", "reopened T2")), retry, [BUG, SCOPE_NEED]);
    const status = problemReportsStatus({ ok: true, value: graph });
    expect(status).toMatchObject({ kind: "open", reports: [{ id: recordOf(BUG, retry).id, fixedBefore: "reopened T2" }, { fixedBefore: null }] });
    for (const text of [openProblemReportsReason(graph, 1), renderProblemReports(status).join("\n"), settledReportsNotice(graph, retry.authorityDigest, NO_REPORTS)]) {
      expect(text?.split(again)).toHaveLength(2);
    }
    const twice = collected(answered(graph, recordOf(BUG, retry).id, decisionOf("fixed", "for real")), reportingAttempt("T1", 1, "2026-12-24T10:00:00.000Z"), [BUG]);
    expect(openProblemReportsReason(twice, 1)).toContain('answered fixed before, with "for real"');
  });

  it("repeats the same answer as unchanged, and refuses another with the one it holds", () => {
    const { id } = recordOf(BUG);
    const filed = decisionOf("filed", "out of this run", "#12");
    const first = value(answerProblemReport(holding(implemented, BUG), id, filed));
    if (first.kind !== "answered") throw new Error("the first answer is recorded");
    expect(value(answerProblemReport(first.graph, id, filed))).toEqual({ kind: "unchanged", answer: first.answer });
    for (const other of [decisionOf("fixed"), decisionOf("filed", "other words", "#12"), decisionOf("filed", "out of this run", "#13")]) {
      expect(refusal(answerProblemReport(first.graph, id, other))).toContain(`${id} is already answered filed as #12: out of this run`);
    }
  });

  it("refuses an unknown report, naming those that are open", () => {
    expect(refusal(answerProblemReport(holding(implemented, BUG), "problem-0", decisionOf("fixed")))).toContain(`open: ${recordOf(BUG).id}`);
    expect(refusal(answerProblemReport(implemented, "problem-0", decisionOf("fixed")))).toContain("none is open");
  });
});

describe("problemReportRecovery", () => {
  const recovery = (tasks: readonly Task[], report: ProblemReport, extra: Partial<TaskGraph> = {}): string =>
    problemReportRecovery({ ...graphFixture(tasks), ...extra }, recordOf(report));
  const reporter = task("T1", ["src/ledger.ts"]);
  /** Wave 1 is completed, so its Tasks' files are sealed, and Wave 2 is current. */
  const SECOND_WAVE: Partial<TaskGraph> = { current_wave: 2, wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })] };
  const ADD = "helper orchestration add-task --file 'src/ledger.ts' --description '<the change>' --reason '<why>'";

  it("reopens the implemented Task of the current Wave that owns the file", () => {
    expect(recovery([task("T1", []), task("T2", ["src/ledger.ts"], { status: "implemented" })], BUG))
      .toBe("helper orchestration reopen-task --wave 1 --task T2 --reason '<what is wrong in src/ledger.ts>'");
  });

  it("notes the change to an owner of the current Wave that is not implemented yet, and says when no dispatch is owed", () => {
    const tasks = [task("T1", []), task("T2", ["src/ledger.ts"])];
    const brief = "helper orchestration brief --task T2 --note '<what to change in src/ledger.ts>'";
    expect(recovery(tasks, BUG)).toBe(`T2 lists the file and is not implemented yet: ${brief}`);
    expect(recovery(tasks, BUG, { executing_tasks: ["T2"] })).toBe(`T2 lists the file and has no dispatch owed now; once status owes it: ${brief}`);
  });

  it("offers to hand the report to a later Wave's Task that lists the file, or to add a Task that changes it now", () => {
    expect(recovery([task("T1", []), task("T2", ["src/ledger.ts"], { wave: 2 })], BUG))
      .toBe(`T2 of Wave 2 lists the file; to leave it to that Task: helper orchestration hand-report --report ${recordOf(BUG).id} --task T2 ` +
        `--reason '<why it can wait>'; to change it now: ${ADD}`);
  });

  it("adds a Task for a file no Task owns, sealed when a completed Wave's Task does", () => {
    expect(recovery([task("T1", [])], BUG)).toBe(ADD);
    expect(recovery([task("T1", [], { wave: 2 }), task("T0", ["src/ledger.ts"], { status: "completed" })], BUG, SECOND_WAVE))
      .toBe(ADD.replace("--file", "--sealed-file"));
  });

  it("says why no Task can take a file its Wave's Distill Task covers", () => {
    expect(recovery([task("T1", []), distillTaskFixture({ id: "T3", wave: 1, scope: ["src/ledger.ts"] })], BUG))
      .toBe("no Task can take the file (src/ledger.ts is already T3's, in the same Wave)");
  });

  it("re-scopes a reporter that is still pending, and finds the owner once it is not", () => {
    expect(recovery([reporter], SCOPE_NEED)).toBe("helper orchestration rescope-task --task T1 --add-file 'src/router.ts' --reason '<why>'");
    expect(recovery([task("T1", ["src/ledger.ts"], { wave: 2 }), task("T0", ["src/router.ts"], { status: "completed" })], SCOPE_NEED, SECOND_WAVE))
      .toContain("rescope-task --task T1 --add-sealed-file 'src/router.ts'");
    expect(recovery([task("T1", ["src/ledger.ts"], { status: "implemented" })], SCOPE_NEED)).toContain("add-task --file 'src/router.ts'");
  });

  it("sends a scope-need to the Task of the reporter's Wave that lists the file: no re-scope may take it", () => {
    expect(recovery([reporter, task("T2", ["src/router.ts"])], SCOPE_NEED)).toContain("brief --task T2 --note");
    expect(recovery([reporter, task("T2", ["src/router.ts"], { status: "implemented" })], SCOPE_NEED)).toContain("reopen-task --wave 1 --task T2");
  });

  it("does not re-scope a pending Distill reporter, whose scope the engine derives", () => {
    const distill = recovery([distillTaskFixture({ id: "T1", wave: 1, scope: ["src/ledger.ts"], status: "pending" })], SCOPE_NEED);
    expect(distill).toContain("add-task --file 'src/router.ts'");
    expect(distill).not.toContain("rescope-task");
  });

  it("revises the contract for a file its freeze covers, whatever the kind, and not before the freeze", () => {
    const bugInFrozen = reportOf({ ...BUG, file: FILES.files[0].path });
    for (const report of [CONTRACT_WRONG, bugInFrozen]) {
      expect(recovery([reporter], report, { acceptance_contracts: [FROZEN] })).toContain("helper revise-contract --contract CT-1 --reason");
    }
    expect(recovery([reporter], bugInFrozen, { acceptance_contracts: [awaitingRedContract(FILES)] })).not.toContain("revise-contract");
  });
});

describe("the Wave Gate", () => {
  const readiness = (graph: TaskGraph) => deriveWaveStartReadiness(graph, graph.tasks.filter(({ wave }) => wave === 1));
  const deps = { loadPlanModels: () => ({ kind: "none" as const }), filePresence: () => ({ ok: true as const, exists: true }) };

  it("refuses its start while a report of the Wave is open, naming each with its command, and starts once all are answered", () => {
    const graph = holding(implemented, BUG, SCOPE_NEED);
    const refused = readiness(graph);
    if (refused.kind !== "not-ready") throw new Error("two reports are open");
    expect(refused.failures).toEqual([openProblemReportsReason(graph, 1)]);
    for (const { id } of [recordOf(BUG), recordOf(SCOPE_NEED)]) {
      expect(refused.failures[0]).toContain(`helper orchestration answer-report --report ${id} --as fixed --reason`);
    }
    const answers = [BUG, SCOPE_NEED].map((report) => ({ schemaVersion: 1 as const, reportId: recordOf(report).id, ...decisionOf("fixed") }));
    expect(readiness({ ...graph, problem_report_answers: answers })).toEqual({ kind: "ready" });
  });

  it("is untouched by a graph without reports, and by a report of another Wave", () => {
    expect(readiness(implemented)).toEqual({ kind: "ready" });
    expect(readiness({ ...implemented, problem_reports: [recordOf(BUG, reportingAttempt("T9", 2))] })).toEqual({ kind: "ready" });
  });

  it("holds completion by the same check, and adds none to a Wave without reports", () => {
    const gated = (graph: TaskGraph) => evaluateWaveGate(manifestedGraphFixture({
      ...graph, active_wave_gate: activeWaveGateFixture({ runId: "run.gate", wave: 1, authorityDigest: "d".repeat(64) }),
    }), null, deps);
    const held = gated(holding(implemented, BUG));
    const reason = openProblemReportsReason(holding(implemented, BUG), 1);
    expect(held.verdict).toEqual({ kind: "fail", reason });
    expect(held.checks.filter((check) => check.passed || check.reason !== reason)).toEqual(gated(implemented).checks);
  });
});

describe("status", () => {
  const status = (graph: TaskGraph) => deriveLoomStatusFromParsedGraph({ ok: true, value: graph }, {
    loadPlanModels: () => ({ kind: "none" }), filePresence: () => ({ ok: true, exists: true }),
  });

  it("lists an open report in text and JSON with its recovery and exact answer command", () => {
    const document = status(holding(implemented, BUG));
    const { id } = recordOf(BUG);
    const text = renderLoomStatusHuman(document);
    expect(text).toContain(`Wave 1, ${id}, T1 reports a bug at src/ledger.ts:12: debit accepts a negative amount`);
    expect(text).toContain("recover: helper orchestration reopen-task --wave 1 --task T1");
    const answerCommand = `helper orchestration answer-report --report ${id} --as fixed --reason '<what was done>'`;
    expect(text).toContain(`answer: ${answerCommand} (or --as dismissed, or --as filed --reference '<issue id or URL>')`);
    // The JSON field is a command and nothing else: a consumer may run it.
    expect(JSON.parse(renderLoomStatusJson(document))).toMatchObject({
      problemReports: { kind: "open", reports: [{ id, wave: 1, report: BUG, recovery: expect.stringContaining("reopen-task"), answerCommand }] },
    });
  });

  it("never advises a start the gate refuses", () => {
    const { action } = status(holding(implemented, BUG)).next;
    expect(action).toMatchObject({ kind: "blocked", diagnostic: { kind: "wave-start-not-ready", message: expect.stringContaining("open Problem Report(s)") } });
    expect(status(implemented).next.action).toMatchObject({ diagnostic: { kind: "wave-gate-not-started" } });
  });

  it("says none is open, and that an unparsed graph was not observed", () => {
    expect(renderLoomStatusHuman(status(implemented))).toContain("- problemReports: none open");
    expect(problemReportsStatus({ ok: false, error: "corrupt" })).toEqual({ kind: "not-observed", reason: "the TaskGraph did not parse: corrupt" });
  });
});

describe("the settlement message", () => {
  const attempt = reportingAttempt();

  it("names the open reports its attempt added, and no others", () => {
    const graph = holding(implemented, BUG);
    expect(settledReportsNotice(graph, attempt.authorityDigest, NO_REPORTS)).toContain(`${recordOf(BUG).id}, T1 reports a bug at src/ledger.ts:12`);
    expect(settledReportsNotice(graph, reportingAttempt("T1", 1, "2026-12-24T09:00:00.000Z").authorityDigest, NO_REPORTS)).toBeNull();
    expect(settledReportsNotice(implemented, attempt.authorityDigest, NO_REPORTS)).toBeNull();
  });

  it("says that a ledger could not be read, and why", () => {
    const { reports } = withProblemReports(SETTLED, attempt, { kind: "unreadable", reason: "the session id is missing" });
    expect(settledReportsNotice(implemented, attempt.authorityDigest, reports)).toBe(
      "This attempt's Problem Reports could not be read, so any it made are not recorded (the session id is missing); read its final message for them",
    );
  });

  it("gives a report made for another Task or attempt a line beside the attempt's own", () => {
    const other = reportingAttempt("T2");
    const ledger = { kind: "read" as const, events: [ledgerReporting(attempt, BUG), ledgerReporting(other, SCOPE_NEED, SCOPE_NEED)].flatMap((read) => read.kind === "read" ? read.events : []) };
    const { state, reports } = withProblemReports(SETTLED, attempt, ledger);
    expect(state.problem_reports).toEqual([recordOf(BUG, attempt)]);
    const notice = settledReportsNotice(state, attempt.authorityDigest, reports) ?? "";
    expect(notice).toMatch(/^Problem Reports recorded, .*T1 reports a bug/u);
    expect(notice.split(
      `A Problem Report in this attempt's ledger names T2, attempt ${other.authorityDigest.slice(0, 12)}, not the attempt that settled, and is not recorded: ` +
      `a file it must not change at src/router.ts: ${SCOPE_NEED.statement}`,
    )).toHaveLength(2);
  });

  it("says nothing of an earlier attempt's report that is recorded already: a resumed agent's ledger still holds it", () => {
    const retry = reportingAttempt("T1", 1, "2026-12-24T09:00:00.000Z");
    const { state, reports } = withProblemReports({ ...SETTLED, state: holding(implemented, BUG) }, retry, ledgerReporting(attempt, BUG));
    expect(settledReportsNotice(state, retry.authorityDigest, reports)).toBeNull();
  });
});
