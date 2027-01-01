import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { parseClaudeTurn } from "../../src/core/claude-child-tools";
import { toldEnd, type ChildTurn, type PiChildCall, type PiChildResult } from "../../src/core/cli-child-dialect";
import { childMessages, EMPTY_CHILD_RECORD, isUnjudged, judgedMessages, mayWrite, unexpectedResult, withFault, withJudgement, withResult, type ChildRecord, type JudgedRun } from "../../src/core/cli-child-record";
import { parsePiMessages, piTranscriptToolCalls, piWriteTargets } from "../../../pi/transcript-adapter";
import { value } from "../fixtures/parse-result";

const RUN: JudgedRun = { program: "claude", work: "implement" };
const call = (id: string, command = "npm test"): PiChildCall => ({ type: "tool_call", toolName: "bash", toolCallId: id, input: { command } });
const result = (id: string, text = "ok", isError = false, command = "npm test"): PiChildResult =>
  ({ type: "tool_result", toolName: "bash", toolCallId: id, input: { command }, content: [{ type: "text", text }], isError, details: undefined });
const made = (id: string, tool = "Bash", input: object = { command: "npm test" }): ChildTurn => value0(parseClaudeTurn(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: tool, input }] } })));
/** `response` is the tool's own result, which claude prints beside the text the model reads. */
const returned = (id: string, text: string, is_error?: boolean, response: unknown = text): ChildTurn => value0(parseClaudeTurn(JSON.stringify({ type: "user", tool_use_result: response, message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error }] } })));
const value0 = <T,>(turn: T | null): T => { if (turn === null) throw new Error("no turn"); return turn; };
const ended = (record: ChildRecord, id: string, text = "ok", failed = false): ChildRecord => withResult(record, result(id, text, failed), toldEnd(failed, text));
const allowed = (id: string): ChildRecord => withJudgement(EMPTY_CHILD_RECORD, call(id), null);

describe("the record of judged calls", () => {
  it("takes a result only of a call that was allowed, runs still, and is the same", () => {
    const record = allowed("a");
    expect(isUnjudged(record, call("a"))).toBe(false);
    expect(isUnjudged(record, call("b"))).toBe(true);
    expect(unexpectedResult(record, result("a"))).toBeNull();
    expect(unexpectedResult(record, result("b"))).toContain("was allowed");
    expect(unexpectedResult(record, result("a", "ok", false, "true"))).toContain("not the bash call");
    expect(unexpectedResult(ended(record, "a"), result("a"))).toContain("ended already");
    expect(unexpectedResult(withJudgement(EMPTY_CHILD_RECORD, call("a"), "no"), result("a"))).toContain("was allowed");
  });
});

describe("mayWrite", () => {
  const act = (toolName: string, input: Record<string, unknown> = { path: "/repo/.claude/specs/a.md", content: "x" }) => ({ toolName, input });
  const judged = (toolName: string, refusal: string | null = null) => withJudgement(EMPTY_CHILD_RECORD, { type: "tool_call", toolCallId: "w", ...act(toolName) }, refusal);

  it("holds for a write that was allowed and has not ended, and for that write alone", () => {
    for (const tool of ["write", "edit"]) expect(mayWrite(judged(tool), act(tool))).toBe(true);
    expect(mayWrite(EMPTY_CHILD_RECORD, act("write"))).toBe(false);
    expect(mayWrite(judged("write", "not there"), act("write"))).toBe(false);
    expect(mayWrite(judged("write"), act("edit"))).toBe(false);
    expect(mayWrite(judged("write"), act("write", { path: "/repo/.claude/settings.json", content: "x" }))).toBe(false);
    const done = withResult(judged("write"), { type: "tool_result", toolCallId: "w", ...act("write"), content: [], isError: false, details: undefined }, toldEnd(false, ""));
    expect(mayWrite(done, act("write"))).toBe(false);
  });

  it("holds for no command, even one that was allowed: nothing says what else it would do", () => {
    expect(mayWrite(allowed("a"), act("bash", { command: "npm test" }))).toBe(false);
  });
});

describe("judgedMessages", () => {
  /** A judged call: `refused` by Loom, `denied` by the program itself after Loom allowed it, or run. */
  const step = fc.record({
    how: fc.constantFrom("ran", "failed", "refused", "denied"),
    path: fc.constantFrom("/repo/.claude/specs/a.md", "/repo/.claude/specs/b.md", "/repo/src/one.ts", null),
    text: fc.string({ maxLength: 8 }),
  });

  it("is what the parent is told of the same judged calls, so both see every write, a refused one too", () => {
    fc.assert(fc.property(fc.array(step, { maxLength: 8 }), (steps) => {
      let record: ChildRecord = EMPTY_CHILD_RECORD;
      const turns = steps.flatMap(({ how, path, text }, at) => {
        const id = `c${at}`;
        const act = path === null ? { toolName: "bash", input: { command: "npm test" } } : { toolName: "write", input: { path, content: "x" } };
        record = withJudgement(record, { type: "tool_call", toolCallId: id, ...act }, how === "refused" ? text : null);
        const failed = how !== "ran";
        if (how === "ran" || how === "failed") {
          record = withResult(record, { type: "tool_result", toolCallId: id, ...act, content: [{ type: "text", text }], isError: failed, details: undefined }, toldEnd(failed, text));
        }
        return [path === null ? made(id) : made(id, "Write", { file_path: path, content: "x" }), returned(id, text, failed)];
      });
      const callsIn = (messages: readonly unknown[]) => piTranscriptToolCalls(value(parsePiMessages(messages)), "/repo");
      const [child, parent] = [judgedMessages(record), value(childMessages(RUN, turns, record))].map(callsIn);
      expect(piWriteTargets(child!)).toEqual(piWriteTargets(parent!));
      expect(piWriteTargets(child!)).toEqual(steps.flatMap(({ path }) => path ?? []));
      // Of a call the program refused by itself no hook hears, so the child alone does not know how it ended.
      expect(child).toEqual(parent!.map((call, at) => steps[at]!.how === "denied" ? expect.objectContaining({ kind: "unfinished" }) : call));
    }), { numRuns: 300 });
  });
});

describe("childMessages", () => {
  const messages = (turns: readonly ChildTurn[], record: ChildRecord) => value(childMessages(RUN, turns, record));

  it("gives the whole output the hook saw, not the one the stream cut short", () => {
    const response = { stdout: "head", persistedOutputPath: "/x", persistedOutputSize: 31 };
    const record = withResult(allowed("a"), result("a", "head and the receipt at the end"), toldEnd(false, response));
    expect(messages([made("a"), returned("a", "head…", false, response)], record)).toEqual([
      { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command: "npm test" } }] },
      { role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "head and the receipt at the end" }], isError: false },
    ]);
  });

  it("gives only what the model was shown when that is what the run proves", () => {
    const response = { stdout: "all of page one, which the model never got", persistedOutputPath: "/x" };
    const shown = "<persisted-output>\nOutput too large";
    for (const failed of [false, true]) {
      const [text, hookSaid] = failed ? [`Exit code 1\n${shown}`, undefined] : [shown, response];
      const record = withResult(allowed("a"), result("a", response.stdout, failed), toldEnd(failed, hookSaid ?? text));
      expect(value(childMessages({ ...RUN, work: "read" }, [made("a"), returned("a", text, failed, hookSaid)], record))[1])
        .toEqual({ role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text }], isError: failed });
    }
  });

  it("keeps a call that was refused, by Loom or by claude, as one that failed", () => {
    const record = withJudgement(allowed("b"), call("a"), "no");
    const [, first, , second] = messages([made("a"), returned("a", "refused: no", true), made("b"), returned("b", "outside", true)], record);
    expect([first, second]).toMatchObject([{ toolName: "bash", isError: true, content: [{ text: "refused: no" }] }, { isError: true, content: [{ text: "outside" }] }]);
  });

  it.each([
    ["never came to Loom, as one that claude said and then dropped", ended(allowed("b"), "b")],
    ["was refused", withJudgement(ended(allowed("b"), "b"), call("a"), "no")],
  ])("leaves a call without a result that %s", (_what, record) => {
    const calls = piTranscriptToolCalls(value(parsePiMessages(messages([made("a"), made("b"), returned("b", "ok")], record))), "/repo");
    expect(calls.map(({ kind }) => kind)).toEqual(["unfinished", "finished"]);
  });

  it.each([
    ["a call ran that nobody judged", [made("a"), returned("a", "ok")], EMPTY_CHILD_RECORD, "a Bash call ran that Loom did not judge"],
    ["a refused call ran", [made("a"), returned("a", "ok")], withJudgement(EMPTY_CHILD_RECORD, call("a"), "no"), "that Loom had refused"],
    ["a call's end was not reported", [made("a"), returned("a", "ok")], allowed("a"), "was not reported"],
    ["a call never ended", [made("a")], allowed("a"), "claude ended before a bash call did"],
    ["a call was reported that claude never made", [], ended(allowed("x"), "x"), "that claude never made"],
    ["a call that nobody judged ran and failed", [made("a"), returned("a", "Exit code 3", true)], EMPTY_CHILD_RECORD, "a Bash call ran that Loom did not judge"],
    ["a refused call ran and failed", [made("a"), returned("a", "Exit code 3\nno", true)], withJudgement(EMPTY_CHILD_RECORD, call("a"), "no"), "that Loom had refused"],
    ["the end of a failed call was not reported", [made("a"), returned("a", "Exit code 1", true)], allowed("a"), "was not reported"],
    ["a call was reported as a success and failed", [made("a"), returned("a", "Exit code 1", true)], ended(allowed("a"), "a", "Exit code 1"), "otherwise than claude says"],
    ["a call was reported as failed and succeeded", [made("a"), returned("a", "Exit code 1", false)], ended(allowed("a"), "a", "Exit code 1", true), "otherwise than claude says"],
    ["a call was reported with another output", [made("a"), returned("a", "no test ran")], ended(allowed("a"), "a", "5 pass, 0 fail"), "otherwise than claude says"],
    ["a call was reported with another error", [made("a"), returned("a", "Exit code 1\nno such file", true)], ended(allowed("a"), "a", "Exit code 1\n5 fail", true), "otherwise than claude says"],
    ["claude does not say what a call came to", [made("a"), returned("a", "ok", false, null)], ended(allowed("a"), "a"), "otherwise than claude says"],
    ["a report came that nobody was waiting for", [made("a"), returned("a", "ok")], withFault(ended(allowed("a"), "a"), "ended already"), "ended already"],
  ] as const)("is a fault when %s", (_what, turns, record, reason) => {
    expect(childMessages(RUN, turns, record)).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });

  it("still names the file of a call that nobody judged and that failed", () => {
    const turns = [made("a", "Edit", { file_path: "/repo/a.ts" }), returned("a", "bad input", true), made("b", "Bash", {}), returned("b", "bad input", true)];
    expect(piWriteTargets(piTranscriptToolCalls(value(parsePiMessages(messages(turns, EMPTY_CHILD_RECORD))), "/repo"))).toEqual(["/repo/a.ts"]);
  });

  it("goes on over a turn that only told the program to go on", () => {
    const said = (text: string): ChildTurn => ({ kind: "assistant", said: [{ kind: "text", text }] });
    expect(messages([said("first"), { kind: "returned", results: [] }, made("a"), returned("a", "ok"), said("second")], ended(allowed("a"), "a")).map(({ role }) => role))
      .toEqual(["assistant", "assistant", "toolResult", "assistant"]);
  });

  it("is what settlement reads: every run that agrees parses, and no run with a forged or unjudged call passes", () => {
    const step = fc.record({ how: fc.constantFrom("ran", "failed", "refused", "denied"), text: fc.string({ maxLength: 8 }) });
    fc.assert(fc.property(fc.array(step, { maxLength: 6 }), fc.constantFrom("none", "forged", "unjudged", "failed unjudged", "ended twice", "mistold"), (steps, wrong) => {
      let record: ChildRecord = EMPTY_CHILD_RECORD;
      const turns = steps.flatMap(({ how, text }, at) => {
        const id = `c${at}`;
        record = withJudgement(record, call(id), how === "refused" ? "no" : null);
        if (how === "ran" || how === "failed") record = ended(record, id, text, how === "failed");
        return [made(id), returned(id, text, how !== "ran")];
      });
      if (wrong === "forged" || wrong === "mistold") record = ended(withJudgement(record, call("z"), null), "z", "5 pass");
      if (wrong === "mistold") turns.push(made("z"), returned("z", "0 pass"));
      if (wrong === "ended twice") record = withFault(record, "ended already");
      const unjudged = { unjudged: [made("z"), returned("z", "")], "failed unjudged": [made("z"), returned("z", "Exit code 1", true)] };
      const read = childMessages(RUN, [...turns, ...(wrong === "unjudged" || wrong === "failed unjudged" ? unjudged[wrong] : [])], record);
      expect(read.ok).toBe(wrong === "none");
      if (!read.ok) return;
      const calls = piTranscriptToolCalls(value(parsePiMessages(read.value)), "/repo");
      expect(calls.map((entry) => entry.kind === "finished" && entry.call.tool === "Bash" && entry.call.outcome.kind === "exited" && entry.call.outcome.exit === 0))
        .toEqual(steps.map(({ how }) => how === "ran"));
    }), { numRuns: 300 });
  });
});
