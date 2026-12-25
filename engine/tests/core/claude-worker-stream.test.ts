/** The recorded run is `claude` 2.1.354, headless and read-only, with ids and paths removed. */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  claudeOutage,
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
});

describe("one line", () => {
  it("counts thinking as an answer begun, and says nothing for lines it does not read", () => {
    expect(parseClaudeLine('{"type":"system","subtype":"thinking_tokens"}')).toEqual({ kind: "assistant", steps: [] });
    for (const line of ["", "[claude-code:unrecognized_model] x", "[]", "null", '{"type":"system","subtype":"init"}', '{"type":"rate_limit_event"}']) {
      expect(parseClaudeLine(line)).toBeNull();
    }
  });

  it("never throws, whatever the program prints", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.json(), fc.record({
      type: fc.constantFrom("system", "assistant", "result", "rate_limit_event"), subtype: fc.anything(), message: fc.anything(),
      rate_limit_info: fc.anything(), usage: fc.anything(), result: fc.anything(),
    }).map((event) => JSON.stringify(event))), (line) => {
      const parsed = parseClaudeLine(line);
      if (parsed !== null) claudeOutage(withClaudeLine(NO_CLAUDE_RUN, parsed), 0.8, NOW);
    }));
  });
});

describe("which failures are the backend's", () => {
  // The first three were seen live; the others follow the API's documented statuses.
  it.each([
    ["no login", { api_error_status: null, api_error: "no_credential", result: "Not logged in · Please run /login" }, "login refused"],
    ["a refused key", { api_error_status: 401, api_error_type: "authentication_error" }, "login refused"],
    ["an unknown model", { api_error_status: 404, api_error_type: "not_found_error" }, null],
    ["a rate limit", { api_error_status: 429 }, "rate limited"],
    ["no credit", { api_error_status: 402 }, "usage limit reached"],
    ["an overloaded server", { api_error_status: 529 }, "server unavailable"],
    ["no connection", { api_error_status: null, result: "Unable to connect to API" }, "not answering"],
    ["a request the API refuses", { api_error_status: 400, result: "connection string is invalid" }, null],
    ["too many turns", { subtype: "error_max_turns" }, null],
  ])("%s", (_name, fields, reason) => {
    expect(claudeOutage(runOf(failed(fields)), 0.8, NOW)?.reason ?? null).toBe(reason);
  });

  it("holds a rejected plan until it resets", () => {
    const rejected = limits({ status: "rejected", resetsAt: NOW / 1000 + 60 });
    expect(claudeOutage(runOf(rejected, failed({ api_error_status: 429 })), 0.8, NOW)).toEqual({ reason: "usage limit reached", until: NOW + 60_000 });
  });

  it("is none for a run that crashed", () => {
    expect(claudeOutage(NO_CLAUDE_RUN, 0.8, NOW)).toBeNull();
  });
});

describe("the operator's own share of the week", () => {
  it("is kept once subagents used theirs, also after a run that succeeded", () => {
    expect(claudeOutage(runOf(week(0.79), DONE), 0.8, NOW)).toBeNull();
    expect(claudeOutage(runOf(week(0.8), DONE), 0.8, NOW)).toEqual({ reason: "80% of the week used, the rest is kept for you", until: NOW + 3_600_000 });
  });

  it("is 20 percent unless the variable says otherwise", () => {
    expect([undefined, "", " ", "0", "101", "x", "-5"].map(parseClaudeShare)).toEqual(Array(7).fill(0.8));
    expect(["50", " 95% ", "100", "1"].map(parseClaudeShare)).toEqual([0.5, 0.95, 1, 0.01]);
  });
});
