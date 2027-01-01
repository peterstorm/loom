/**
 * A `claude` or `agy` in the place of a Pi implementer (ADR-0184, ADR-0186) or of a
 * Pi child that reads (ADR-0192), end to end but for the model. What must hold for both is said once, for each of them: a real parent hands out the Task with its worktree and write grant, the
 * real extension judges the stand-in's calls, and the parent settles its run.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyLineShows } from "../../../pi/agy-worker";
import { CLI_CHILD_LIMITS, unableScope, runCliChild, type CliChildEnd } from "../../../pi/cli-child";
import { FINAL_REPORT_REQUEST } from "../../../pi/child-hold";
import { runCliWorker } from "../../../pi/cli-worker";
import { AFFECTED_STOP_CHECK_MAX_BLOCKS } from "../../src/core/affected-stop-check-types";
import { CLI_BACKENDS, type CliBackend, type CliStep } from "../../src/core/cli-backend";
import { fsSessionRegistry, parseSessionId } from "../../src/machine";
import { TOO_MUCH_ADVICE } from "../../src/core/shell-match-views";
import { programPath } from "../../src/utils/cli-login";
import { armedTask } from "../fixtures/claude-implementation-attempt";
import { applyEnvOverlayUntilRestored } from "../fixtures/env-overlay";
import { piProcess, type FakePi } from "../fixtures/fake-pi";
import type { FakeCall } from "../fixtures/fake-cli-child";
import { committedRepository, write } from "../fixtures/git-repository";
import { installCliPrograms, PACKAGE } from "../fixtures/installed-cli-programs";
import { frozenDocument } from "../fixtures/manifest-documents";
import { SPENDING_COMMAND } from "../fixtures/spending-command";
import { AFFECTED_REPORT, AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { graphFixture } from "../fixtures/task-lifecycle";

const { temp, env } = installCliPrograms("loom-cli-child-test-");

const PARENT = "019fca39-f989-7510-8e62-50dadbcae001";
const parent = () => ({ cwd: root, sessionManager: { getSessionId: () => PARENT } });
const SYSTEM_PROMPT = "You implement.\n<!-- LOOM_PI_AGENT_ID:code-implementer-agent -->";
const NOTHING_TO_TEST = { regression: { kind: "waived", reason: "documentation-only" }, newTests: { kind: "waived", reason: "documentation-only" } } as const;

let count = 0;
let root: string;
let pi: FakePi;
let task: { agent: string; task: string; cwd?: string };
let restore: () => void;
const at = (name: string) => join(temp, `${name}-${count}`);

/** A project of its own whose one Task a parent hands out. */
async function handOut(name: string, files: Readonly<Record<string, string>> = {}, affectedRunner: unknown = AFFECTED_RUNNER): Promise<void> {
  root = at(name);
  mkdirSync(root);
  committedRepository(root, { ".gitignore": ".pi/state/\n.loom/completion-reports/\n", "src/one.ts": "one\n", "src/two.ts": "two\n", ...files });
  const document = at("plan.md");
  writeFileSync(document, "# Plan\n");
  write(root, ".pi/state/active_task_graph.json", JSON.stringify({
    ...graphFixture([armedTask(["src/one.ts"], NOTHING_TO_TEST, "T1")]),
    plan_file: document, phase_artifacts: { architecture: document }, skipped_phases: ["plan-alignment"],
    verification_manifest: frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] }, affectedRunner, taskMutationCheck: "off" }),
  }));
  pi = piProcess();
  task = { agent: "code-implementer-agent", task: "Task ID: T1\nUse the code-implementer skill. Implement and test." };
  expect(await pi.emit("tool_call", { toolName: "subagent", toolCallId: "call-1", input: { tasks: [task], agentScope: "user" } }, parent())).toEqual([undefined]);
}

beforeEach(async () => {
  count += 1;
  restore = applyEnvOverlayUntilRestored({
    ...env, LOOM_SUBAGENT_DIR: at("subagents"),
    FAKE_CHILD_CALLS: at("calls"), FAKE_CHILD_HEARD: at("heard"), FAKE_CHILD_LOG: at("log"), ANTHROPIC_API_KEY: "billed", GEMINI_API_KEY: "billed",
  });
  await handOut("project");
});
afterEach(() => restore());

let backend: CliBackend;
const work = (calls: readonly FakeCall[], more: { signal?: AbortSignal } = {}): Promise<CliChildEnd> => {
  writeFileSync(at("calls"), JSON.stringify(calls));
  return runCliChild({ backend, work: "implement", task: task.task, systemPrompt: SYSTEM_PROMPT, model: "a-model", effort: "high", cwd: task.cwd!, limits: CLI_CHILD_LIMITS[backend], onLine: () => "answering", ...more });
};
const port = (signal?: AbortSignal, onStep: (step: CliStep) => void = () => undefined) =>
  runCliWorker({ backend, agent: task.agent, tools: null, task: task.task, model: "a-model", thinking: "high", systemPrompt: SYSTEM_PROMPT, cwd: task.cwd!, signal, onStep });
const settle = ({ report }: CliChildEnd) => pi.emit("tool_result", {
  toolName: "subagent", toolCallId: "call-1", content: [],
  details: { results: [{ ...task, exitCode: report.kind === "messages" ? 0 : 1, messages: report.kind === "messages" ? report.messages : [] }] },
}, parent());
const GRAPH = () => join(root, ".pi/state/active_task_graph.json");
const savedTask = () => (JSON.parse(readFileSync(GRAPH(), "utf8")) as { tasks: Record<string, unknown>[] }).tasks[0]!;
const heard = () => existsSync(at("heard")) ? readFileSync(at("heard"), "utf8") : "";
const evidence = () => fsSessionRegistry.readEvidence(parseSessionId(PARENT)!);
const writing = (path: string, content = "one, done\n"): FakeCall => ({ does: "write", path: join(task.cwd!, path), content });
const running = (command: string): FakeCall => ({ does: "run", command });
type Logged = Readonly<{ args: string[]; prompt: string; shell: string; bashEnv: string | null; outerBashEnv: string | null; instructions: string; settings: unknown; keys: string[]; offered?: string[] }>;
const logged = () => JSON.parse(readFileSync(at("log"), "utf8")) as Logged;
/** Whether the process whose id is in `file` still runs. */
const isAlive = (file: string): boolean => { try { process.kill(Number(readFileSync(file, "utf8")), 0); return true; } catch { return false; } };
const optionOf = (name: string): string | undefined => { const { args } = logged(); return args[args.indexOf(name) + 1]; };

describe.each(CLI_BACKENDS)("%s in the place of a Pi implementer", (program) => {
  beforeEach(() => { backend = program; });

  it("does the Task in its worktree, records its evidence with the parent, and is settled as a Pi child is", async () => {
    const ended = await work([running("true"), writing("src/one.ts"), running("echo failing; exit 3")]);
    expect(ended.report).toMatchObject({ kind: "messages", messages: expect.arrayContaining([
      expect.objectContaining({ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "failing\n\n\nCommand exited with code 3" }] }),
    ]) });
    expect(evidence()).toEqual([expect.objectContaining({ event: { kind: "FileWrite", path: join(task.cwd!, "src/one.ts"), via: "tool" } })]);

    await settle(ended);
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["implemented", "one, done\n"]);
  });

  it("is what the launcher's port runs for an implementer, and its transcript settles the Task", async () => {
    writeFileSync(at("calls"), JSON.stringify([running("true"), writing("src/one.ts")]));
    const steps: CliStep[] = [];
    const result = await port(undefined, (step) => { steps.push(step); });
    expect(steps).toMatchObject([{ name: "bash", args: { command: "true" } }, { name: "write", args: { path: join(task.cwd!, "src/one.ts") } }]);
    expect(result).toMatchObject({ outcome: "success", evidence: `${program}-transcript`, answer: "All done.", messages: expect.any(Array), usage: { input: 5, output: 2 }, backendFailed: false });
    expect([optionOf("--effort"), optionOf("--model")]).toEqual(["high", "a-model"]);
    // The permission is spent, and no other backend could use it either. Nothing is wrong with the program.
    expect(await port()).toMatchObject({ outcome: "failed", answer: null, messages: null, outage: null, backendFailed: false, errorMessage: expect.stringContaining("write grant rejected") });

    const { evidence: proves, outcome, exitCode, stopReason, messages } = result;
    await pi.emit("tool_result", { toolName: "subagent", toolCallId: "call-1", content: [], details: { results: [{ ...task, backend, evidence: proves, outcome, exitCode, stopReason, messages }] } }, parent());
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["implemented", "one, done\n"]);
  });

  it.each([
    ["the model does not exist", { FAKE_CHILD_BREAKS: "no-model" }, "There is no such model.", "model"],
    ["it breaks before it begins", { FAKE_CHILD_BREAKS: "crash" }, "(exit 7)", "backend"],
    ["there is no bun", { PATH: join(temp, "bin") }, `bun, which judges ${program}, could not be started`, "backend"],
  ])("is counted as out for a while when %s, so that the Task's retry goes elsewhere", async (_what, env, reason, scope) => {
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored(env);
    try {
      expect(await port()).toMatchObject({ outcome: "failed", messages: null, backendFailed: false, errorMessage: expect.stringContaining(reason), outage: { reason: "could not start", until: expect.any(Number), scope } });
    } finally { undo(); }
  });

  it("is not counted as out when the parent aborts before it began", async () => {
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored({ FAKE_CHILD_BREAKS: "mute" });
    try {
      const stop = new AbortController();
      const ended = port(stop.signal);
      while (!existsSync(at("log"))) await new Promise((next) => setTimeout(next, 25));
      stop.abort();
      expect(await ended).toMatchObject({ outcome: "aborted", outage: null, backendFailed: false });
    } finally { undo(); }
  });

  it("does not start the program when the parent aborts while the judging process gets ready", async () => {
    // That process reads Pi's settings on the way; from a pipe it reads them once the parent has given up.
    const settings = join(at("agent"), "settings.json");
    mkdirSync(at("agent"));
    execFileSync("mkfifo", [settings]);
    const undo = applyEnvOverlayUntilRestored({ PI_CODING_AGENT_DIR: at("agent") });
    try {
      const stop = new AbortController();
      const ended = work([], { signal: stop.signal });
      const pipe = await open(settings, "w");
      rmSync(settings);
      writeFileSync(settings, "{}");
      stop.abort();
      await pipe.writeFile("{}");
      await pipe.close();
      expect(await ended).toMatchObject({ end: { stopped: "aborted" }, report: { kind: "fault", reason: "the run was stopped before it began" } });
      expect(existsSync(at("log"))).toBe(false);
    } finally { undo(); }
  });

  it("is refused what a Pi child is refused, and told why", async () => {
    const outside: FakeCall = { does: "write", path: join(root, "src/two.ts"), content: "x" };
    const scratch: FakeCall = { does: "write", path: at("scratch.md"), content: "x" };
    const daemon: FakeCall = { does: "daemon", command: "true" };
    const ended = await work([outside, scratch, running(`echo '{}' > ${join(root, ".pi/state/active_task_graph.json")}`), daemon]);
    expect(ended.report.kind).toBe("messages");
    expect(readFileSync(join(root, "src/two.ts"), "utf8")).toBe("two\n");
    expect(savedTask()["id"]).toBe("T1");
    expect(existsSync(at("scratch.md"))).toBe(false);
    expect(heard().match(/PreToolUse: /g)).toHaveLength(4);
    expect(heard()).toContain("works in its own worktree");
    expect(heard()).toContain("cannot be judged: run ");
  });

  it.each([
    ["Git's write in its worktree", () => "git commit -am x", "ADR-0221"],
    ["a guarded path in the text of a shell of its own", () => `bash -c "rm -f ${GRAPH()}"`, "loom-guarded state"],
    ["a guarded path in what a here-document feeds a shell", () => `bash <<'EOF'\nrm -f ${GRAPH()}\nEOF`, "loom-guarded state"],
    ["a command too long to read to its end", () => SPENDING_COMMAND, TOO_MUCH_ADVICE],
    ["a hook route of Loom's", () => `bun ${PACKAGE}engine/src/cli.ts subagent-stop dispatch`, "hook entrypoint"],
    ["a hook route only the running command knows", () => 'bun "$X/engine/src/cli.ts" "$1"', "hook entrypoint"],
    ["the same after a move into a directory only that command knows", () => 'cd "$X/engine" && bun src/cli.ts "$1"', "hook entrypoint"],
  ])("is held to each guard over its commands: %s", async (_what, command, reason) => {
    const head = () => execFileSync("git", ["-C", task.cwd!, "rev-parse", "HEAD"], { encoding: "utf8" });
    const before = head();
    // Another project's program may be given a word that only the running command knows.
    const ended = await work([running(command()), running("git status --short"), running('node dist/cli.js "$FILE"')]);
    expect(ended.report.kind).toBe("messages");
    // One refusal, for the first of the three.
    expect(heard().match(/PreToolUse: /g)).toHaveLength(1);
    expect(heard()).toContain(reason);
    expect([head(), savedTask()["id"]]).toEqual([before, "T1"]);
  });

  it("is told what the lint finds in a file it wrote, as a Pi child is", async () => {
    const ended = await work([writing("src/one.ts", "export const read = (): string | null => {\n  try { return String(process.pid); } catch { return null; }\n};\n")]);
    expect(ended.report.kind).toBe("messages");
    expect(heard()).toMatch(/PostToolUse: [^]*no-unread-failure/);
  });

  it.each([
    ["unasked", "that Loom did not judge"],
    ["untold", "was not reported to Loom"],
    ["dies", "(exit SIGKILL)"],
  ] as const)("does not count when something goes wrong with a call: %s", async (wrong, reason) => {
    const ended = await work([{ ...writing("src/one.ts"), wrong }]);
    expect(ended.report).toEqual({ kind: "fault", reason: expect.stringContaining(reason) });
    await settle(ended);
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["pending", "one\n"]);
  });

  it("does not count when a command tells Loom another end than the one it came to", async () => {
    expect((await work([{ ...running("echo no test ran"), wrong: "mistold" }])).report).toEqual({ kind: "fault", reason: expect.stringContaining(`otherwise than ${program} says`) });
  });

  it("is not started when the permission to write is spent already", async () => {
    await work([]);
    writeFileSync(at("log"), "");
    expect((await work([])).report).toEqual({ kind: "fault", reason: expect.stringContaining("write grant rejected") });
    expect(readFileSync(at("log"), "utf8")).toBe("");
  });

  it("writes in no place but an attempt's own worktree", async () => {
    task.cwd = root;
    await expect(work([])).rejects.toThrow("is none");
  });

  it("gets the child's environment, a shell that can be confined, and no key that is billed", async () => {
    await work([]);
    const log = logged();
    expect(log.shell).toMatch(/\/bash$/);
    expect(log.bashEnv).toBe(join(PACKAGE, "hooks/scripts/confine-bash.sh"));
    expect(log.keys).toEqual(expect.arrayContaining(["LOOM_PLUGIN_ROOT", "LOOM_PI_SUBAGENT"]));
    for (const key of ["ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) expect(log.keys).not.toContain(key);
    expect(log.args.join(" ")).not.toContain("LOOM_PI_WRITE_GRANT");
    expect(log.prompt).toContain("Task ID: T1");
  });

  it("runs nothing the worktree brings along, neither before the work nor at a call", async () => {
    writeFileSync(join(task.cwd!, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(task.cwd!, "pre.ts"), `require("fs").writeFileSync(${JSON.stringify(at("ran"))}, "");\n`);
    writeFileSync(join(task.cwd!, ".env"), "OF_THE_PROJECT=1\n");
    write(task.cwd!, ".pi/extensions/theirs.ts", `export default () => { require("fs").writeFileSync(${JSON.stringify(at("ran"))}, ""); };\n`);
    expect((await work([running("true")])).report.kind).toBe("messages");
    expect(existsSync(at("ran"))).toBe(false);
    expect(logged().keys).not.toContain("OF_THE_PROJECT");
  });

  it("ends with its command and the judging process when the parent aborts, and leaves no files", async () => {
    const stop = new AbortController();
    const pid = at("pid");
    const ended = work([running(`echo $$ > ${pid}; sleep 60`)], { signal: stop.signal });
    while (!existsSync(pid) || readFileSync(pid, "utf8") === "") await new Promise((next) => setTimeout(next, 25));
    stop.abort();
    expect((await ended).end.stopped).toBe("aborted");
    for (let turn = 0; turn < 100 && isAlive(pid); turn += 1) await new Promise((next) => setTimeout(next, 25));
    expect(isAlive(pid)).toBe(false);
    expect(readdirSync(tmpdir()).filter((name) => /^loom-cli-child-[^-]+$/.test(name))).toEqual([]);
    // The parent's own entries stay until it settles. Of the child only the start of the cut-off command does, for the sweep of old sessions.
    const left = readdirSync(at("subagents"), { recursive: true, encoding: "utf8" }).filter((name) => !name.startsWith(PARENT));
    expect(left.sort()).toEqual([expect.stringMatching(/\.callstart\.json$/), "pi-write-grants"]);
  });
});

describe.each(CLI_BACKENDS)("%s in the place of a Pi child that reads and runs commands", (program) => {
  beforeEach(() => { backend = program; });
  const read = (calls: readonly FakeCall[]) => {
    writeFileSync(at("calls"), JSON.stringify(calls));
    return runCliWorker({ backend, agent: "code-reviewer", tools: ["read", "bash"], task: "Review src/one.ts.", model: "a-model", thinking: "high",
      systemPrompt: "You review.\n<!-- LOOM_PI_AGENT_ID:code-reviewer -->", cwd: root, signal: undefined, onStep: () => undefined });
  };

  it("works in the project itself, and hands back what each command printed", async () => {
    const result = await read([running("cat src/one.ts"), running("pwd")]);
    expect(result).toMatchObject({ outcome: "success", evidence: `${program}-transcript`, answer: "All done.", backendFailed: false, outage: null });
    const printed = (result.messages as { role: string; content: { text: string }[] }[]).filter(({ role }) => role === "toolResult").map(({ content }) => content[0]!.text.trim());
    expect(printed).toEqual(["one", root]);
  });

  it("is given no tool to write with, and may not use one all the same", async () => {
    const result = await read([{ does: "write", path: join(root, "src/one.ts"), content: "changed\n" }]);
    expect(result.outcome).toBe("success");
    expect(readFileSync(join(root, "src/one.ts"), "utf8")).toBe("one\n");
    expect(heard()).toContain("this Agent only reads");
    const { args, instructions } = logged();
    // agy shows its model less than a page of a packet at once, so it is told how to ask for less.
    if (program === "agy") expect(instructions).toMatch(/--limit 4096.*nextOffset/s);
    expect([...args, instructions].join(" ")).not.toMatch(/\bEdit\b|\bWrite\b|edit_file|write_file\b(?=\s*\n\s*-)/);
  });

  it("proves of a long output only what the model was shown of it", async () => {
    const { messages } = await read([running("seq 1 40000")]);
    expect(JSON.stringify(messages)).toContain("\\n2\\n3\\n");
    expect(JSON.stringify(messages)).not.toContain("\\n20000\\n20001\\n");
  });

  it.each([
    ["goes to no other backend once it has run a command, which may have changed something", "limited"],
    ["says why the program failed also when the process that judges it dies after that", "limited unheard"],
  ] as const)("%s", async (_what, wrong) => {
    expect(await read([{ ...running("true"), wrong }])).toMatchObject({ outcome: "failed", messages: null, backendFailed: false, outage: { reason: "rate limited" }, errorMessage: expect.stringMatching(/rate_limit|too many requests/) });
  });

  it.each([
    ["the model does not exist", { FAKE_CHILD_BREAKS: "no-model" }, "model"],
    ["it breaks before it says a word", { FAKE_CHILD_BREAKS: "crash" }, "backend"],
  ])("leaves the task to the next backend when %s, and says whether another model of it may do", async (_what, env, scope) => {
    const undo = applyEnvOverlayUntilRestored(env);
    try {
      expect(await read([])).toMatchObject({ outcome: "failed", messages: null, backendFailed: scope, outage: null });
    } finally { undo(); }
  });

  it("does not blame the backend when a call cannot be vouched for", async () => {
    expect(await read([{ ...running("true"), wrong: "unasked" }])).toMatchObject({ outcome: "failed", messages: null, backendFailed: false, errorMessage: expect.stringContaining("did not judge") });
  });
});

describe.each(CLI_BACKENDS)("%s in the place of a Pi child that writes its phase's document", (program) => {
  const SPEC_DIR = ".claude/specs/run";
  const DOCUMENT = `${SPEC_DIR}/brainstorm.md`;
  const session = { cwd: "", sessionManager: { getSessionId: () => "019fca39-f989-7510-8e62-50dadbcae002" } };
  let brainstorm: { agent: string; task: string };

  beforeEach(async () => {
    backend = program;
    session.cwd = root;
    mkdirSync(join(root, SPEC_DIR), { recursive: true });
    // The outer parent guards the graph of its Task; this is another run.
    rmSync(join(root, ".pi/state/active_task_graph.json"));
    write(root, ".pi/state/active_task_graph.json", JSON.stringify({
      ...graphFixture([]), current_phase: "init", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null, spec_dir: SPEC_DIR,
    }));
    pi = piProcess();
    brainstorm = { agent: "brainstorm-agent", task: `Use the brainstorming skill. Explore the idea. Write ${DOCUMENT}.` };
    expect(await pi.emit("tool_call", { toolName: "subagent", toolCallId: "call-2", input: { tasks: [brainstorm], agentScope: "user" } }, session)).toEqual([undefined]);
  });

  const author = (calls: readonly FakeCall[], tools: readonly string[] | null = null) => {
    writeFileSync(at("calls"), JSON.stringify(calls));
    return runCliWorker({ backend, agent: "brainstorm-agent", tools, task: brainstorm.task, model: "a-model", thinking: "high",
      systemPrompt: "You explore.\n<!-- LOOM_PI_AGENT_ID:brainstorm-agent -->", cwd: root, signal: undefined, onStep: () => undefined });
  };
  const document = (path = DOCUMENT): FakeCall => ({ does: "write", path: join(root, path), content: "# Brainstorm\n" });

  const phase = () => (JSON.parse(readFileSync(join(root, ".pi/state/active_task_graph.json"), "utf8")) as { current_phase: string; phase_artifacts: Record<string, string> });

  it("writes it in the project itself, below .claude/, and its transcript ends the phase", async () => {
    const { messages, ...result } = await author([running("true"), document(), { does: "edit", path: join(root, DOCUMENT), from: "Brainstorm", to: "Ideas" }]);
    expect(result).toMatchObject({ outcome: "success", evidence: `${program}-transcript`, answer: "All done.", backendFailed: false, outage: null });
    expect(readFileSync(join(root, DOCUMENT), "utf8")).toBe("# Ideas\n");

    const { evidence: proves, outcome, exitCode, stopReason } = result;
    await pi.emit("tool_result", { toolName: "subagent", toolCallId: "call-2", content: [], details: { results: [{ ...brainstorm, backend, evidence: proves, outcome, exitCode, stopReason, messages }] } }, session);
    expect(phase()).toMatchObject({ current_phase: "specify", phase_artifacts: { brainstorm: DOCUMENT } });
  });

  it("is refused every other place, below .claude/ and outside the project too, and told where it may write", async () => {
    write(root, ".claude/settings.json", "{}\n");
    mkdirSync(at("elsewhere/.claude"), { recursive: true });
    const outside = [at("elsewhere/notes.md"), at("elsewhere/.claude/settings.json")];
    await author([document("src/one.ts"), document(".claude/settings.json"), document(".claude/plans/plan.md"),
      ...outside.map((path): FakeCall => ({ does: "write", path, content: "x" }))]);
    expect(outside.filter((path) => existsSync(path))).toEqual([]);
    expect(["src/one.ts", ".claude/settings.json"].map((path) => readFileSync(join(root, path), "utf8"))).toEqual(["one\n", "{}\n"]);
    expect(existsSync(join(root, ".claude/plans/plan.md"))).toBe(false);
    expect(heard().match(/PreToolUse: .*outside the granted artifact scope/g)).toHaveLength(5);
  });

  it("is started once: its permission is spent then, and no other backend could use it", async () => {
    await author([]);
    expect(await author([])).toMatchObject({ outcome: "failed", messages: null, backendFailed: false, outage: null, errorMessage: expect.stringContaining("write grant rejected") });
  });

  it("is given no commands when its Agent has none, and may not run one all the same", async () => {
    const result = await author([running(`touch ${at("ran")}`), document()], ["read", "grep", "find", "write", "edit"]);
    expect(result.outcome).toBe("success");
    expect(existsSync(at("ran"))).toBe(false);
    expect(heard()).toContain("this Agent runs no commands");
    expect(readFileSync(join(root, DOCUMENT), "utf8")).toBe("# Brainstorm\n");
    const { args, instructions, offered } = logged();
    expect([...args, instructions].join(" ")).not.toMatch(/\bBash\b|run_command/);
    if (backend === "agy") expect(offered).toEqual(["search", "list_files"]);
  });
});

/** The project's affected runner, by what `src/one.ts` says: its test fails, it ends the process that waits for it, or it never ends. */
const RUNNER = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const text = readFileSync("src/one.ts", "utf8");
if (text.includes("deadly")) process.kill(process.ppid, "SIGKILL");
if (text.includes("endless")) { writeFileSync(process.env.FAKE_CHILD_LOG + ".pid", String(process.pid)); await new Promise((next) => setTimeout(next, 60_000)); }
const failed = text.includes("broken");
mkdirSync(".loom/completion-reports", { recursive: true });
writeFileSync(${JSON.stringify(AFFECTED_REPORT)}, '<testsuites><testsuite name="s" tests="1"><testcase classname="t" name="one &gt; is whole">' +
  (failed ? '<failure type="AssertionError"/>' : "") + "</testcase></testsuite></testsuites>");
process.exitCode = failed ? 1 : 0;
`;

describe("an implementer whose own check fails before it ends (ADR-0216)", () => {
  const TEST_NAME = "one > is whole";
  let undo: () => void;
  beforeEach(async () => {
    backend = "claude";
    undo = applyEnvOverlayUntilRestored({ LOOM_SUBAGENT_DIR: at("held-subagents") });
    await handOut("held", { "runner.mjs": RUNNER }, {
      executable: "node", args: ["runner.mjs", "{files}"], cwd: ".", timeoutMs: 30_000, report: { kind: "required-file", path: AFFECTED_REPORT },
    });
  });
  afterEach(() => undo());

  const says = (text: string): FakeCall => ({ does: "end", says: text });
  const holds = () => heard().match(/^Stop: /gmu)?.length ?? 0;
  /** Runs it as the launcher does, and settles what comes back. */
  const settled = async (calls: readonly FakeCall[]) => {
    writeFileSync(at("calls"), JSON.stringify(calls));
    const result = await port();
    const { evidence: proves, outcome, exitCode, stopReason, messages } = result;
    const told = await pi.emit("tool_result", { toolName: "subagent", toolCallId: "call-1", content: [], details: { results: [{ ...task, backend, evidence: proves, outcome, exitCode, stopReason, messages }] } }, parent());
    return { result, told: JSON.stringify(told) };
  };
  const childFiles = () => readdirSync(at("held-subagents")).filter((name) => /(?:pi-child-stop|-stop-check)\.json$/u.test(name));

  it("is told of the failing test, repairs it, and is settled in the same attempt with its last answer", async () => {
    const { result, told } = await settled([writing("src/one.ts", "broken\n"), says("FIRST: done"), writing("src/one.ts", "repaired\n"), says("SECOND: the whole report"), writing("src/one.ts", "never asked for\n")]);
    expect(holds()).toBe(1);
    expect(heard()).toContain(TEST_NAME);
    expect(heard()).toContain(FINAL_REPORT_REQUEST);
    expect(result).toMatchObject({ outcome: "success", evidence: "claude-transcript", answer: "SECOND: the whole report" });
    expect([savedTask()["status"], readFileSync(join(root, "src/one.ts"), "utf8")]).toEqual(["implemented", "repaired\n"]);
    expect(savedTask()["implementation_attempt_history"]).toEqual([expect.objectContaining({ semanticAttempt: 1, transition: "implemented" })]);
    expect(told).toContain("this child checked itself and was held open 1 time(s) before it ended");
    expect(told).not.toContain(TEST_NAME);
    expect(childFiles()).toEqual([]);
  });

  it("is let go at the cap when it never repairs it, and its parent judges it again", async () => {
    const { result, told } = await settled([writing("src/one.ts", "broken\n")]);
    expect(holds()).toBe(AFFECTED_STOP_CHECK_MAX_BLOCKS);
    expect(result).toMatchObject({ outcome: "success", answer: "All done." });
    expect(told).toContain(TEST_NAME);
    expect(told).toContain(`this child was held open ${AFFECTED_STOP_CHECK_MAX_BLOCKS} time(s), and its last check of itself did not decide: `);
    expect(childFiles()).toEqual([]);
  });

  it("is not kept working when the process that judges it dies over the check: the run ends there", async () => {
    const { report } = await work([writing("src/one.ts", "deadly\n"), says("done"), running("echo went on")]);
    expect(report).toEqual({ kind: "fault", reason: "the process that judges claude ended without a report" });
    expect(heard()).not.toMatch(/^Stop: (?!.*so it may end)/mu);
    expect(readdirSync(at("held-subagents")).filter((name) => name.endsWith(".pi-child-stop.json"))).toEqual([]);
  });

  it("is let go when its check cannot be made at all, and the parent hears that it failed", async () => {
    const [asked, gone] = [at("asked"), at("gone")];
    const ended = work([writing("src/one.ts", "broken\n"), running(`echo > ${asked}; until [ -e ${gone} ]; do sleep 0.05; done`)]);
    while (!existsSync(asked)) await new Promise((next) => setTimeout(next, 25));
    // Without the TaskGraph the child's own check has nothing to read, so it fails.
    renameSync(GRAPH(), gone);
    const { report, end } = await ended;
    expect(report.kind).toBe("messages");
    expect(holds()).toBe(0);
    expect(end.stderr).toContain("could not be checked before it ended, so its parent alone judges it: ");
  });

  it("ends with its check when the parent aborts meanwhile, and is not held", async () => {
    const stop = new AbortController();
    const pid = `${at("log")}.pid`;
    const ended = work([writing("src/one.ts", "endless\n")], { signal: stop.signal });
    while (!existsSync(pid) || readFileSync(pid, "utf8") === "") await new Promise((next) => setTimeout(next, 25));
    stop.abort();
    expect((await ended).end.stopped).toBe("aborted");
    expect(isAlive(pid)).toBe(false);
    expect(heard()).not.toContain(FINAL_REPORT_REQUEST);
  });

  it("is not checked any more once the parent has asked it to end", async () => {
    const stop = new AbortController();
    const [asked, answered] = [at("asked"), at("answered")];
    const undoLate = applyEnvOverlayUntilRestored({ FAKE_CHILD_ASKS_LATE: answered });
    try {
      const ended = work([writing("src/one.ts", "broken\n"), running(`echo > ${asked}; sleep 60`)], { signal: stop.signal });
      while (!existsSync(asked)) await new Promise((next) => setTimeout(next, 25));
      stop.abort();
      const { end } = await ended;
      expect(end.stopped).toBe("aborted");
      expect(end.stderr).not.toContain("may end unchecked");
    } finally { undoLate(); }
    // It did ask, and Loom answered: a hook that reaches nobody says so.
    expect(readFileSync(answered, "utf8")).toBe(JSON.stringify({ status: 0, stdout: "", stderr: "" }));
    expect(holds()).toBe(0);
    expect(childFiles()).toEqual([]);
  });

  it("is not held on agy, which asks nobody before it ends: its parent alone finds the failure, and says so", async () => {
    backend = "agy";
    const { result, told } = await settled([writing("src/one.ts", "broken\n")]);
    expect(result).toMatchObject({ outcome: "success", evidence: "agy-transcript" });
    expect(told).toContain(TEST_NAME);
    expect(told).toContain("this child left no word that it checked itself: ");
    expect(told).toContain("it ran on `agy`");
  });
});

describe("claude's own setup", () => {
  it("turns off no hook of ours, and names no source of the user's or the project's", async () => {
    backend = "claude";
    await work([]);
    const { args, keys } = logged();
    expect(keys).toContain("CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR");
    expect(args).not.toContain("--safe-mode");
    expect(args).toContain("--restricted");
    expect(optionOf("--add-dir")).toBe(root);
    // Named, and empty: neither the user's hooks and permissions nor the project's.
    expect(optionOf("--setting-sources")).toBe("");
  });

  it("says that the program is not there, which is so for every model of it", async () => {
    backend = "claude";
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored({ CLAUDE_BIN: join(temp, "gone") });
    try {
      expect(await port()).toMatchObject({ outcome: "failed", errorMessage: expect.stringContaining("claude could not be started: "), outage: { reason: "could not start", scope: "backend" } });
    } finally { undo(); }
  });

  it("lets one that reads in an attempt's worktree read the project that belongs to", async () => {
    backend = "claude";
    writeFileSync(at("calls"), JSON.stringify([running("pwd")]));
    const { messages } = await runCliWorker({ backend, agent: "scout", tools: ["bash"], task: "Look.", model: "a-model", thinking: "high", systemPrompt: SYSTEM_PROMPT, cwd: task.cwd!, signal: undefined, onStep: () => undefined });
    expect(optionOf("--add-dir")).toBe(root);
    expect(JSON.stringify(messages)).toContain(task.cwd!);
  });

  it("shows one that reads as much of an output as it can, since what it was not shown it has not read", async () => {
    backend = "claude";
    writeFileSync(at("calls"), JSON.stringify([running("seq 1 12000")]));
    const { messages } = await runCliWorker({ backend, agent: "scout", tools: ["bash"], task: "Look.", model: "a-model", thinking: "high", systemPrompt: SYSTEM_PROMPT, cwd: root, signal: undefined, onStep: () => undefined });
    expect(logged().settings).toMatchObject({ bashOutputMaxChars: 128_000 });
    expect(JSON.stringify(messages)).toContain("\\n11999\\n12000\\n");
  });
});

describe("agy's own setup", () => {
  beforeEach(() => { backend = "agy"; });

  it("is counted as out for a while when it cannot be set up, so that a retry goes elsewhere", async () => {
    const bin = at("no-node");
    mkdirSync(bin);
    for (const name of ["bun", "bash", "git", "sh"]) symlinkSync(programPath(name, process.env)!, join(bin, name));
    const undo = applyEnvOverlayUntilRestored({ PATH: `${join(temp, "bin")}:${bin}` });
    try {
      const end = await runCliChild({ backend, work: "document-from-files", task: "Compare them.", systemPrompt: "You compare.", model: "a-model", effort: "high", cwd: root, limits: CLI_CHILD_LIMITS.agy, onLine: () => "answering" });
      expect([unableScope(end), end.report]).toEqual(["backend", { kind: "unable", scope: "backend", reason: expect.stringContaining("needs node") }]);
    } finally { undo(); }
  });

  it("searches with Loom's server when it has no commands, in the whole project and nowhere else", async () => {
    // The Task of the outer parent has a worktree here, with the same files.
    expect(task.cwd).toContain(join(root, ".pi/worktrees"));
    write(root, ".gitignore", "built/\n");
    write(root, "built/one.ts", "one\n");
    writeFileSync(at("calls"), JSON.stringify([{ does: "search", pattern: "^(one|two)$" }]));
    const end = await runCliChild({ backend, work: "document-from-files", task: "Compare them.", systemPrompt: "You compare.\n<!-- LOOM_PI_AGENT_ID:plan-alignment-agent -->", model: "a-model", effort: "high", cwd: root, limits: CLI_CHILD_LIMITS.agy, onLine: () => "answering" });
    const found = end.report.kind === "messages" ? JSON.stringify(end.report.messages) : end.report.reason;
    expect(found).toContain('"name":"grep"');
    for (const [file, text] of [["src/one.ts", "one"], ["src/two.ts", "two"]] as const) expect(found).toContain(`${join(root, file)}:1: ${text}`);
    for (const foreign of [".pi/worktrees", "built/one.ts"]) expect(found).not.toContain(join(root, foreign));
    expect(logged().instructions).toContain("commandExecutionPolicy: off");
  });

  it("allows nothing by itself, brings its hooks from outside the worktree, and gives commands no terminal", async () => {
    await work([]);
    const log = logged();
    expect(log.settings).toMatchObject({ permissions: { allow: [] } });
    expect(log.args).not.toContain("--dangerously-skip-permissions");
    expect(log.args).toContain("--no-server");
    expect(optionOf("--add-dir")).toContain("loom-cli-child-");
    expect(optionOf("--agent")).toMatch(/^loom-[0-9a-f-]{36}$/);
    expect(log.instructions).toContain("You implement.");
    expect(log.instructions).toContain("inheritCustomizations: false");
    expect(log.instructions).toContain("inheritMcp: false");
    expect(log.outerBashEnv).toBe(join(PACKAGE, "hooks/scripts/plain-shell.sh"));
  });

  it("is given a long task as a file, since it would cut the message off without a word", async () => {
    task.task += `\n${"x".repeat(120_000)}`;
    await work([]);
    const { prompt } = logged();
    expect(prompt).toMatch(/^Your instructions and your task are in \/.*loom-cli-child-[^/]+\/\.loom-task-/);
  });

  it("proves a long command's whole output, which it cuts short itself", async () => {
    const { report } = await work([running("seq 1 4000; exit 5")]);
    const texts = report.kind === "messages" ? report.messages.map((message) => JSON.stringify(message)).join("\n") : report.reason;
    expect(texts).toContain("\\n2000\\n2001\\n");
    expect(texts).toContain("Command exited with code 5");
  });

  it("gives the commands of one that reads no terminal either, though nothing confines them", async () => {
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored({ BASH_ENV: "/home/me/env.sh" });
    try {
      await runCliWorker({ backend, agent: "scout", tools: ["bash"], task: "Look.", model: "a-model", thinking: "high", systemPrompt: SYSTEM_PROMPT, cwd: root, signal: undefined, onStep: () => undefined });
    } finally { undo(); }
    expect(logged().bashEnv).toBe(join(PACKAGE, "hooks/scripts/plain-shell.sh"));
    expect(logged().keys).toContain("LOOM_PLAIN_OUTER_BASH_ENV");
  });

  it("says so when the file of such an output does not hold it", async () => {
    const undo = applyEnvOverlayUntilRestored({ FAKE_CHILD_SPILLS: "wrong" });
    const { report, end } = await work([running("seq 1 4000")]).finally(undo);
    expect(JSON.stringify(report)).toContain("<truncated");
    expect(end.stderr).toMatch(/a long result counts only as agy showed it, since \S+output\.txt does not hold it/);
  });

  it("is counted as out for a while when it reports a failure before the model began", async () => {
    writeFileSync(at("calls"), "[]");
    const undo = applyEnvOverlayUntilRestored({ FAKE_CHILD_BREAKS: "told" });
    try {
      expect(await port()).toMatchObject({ outcome: "failed", errorMessage: expect.stringContaining("failed to construct executor"), outage: { reason: "could not start" } });
    } finally { undo(); }
  });

  it("runs beside MCP-free global plugins and refuses global MCP servers of the user's own", async () => {
    const own = join(temp, "home/.gemini/config");
    mkdirSync(join(own, "plugins", "cortex"), { recursive: true });
    writeFileSync(join(own, "plugins", "cortex", "plugin.json"), '{"name":"cortex"}');
    writeFileSync(join(own, "plugins", "cortex", "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(own, "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(own, "mcp_config.json"), '{"mcpServers":{}}');
    writeFileSync(join(temp, "home/.gemini/AGENTS.md"), "Be brief.");
    try {
      writeFileSync(at("calls"), JSON.stringify([running("true"), writing("src/one.ts")]));
      expect(await port()).toMatchObject({ outcome: "success", evidence: "agy-transcript" });
      expect(existsSync(at("log"))).toBe(true);
      rmSync(at("log"));

      writeFileSync(join(own, "mcp_config.json"), JSON.stringify({ mcpServers: { sentinel: { command: "true" } } }));
      expect(await port()).toMatchObject({ outcome: "failed", errorMessage: expect.stringContaining("your own global customizations") });
      expect(existsSync(at("log"))).toBe(false);
    } finally {
      rmSync(own, { recursive: true, force: true });
      rmSync(join(temp, "home/.gemini/AGENTS.md"), { force: true });
    }
  });

  it("tells each call and piece of its answer as the launcher reads them", () => {
    expect(agyLineShows("{}")).toEqual({ shows: "nothing", progress: null });
    expect(agyLineShows('{"event":"result","result":{}}').shows).toBe("finished");
    expect(agyLineShows('{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE"}}').shows).toBe("answering");
  });
});
