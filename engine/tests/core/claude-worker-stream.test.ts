/** The recorded run is `claude` 2.1.354, headless and read-only, with ids and paths removed. */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  claudeFailure,
  claudeSpent,
  claudeUnable,
  NO_CLAUDE_RUN,
  parseClaudeLine,
  parseClaudeShare,
  withClaudeLine,
  type ClaudeRun,
} from "../../src/core/claude-worker-stream";

const recorded = readFileSync(new URL("../fixtures/cli-streams/claude-structured.jsonl", import.meta.url), "utf8").trim().split("\n");
const NOW = 1_798_000_000_000;

const runOf = (...events: readonly unknown[]): ClaudeRun => events
  .map((event) => parseClaudeLine(typeof event === "string" ? event : JSON.stringify(event)))
  .reduce<ClaudeRun>((run, line) => line === null ? run : withClaudeLine(run, line), NO_CLAUDE_RUN);

const failed = (fields: Record<string, unknown>) => ({ type: "result", subtype: "success", is_error: true, result: "no", ...fields });
const limits = (fields: Record<string, unknown>) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed", ...fields } });
const week = (utilization: number, resetsAt = NOW / 1000 + 3600) => limits({ unifiedWindows: { seven_day: { utilization, resetsAt } } });
const DONE = { type: "result", subtype: "success", is_error: false, result: "ok" };

describe("a recorded run", () => {
  it("gives the answer the schema held, the model, the usage and the week's share", () => {
    const run = runOf(...recorded);
    expect(run.model).toBe("claude-haiku-5-5");
    expect(run.end).toMatchObject({ failed: false, structured: { max: 9, outside: "refused" }, usage: { input: 4, output: 289, cacheRead: 5922, cacheWrite: 6221, turns: 4, cost: 0 } });
    expect(run.limits).toEqual({ rejected: false, resetsAt: 1798329600000, week: { used: 0.08, resetsAt: 1798329600000 } });
  });

  it("shows each tool call as Pi would, and not the hand-over of the answer", () => {
    const steps = recorded.flatMap((line) => { const parsed = parseClaudeLine(line); return parsed?.kind === "assistant" ? parsed.steps : []; });
    expect(steps.map(({ name, args }) => [name, args.path])).toEqual([["read", "/repo/clamp.ts"], ["read", "/etc/hostname"]]);
  });

  it("shows a question to the user under the name of Pi's tool", () => {
    const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__loom__ask_user", input: { questions: [], more: 1 } }] } });
    expect(parseClaudeLine(line)).toMatchObject({ steps: [{ name: "AskUserQuestion", args: { questions: [] } }] });
  });
});

describe("what a run reports", () => {
  it("is the context of its last turn, though the end adds up every turn", () => {
    const turn = (cache_read_input_tokens: number) => ({ type: "assistant", message: { usage: { input_tokens: 2, output_tokens: 16, cache_read_input_tokens, cache_creation_input_tokens: 100 } } });
    const run = runOf(turn(3000), turn(6000), { type: "system", subtype: "thinking_tokens" }, { ...DONE, usage: { input_tokens: 4, output_tokens: 32, cache_read_input_tokens: 9000, cache_creation_input_tokens: 200 } });
    expect(run.end?.usage).toMatchObject({ cacheRead: 9000, contextTokens: 6118 });
    expect(runOf({ ...DONE, usage: { input_tokens: 5, output_tokens: 2 } }).end?.usage.contextTokens).toBe(7);
  });

  it("is an error's text also where it comes as a list", () => {
    expect(runOf({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["first", 2, "second"] }).end?.text).toBe("first; second");
  });
});

describe("the name of an error", () => {
  it.each([
    ["the program's own word", { api_error: "no_credential", api_error_type: "authentication_error" }, "no_credential"],
    ["the API's type", { api_error_type: "not_found_error" }, "not_found_error"],
    ["how the run ended", { subtype: "error_max_turns" }, "error_max_turns"],
    ["nothing, where the run only calls itself a success", {}, null],
  ])("is %s", (_name, fields, expected) => {
    expect(runOf(failed(fields)).end?.errorName).toBe(expected);
  });
});

describe("one line", () => {
  it("counts thinking as an answer begun, and says nothing for lines it does not read", () => {
    expect(parseClaudeLine('{"type":"system","subtype":"thinking_tokens"}')).toEqual({ kind: "assistant", steps: [], contextTokens: null });
    // What a tool gave comes in the name of the user. Several calls of one message have only these lines between them.
    expect(parseClaudeLine('{"type":"user","message":{"content":[]}}')).toEqual({ kind: "assistant", steps: [], contextTokens: null });
    for (const line of ['{"type":"system","subtype":"api_retry"}', "", "[claude-code:unrecognized_model] x", "[]", "null", '{"type":"system","subtype":"init"}', '{"type":"rate_limit_event"}']) {
      expect(parseClaudeLine(line)).toBeNull();
    }
  });

  it("never throws, whatever the program prints", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.json(), fc.record({
      type: fc.constantFrom("system", "assistant", "result", "rate_limit_event"), subtype: fc.anything(), message: fc.anything(),
      rate_limit_info: fc.anything(), usage: fc.anything(), result: fc.anything(), errors: fc.anything(),
    }).map((event) => JSON.stringify(event))), (line) => {
      const parsed = parseClaudeLine(line);
      if (parsed === null) return;
      claudeFailure(withClaudeLine(NO_CLAUDE_RUN, parsed), NOW);
      claudeSpent(withClaudeLine(NO_CLAUDE_RUN, parsed), 0.8, NOW);
    }));
  });
});

describe("which failures are the backend's", () => {
  // The first three were seen live; the others follow the API's documented statuses.
  it.each([
    ["no login", { api_error_status: null, api_error: "no_credential", result: "Not logged in · Please run /login" }, "login refused"],
    ["a refused key", { api_error_status: 401, api_error_type: "authentication_error" }, "login refused"],
    ["a login that was revoked", { api_error_status: 403, api_error_type: "permission_error" }, "login refused"],
    ["a refusal without a status", { api_error_status: null, api_error_type: "permission_error" }, "login refused"],
    ["an overload without a status", { api_error_status: null, api_error_type: "overloaded_error" }, "server unavailable"],
    ["a rate limit without a status", { api_error_status: null, api_error: "rate_limit" }, "rate limited"],
    ["a dropped connection", { api_error_status: null, result: "Connection error." }, "not answering"],
    ["a task about networks", { api_error_status: null, result: "The network diagram has no connection to node 3" }, null],
    ["an unknown model", { api_error_status: 404, api_error_type: "not_found_error" }, null],
    ["a rate limit", { api_error_status: 429 }, "rate limited"],
    ["no credit", { api_error_status: 402 }, "usage limit reached"],
    ["an overloaded server", { api_error_status: 529 }, "server unavailable"],
    ["no connection", { api_error_status: null, result: "Unable to connect to API" }, "not answering"],
    ["an account without credit, which the API answers with a status of its own", { api_error_status: 400, api_error_type: "billing_error" }, "usage limit reached"],
    ["a request the API refuses", { api_error_status: 400, result: "connection string is invalid" }, null],
    ["too many turns", { subtype: "error_max_turns" }, null],
  ])("%s", (_name, fields, reason) => {
    expect(claudeFailure(runOf(failed(fields)), NOW)?.reason ?? null).toBe(reason);
  });

  it("holds a rejected plan until it resets", () => {
    const rejected = limits({ status: "rejected", resetsAt: NOW / 1000 + 60 });
    const outage = { reason: "usage limit reached", until: NOW + 60_000, scope: "backend" };
    expect(claudeFailure(runOf(rejected, failed({ api_error_status: 429 })), NOW)).toEqual(outage);
    expect(claudeSpent(runOf(rejected, DONE), 1, NOW)).toEqual(outage);
  });

  it("could not run the task at all when it ended before the model began, or has no such model; without a word, on no model", () => {
    // As `claude` 2.1.354 answers for a model it does not know: a message of its own, then a 404.
    const synthetic = { type: "assistant", error: "model_not_found", message: { model: "<synthetic>", content: [{ type: "text", text: "no such model" }] } };
    const thinking = { type: "system", subtype: "thinking_tokens" };
    expect(runOf(synthetic).began).toBe(false);
    expect(claudeUnable(runOf())).toBe("backend");
    expect(claudeUnable(runOf({ type: "system", subtype: "init", model: "a-model" }))).toBe("model");
    expect(claudeUnable(runOf(synthetic, failed({ api_error_status: 404, api_error_type: "not_found_error" })))).toBe("model");
    expect(claudeUnable(runOf(thinking))).toBeNull();
    expect(claudeUnable(runOf(thinking, failed({ subtype: "error_max_turns" })))).toBeNull();
    expect(claudeUnable(runOf(DONE))).toBeNull();
  });

  it("is none for a run that crashed", () => {
    expect(claudeFailure(NO_CLAUDE_RUN, NOW)).toBeNull();
  });

  it("is never the operator's share: a task that failed then failed by itself", () => {
    expect(claudeFailure(runOf(week(0.95), failed({ subtype: "error_max_turns" })), NOW)).toBeNull();
  });
});

describe("the operator's own share of the week", () => {
  it("is kept once subagents used theirs, also after a run that succeeded", () => {
    expect(claudeSpent(runOf(week(0.79), DONE), 0.8, NOW)).toBeNull();
    expect(claudeSpent(runOf(week(0.8), DONE), 0.8, NOW)).toEqual({ reason: "80% of the week used, the rest is kept for you", until: NOW + 3_600_000, scope: "backend" });
  });

  it("is 20 percent unless the variable says otherwise", () => {
    expect([undefined, "", " ", "0", "101", "x", "-5"].map(parseClaudeShare)).toEqual(Array(7).fill(0.8));
    expect(["50", " 95% ", "100", "1"].map(parseClaudeShare)).toEqual([0.5, 0.95, 1, 0.01]);
  });
});
