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
import { attestedBashPorts, runGuardSubagentAuthority } from "../../../src/handlers/pre-tool-use/guard-subagent-authority";
import type { CallerWriteMode } from "../../../src/core/block-direct-edits";
import { answerReportOperation } from "../../../src/handlers/helpers/answer-report";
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
import { executingGraphFixture, graphFixture, protectedGraphFixture, taskFixture } from "../../fixtures/task-lifecycle";
import { piAttestedBashDecision, piBashAuthorityDecision } from "../../../../pi/subagent-authority-gate";

/** The live attempt's authority digest. */
let attempt: string | undefined;
let root: string;
let statePath: string;
let printed: string[];

beforeEach(() => {
  root = canonicalTempDir("loom-problem-report-");
  const graph = executingGraphFixture(graphFixture([taskFixture({
    id: "T1", description: "ledger", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: ["src/ledger.ts"],
  })]), ["T1"]);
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
    expect(await report(...args)).toMatchObject({ kind: "error", message: expect.stringMatching(/^report-problem: nothing was reported: /u) });
    expect(await report(...args)).toMatchObject({ message: expect.stringContaining(message) });
    expect(printed).toEqual([]);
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

describe("who may run each", () => {
  const CLI_PATH = join(LOOM_PACKAGE_ROOT, "engine", "src", "cli.ts");
  const CLI = `bun ${CLI_PATH}`;
  const reporting = (statement: string): string => `${CLI} helper report-problem --task 'T1' --kind bug --file src/a.ts --statement ${statement}`;
  const REPORT = reporting(quoteShellArgument("it's a * b > ledger.json; `rm` $(x)"));
  const ANSWER = `${CLI} helper orchestration answer-report --report problem-0 --as fixed --reason x`;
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
  ])("%s beside a report is judged as before: no authority file is written, on either", async (_label, command) => {
    const line = command.replace("FILE", join(root, "subagents", "security-audit-runs", "run.json"));
    expect(await claude(`${CLI} helper run-tests --files a.test.ts`)).toEqual({ kind: "passthrough" });
    expect(await claude(line)).toMatchObject({ kind: "block" });
    expect(await pi(line)).toMatchObject({ block: true });
  });

  it("a subagent may not answer, on either", async () => {
    expect(await claude(ANSWER)).toMatchObject({ kind: "block", message: expect.stringContaining("ADR-0067 D6") });
    expect(await pi(ANSWER)).toMatchObject({ block: true });
  });

  it("an attesting attempt may report with the bare command, and not redirect it onto a file of its scope, on both", async () => {
    const ports = {
      ...attestedBashPorts(() => []),
      attemptRoot: () => ({ ok: true as const, root: attemptRootAt(root) }),
    };
    const caller: CallerWriteMode = { taskId: "T1", mode: { kind: "attesting", scope: { kind: "held", paths: ["src/ledger.ts"] }, taskGraphPath: statePath } };
    const onClaude = (command: string) => runGuardSubagentAuthority(claudeCall(command), () => [], () => ({ kind: "bound", caller }), ports);
    const onPi = (command: string) => piAttestedBashDecision(piCall(command), piContext(), () => caller, ports);
    expect(await onClaude(REPORT)).toEqual({ kind: "passthrough" });
    expect(onPi(REPORT)).toBeUndefined();
    // A plain statement, so the authority pass has nothing to answer first.
    const redirected = `${reporting("wrong")} > src/ledger.ts`;
    expect(await onClaude(redirected)).toMatchObject({ kind: "block", message: expect.stringContaining("T1 is in attestation mode") });
    expect(onPi(redirected)?.reason).toContain("T1 is in attestation mode");
  });
});
