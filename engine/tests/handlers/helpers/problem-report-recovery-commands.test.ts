/**
 * Every recovery status prints for a Problem Report (ADR-0178) is a command
 * that works, now or once what it says it waits for is done: its words, read as a shell reads them, are accepted by the
 * argument parser of the operation it names, carry the file it is about, and
 * the operation itself admits them in the graph they were printed for.
 */
import { describe, expect, it } from "vitest";
import { parseContractRevisionArgs } from "../../../src/core/contract-revision";
import type { ProblemReport } from "../../../src/core/problem-report";
import { handProblemReport } from "../../../src/core/problem-report-handover";
import { parseHandoverDecision } from "../../../src/core/problem-report-record";
import { problemReportRecovery } from "../../../src/core/problem-report-state";
import { parseSingleValueFlags } from "../../../src/handlers/helpers/cli-args";
import { addTask, parseAddTaskArgs } from "../../../src/core/task-addition";
import { parseTaskReopeningArgs, reopenImplementedTasks } from "../../../src/core/task-reopening";
import { commentFingerprint } from "../../../src/core/reviewed-file";
import { parseTaskRescopeArgs, rescopableTask, rescopeTask } from "../../../src/core/task-rescope";
import { KNOWN_HANDLERS } from "../../../src/handler-routes";
import orchestration from "../../../src/handlers/helpers/orchestration";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import type { Task, TaskGraph } from "../../../src/types";
import { value } from "../../fixtures/parse-result";
import { BUG, CONTRACT_WRONG, recordOf, reportingAttempt, reportOf, SCOPE_NEED } from "../../fixtures/problem-report";
import { handoverOf } from "../../fixtures/report-handover";
import { shellArguments } from "../../fixtures/shell-arguments";
import { frozenContract } from "../../fixtures/stop-check-plan-fixtures";
import { completedWaveGateFixture, graphFixture, taskFixture } from "../../fixtures/task-lifecycle";

const task = (id: string, status: Task["status"], files: readonly string[], wave = 1): Task =>
  taskFixture({ id, description: id, agent: "code-implementer-agent", wave, depends_on: [], file_list: [...files], status });

/** A graph whose first Wave is current. */
const inFirstWave = (tasks: readonly Task[]): TaskGraph => graphFixture(tasks);
/** A graph whose second Wave is current: the first is completed, so what its Tasks list is sealed. */
const inSecondWave = (tasks: readonly Task[]): TaskGraph =>
  ({ ...graphFixture(tasks), current_wave: 2, wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })] });

/** The words after `helper` of the command in the recovery of `report`, made by T1 in the current Wave. */
function recoveryWords(graph: TaskGraph, report: ProblemReport): readonly string[] {
  const recovery = problemReportRecovery(graph, recordOf(report, reportingAttempt("T1", graph.current_wave)));
  return shellArguments(recovery.slice(recovery.indexOf("helper ") + "helper ".length));
}

/** The arguments of the orchestration operation `operation`, which the recovery must name. */
function operationArgs(operation: keyof typeof ORCHESTRATION_OPERATIONS, words: readonly string[]): readonly string[] {
  expect(words.slice(0, 2)).toEqual(["orchestration", operation]);
  expect(ORCHESTRATION_OPERATIONS).toHaveProperty([operation]);
  return words.slice(2);
}

// The quote is what an unquoted path would break on.
const FILE = "src/it's here.ts";
const bug = reportOf({ ...BUG, file: FILE });
const need = reportOf({ ...SCOPE_NEED, file: FILE });

describe("the recovery of a Problem Report is a command its operation accepts and admits", () => {
  it("reopen-task", () => {
    const graph = inFirstWave([task("T1", "pending", []), task("T2", "implemented", [FILE])]);
    const request = value(parseTaskReopeningArgs(operationArgs("reopen-task", recoveryWords(graph, bug))));
    expect(request).toMatchObject({ wave: 1, taskIds: ["T2"], reason: `<what is wrong in ${FILE}>` });
    expect(reopenImplementedTasks(graph, request)).toMatchObject({ ok: true });
  });

  it("brief --note", async () => {
    const args = operationArgs("brief", recoveryWords(inFirstWave([task("T1", "pending", []), task("T2", "pending", [FILE])]), bug));
    expect(args).toEqual(["--task", "T2", "--note", `<what to change in ${FILE}>`]);
    // `brief` judges its arguments before it reads a graph, and says so in one of these two ways.
    const refusesArguments = expect.stringMatching(/^brief takes only|^brief --note/u);
    expect(await orchestration("", ["brief", ...args, "--other"])).toMatchObject({ message: refusesArguments });
    expect(await orchestration("", ["brief", ...args])).not.toMatchObject({ message: refusesArguments });
  });

  it.each([
    ["a file no Task lists", "--file", inFirstWave([task("T1", "implemented", [])]), []],
    ["a file of a completed Wave", "--sealed-file", inSecondWave([task("T1", "implemented", [], 2), task("T0", "completed", [FILE])]), [FILE]],
  ] as const)("add-task, for %s", (_label, flag, graph, sealed) => {
    const args = operationArgs("add-task", recoveryWords(graph, bug));
    expect(args).toContain(flag);
    const request = value(parseAddTaskArgs(args));
    expect(request).toMatchObject({ files: [FILE], sealed });
    expect(value(addTask(graph, request))).toMatchObject({ kind: "added", task: { file_list: [FILE] } });
  });

  it("hand-report, for a file a Task of a later Wave lists, and beside it the add-task that changes it now", () => {
    const report = recordOf(bug);
    const graph = { ...inFirstWave([task("T1", "implemented", []), task("T5", "pending", [FILE], 2)]), problem_reports: [report] };
    const [hand = "", now = ""] = problemReportRecovery(graph, report).split("; to change it now: ");
    const words = (text: string) => shellArguments(text.slice(text.indexOf("helper ") + "helper ".length));
    const flags = value(parseSingleValueFlags(operationArgs("hand-report", words(hand)), ["--report", "--task", "--reason"], []));
    expect(value(handProblemReport(graph, flags["--report"], value(parseHandoverDecision({ taskId: flags["--task"], reason: flags["--reason"] }))))).toMatchObject({
      kind: "handed", handover: { reportId: report.id, taskId: "T5" },
    });
    expect(value(addTask(graph, value(parseAddTaskArgs(operationArgs("add-task", words(now))))))).toMatchObject({ kind: "added", task: { file_list: [FILE] } });
  });

  it.each([
    ["a file no Task lists", "--add-file", inFirstWave([task("T1", "pending", [])])],
    ["a file of a completed Wave", "--add-sealed-file", inSecondWave([task("T1", "pending", [], 2), task("T0", "completed", [FILE])])],
  ] as const)("rescope-task, for %s", (_label, flag, graph) => {
    const args = operationArgs("rescope-task", recoveryWords(graph, need));
    expect(args.slice(0, 4)).toEqual(["--task", "T1", flag, FILE]);
    const rescoped = value(rescopeTask(graph, value(parseTaskRescopeArgs(args)), null));
    if (rescoped.kind !== "rescoped") throw new Error("the recovery changes the reporter's file list");
    expect(rescoped.graph.tasks.map(({ id, file_list }) => [id, file_list])).toEqual(graph.tasks.map(({ id, file_list }) => [id, id === "T1" ? [FILE] : file_list]));
  });

  it("reopen-task, for a file a pending reporter needs and an implemented Task of its Wave lists: a re-scope would be refused", () => {
    const graph = inFirstWave([task("T1", "pending", []), task("T2", "implemented", [FILE])]);
    const request = value(parseTaskReopeningArgs(operationArgs("reopen-task", recoveryWords(graph, need))));
    expect(reopenImplementedTasks(graph, request)).toMatchObject({ ok: true });
    const rescope = value(parseTaskRescopeArgs(["--task", "T1", "--add-file", FILE, "--reason", "why"]));
    expect(rescopeTask(graph, rescope, null)).toMatchObject({ ok: false, error: { kind: "path-not-addable" } });
  });

  const pending = task("T1", "pending", ["src/ledger.ts"]);
  const refactor = { needs: "refactor", implementationFiles: ["src/ledger.ts"], testFiles: ["tests/ledger.test.ts"], reopening: 0 } as const;
  const measured = [{ artifact: "src/ledger.ts", snapshot: { kind: "missing" } }] as const;
  it.each<[string, string, Task, Partial<TaskGraph>]>([
    ["not-pending", "T1 is implemented", task("T1", "implemented", ["src/ledger.ts"]), {}],
    ["completed-wave", "completed Wave 1", pending, { current_wave: 2 }],
    ["attested", "armed for attestation", { ...pending, implementation_attestation: true }, {}],
    ["comments-only-rescoped", "for comments only", { ...pending, reopen_scope: {
      needs: "comments", implementationFiles: [{ path: "src/ledger.ts", before: commentFingerprint("src/ledger.ts", { kind: "text", text: "export {};\n" }) }], testFiles: [], reopening: 0,
    } }, {}],
    ["refactor-attempted", "reopened for a refactor", { ...pending, reopen_scope: refactor, reopen_baseline: measured }, {}],
    ["tests-only-attempted", "reopened for tests only", { ...pending, reopen_baseline: measured }, {}],
  ])("adds a Task when the reporter's own list is fixed (%s), which a re-scope refuses for that reason", (kind, message, reporter, extra) => {
    const graph = { ...inFirstWave([reporter]), ...extra };
    const rescope = value(parseTaskRescopeArgs(["--task", "T1", "--add-file", FILE, "--reason", "why"]));
    expect(rescopableTask(graph, reporter)).toMatchObject({ ok: false, error: { kind, message: expect.stringContaining(message) } });
    expect(rescopeTask(graph, rescope, null)).toEqual(rescopableTask(graph, reporter));
    expect(problemReportRecovery(graph, recordOf(need))).toContain("add-task");
  });

  it("revise-contract", () => {
    const contract = frozenContract({
      id: "CT-1", types: "src/ledger-types.ts", files: [{ path: CONTRACT_WRONG.file, anchors: ["AS-001"] }],
      roster: [{ file: CONTRACT_WRONG.file, name: "AS-001: rejects", anchors: ["AS-001"] }],
    });
    const graph = { ...inFirstWave([task("T1", "pending", []), task("T5", "pending", [CONTRACT_WRONG.file], 2)]), acceptance_contracts: [contract] };
    const [helper, ...args] = recoveryWords(graph, CONTRACT_WRONG);
    expect(helper).toBe("revise-contract");
    // A frozen file changes only through a revision, so a handover does not change its recovery.
    expect(recoveryWords({ ...graph, problem_report_handovers: [handoverOf(recordOf(CONTRACT_WRONG), "T5")] }, CONTRACT_WRONG)).toEqual([helper, ...args]);
    expect(KNOWN_HANDLERS.helper).toContain(helper);
    expect(value(parseContractRevisionArgs(args))).toEqual({ contract: "CT-1", reason: "<why>", apply: "<patch file>" });
  });
});
