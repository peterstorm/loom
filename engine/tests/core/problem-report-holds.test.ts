/**
 * Handing a Problem Report to the Task that will repair it (ADR-0193): who may
 * be handed one, which Wave's gate a report then holds, what the Task's agent
 * and its reviewers read, and which stored handovers the State File admits.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { taskAdvisoryObligations } from "../../src/core/advisory-disposition";
import { renderDecidedAdvisories } from "../../src/core/decided-advisories-section";
import { NO_DEFERRED_ADVISORIES, renderTaskAdvisories } from "../../src/core/implementation-brief";
import { handProblemReport } from "../../src/core/problem-report-handover";
import { openReportsHandedTo, reportsHolding, reportsToJudge } from "../../src/core/problem-report-holds";
import { parseHandoverDecision, type HandoverDecision } from "../../src/core/problem-report-record";
import { commentFingerprint } from "../../src/core/reviewed-file";
import { parseReopeningRescopeArgs, rescopePendingReopening } from "../../src/core/reopening-rescope";
import { answerProblemReport, openProblemReportsReason, problemReportRecovery, problemReportsStatus, renderProblemReports } from "../../src/core/problem-report-state";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task, TaskGraph } from "../../src/types";
import { present, refusal, value } from "../fixtures/parse-result";
import { BUG, decisionOf, recordOf, reportingAttempt, reportOf, SCOPE_NEED } from "../fixtures/problem-report";
import { handoverOf } from "../fixtures/report-handover";
import { IMPL, observingNothing, reopeningGraph, reopeningOperations, reopenRequest, TEST } from "../fixtures/scoped-reopening";
import { printedOperationArgs } from "../fixtures/shell-arguments";
import { distillTaskFixture, graphFixture, taskFixture, type TaskFixtureInput } from "../fixtures/task-lifecycle";

const task = (id: string, wave: number, files: readonly string[], overrides: Partial<TaskFixtureInput> = {}): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: [], file_list: [...files], ...overrides,
});
const FILE = BUG.file;
const RECORD = recordOf(BUG);
const OTHER = recordOf(SCOPE_NEED);
/** T1 of Wave 1 made both reports; T2 of Wave 2 and T3 of Wave 3 list the file of the first. */
const GRAPH: TaskGraph = {
  ...graphFixture([task("T1", 1, ["src/other.ts"], { status: "implemented" }), task("T2", 2, [FILE]), task("T3", 3, [FILE])]),
  problem_reports: [RECORD, OTHER],
};
const to = (taskId: string, reason = "its Wave owns the file"): HandoverDecision => value(parseHandoverDecision({ taskId, reason }));
const handed = (graph: TaskGraph, decision: HandoverDecision, reportId: string = RECORD.id): TaskGraph => value(handProblemReport(graph, reportId, decision)).graph;
const answered = (graph: TaskGraph, decision = decisionOf("fixed")): TaskGraph => {
  const outcome = value(answerProblemReport(graph, RECORD.id, decision));
  return outcome.kind === "answered" ? outcome.graph : graph;
};
const holding = (graph: TaskGraph, wave: number): readonly string[] => reportsHolding(graph, wave).map(({ id }) => id);
const taskOf = (graph: TaskGraph, id: string): Task => present(id, graph.tasks.find((candidate) => candidate.id === id));
const reloaded = (graph: TaskGraph) => parseTaskGraph(JSON.parse(JSON.stringify(graph)));

describe("handProblemReport", () => {
  it("moves the report's hold from the reporting Task's Wave to the one it is handed to, until it is answered", () => {
    expect(holding(GRAPH, 1)).toEqual([RECORD.id, OTHER.id]);
    const graph = handed(GRAPH, to("T2"));
    expect(graph.problem_report_handovers).toEqual([handoverOf(RECORD, "T2")]);
    expect([1, 2, 3].map((wave) => holding(graph, wave))).toEqual([[OTHER.id], [RECORD.id], []]);
    expect([1, 2, 3].map((wave) => holding(answered(graph), wave))).toEqual([[OTHER.id], [], []]);
  });

  it("lets the latest handover stand, and changes nothing for a repeat of it", () => {
    const graph = handed(handed(GRAPH, to("T2")), to("T3", "T2 is full"));
    expect([1, 2, 3].map((wave) => holding(graph, wave))).toEqual([[OTHER.id], [], [RECORD.id]]);
    expect(value(handProblemReport(graph, RECORD.id, to("T3", "T2 is full")))).toEqual({ kind: "unchanged", graph, handover: handoverOf(RECORD, "T3", "T2 is full") });
    expect(value(handProblemReport(graph, RECORD.id, to("T3", "another reason"))).kind).toBe("handed");
    expect(value(handProblemReport(graph, RECORD.id, to("T2", "T2 is full"))).kind).toBe("handed");
  });

  it.each<[string, Partial<TaskGraph>]>([
    ["is being implemented", { executing_tasks: ["T2"] }],
    ["is implemented", { tasks: [task("T2", 2, [FILE], { status: "implemented" })] }],
  ])("answers a repeat of the standing handover as unchanged once its Task %s, though a new one would be refused", (_label, later) => {
    const graph = { ...handed(GRAPH, to("T2")), ...later };
    expect(value(handProblemReport(graph, RECORD.id, to("T2"))).kind).toBe("unchanged");
    expect(handProblemReport(graph, RECORD.id, to("T2", "another reason")).ok).toBe(false);
  });

  it("holds exactly one Wave with each open report, whatever was handed where", () => {
    const step = fc.record({ report: fc.constantFrom(RECORD.id, OTHER.id), task: fc.constantFrom("T2", "T3", "T4") });
    const graph = { ...GRAPH, tasks: [...GRAPH.tasks, task("T4", 1, [FILE, OTHER.report.file])] };
    fc.assert(fc.property(fc.array(step, { maxLength: 8 }), (steps) => {
      const after = steps.reduce<TaskGraph>((known, { report, task: target }) => {
        const outcome = handProblemReport(known, report, to(target));
        return outcome.ok ? outcome.value.graph : known;
      }, graph);
      expect([1, 2, 3].flatMap((wave) => holding(after, wave)).sort()).toEqual([RECORD.id, OTHER.id].sort());
      expect(reloaded(after).ok).toBe(true);
    }));
  });

  const barred = { ...GRAPH, tasks: [...GRAPH.tasks, task("T4", 2, [])] };
  it.each<[string, TaskGraph, string, string, string]>([
    ["an unknown report, naming the open ones", GRAPH, "problem-0", "T2", `no open Problem Report problem-0; open: ${RECORD.id}, ${OTHER.id}`],
    ["an answered report", { ...answered(GRAPH), problem_reports: [RECORD] }, RECORD.id, "T2", "none is open"],
    ["an unknown Task", GRAPH, RECORD.id, "T9", "the TaskGraph holds no Task T9"],
    ["a Task that is implemented", GRAPH, RECORD.id, "T1", "T1 is implemented; a report is handed to a pending Task"],
    ["a Task that is reserved", { ...GRAPH, executing_tasks: ["T2"] }, RECORD.id, "T2", "T2 is being implemented, and its brief is already out"],
    ["a Task with a live attempt", { ...GRAPH, tasks: [task("T2", 2, [FILE], { active_implementation_attempt: reportingAttempt("T2", 2) })] }, RECORD.id, "T2", "T2 is being implemented"],
    ["a Distill Task", { ...GRAPH, tasks: [distillTaskFixture({ id: "T5", wave: 2, scope: [FILE], status: "pending" })] }, RECORD.id, "T5", "T5 is a Distill Task, which repairs nothing"],
    ["a Task that does not list the file, with the command that gives it", GRAPH, OTHER.id, "T2",
      `T2 does not list ${OTHER.report.file}, so it may not change it; give it the file first: helper orchestration rescope-task --task T2 --add-file 'src/router.ts' --reason '<why>'`],
    ["a Task that does not list the file while another Task runs, with what the command waits for", { ...GRAPH, executing_tasks: ["T3"] }, OTHER.id, "T2", "--reason '<why>' (refused for now: "],
    ["a Task that may not take the file, with the reason", barred, RECORD.id, "T4", `and it cannot take the file (${FILE} is already T2's, in the same Wave)`],
  ])("refuses %s", (_label, graph, reportId, taskId, message) => {
    expect(refusal(handProblemReport(graph, reportId, to(taskId)))).toContain(message);
  });

  const COMMENTS: Task["reopen_scope"] = {
    needs: "comments", implementationFiles: [{ path: FILE, before: commentFingerprint(FILE, { kind: "text", text: "export {};\n" }) }], testFiles: [], reopening: 0,
  };
  const TESTS: Task["reopen_scope"] = { testFiles: ["tests/ledger.test.ts"], implementationFiles: [FILE], reopening: 0 };
  it.each<[string, Task["reopen_scope"]]>([
    ["comments-only", COMMENTS],
    ["refactor", { ...TESTS, needs: "refactor", implementationFiles: [FILE] }],
    ["tests-only", TESTS],
  ])("refuses a Task under a %s reopening, whose scope forbids the repair", (kind, scope) => {
    const graph = { ...GRAPH, tasks: [{ ...task("T2", 2, [FILE, "tests/ledger.test.ts"]), reopen_scope: scope }] };
    expect(refusal(handProblemReport(graph, RECORD.id, to("T2")))).toContain(`T2 is under a ${kind} reopening, which does not cover a repair in ${FILE}; widen it first: helper orchestration rescope-reopening --wave '2' --task 'T2' --needs 'implementation'`);
  });

  it("refuses a comments-only and a refactor scope on a test file too, which a tests-only scope repairs", () => {
    const onTest = recordOf(reportOf({ ...BUG, file: "tests/ledger.test.ts" }));
    const under = (scope: Task["reopen_scope"]) =>
      handProblemReport({ ...GRAPH, problem_reports: [onTest], tasks: [{ ...task("T2", 2, [FILE, "tests/ledger.test.ts"]), reopen_scope: scope }] }, onTest.id, to("T2"));
    expect(value(under(TESTS)).kind).toBe("handed");
    expect(refusal(under(COMMENTS))).toContain("comments-only");
    expect(refusal(under({ ...TESTS, needs: "refactor", implementationFiles: [FILE] }))).toContain("refactor");
  });

  it("prints a widening the re-scope accepts, after which the Task may be handed the report", () => {
    const [onImpl, onTest] = [IMPL, TEST].map((file) => recordOf(reportOf({ ...BUG, file }), reportingAttempt("T2", 1)));
    const request = reopenRequest("tests", ["T1"], "a test is missing");
    const graph: TaskGraph = { ...reopeningOperations(request).committed(reopeningGraph(), request), problem_reports: [onImpl, onTest] };
    expect(value(handProblemReport(graph, onTest.id, to("T1"))).kind).toBe("handed");
    const args = printedOperationArgs(refusal(handProblemReport(graph, onImpl.id, to("T1"))), "rescope-reopening");
    const widened = value(rescopePendingReopening(graph, observingNothing(value(parseReopeningRescopeArgs(args)))));
    if (widened.kind !== "widened") throw new Error("the printed command widens the reopening");
    expect(value(handProblemReport(widened.graph, onImpl.id, to("T1"))).kind).toBe("handed");
  });
});

describe("what is shown of a handed report", () => {
  const handedToT2 = () => handed(GRAPH, to("T2"));

  it("names the Task at the gate it holds and in status, and nothing for one that is handed to none", () => {
    const graph = handedToT2();
    const note = "(handed to T2 of Wave 2: its Wave owns the file)";
    expect(openProblemReportsReason(graph, 1)).not.toContain(RECORD.id);
    expect(openProblemReportsReason(graph, 1)).not.toContain("handed to");
    expect(openProblemReportsReason(graph, 2)).toContain(`${BUG.statement} ${note}`);
    const status = problemReportsStatus({ ok: true, value: graph });
    expect(status).toMatchObject({ kind: "open", reports: [{ handedTo: { taskId: "T2", wave: 2, reason: "its Wave owns the file" } }, { handedTo: null }] });
    const [heading, ...lines] = renderProblemReports(status);
    expect(heading).toBe("- problemReports (each holds a Wave's gate until answered: its own, or that of the Task it is handed to):");
    expect(lines.filter((line) => line.includes("handed to"))).toEqual([expect.stringContaining(note)]);
  });

  it("leaves the repair to the Task's brief while it is pending, and names the repair once it is not", () => {
    const graph = handedToT2();
    expect(problemReportRecovery(graph, RECORD)).toBe("T2's brief carries it; answer it once T2 is implemented");
    const implemented = { ...graph, current_wave: 2, tasks: [task("T2", 2, [FILE], { status: "implemented" })] };
    expect(problemReportRecovery(implemented, RECORD)).toContain("reopen-task --wave 2 --task T2");
  });

  it("names the command that gives the file back to a pending Task that lost it since", () => {
    const lost = { ...handedToT2(),tasks: [task("T1", 1, ["src/other.ts"]), task("T2", 2, ["src/else.ts"])] };
    expect(problemReportRecovery(lost, RECORD)).toBe(
      `T2 does not list ${FILE}, so it may not change it; give it the file first: helper orchestration rescope-task --task T2 --add-file '${FILE}' --reason '<why>'`);
  });

  it("is in the Task's brief while it is open, after what else is routed there", () => {
    const graph = handedToT2();
    const line = `- ${RECORD.id} (T1, Wave 1) at src/ledger.ts:12: ${BUG.statement}\n  Handed on because: its Wave owns the file`;
    const brief = (of: TaskGraph, id: string) => renderTaskAdvisories(taskAdvisoryObligations(of, taskOf(of, id)));
    expect(brief(graph, "T2")).toBe(`Problem Reports of other agents, handed to this Task to repair:\n${line}`);
    expect(brief(graph, "T3")).toBe(NO_DEFERRED_ADVISORIES);
    expect(brief(answered(graph), "T2")).toBe(NO_DEFERRED_ADVISORIES);
    expect(openReportsHandedTo(handed(graph, to("T3")), "T2")).toEqual([]);
  });

  it("is in the packets of the Task's reviewers until it is handed on, dismissed or filed", () => {
    const graph = handedToT2();
    const packet = renderDecidedAdvisories(graph, taskOf(graph, "T2"));
    expect(packet).toContain("Judge whether this Task repaired each; if it did not, raise it as a Finding.");
    expect(packet).toContain(`${RECORD.id} (T1, Wave 1) at src/ledger.ts:12`);
    // The gate starts once the report is answered, so a packet of the review reads as it did before.
    expect(renderDecidedAdvisories(answered(graph), taskOf(graph, "T2"))).toBe(packet);
    const elsewhere = [handed(graph, to("T3")), answered(graph, decisionOf("dismissed")), answered(graph, decisionOf("filed", "not in this run", "#12"))];
    for (const later of elsewhere) expect(renderDecidedAdvisories(later, taskOf(later, "T2"))).toBeNull();
    expect(renderDecidedAdvisories(graph, taskOf(graph, "T1"))).toBeNull();
    expect(reportsToJudge({}, "T2")).toEqual([]);
  });

  it("is in a packet once, with the latest reason, when it was handed to the Task twice", () => {
    expect(reportsToJudge(handed(handedToT2(), to("T2", "the design changed")), "T2")).toEqual([{ record: RECORD, reason: "the design changed" }]);
  });
});

describe("stored handovers", () => {
  const stored = (entry: object, extra: Partial<TaskGraph> = {}) =>
    parseTaskGraph(JSON.parse(JSON.stringify({ ...GRAPH, ...extra, problem_report_handovers: [entry] })));
  const entry = handoverOf(RECORD, "T2");

  it("load as they were written", () => {
    expect(value(stored(entry)).problem_report_handovers).toEqual([entry]);
  });

  it.each<[string, object, string]>([
    ["another field", { ...entry, wave: 2 }, "must have exactly schemaVersion, reportId, taskId, reason"],
    ["another version", { ...entry, schemaVersion: 2 }, "unsupported schemaVersion"],
    ["an unrecorded report", { ...entry, reportId: "problem-0" }, "reportId names no entry of problem_reports"],
    ["a malformed Task id", { ...entry, taskId: "two" }, "problem_report_handovers[0]"],
    ["a blank reason", { ...entry, reason: " " }, "reason must be non-empty text"],
    ["a Task off the roster", { ...entry, taskId: "T9" }, `hands open report ${RECORD.id} to T9, which is no Task of the TaskGraph`],
  ])("are refused with %s", (_label, raw, message) => {
    expect(refusal(stored(raw))).toContain(message);
  });

  it("may name a withdrawn Task once the report is answered or handed on, and not before", () => {
    const withdrawn = (graph: TaskGraph): TaskGraph => ({ ...graph, tasks: graph.tasks.filter(({ id }) => id !== "T2") });
    const graph = handed(GRAPH, to("T2"));
    expect(reloaded(withdrawn(graph)).ok).toBe(false);
    expect(reloaded(withdrawn(answered(graph))).ok).toBe(true);
    expect(reloaded(withdrawn(handed(graph, to("T3")))).ok).toBe(true);
  });
});
