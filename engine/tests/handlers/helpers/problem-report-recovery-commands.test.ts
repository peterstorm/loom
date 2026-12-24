/**
 * Every recovery status prints for a Problem Report (ADR-0178) is a command
 * that exists: its words, read as a shell reads them, are accepted by the
 * argument parser of the operation it names, and carry the file it is about.
 */
import { describe, expect, it } from "vitest";
import { parseContractRevisionArgs } from "../../../src/core/contract-revision";
import type { ProblemReport } from "../../../src/core/problem-report";
import { problemReportRecovery } from "../../../src/core/problem-report-state";
import { parseAddTaskArgs } from "../../../src/core/task-addition";
import { parseTaskReopeningArgs } from "../../../src/core/task-reopening";
import { parseTaskRescopeArgs } from "../../../src/core/task-rescope";
import { KNOWN_HANDLERS } from "../../../src/handler-routes";
import orchestration from "../../../src/handlers/helpers/orchestration";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import type { Task, TaskGraph } from "../../../src/types";
import { value } from "../../fixtures/parse-result";
import { BUG, CONTRACT_WRONG, recordOf, reportOf, SCOPE_NEED } from "../../fixtures/problem-report";
import { frozenContract } from "../../fixtures/stop-check-plan-fixtures";
import { graphFixture, taskFixture } from "../../fixtures/task-lifecycle";

const task = (id: string, status: Task["status"], files: readonly string[]): Task =>
  taskFixture({ id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...files], status });

/** The argument words a shell passes for `text`, whose only quoting is single quotes and backslashes. */
const shellArguments = (text: string): readonly string[] =>
  (text.match(/(?:'[^']*'|\\.|[^\s'\\])+/gu) ?? []).map((word) =>
    word.replace(/'([^']*)'|\\(.)/gu, (_part, quoted?: string, escaped?: string) => quoted ?? escaped ?? ""));

/** The words after `helper` of the command in the recovery of `report`. */
function recoveryWords(tasks: readonly Task[], report: ProblemReport, extra: Partial<TaskGraph> = {}): readonly string[] {
  const recovery = problemReportRecovery({ ...graphFixture(tasks), ...extra }, recordOf(report));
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

describe("the recovery of a Problem Report is a command its operation accepts", () => {
  it("reopen-task", () => {
    const args = operationArgs("reopen-task", recoveryWords([task("T1", "pending", []), task("T2", "implemented", [FILE])], bug));
    expect(value(parseTaskReopeningArgs(args))).toMatchObject({ wave: 1, taskIds: ["T2"], reason: `<what is wrong in ${FILE}>` });
  });

  it("brief --note", async () => {
    const args = operationArgs("brief", recoveryWords([task("T1", "pending", []), task("T2", "pending", [FILE])], bug));
    expect(args).toEqual(["--task", "T2", "--note", `<what to change in ${FILE}>`]);
    // `brief` judges its arguments before it reads a graph, and says so in one of these two ways.
    const refusesArguments = expect.stringMatching(/^brief takes only|^brief --note/u);
    expect(await orchestration("", ["brief", ...args, "--other"])).toMatchObject({ message: refusesArguments });
    expect(await orchestration("", ["brief", ...args])).not.toMatchObject({ message: refusesArguments });
  });

  it.each([
    ["--file", [task("T1", "implemented", [])], { files: [FILE], sealed: [] }],
    ["--sealed-file", [task("T1", "implemented", []), task("T0", "completed", [FILE])], { files: [FILE], sealed: [FILE] }],
  ] as const)("add-task %s", (flag, tasks, parsed) => {
    const args = operationArgs("add-task", recoveryWords(tasks, bug));
    expect(args).toContain(flag);
    expect(value(parseAddTaskArgs(args))).toMatchObject(parsed);
  });

  it.each([
    ["--add-file", [task("T1", "pending", [])]],
    ["--add-sealed-file", [task("T1", "pending", []), task("T0", "completed", [FILE])]],
  ] as const)("rescope-task %s", (flag, tasks) => {
    const args = operationArgs("rescope-task", recoveryWords(tasks, need));
    expect(args.slice(0, 4)).toEqual(["--task", "T1", flag, FILE]);
    expect(value(parseTaskRescopeArgs(args))).toMatchObject({ taskId: "T1" });
  });

  it("revise-contract", () => {
    const contract = frozenContract({
      id: "CT-1", types: "src/ledger-types.ts", files: [{ path: CONTRACT_WRONG.file, anchors: ["AS-001"] }],
      roster: [{ file: CONTRACT_WRONG.file, name: "AS-001: rejects", anchors: ["AS-001"] }],
    });
    const [helper, ...args] = recoveryWords([task("T1", "pending", [])], CONTRACT_WRONG, { acceptance_contracts: [contract] });
    expect(helper).toBe("revise-contract");
    expect(KNOWN_HANDLERS.helper).toContain(helper);
    expect(value(parseContractRevisionArgs(args))).toMatchObject({ contract: "CT-1" });
  });
});
