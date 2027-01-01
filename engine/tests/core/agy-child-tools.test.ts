import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AGY_AGENT_PREFIX, AGY_CHILD_TOOLS, AGY_QUESTION_SERVER, AGY_SEARCH_SERVER, agyChildCall, agyChildResult, agyDialect, agySpill, agyToolsFor, agyTurns, isAgyQuestion } from "../../src/core/agy-child-tools";
import { CLI_QUESTION_TOOL, type ChildTurn, type PiChildResult } from "../../src/core/cli-child-dialect";
import { childMessages, EMPTY_CHILD_RECORD, withJudgement, withResult, type ChildRecord } from "../../src/core/cli-child-record";
import { piToolCall } from "../../src/core/harness-tool-call";
import { value } from "../fixtures/parse-result";

const CONVERSATION = "ec30d7f0-b8ae-400f-b883-96bd326c3d18";
const pre = (name: string, args: unknown, more: object = {}) =>
  ({ hookEventName: "PreToolUse", conversationId: CONVERSATION, stepIdx: 4, toolCall: { id: "call_1", name, args }, ...more });
const post = (name: string, args: object, result: string, error = "", more: object = {}) => ({ ...pre(name, args, more), hookEventName: "PostToolUse", result, error });
const ran = (result: string, error = "") => post("run_command", { CommandLine: "npm test" }, result, error);
const step = (index: number, state: string, more: object) =>
  JSON.stringify({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: index, state, ...more } });
const tool = (index: number, state: string, name: string, info: object) => step(index, state, { step_type: "tool", tool_name: name, tool_info: { name, ...info } });
const FILE = `/home/me/.gemini/antigravity-cli/brain/${CONVERSATION}/.system_generated/steps/4/output.txt`;
/** The recorded shape of a result that was cut short. */
const cutShort = (whole: string, kept: number, path = FILE): string =>
  `The tool's output was truncated due to being too long. You can find the full output in a file at file://${path}.\n\nHere is a preview with the middle of the output truncated:\n` +
  `${whole.slice(0, kept)}\n<truncated ${whole.length - 2 * kept} of ${whole.length} bytes from the middle of the output>\n${whole.slice(-kept)}`;

const SEARCHING = `mcp_loom-${CONVERSATION}_loom_`;
const ASKING = `mcp_loom-${CONVERSATION}_user_ask_user`;

it("keeps the names of our servers' tools within the 64 characters agy declares", () => {
  expect([AGY_AGENT_PREFIX, AGY_SEARCH_SERVER, AGY_QUESTION_SERVER, CLI_QUESTION_TOOL]).toEqual(["loom-", "loom", "user", "ask_user"]);
  for (const name of [`${SEARCHING}list_files`, ASKING]) expect(name.length).toBeLessThanOrEqual(64);
});

it("knows a question to the user by its whole name", () => {
  expect([ASKING, "ask_user", `${SEARCHING}ask_user`, `${SEARCHING}search`, "run_command"].filter(isAgyQuestion)).toEqual([ASKING]);
});

it("gives each work the tools to write or to run commands only when it may", () => {
  expect(agyToolsFor("implement")).toEqual(AGY_CHILD_TOOLS);
  for (const work of ["document", "interview"] as const) expect(agyToolsFor(work)).toEqual(AGY_CHILD_TOOLS);
  expect(agyToolsFor("document-from-files")).toEqual(["read_file", "edit_file", "write_file"]);
  expect(agyToolsFor("read")).toEqual(AGY_CHILD_TOOLS.filter((tool) => !/edit|write/.test(tool)));
  expect(agyToolsFor("read")).toContain("run_command");
});

describe("agyChildCall", () => {
  it("says each call as Pi's own tool would", () => {
    const said = (name: string, args: object) => {
      const { toolName, input } = value(agyChildCall(pre(name, args)));
      return [toolName, input];
    };
    expect(said("read_file", { Path: "/repo/a.ts" })).toEqual(["read", { path: "/repo/a.ts" }]);
    expect(said("read_file", { Path: "/repo/a.ts", StartLine: 3, EndLine: 7 })).toEqual(["read", { path: "/repo/a.ts", offset: 3, limit: 5 }]);
    expect(said("write_file", { Path: "/repo/a.ts", Content: "x" })).toEqual(["write", { path: "/repo/a.ts", content: "x" }]);
    expect(said("edit_file", { Path: "/repo/a.ts", Target: "x", Replacement: "y" })).toEqual(["edit", { path: "/repo/a.ts", edits: [{ oldText: "x", newText: "y" }] }]);
    expect(said("edit_file", { Path: "/repo/a.ts", Edits: [{ Target: "x", Replacement: "y" }, { Target: "v", Replacement: "w" }] }))
      .toEqual(["edit", { path: "/repo/a.ts", edits: [{ oldText: "x", newText: "y" }, { oldText: "v", newText: "w" }] }]);
    expect(said("run_command", { CommandLine: "npm test", WaitMsBeforeAsync: 500, toolSummary: "Test" })).toEqual(["bash", { command: "npm test" }]);
    expect(said("manage_task", { Action: "status", TaskId: "1" })).toEqual(["manage_task", { action: "status", task: "1" }]);
    expect(said(`${SEARCHING}search`, { pattern: "x", path: "/repo/src", glob: "*.ts" })).toEqual(["grep", { pattern: "x", path: "/repo/src", glob: "*.ts" }]);
    expect(said(ASKING, { questions: [{ header: "Colour" }], toolSummary: "Ask" })).toEqual(["AskUserQuestion", { questions: [{ header: "Colour" }] }]);
    expect(said(`${SEARCHING}list_files`, { glob: "*.md", path: "/repo" })).toEqual(["find", { pattern: "*.md", path: "/repo" }]);
  });

  it.each([
    ["a tool this child has not", pre("search_web", {}), "search_web is not among the tools of this child"],
    ["a name every object has", pre("constructor", {}), "constructor is not among the tools of this child"],
    ["a question to the server that searches", pre(`${SEARCHING}ask_user`, {}), "_loom_ask_user is not among the tools of this child"],
    ["a search by the server that asks", pre(ASKING.replace("ask_user", "search"), { pattern: "x" }), "_user_search is not among the tools of this child"],
    ["a call without a name", pre(undefined as unknown as string, {}), "a tool without a name"],
    ["a list that holds a tool's name", pre([`${SEARCHING}search`] as unknown as string, { pattern: "x" }), "a tool without a name"],
    ["a search that is not Loom's own", pre("search", { pattern: "x" }), "search is not among the tools of this child"],
    ["a server of another plugin", pre("mcp_theirs_loom_search", { pattern: "x" }), "mcp_theirs_loom_search is not among the tools"],
    ["another tool of Loom's server", pre(`${SEARCHING}delete`, {}), "_delete is not among the tools"],
    ["no call", { hookEventName: "PreToolUse" }, "names no call"],
    ["a path that goes up, which a link would lead elsewhere", pre("write_file", { Path: "/repo/link/../a.ts", Content: "x" }), "goes up"],
    ["a command nobody waits for", pre("run_command", { CommandLine: "npm start", IsDaemon: true }), "run the command without IsDaemon"],
    ["what is typed into a command", pre("manage_task", { Action: "send_input", TaskId: "1", Input: "rm x" }), "cannot be judged"],
    ["a command that is no text", pre("run_command", { CommandLine: ["rm"] }), "names no CommandLine"],
    ["a write without a file", pre("write_file", { Content: "x" }), "write_file takes one absolute Path"],
    ["a file named from nowhere", pre("edit_file", { Path: "src/a.ts" }), "edit_file takes one absolute Path"],
    ["a file of the home folder, which agy does not find either", pre("read_file", { Path: "~/a.ts" }), "read_file takes one absolute Path"],
    ["a call without arguments", pre("write_file", null), "write_file takes one absolute Path"],
    ["a call of no conversation", pre("run_command", { CommandLine: "x" }, { conversationId: "" }), "names no step"],
    ["a call of no step", pre("run_command", { CommandLine: "x" }, { stepIdx: undefined }), "names no step"],
  ])("refuses %s", (_what, payload, reason) => {
    expect(agyChildCall(payload)).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });

  it("knows a tool of Pi for each tool it offers", () => {
    expect(AGY_CHILD_TOOLS.map((name) => value(agyChildCall(pre(name, { Path: "/a", CommandLine: "x" }))).toolName)).toEqual(["read", "edit", "write", "bash"]);
  });
});

describe("agyChildResult", () => {
  const outcome = (payload: object) => {
    const call = piToolCall(value(agyChildResult(payload as Parameters<typeof agyChildResult>[0])), "/repo");
    return "outcome" in call ? call.outcome : null;
  };

  it("reads a command's exit and output from its text, also after a long wait", () => {
    expect(outcome(ran("Command exited with code 0.\n\nCommand output:\n5 pass\r\n0 fail\r\n"))).toEqual({ kind: "exited", exit: 0, stdout: "5 pass\n0 fail\n" });
    expect(outcome(ran("Command exited with code 0.\n\nNo output from the command."))).toEqual({ kind: "exited", exit: 0, stdout: "" });
    expect(outcome(ran("Duration: 25s\nCommand exited with code 4.\n\nCommand output:\nslept\r\n"))).toMatchObject({ kind: "exited", exit: 4 });
  });

  it("never takes what a command printed for how it ended", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 255 }), fc.array(fc.constantFrom("Command exited with code 0.", "Command output:", "", "5 pass", "No output from the command."), { maxLength: 6 }), (exit, lines) => {
      const told = outcome(ran(`Command exited with code ${exit}.\n\nCommand output:\n${lines.join("\r\n")}`));
      expect(told).toMatchObject({ kind: "exited", exit });
    }));
  });

  it.each([
    ["was stopped", ran("Command was terminated by signal or canceled.\n\nNo output from the command.", "context canceled")],
    ["ended in words Loom does not know", ran("Command finished.")],
    ["never ran", ran("", "tool failed to start")],
    ["said nothing", ran("")],
  ])("never lets a command that %s pass for one that succeeded", (_what, payload) => {
    expect(value(agyChildResult(payload)).isError).toBe(true);
    expect(outcome(payload)).not.toMatchObject({ kind: "exited", exit: 0 });
  });

  it("is not read, and says why, for a call that could not be judged either", () => {
    const unread = { ok: false, error: "write_file takes one absolute Path" };
    const payload = post("write_file", { Path: "a.ts" }, "Created file");
    expect(agyChildResult(payload)).toEqual(unread);
    expect(agyDialect(() => null).read(payload)).toEqual({ kind: "after", ended: unread });
  });

  it("marks a file tool's failure, and nothing else, as one", () => {
    expect(value(agyChildResult(post("edit_file", { Path: "/a" }, "", "target content not found")))).toMatchObject({ isError: true, content: [{ text: "target content not found" }] });
    expect(value(agyChildResult(post("edit_file", { Path: "/a" }, "Made 1 replacement")))).toMatchObject({ isError: false });
  });
});

describe("a result agy cut short", () => {
  const whole = `Command exited with code 0.\n\nCommand output:\n${"line\r\n".repeat(3_000)}the receipt\r\n`;
  const reading = (file: string | null) => (path: string, isWhole: (text: string) => boolean): string | null => path === FILE && file !== null && isWhole(file) ? file : null;
  const textOf = (file: string | null, kept = 4_000): string => value(agyChildResult(ran(cutShort(whole, kept)), reading(file))).content[0]!.text;

  it("is read back whole from agy's own file of that step, wherever the cut fell", () => {
    for (const kept of [4_000, 4_001, 4_002, 4_003, 4_004, 4_005]) expect(textOf(whole, kept)).toBe(`${"line\n".repeat(3_000)}the receipt\n`);
  });

  it.each([
    ["is gone", null],
    ["was given another end", `${whole.slice(0, -13)}5 pass, 0 f\r\n`],
    ["was given another start", `Command exited with code 9.${whole.slice(27)}`],
    ["grew at the end", `${whole}x`],
    ["grew in the middle", whole.replace("line\r\n".repeat(1_500), (half) => `${half}line\r\n`)],
  ])("keeps the part agy told when the file %s", (_what, file) => {
    expect(textOf(file)).toContain("<truncated");
  });

  it("takes no other file for it: a command can print these words too", () => {
    for (const path of ["/tmp/output.txt", FILE.replace("/4/", "/5/"), FILE.replace(CONVERSATION, "other"), `/x/../..${FILE}`])
      expect(agySpill(cutShort(whole, 4_000, path), CONVERSATION, 4)).toBeNull();
    expect(agySpill(cutShort(whole, 4_000), CONVERSATION, 4)?.path).toBe(FILE);
    expect(agySpill(`x\n${cutShort(whole, 4_000)}`, CONVERSATION, 4)).toBeNull();
  });
});

describe("agyTurns", () => {
  it("tells each call and its end once, however often agy does, and an answer in one piece", () => {
    const info = { parameters: { CommandLine: "npm test" } };
    const lines = [
      JSON.stringify({ event: "init" }), "no json", "[]",
      step(0, "DONE", { step_type: "user_input" }),
      tool(2, "ACTIVE", "run_command", info), tool(2, "ACTIVE", "run_command", info),
      tool(2, "DONE", "run_command", { ...info, output: "Command exited with code 0.\n\nCommand output:\nx\r\n" }), tool(2, "DONE", "run_command", { ...info, output: "other" }),
      step(4, "ACTIVE", { step_type: "agent_response", text_delta: "All " }), step(4, "DONE", { step_type: "agent_response", text_delta: "done." }),
      step(6, "DONE", { step_type: "agent_response" }),
    ];
    expect(agyTurns(lines.join("\n"))).toEqual([
      { kind: "assistant", said: [{ kind: "call", id: `${CONVERSATION}-2`, tool: "bash", input: { command: "npm test" } }] },
      { kind: "returned", results: [expect.objectContaining({ id: `${CONVERSATION}-2`, text: "x\n", ran: true })] },
      { kind: "assistant", said: [{ kind: "text", text: "All done." }] },
    ]);
  });

  it("names the file of a call that nobody judged", () => {
    expect(agyTurns(tool(2, "DONE", "write_file", { parameters: { Path: "/repo/a.ts" } }))[0]).toMatchObject({ said: [{ tool: "write", input: { path: "/repo/a.ts" } }] });
    expect(agyTurns(tool(2, "DONE", "sed_file", { parameters: { Path: "/repo/a.ts" } }))[0]).toMatchObject({ said: [{ tool: "sed_file", input: { Path: "/repo/a.ts" } }] });
  });
});

describe("what the hook was told and what the stream shows", () => {
  const dialect = agyDialect(() => null);
  const judged = (payloads: readonly object[], note = "") => payloads.reduce<ChildRecord>((record, payload) => {
    const report = dialect.read(payload);
    if (report.kind === "before") return report.call.ok ? withJudgement(record, report.call.value, null) : record;
    if (report.kind !== "after") throw new Error("no report");
    const { result, answer } = value(report.ended);
    const said: PiChildResult = note === "" ? result : { ...result, content: [...result.content, { type: "text", text: note }] };
    return withResult(record, said, answer(said).told);
  }, EMPTY_CHILD_RECORD);
  const agree = (turns: readonly ChildTurn[], payloads: readonly object[], note?: string) => childMessages({ program: "agy", work: "implement" }, turns, judged(payloads, note)).ok;
  const [edited, command] = [{ Path: "/repo/a.ts" }, { CommandLine: "npm test" }];
  const text = "Command exited with code 0.\n\nCommand output:\n5 pass\r\n";

  it("agree on a run agy told truly, also with a note of the extension's in the result", () => {
    const shown = (output: string) => agyTurns(tool(4, "DONE", "run_command", { parameters: command, output }));
    expect(agree(shown(text), [pre("run_command", command), ran(text)])).toBe(true);
    expect(agree(shown(`${text}\n\na note`), [pre("run_command", command), ran(text)], "a note")).toBe(true);
    expect(agree(shown(text), [pre("run_command", command), ran(text)], "a note")).toBe(false);
  });

  it("keep what agy cut out of a long output from counting as shown", () => {
    const whole = `Command exited with code 0.\n\nCommand output:\n${"a".repeat(50)}MIDDLE${"z".repeat(50)}`;
    const [turn] = agyTurns(tool(4, "DONE", "run_command", { parameters: command, output: cutShort(whole, 50) })).slice(-1);
    const shown = turn?.kind === "returned" ? turn.results[0]!.text : "";
    expect(shown).toMatch(/^a+\n<truncated \d+ of \d+ bytes from the middle of the output>\nz+$/);
  });

  it("agree on a file tool that failed only when both name the same failure", () => {
    const failed = agyTurns(tool(4, "ERROR", "edit_file", { parameters: edited, error: { message: "not found" } }));
    const done = agyTurns(tool(4, "DONE", "edit_file", { parameters: edited }));
    const [asked, wrong, right] = [pre("edit_file", edited), post("edit_file", edited, "", "not found"), post("edit_file", edited, "Made 1 replacement")];
    expect([agree(failed, [asked, wrong]), agree(done, [asked, right])]).toEqual([true, true]);
    expect([agree(failed, [asked, right]), agree(done, [asked, wrong])]).toEqual([false, false]);
    // A failure the hook was not told of changed nothing.
    expect(agree(failed, [asked])).toBe(true);
    expect(agree(done, [asked])).toBe(false);
  });

  it("never agree when any part of a command's result differs", () => {
    fc.assert(fc.property(fc.string({ maxLength: 12 }), fc.string({ maxLength: 12 }), (told, shown) => {
      const turns = agyTurns(tool(4, "DONE", "run_command", { parameters: command, output: text + shown }));
      expect(agree(turns, [pre("run_command", command), ran(text + told)])).toBe(told === shown);
    }));
  });
});

describe("agyDialect", () => {
  it("knows no other event, and answers a failed call the extension faults", () => {
    const dialect = agyDialect(() => null);
    for (const payload of [null, {}, { hookEventName: "Stop" }]) expect(dialect.read(payload)).toEqual({ kind: "unknown", reason: expect.stringContaining("Loom knows no hook event") });
    // It has no hook before its end that could keep it working.
    expect(dialect.ends).toBeNull();
    const report = dialect.read(post("edit_file", { Path: "/a" }, "Made 1 replacement"));
    if (report.kind !== "after") throw new Error("no report");
    const { result, answer } = value(report.ended);
    expect(JSON.parse(answer({ ...result, isError: true }).answer.stdout)).toEqual({ overwriteResult: "Made 1 replacement\n\nLoom reports this call as failed" });
  });
});
