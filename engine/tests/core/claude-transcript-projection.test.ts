/**
 * The pure Claude transcript projection over plain lines: one parse feeds the
 * final-turn candidates, the spawn prompt, the emission scan and the tool
 * outputs, and a corrupt final turn is a typed failure, never a throw. The
 * file-reading shell is covered by subagent-stop/claude-final-payload.test.ts.
 */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { observeEmissionCalls } from "../../src/core/emission-observation";
import {
  claudeAnswerModels,
  claudeEmissionFrames,
  claudeEmissionScan,
  claudeFinalTurnHandedBack,
  claudeToolOutputs,
  claudeTranscriptCandidates,
  claudeTranscriptSpawnPrompt,
  parseClaudeTranscript,
} from "../../src/core/claude-transcript-projection";
import { EMISSION_TOOL_SPECS } from "../../src/core/emission-tool";

const line = (value: object): string => JSON.stringify(value);
const prompt = line({ type: "user", message: { role: "user", content: "LOOM_REQUEST_ID: request:a:1" } });
const assistantText = (text: string) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const toolUse = (id: string, name: string, input: unknown) =>
  line({ type: "assistant", message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id: string, content: unknown, isError = false) =>
  line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
const attributed = { requestId: "request:reviewer:1", version: "v2" as const };

describe("claudeTranscriptCandidates", () => {
  it("reads the final assistant text and ignores corruption in an earlier turn", () => {
    const transcript = parseClaudeTranscript(["{torn", prompt, assistantText("final"), ""]);
    expect(claudeTranscriptCandidates(transcript)).toEqual({
      ok: true,
      value: [{ origin: "transcript.line[2].block[0]", text: "final" }],
    });
  });

  it("returns a corrupt final turn as a typed failure naming its 1-based line", () => {
    const transcript = parseClaudeTranscript([prompt, toolUse("h1", "SubagentHandback", { message: "x" }), "{torn"]);
    const read = claudeTranscriptCandidates(transcript);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.error).toMatch(/^invalid final Claude transcript JSON at line 3: /);
  });

  it("delivers a successful handback and nothing from a failed one", () => {
    const delivered = parseClaudeTranscript([prompt, toolUse("h1", "SubagentHandback", { message: "report" }), toolResult("h1", "ok")]);
    expect(claudeTranscriptCandidates(delivered)).toEqual({ ok: true, value: [{ origin: "transcript.line[1].handback", text: "report" }] });
    const failed = parseClaudeTranscript([prompt, toolUse("h1", "SubagentHandback", { message: "report" }), toolResult("h1", "no", true)]);
    expect(claudeTranscriptCandidates(failed)).toEqual({ ok: true, value: [] });
  });

  it("reads a handback still pending at the stop, whose result Claude Code writes only after the hook", () => {
    const pending = parseClaudeTranscript([prompt, toolUse("h1", "SubagentHandback", { message: "report" })]);
    expect(claudeTranscriptCandidates(pending)).toEqual({ ok: true, value: [{ origin: "transcript.line[1].handback", text: "report" }] });
    const notText = parseClaudeTranscript([prompt, toolUse("h1", "SubagentHandback", { message: 4 })]);
    expect(claudeTranscriptCandidates(notText)).toEqual({ ok: true, value: [] });
  });

  it("reads one payload whether the stop runs before or after the result is written", () => {
    const call = toolUse("h1", "SubagentHandback", { message: "report" });
    expect(claudeTranscriptCandidates(parseClaudeTranscript([prompt, call])))
      .toEqual(claudeTranscriptCandidates(parseClaudeTranscript([prompt, call, toolResult("h1", "ok")])));
  });
});

describe("claudeFinalTurnHandedBack", () => {
  it("is true only once the final turn's SubagentHandback was delivered", () => {
    const handedBack = (lines: string[]) => claudeFinalTurnHandedBack(parseClaudeTranscript(lines));
    expect(handedBack([prompt, toolUse("h1", "SubagentHandback", { message: "report" }), toolResult("h1", "ok")])).toBe(true);
    // A failed or still pending handback has not ended the agent: it can be held.
    expect(handedBack([prompt, toolUse("h1", "SubagentHandback", { message: "report" }), toolResult("h1", "no", true)])).toBe(false);
    expect(handedBack([prompt, toolUse("h1", "SubagentHandback", { message: "report" })])).toBe(false);
    // A legacy final assistant text, or a handback in an earlier turn, is not a delivered final handback.
    expect(handedBack([prompt, assistantText("final")])).toBe(false);
    expect(handedBack([prompt, toolUse("h1", "SubagentHandback", { message: "r" }), toolResult("h1", "ok"), assistantText("more")])).toBe(false);
    // A corrupt final turn proves nothing.
    expect(handedBack([prompt, toolUse("h1", "SubagentHandback", { message: "report" }), "{torn"])).toBe(false);
  });
});

describe("claudeTranscriptSpawnPrompt", () => {
  it("reads the opening user message and refuses a corrupt opening line", () => {
    expect(claudeTranscriptSpawnPrompt(parseClaudeTranscript(["", prompt]))).toEqual({ ok: true, value: "LOOM_REQUEST_ID: request:a:1" });
    expect(claudeTranscriptSpawnPrompt(parseClaudeTranscript([assistantText("x")]))).toEqual({ ok: true, value: null });
    const corrupt = claudeTranscriptSpawnPrompt(parseClaudeTranscript(["{broken"]));
    expect(corrupt.ok).toBe(false);
    if (!corrupt.ok) expect(corrupt.error).toMatch(/^invalid opening Claude transcript JSON at line 1: /);
  });

  it("skips harness records written before the prompt, and never reads one as the prompt", () => {
    const attachment = line({ type: "attachment", attachment: { type: "queued_command", prompt: "LOOM_REQUEST_ID: request:other:1" } });
    const copy = line({ type: "api-request-blob", message: { role: "user", content: "LOOM_REQUEST_ID: request:other:1" } });
    expect(claudeTranscriptSpawnPrompt(parseClaudeTranscript([attachment, copy, prompt]))).toEqual({ ok: true, value: "LOOM_REQUEST_ID: request:a:1" });
    expect(claudeTranscriptSpawnPrompt(parseClaudeTranscript([attachment]))).toEqual({ ok: true, value: null });
    expect(claudeTranscriptSpawnPrompt(parseClaudeTranscript([attachment, "{broken", prompt])).ok).toBe(false);
  });
});

describe("the one forward walk", () => {
  it("projects tool outputs and emission frames from the same parse", () => {
    const transcript = parseClaudeTranscript([
      prompt,
      toolUse("r1", "Read", { path: "a" }), toolResult("r1", "page one"),
      toolUse("r2", "Read", { path: "b" }), toolResult("r2", [{ type: "text", text: "page" }, { type: "text", text: "two" }]),
      toolUse("e1", "loom_emit_reviewer_payload", { findings: [] }), toolResult("e1", "accepted"),
      toolUse("x1", "Bash", {}), toolResult("x1", "denied", true),
    ]);
    expect(claudeToolOutputs(transcript)).toEqual(["page one", "page\ntwo", "accepted"]);
    const scan = claudeEmissionScan(transcript, attributed);
    expect(scan.walkIncompleteness).toBeNull();
    expect(scan.frames).toEqual([{
      kind: "complete",
      calledAt: 5,
      call: { requestId: attributed.requestId, toolCallId: "e1", kind: { kind: "reviewer-payload" }, version: "v2", arguments: { findings: [] } },
    }]);
  });

  it("counts an unclassifiable line and an orphan result as walk incompleteness, never absence", () => {
    const transcript = parseClaudeTranscript([prompt, "not json", toolResult("ghost", "x")]);
    const frames = claudeEmissionFrames(transcript, attributed);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ kind: "incomplete", toolCallId: null });
    expect(JSON.stringify(frames[0])).toContain("1 unclassifiable line(s), first at transcript.line[1]");
    expect(JSON.stringify(frames[0])).toContain("1 orphan tool result(s) with call ids ghost");
  });

  it("reads a call whose result failed as a failed call, whatever its arguments look like, and a malformed one that did not fail as incomplete", () => {
    const reviewer = EMISSION_TOOL_SPECS["reviewer-payload"].toolName;
    const framesFor = (isError: boolean) =>
      claudeEmissionScan(parseClaudeTranscript([prompt, toolUse("u1", reviewer, ["no", "object"]), toolResult("u1", "refused", isError)]), attributed).frames;
    expect(framesFor(true)).toMatchObject([{ kind: "failed", call: { toolCallId: "u1", arguments: ["no", "object"] }, reason: expect.stringMatching(/u1 failed .*: refused$/) }]);
    expect(framesFor(false)).toMatchObject([{ kind: "incomplete", toolCallId: "u1", reason: expect.stringContaining("not an object") }]);
  });

  it("says where each call was made and where its failure was told", () => {
    const reviewer = EMISSION_TOOL_SPECS["reviewer-payload"].toolName;
    const transcript = parseClaudeTranscript([prompt, toolUse("u1", reviewer, {}), toolResult("u1", "refused", true), toolUse("u2", reviewer, {}), toolResult("u2", "ok")]);
    expect(claudeEmissionScan(transcript, attributed).frames).toMatchObject([
      { kind: "failed", calledAt: 1, toldAt: 2 }, { kind: "complete", calledAt: 3 },
    ]);
  });

  it("places every call of one message where the message began, also when a result was written between its lines", () => {
    const reviewer = EMISSION_TOOL_SPECS["reviewer-payload"].toolName;
    const part = (id: string) => line({ type: "assistant", message: { id: "m-1", role: "assistant", content: [{ type: "tool_use", id, name: reviewer, input: {} }] } });
    const { frames } = claudeEmissionScan(parseClaudeTranscript([prompt, part("u1"), toolResult("u1", "refused", true), part("u2"), toolResult("u2", "ok")]), attributed);
    expect(frames).toMatchObject([{ kind: "failed", calledAt: 1, toldAt: 2 }, { kind: "complete", calledAt: 1 }]);
    expect(observeEmissionCalls(frames)).toMatchObject({ kind: "multiple-calls" });
  });

  it("reads a result whose error flag is not a boolean as incomplete, never as a success", () => {
    const result = line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "ok", is_error: "true" }] } });
    const transcript = parseClaudeTranscript([prompt, toolUse("u1", EMISSION_TOOL_SPECS["reviewer-payload"].toolName, { schemaVersion: 2 }), result]);
    expect(claudeEmissionScan(transcript, attributed).frames).toMatchObject([{ kind: "incomplete", toolCallId: "u1", reason: expect.stringContaining("malformed is_error") }]);
  });

  it("refuses a prefix-reserved tool the registry does not freeze as an incomplete frame", () => {
    const transcript = parseClaudeTranscript([prompt, toolUse("u1", "loom_emit_future_kind", {}), toolResult("u1", "ok")]);
    expect(claudeEmissionScan(transcript, attributed).frames).toMatchObject([{ kind: "incomplete", toolCallId: "u1" }]);
  });

  it("never reads a Claude Code harness record's request copy as conversation", () => {
    const fixture = readFileSync(new URL("../fixtures/claude-harness-records-transcript.jsonl", import.meta.url), "utf8");
    const transcript = parseClaudeTranscript(fixture.split("\n"));
    expect(claudeToolOutputs(transcript)).toEqual(["File created", "Tests: 3 passed"]);
    expect(claudeEmissionScan(transcript, attributed).walkIncompleteness).toBeNull();
    expect(claudeTranscriptCandidates(transcript)).toEqual({
      ok: true,
      value: [{ origin: "transcript.line[10].block[0]", text: "Done." }],
    });
  });

  it("names the model of each answer in order, and none a harness record replays", () => {
    const answer = (model?: string) => line({ type: "assistant", message: { role: "assistant", model, content: [] } });
    const replay = line({ type: "api-request-blob", hash: "h", message: { role: "assistant", model: "replayed", content: [] } });
    expect(claudeAnswerModels(parseClaudeTranscript([prompt, "{torn", answer("one"), replay, "7", "null", prompt, answer(), answer("two")]))).toEqual(["one", undefined, "two"]);
  });

  it("keeps an emission call complete when a harness record replays its tool result", () => {
    const replay = (record: string) => line({ type: "api-request-blob", hash: "h", message: JSON.parse(record).message });
    const emitted = toolUse("e1", "loom_emit_reviewer_payload", { findings: [] });
    const answered = toolResult("e1", "accepted");
    const transcript = parseClaudeTranscript([prompt, emitted, answered, replay(emitted), replay(answered)]);
    expect(claudeEmissionScan(transcript, attributed).frames).toEqual([{
      kind: "complete",
      calledAt: 1,
      call: { requestId: attributed.requestId, toolCallId: "e1", kind: { kind: "reviewer-payload" }, version: "v2", arguments: { findings: [] } },
    }]);
    expect(claudeToolOutputs(transcript)).toEqual(["accepted"]);
  });

  it("property: interleaved harness records never change any projection", () => {
    const lines = [prompt, toolUse("r1", "Read", {}), toolResult("r1", "page"), assistantText("done")];
    const harness = [
      line({ type: "api-request", id: "request-1", tail: ["h"] }),
      line({ type: "api-request-blob", hash: "h", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "stale" }] } }),
      line({ type: "api-request-blob", hash: "h2", message: { role: "assistant", content: [{ type: "text", text: "replayed" }] } }),
      line({ type: "api-request-blob", hash: "h3", message: { role: "system", content: [{ type: "text", text: "tools" }] } }),
      line({ type: "attachment", attachment: { type: "hook_success" } }),
    ];
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.nat({ max: lines.length }), fc.constantFrom(...harness)), { maxLength: 6 }),
      (insertions) => {
        const mixed = [...lines];
        for (const [position, record] of [...insertions].sort(([left], [right]) => right - left)) {
          mixed.splice(position, 0, record);
        }
        const plain = parseClaudeTranscript(lines);
        const interleaved = parseClaudeTranscript(mixed);
        expect(claudeToolOutputs(interleaved)).toEqual(claudeToolOutputs(plain));
        expect(claudeEmissionScan(interleaved, attributed)).toEqual(claudeEmissionScan(plain, attributed));
        const candidates = claudeTranscriptCandidates(interleaved);
        expect(candidates.ok && candidates.value.map(({ text }) => text)).toEqual(["done"]);
        expect(claudeTranscriptSpawnPrompt(interleaved)).toEqual(claudeTranscriptSpawnPrompt(plain));
      },
    ), { numRuns: 200 });
  });

  it("property: blank lines never change any projection", () => {
    const lines = [prompt, toolUse("r1", "Read", {}), toolResult("r1", "page"), assistantText("done")];
    fc.assert(fc.property(fc.array(fc.nat({ max: lines.length }), { maxLength: 5 }), (positions) => {
      const padded = [...lines];
      for (const position of [...positions].sort((left, right) => right - left)) padded.splice(position, 0, "  ");
      const plain = parseClaudeTranscript(lines);
      const spaced = parseClaudeTranscript(padded);
      expect(claudeToolOutputs(spaced)).toEqual(claudeToolOutputs(plain));
      expect(claudeEmissionScan(spaced, attributed).frames).toEqual(claudeEmissionScan(plain, attributed).frames);
      const candidates = claudeTranscriptCandidates(spaced);
      expect(candidates.ok && candidates.value.map(({ text }) => text)).toEqual(["done"]);
    }), { numRuns: 100 });
  });
});
