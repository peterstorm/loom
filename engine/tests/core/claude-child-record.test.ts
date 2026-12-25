import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  childMessages, EMPTY_CHILD_RECORD, isUnjudged, parseClaudeTurn, toldEnd, unexpectedResult, withFault, withJudgement, withResult,
  type ChildRecord, type ClaudeTurn,
} from "../../src/core/claude-child-record";
import type { PiChildCall, PiChildResult } from "../../src/core/claude-child-tools";
import { parsePiMessages, piTranscriptToolCalls, piWriteTargets } from "../../../pi/transcript-adapter";
import { value } from "../fixtures/parse-result";

const call = (id: string, command = "npm test"): PiChildCall => ({ type: "tool_call", toolName: "bash", toolCallId: id, input: { command } });
const result = (id: string, text = "ok", isError = false, command = "npm test"): PiChildResult =>
  ({ type: "tool_result", toolName: "bash", toolCallId: id, input: { command }, content: [{ type: "text", text }], isError, details: undefined });
const made = (id: string, tool = "Bash", input: object = { command: "npm test" }): ClaudeTurn => value0(parseClaudeTurn(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: tool, input }] } })));
/** `response` is the tool's own result, which claude prints beside the text the model reads. */
const returned = (id: string, text: string, is_error?: boolean, response: unknown = text): ClaudeTurn => value0(parseClaudeTurn(JSON.stringify({ type: "user", tool_use_result: response, message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error }] } })));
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

describe("childMessages", () => {
  const messages = (turns: readonly ClaudeTurn[], record: ChildRecord) => value(childMessages(turns, record));

  it("gives the whole output the hook saw, not the one the stream cut short", () => {
    const response = { stdout: "head", persistedOutputPath: "/x", persistedOutputSize: 31 };
    const record = withResult(allowed("a"), result("a", "head and the receipt at the end"), toldEnd(false, response));
    expect(messages([made("a"), returned("a", "head…", false, response)], record)).toEqual([
      { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command: "npm test" } }] },
      { role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "head and the receipt at the end" }], isError: false },
    ]);
  });

  it("keeps a call that was refused, by Loom or by claude, as one that failed", () => {
    const record = withJudgement(allowed("b"), call("a"), "no");
    const [, first, , second] = messages([made("a"), returned("a", "refused: no", true), made("b"), returned("b", "outside", true)], record);
    expect([first, second]).toMatchObject([{ toolName: "bash", isError: true, content: [{ text: "refused: no" }] }, { isError: true, content: [{ text: "outside" }] }]);
  });

  it.each([
    ["a call ran that nobody judged", [made("a"), returned("a", "ok")], EMPTY_CHILD_RECORD, "a Bash call ran that Loom did not judge"],
    ["a refused call ran", [made("a"), returned("a", "ok")], withJudgement(EMPTY_CHILD_RECORD, call("a"), "no"), "that Loom had refused"],
    ["a call's end was not reported", [made("a"), returned("a", "ok")], allowed("a"), "was not reported"],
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
    expect(childMessages(turns, record)).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });

  it("leaves a call the run broke off in without a result", () => {
    const calls = piTranscriptToolCalls(value(parsePiMessages(messages([made("a")], allowed("a")))), "/repo");
    expect(calls).toEqual([{ kind: "unfinished", tool: "Bash", input: { command: "npm test" } }]);
  });

  it("still names the file of a call that nobody judged and that failed", () => {
    const turns = [made("a", "Edit", { file_path: "/repo/a.ts" }), returned("a", "bad input", true), made("b", "Bash", {}), returned("b", "bad input", true)];
    expect(piWriteTargets(piTranscriptToolCalls(value(parsePiMessages(messages(turns, EMPTY_CHILD_RECORD))), "/repo"))).toEqual(["/repo/a.ts"]);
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
      const read = childMessages([...turns, ...(wrong === "unjudged" || wrong === "failed unjudged" ? unjudged[wrong] : [])], record);
      expect(read.ok).toBe(wrong === "none");
      if (!read.ok) return;
      const calls = piTranscriptToolCalls(value(parsePiMessages(read.value)), "/repo");
      expect(calls.map((entry) => entry.kind === "finished" && entry.call.tool === "Bash" && entry.call.outcome.kind === "exited" && entry.call.outcome.exit === 0))
        .toEqual(steps.map(({ how }) => how === "ran"));
    }), { numRuns: 300 });
  });
});

describe("parseClaudeTurn", () => {
  it.each(["", "not json", "[]", "{}", JSON.stringify({ type: "system" }), JSON.stringify({ type: "result", message: { content: [] } })])("is null for %s", (line) => {
    expect(parseClaudeTurn(line)).toBeNull();
  });

  it("reads text in either shape and leaves out thinking", () => {
    expect(parseClaudeTurn(JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "hi" }] } }))).toEqual({ kind: "assistant", said: [{ kind: "text", text: "hi" }] });
    expect(parseClaudeTurn(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "1" }, { type: "image" }, { type: "text", text: "2" }] }] } })))
      .toEqual({ kind: "returned", results: [{ id: "a", isError: false, text: "1\n2", told: toldEnd(false, undefined) }] });
  });
});
