import { describe, expect, it } from "vitest";
import { captureKey } from "../../src/core/harness-capture";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import type { RunDirectoryError } from "../../src/orchestration/run-directory-handle";
import { renderUnansweredReport, summaryWithUnanswered, unansweredAttempts, unansweredReport, withUnansweredFindings } from "../../src/orchestration/unanswered-findings";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";

type Captured = Readonly<{ request: AgentRequestAuthority; answer: string | null }>;

const REPORTED = JSON.stringify({ findings: [{ severity: "critical", file: "src/a.ts", line: 4, claim: "lost critical" }] });
const CLEAN = JSON.stringify({ findings: [] });
const UNREADABLE: RunDirectoryError = { kind: "invalid-run-directory", field: "transcript", message: "transcript is unreadable" };

const request = (attempt: 1 | 2, overrides: Record<string, unknown> = {}): AgentRequestAuthority =>
  agentRequestAuthority("run.unanswered", { attempt, requestId: `request:reviewer:${attempt}`, ...overrides });

/** A run holding `captured`; an answer of null is a request no transcript was kept for. */
const run = (captured: readonly Captured[], unreadable: string | null = null): Parameters<typeof unansweredAttempts>[0] => ({
  readIssuedRequests: () => ({ ok: true, value: captured.map(({ request }) => request) }),
  readCapturedAttempts: () => ({ ok: true, value: new Set(captured.flatMap(({ request: { slotId, attempt }, answer }) => answer === null ? [] : [captureKey(slotId, attempt)])) }),
  readTranscriptBytes: ({ requestId }) => {
    const answer = captured.find(({ request }) => request.requestId === requestId)?.answer ?? null;
    return answer === null || requestId === unreadable ? { ok: false, error: UNREADABLE } : { ok: true, value: new TextEncoder().encode(answer) };
  },
});

describe("unansweredAttempts", () => {
  it.each(["standalone-review", "wave-gate"])("names what a refused %s attempt reported and its retry left out", (program) => {
    expect(unansweredAttempts(run([{ request: request(1, { program }), answer: REPORTED }, { request: request(2, { program }), answer: CLEAN }]))).toEqual({ ok: true, value: [{
      role: "code-reviewer", requestId: "request:reviewer:1", transcript: "transcripts/slot-1/attempt-1.raw",
      open: { kind: "findings", unreadable: 0, findings: [{ severity: "critical", location: { file: "src/a.ts", line: 4 }, claim: "lost critical" }] },
    }] });
  });

  describe("of a restarted slot (ADR-0204)", () => {
    const fresh = (attempt: 1 | 2, restart: number) => request(attempt, {
      slotId: `slot-1:restart-${restart}`, requestId: `request:reviewer:${attempt}:restart-${restart}`,
      outputSlot: { kind: "fixed-artifact-slot", path: `transcripts/slot-1:restart-${restart}/attempt-${attempt}.raw` },
    });
    const named = (captured: readonly Captured[]) => {
      const read = unansweredAttempts(run(captured));
      if (!read.ok) throw new Error(read.error.message);
      return (read.value ?? []).map(({ requestId }) => requestId);
    };

    it("compares every refused attempt, of both slots, with the last answer", () => {
      expect(named([
        { request: fresh(1, 1), answer: REPORTED }, { request: request(2), answer: REPORTED }, { request: fresh(2, 1), answer: CLEAN }, { request: request(1), answer: REPORTED },
      ])).toEqual(["request:reviewer:1", "request:reviewer:2", "request:reviewer:1:restart-1"]);
    });

    it("has nothing to say when the last answer repeats what the slot it replaced reported", () => {
      expect(named([{ request: request(1), answer: REPORTED }, { request: request(2), answer: CLEAN }, { request: fresh(1, 1), answer: REPORTED }])).toEqual([]);
    });

    it("reads the last restart's answer as the last", () => {
      expect(named([{ request: fresh(1, 2), answer: CLEAN }, { request: fresh(1, 1), answer: REPORTED }])).toEqual(["request:reviewer:1:restart-1"]);
    });
  });

  it("says nothing of another slot's attempts, and names what it finds in the order of the last answers", () => {
    const other = (attempt: 1 | 2) => request(attempt, { slotId: "slot-0", requestId: `request:other:${attempt}` });
    const read = unansweredAttempts(run([
      { request: request(1), answer: REPORTED }, { request: other(1), answer: REPORTED }, { request: other(2), answer: CLEAN }, { request: request(2), answer: CLEAN },
    ]));
    expect(read.ok && read.value?.map(({ requestId }) => requestId)).toEqual(["request:other:1", "request:reviewer:1"]);
  });

  it.each([
    ["a retry that repeats the finding", [{ request: request(1), answer: REPORTED }, { request: request(2), answer: REPORTED }]],
    ["an answer that needed no retry", [{ request: request(1), answer: REPORTED }]],
    ["a retry of an attempt no answer was kept of", [{ request: request(1), answer: null }, { request: request(2), answer: CLEAN }]],
    ["another slot's retry", [{ request: request(1), answer: REPORTED }, { request: request(2, { slotId: "slot-2" }), answer: CLEAN }]],
    ["a refutation ballot", ([1, 2] as const).map((attempt) => ({ request: request(attempt, { program: "refutation-panel" }), answer: attempt === 1 ? REPORTED : CLEAN }))],
    ["a spec check", ([1, 2] as const).map((attempt) => ({ request: request(attempt, { role: "spec-check-invoker" }), answer: attempt === 1 ? REPORTED : CLEAN }))],
  ])("has nothing to say about %s", (_case, captured) => {
    expect(unansweredAttempts(run(captured))).toEqual({ ok: true, value: null });
  });

  it.each(["request:reviewer:1", "request:reviewer:2"])("says so when the transcript of %s cannot be read, instead of naming nothing", (unreadable) => {
    expect(unansweredAttempts(run([{ request: request(1), answer: REPORTED }, { request: request(2), answer: CLEAN }], unreadable))).toEqual({ ok: false, error: UNREADABLE });
  });

  it("reports a run it cannot read as that, and one with nothing open as nothing", () => {
    const report = unansweredReport(run([{ request: request(1), answer: REPORTED }, { request: request(2), answer: CLEAN }], "request:reviewer:1"));
    expect(report).toEqual({ kind: "not-read", reason: UNREADABLE.message });
    expect(renderUnansweredReport(report!)).toContain(UNREADABLE.message);
    expect(unansweredReport(run([{ request: request(1), answer: REPORTED }]))).toBeNull();
  });

  it("renders each finding with its place, and where to read what could not be told apart", () => {
    const words = `{"findings":[{"claim":"no place"},{"file":"b.ts","claim":"no line"},{"severity":"critical","file":"a.ts","line":4,"claim":"placed"},{"claim":4}]}`;
    expect(renderUnansweredReport(unansweredReport(run([{ request: request(1), answer: words }, { request: request(2), answer: CLEAN }]))!).split("\n")).toEqual([
      "Unconfirmed: reported by a refused attempt and left out by its accepted retry",
      "- [unstated] (no location) — no place (code-reviewer, transcripts/slot-1/attempt-1.raw)",
      "- [unstated] b.ts — no line (code-reviewer, transcripts/slot-1/attempt-1.raw)",
      "- [critical] a.ts:4 — placed (code-reviewer, transcripts/slot-1/attempt-1.raw)",
      "- code-reviewer: read transcripts/slot-1/attempt-1.raw; it reports what could not be told apart",
    ]);
  });

  it("sends the reader to the transcript only for what could not be told apart", () => {
    const rendered = (answer: string) => renderUnansweredReport(unansweredReport(run([{ request: request(1), answer }, { request: request(2), answer: CLEAN }]))!).split("\n").slice(1);
    expect(rendered(REPORTED)).toEqual(["- [critical] src/a.ts:4 — lost critical (code-reviewer, transcripts/slot-1/attempt-1.raw)"]);
    expect(rendered("no JSON at all")).toEqual(["- code-reviewer: read transcripts/slot-1/attempt-1.raw; it reports what could not be told apart"]);
  });

  it.each(["readIssuedRequests", "readCapturedAttempts"] as const)("says so when %s fails", (read) => {
    expect(unansweredAttempts({ ...run([]), [read]: () => ({ ok: false, error: UNREADABLE }) })).toEqual({ ok: false, error: UNREADABLE });
  });
});

describe("what a run prints", () => {
  const open = run([{ request: request(1), answer: REPORTED }, { request: request(2), answer: CLEAN }]);
  const settled = run([{ request: request(1), answer: REPORTED }]);
  const done = { kind: "done", runId: "run.unanswered" } as const;

  it("carries the report on a finished run with something open, and on no other action", () => {
    expect(withUnansweredFindings(open, done)).toEqual({ ...done, unansweredFindings: unansweredReport(open) });
    expect(withUnansweredFindings(settled, done)).toBe(done);
    const waiting = { kind: "spawn-batch" } as const;
    expect(withUnansweredFindings(open, waiting)).toBe(waiting);
  });

  it("puts the report after a review's summary when something is open", () => {
    expect(summaryWithUnanswered(open, "0 criticals")).toMatch(/^0 criticals\n\nUnconfirmed: .*\n- \[critical\] src\/a\.ts:4 — lost critical/u);
    expect(summaryWithUnanswered(settled, "0 criticals")).toBe("0 criticals");
  });
});
