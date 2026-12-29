/**
 * The two Problem Report commands (ADR-0178) as shells: `helper
 * report-problem`, which reads the State File and prints a receipt, and
 * `helper orchestration answer-report`, which appends the operator's answer.
 * And who may run each: a subagent reports on both harnesses, and answers on
 * neither.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attemptBashPorts, runGuardSubagentAuthority } from "../../../src/handlers/pre-tool-use/guard-subagent-authority";
import type { CallerWriteMode } from "../../../src/core/block-direct-edits";
import { answerReportOperation } from "../../../src/handlers/helpers/answer-report";
import { handReportOperation } from "../../../src/handlers/helpers/hand-report";
import { parseSingleValueFlags } from "../../../src/handlers/helpers/cli-args";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import reportProblem from "../../../src/handlers/helpers/report-problem";
import { parseProblemReportReceipt } from "../../../src/core/problem-report";
import { quoteShellArgument } from "../../../src/core/shell-quoting";
import type { HookResult } from "../../../src/types";
import { LOOM_PACKAGE_ROOT } from "../../../src/utils/loom-package-root";
import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { writeStateFile } from "../../fixtures/contract-status-fixtures";
import { value } from "../../fixtures/parse-result";
import { BUG, recordOf } from "../../fixtures/problem-report";
import { frozenContract } from "../../fixtures/stop-check-plan-fixtures";
import { executingGraphFixture, graphFixture, protectedGraphFixture, taskFixture } from "../../fixtures/task-lifecycle";
import { piAttemptBashDecision, piBashAuthorityDecision } from "../../../../pi/subagent-authority-gate";

/** The live attempt's authority digest. */
let attempt: string | undefined;
let root: string;
let statePath: string;
let printed: string[];

/** T1, which lists `files`, with a live implementation attempt. */
const liveGraph = (files: readonly string[] = ["src/ledger.ts"]) => executingGraphFixture(graphFixture([taskFixture({
  id: "T1", description: "ledger", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...files],
})]), ["T1"]);

beforeEach(() => {
  root = canonicalTempDir("loom-problem-report-");
  const graph = liveGraph();
  attempt = graph.tasks[0]?.active_implementation_attempt?.authorityDigest;
  statePath = writeStateFile(root, JSON.stringify({ ...graph, problem_reports: [recordOf(BUG)] }));
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  // Beside the commands' cwd, not around it: a path is refused for what it names.
  vi.stubEnv("LOOM_SUBAGENT_DIR", join(root, "subagents"));
  printed = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const report = (...args: readonly string[]): Promise<HookResult> | HookResult => reportProblem("", [...args]);
const stateBytes = (): string => readFileSync(statePath, "utf8");

describe("parseSingleValueFlags", () => {
  it("reads each required and optional flag once, in any order", () => {
    expect(parseSingleValueFlags(["--b", "2", "--a", "1"], ["--a"], ["--b", "--c"])).toMatchObject({ ok: true, value: { "--a": "1", "--b": "2" } });
  });

  it.each([
    ["a missing required flag", ["--b", "2"]],
    ["an unknown flag", ["--a", "1", "--d", "4"]],
    ["a repeated flag", ["--a", "1", "--a", "2"]],
    ["a flag without a value", ["--a"]],
    ["a bare word", ["--a", "1", "x"]],
  ])("refuses %s", (_label, args) => {
    expect(parseSingleValueFlags(args, ["--a"], ["--b"]).ok).toBe(false);
  });
});

describe("helper report-problem", () => {
  it("prints the receipt of the live attempt as the last line, and writes nothing", async () => {
    const before = stateBytes();
    expect(await report("--task", "T1", "--kind", "bug", "--file", "src/other.ts", "--line", "7", "--statement", "it's `wrong` > $(x)")).toEqual({ kind: "passthrough" });
    expect(value(parseProblemReportReceipt(printed.join("")))).toEqual({
      taskId: "T1", attempt, report: { kind: "bug", file: "src/other.ts", line: 7, statement: "it's `wrong` > $(x)" },
    });
    expect(stateBytes()).toBe(before);
  });

  it.each<[string, readonly string[], string]>([
    ["no statement", ["--task", "T1", "--kind", "bug", "--file", "src/a.ts"], "--statement"],
    ["an unknown kind", ["--task", "T1", "--kind", "idea", "--file", "src/a.ts", "--statement", "x"], "kind must be one of bug, scope-need, contract-wrong"],
    ["a line that is no number", ["--task", "T1", "--kind", "bug", "--file", "src/a.ts", "--line", "7a", "--statement", "x"], "line must be a positive integer"],
    ["a line on a scope-need", ["--task", "T1", "--kind", "scope-need", "--file", "src/a.ts", "--line", "7", "--statement", "x"], "--line belongs to --kind bug"],
    ["a testcase on a bug", ["--task", "T1", "--kind", "bug", "--file", "src/a.ts", "--testcase", "t", "--statement", "x"], "--testcase belongs to --kind contract-wrong"],
    ["an absolute path", ["--task", "T1", "--kind", "bug", "--file", "/etc/passwd", "--statement", "x"], "file"],
    ["a file of the Task's own as a scope-need", ["--task", "T1", "--kind", "scope-need", "--file", "src/ledger.ts", "--statement", "x"], "own file list"],
    ["another Task", ["--task", "T2", "--kind", "bug", "--file", "src/a.ts", "--statement", "x"], "holds no Task T2"],
  ])("refuses %s, naming what to fix and printing no receipt", async (_label, args, message) => {
    const refused = await report(...args);
    if (refused.kind !== "error") throw new Error(`the report was ${refused.kind}`);
    expect(refused.message).toMatch(/^report-problem: nothing was reported: /u);
    expect(refused.message).toContain(message);
    expect(printed).toEqual([]);
  });

  it("claims no more than it knows: the report is recorded when the call is the whole command", async () => {
    await report("--task", "T1", "--kind", "bug", "--file", "src/other.ts", "--statement", "x");
    expect(printed.join("")).toContain("It is recorded when this call is the whole Bash command");
  });

  it("reports one testcase of a frozen acceptance test, or the whole file without the flag", async () => {
    const [file, types] = ["tests/ledger.acceptance.test.ts", "src/ledger-types.ts"];
    const contract = frozenContract({
      id: "CT-1", types, files: [{ path: file, anchors: ["AS-001"] }],
      roster: [{ file, name: "AS-001: rejects", anchors: ["AS-001"] }],
    });
    rmSync(statePath, { force: true });
    writeStateFile(root, JSON.stringify({ ...liveGraph([types, file]), acceptance_contracts: [contract] }));
    const args = ["--task", "T1", "--kind", "contract-wrong", "--file", file, "--statement", "it expects 200"];
    for (const [flags, testcase] of [[["--testcase", "AS-001: rejects"], "AS-001: rejects"], [[], null]] as const) {
      printed = [];
      expect(await report(...args, ...flags)).toEqual({ kind: "passthrough" });
      expect(value(parseProblemReportReceipt(printed.join(""))).report).toEqual({ kind: "contract-wrong", file, testcase, statement: "it expects 200" });
    }
  });

  it("refuses without a TaskGraph", async () => {
    rmSync(statePath);
    expect(await report("--task", "T1", "--kind", "bug", "--file", "src/a.ts", "--statement", "x")).toMatchObject({ kind: "error", message: expect.stringContaining("no task graph at") });
  });
});

describe("helper orchestration answer-report", () => {
  const { id } = recordOf(BUG);

  it("is parent-only and takes flags, like its siblings", () => {
    expect(ORCHESTRATION_OPERATIONS["answer-report"]).toMatchObject({ input: "flags", subagent: "parent-only" });
  });

  it("appends the answer once; a repeat writes nothing, and another answer is refused with the one that stands", async () => {
    const answer = ["--report", id, "--as", "filed", "--reason", "not in this run", "--reference", "#331"];
    expect(await answerReportOperation(answer)).toEqual({ kind: "allow" });
    const after = stateBytes();
    expect(protectedGraphFixture(JSON.parse(after)).problem_report_answers).toEqual([
      { schemaVersion: 1, reportId: id, answer: "filed", reason: "not in this run", reference: "#331" },
    ]);
    expect(await answerReportOperation(answer)).toEqual({ kind: "allow" });
    expect(printed.join("")).toContain("nothing changed");
    expect(await answerReportOperation(["--report", id, "--as", "dismissed", "--reason", "no"])).toMatchObject({
      kind: "error", message: `answer-report: ${id} is already answered filed as #331: not in this run. An answer is never replaced`,
    });
    expect(stateBytes()).toBe(after);
  });

  it.each<[string, readonly string[], string]>([
    ["a filed report without a reference", ["--report", id, "--as", "filed", "--reason", "later"], "names its reference"],
    ["an unknown report", ["--report", "problem-0", "--as", "fixed", "--reason", "x"], `open: ${id}`],
    ["an unknown answer", ["--report", id, "--as", "wontfix", "--reason", "x"], "must be one of fixed, dismissed, filed"],
    ["no reason", ["--report", id, "--as", "fixed"], "--reason"],
  ])("refuses %s without writing", async (_label, args, message) => {
    const before = stateBytes();
    expect(await answerReportOperation(args)).toMatchObject({ kind: "error", message: expect.stringContaining(message) });
    expect(stateBytes()).toBe(before);
  });
});

describe("helper orchestration hand-report", () => {
  const { id } = recordOf(BUG);
  const HAND = ["--report", id, "--task", "T2", "--reason", "T2 owns the ledger"];
  beforeEach(() => {
    rmSync(statePath, { force: true });
    const t2 = taskFixture({ id: "T2", description: "later", agent: "code-implementer-agent", wave: 2, depends_on: [], file_list: [BUG.file] });
    const graph = liveGraph();
    writeStateFile(root, JSON.stringify({ ...graph, tasks: [...graph.tasks, t2], problem_reports: [recordOf(BUG)] }));
  });

  it("is parent-only and takes flags, like its siblings", () => {
    expect(ORCHESTRATION_OPERATIONS["hand-report"]).toMatchObject({ input: "flags", subagent: "parent-only" });
  });

  it("appends the handover once while another Task is implemented; a repeat writes nothing", async () => {
    expect(await handReportOperation(HAND)).toEqual({ kind: "allow" });
    expect(JSON.parse(printed[0] ?? "")).toEqual({ schemaVersion: 1, reportId: id, taskId: "T2", reason: "T2 owns the ledger" });
    expect(printed.join("")).toContain(`${id} is handed to T2: its brief and its reviewers carry it`);
    const after = stateBytes();
    expect(protectedGraphFixture(JSON.parse(after)).problem_report_handovers).toEqual([{ schemaVersion: 1, reportId: id, taskId: "T2", reason: "T2 owns the ledger" }]);
    expect(await handReportOperation(HAND)).toEqual({ kind: "allow" });
    expect(printed.join("")).toContain(`${id} is already handed to T2; nothing changed.`);
    expect(stateBytes()).toBe(after);
  });

  it.each<[string, readonly string[], string]>([
    ["no reason", HAND.slice(0, 4), "--reason"],
    ["a malformed Task id", [...HAND.slice(0, 3), "two", ...HAND.slice(4)], "hand-report: "],
    ["a blank reason", [...HAND.slice(0, 5), " "], "reason must be non-empty text"],
    ["a Task being implemented", [...HAND.slice(0, 3), "T1", ...HAND.slice(4)], "T1 is being implemented"],
  ])("refuses %s without writing", async (_label, args, message) => {
    const before = stateBytes();
    expect(await handReportOperation(args)).toMatchObject({ kind: "error", message: expect.stringContaining(message) });
    expect(stateBytes()).toBe(before);
  });

  it("refuses without a TaskGraph, and says that a State File it cannot read was not changed", async () => {
    rmSync(statePath, { force: true });
    expect(await handReportOperation(HAND)).toMatchObject({ kind: "error", message: expect.stringContaining("No task graph at") });
    writeStateFile(root, "{");
    expect(await handReportOperation(HAND)).toMatchObject({ kind: "error", message: expect.stringContaining("the State File was not changed: ") });
  });
});

describe("who may run each", () => {
  const CLI_PATH = join(LOOM_PACKAGE_ROOT, "engine", "src", "cli.ts");
  const CLI = `bun ${CLI_PATH}`;
  const reporting = (statement: string): string => `${CLI} helper report-problem --task 'T1' --kind bug --file src/a.ts --statement ${statement}`;
  const REPORT = reporting(quoteShellArgument("it's a * b > ledger.json; `rm` $(x)"));
  const ANSWER = `${CLI} helper orchestration answer-report --report problem-0 --as fixed --reason x`;
  const authorityFile = (): string => join(root, "subagents", "security-audit-runs", "run.json");
  const claudeCall = (command: string): string => JSON.stringify({
    session_id: "s-1", agent_id: "agent-7", tool_name: "Bash", tool_input: { command }, cwd: root,
  });
  const claude = (command: string) => runGuardSubagentAuthority(claudeCall(command), () => []);
  const piCall = (command: string) => ({ toolName: "bash", input: { command } }) as Parameters<typeof piBashAuthorityDecision>[0];
  const piContext = () => ({ mode: "json", cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined } }) as never;
  const pi = (command: string) => piBashAuthorityDecision(piCall(command), piContext(), { kind: "subagent", parentSession: "parent-session" }, () => []);

  it("a subagent may report, on both harnesses", async () => {
    expect(await claude(REPORT)).toEqual({ kind: "passthrough" });
    expect(await pi(REPORT)).toBeUndefined();
  });

  it.each([
    ["a second command", `${REPORT} && rm FILE`],
    ["a second line", `${REPORT}\nrm FILE`],
    ["a background command", `${REPORT} & rm FILE`],
    ["a redirect", `${REPORT} > FILE`],
    ["a pipe", `${REPORT} | tee FILE`],
    ["a substitution", reporting("\"$(rm FILE)\"")],
    ["a backtick substitution", reporting("\"`rm FILE`\"")],
    ["a process substitution", reporting("<(rm FILE)")],
    ["an output process substitution", reporting(">(tee FILE)")],
  ])("a report writes no authority file through %s, on either", async (_label, command) => {
    const line = command.replace("FILE", authorityFile());
    expect(await claude(`${CLI} helper run-tests --files a.test.ts`)).toEqual({ kind: "passthrough" });
    expect(await claude(line)).toMatchObject({ kind: "block" });
    expect(await pi(line)).toMatchObject({ block: true });
  });

  it.each([
    ["after a cd", `cd src && ${REPORT}`],
    ["into cat", `${REPORT} | cat`],
    ["behind an environment prefix", `FOO=1 ${REPORT}`],
    ["with a redirect", `${REPORT} > out.txt`],
    ["with a backtick in a double-quoted statement", reporting("\"the `debit` is wrong\"")],
    ["with an unclosed backtick in a double-quoted statement", reporting("\"the `debit is wrong\"")],
    ["with a comment that hides a second line", `${REPORT} #'\necho done #'`],
    ["with an ANSI-C statement that hides a second command", reporting("$'\\'' ; echo done #'")],
  ])("a report %s is refused before it runs, on both, with the form that is recorded", async (_label, command) => {
    const advice = "as the whole command, with the statement in single quotes";
    expect(await claude(command)).toMatchObject({ kind: "block", message: expect.stringContaining(advice) });
    expect(await pi(command)).toMatchObject({ block: true, reason: expect.stringContaining(advice) });
  });

  it.each([
    ["echoes it", "echo 'then run: helper report-problem --task T1'"],
    ["searches for it", "grep -rn 'helper report-problem' docs"],
  ])("a command that only %s still runs, on both", async (_label, command) => {
    expect(await claude(command)).toEqual({ kind: "passthrough" });
    expect(await pi(command)).toBeUndefined();
  });

  it("only this engine's CLI is admitted unjudged, on both: the bare form of another may name no authority file", async () => {
    const foreign = `bun /tmp/other.ts helper report-problem --task T1 --kind bug --file ${authorityFile()} --statement x`;
    expect(await claude(foreign)).toMatchObject({ kind: "block", message: expect.stringContaining("ADR-0067 D6") });
    expect(await pi(foreign)).toMatchObject({ block: true });
  });

  it("a bare report whose quoted statement names a ledger with a glob is admitted, and the same words in another command are not, on both", async () => {
    const words = quoteShellArgument(`${join(root, "subagents", "*")} holds the wrong fact`);
    expect(await claude(reporting(words))).toEqual({ kind: "passthrough" });
    expect(await pi(reporting(words))).toBeUndefined();
    const deleting = `rm -rf ${join(root, "subagents", "*")}`;
    expect(await claude(deleting)).toMatchObject({ kind: "block" });
    expect(await pi(deleting)).toMatchObject({ block: true });
  });

  it("a subagent may not answer, on either", async () => {
    expect(await claude(ANSWER)).toMatchObject({ kind: "block", message: expect.stringContaining("ADR-0067 D6") });
    expect(await pi(ANSWER)).toMatchObject({ block: true });
  });

  it("an attesting attempt may report with the bare command, and not redirect it onto a file of its scope, on both", async () => {
    const ports = {
      ...attemptBashPorts(() => []),
      attemptRoot: () => ({ ok: true as const, root: attemptRootAt(root) }),
    };
    const caller: CallerWriteMode = { taskId: "T1", mode: { kind: "attesting", scope: { kind: "held", paths: ["src/ledger.ts"] }, taskGraphPath: statePath } };
    const onClaude = (command: string) => runGuardSubagentAuthority(claudeCall(command), () => [], () => ({ kind: "bound", caller }), ports);
    const onPi = (command: string) => piAttemptBashDecision(piCall(command), piContext(), () => ({ kind: "implementation", caller }), ports);
    expect(await onClaude(REPORT)).toEqual({ kind: "passthrough" });
    expect(onPi(REPORT)).toBeUndefined();
    // On Claude the authority pass answers first; Pi's attesting decision, asked alone, holds the scope by itself.
    const redirected = `${reporting("wrong")} > src/ledger.ts`;
    expect(await onClaude(redirected)).toMatchObject({ kind: "block", message: expect.stringContaining("this Problem Report would not be recorded") });
    expect(onPi(redirected)?.reason).toContain("T1 is in attestation mode");
  });
});
