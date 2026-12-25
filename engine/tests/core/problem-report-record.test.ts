/**
 * Problem Reports on the State File (ADR-0178): the identity of a record, the
 * decision that answers one, and the parser that re-proves both lists.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  appendProblemRecords,
  type ProblemReportAnswer,
  type ProblemReportRecord,
  MAX_ANSWER_TEXT_LENGTH,
  parseProblemReportAnswer,
  parseProblemReportDecision,
  parseProblemReportRecord,
  problemKeyOf,
  problemReportIdOf,
} from "../../src/core/problem-report-record";
import { parseTaskId } from "../../src/core/task-id";
import { parseTaskGraph } from "../../src/state-file-wire";
import { refusal, value } from "../fixtures/parse-result";
import { BUG, CONTRACT_WRONG, decisionOf, problemReportArbitrary, recordOf, reportingAttempt, SCOPE_NEED } from "../fixtures/problem-report";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const wire = (raw: unknown): unknown => JSON.parse(JSON.stringify(raw));
const RECORD = recordOf(BUG);
/** The same problem, stated by a later attempt. */
const AGAIN = recordOf(BUG, reportingAttempt("T1", 1, "2026-12-24T09:00:00.000Z"));
const ANSWER = { schemaVersion: 1, reportId: RECORD.id, ...decisionOf("fixed") };

describe("a record's identity", () => {
  it("is its Task, its attempt and its content; its problem is the Task and the content alone", () => {
    const [T1, T2] = [value(parseTaskId("T1")), value(parseTaskId("T2"))];
    const { attempt } = RECORD;
    fc.assert(fc.property(problemReportArbitrary, problemReportArbitrary, (left, right) => {
      const same = JSON.stringify(left) === JSON.stringify(right);
      for (const identity of [problemReportIdOf, problemKeyOf]) {
        expect(identity({ taskId: T1, attempt, report: left }) === identity({ taskId: T1, attempt, report: right })).toBe(same);
        expect(identity({ taskId: T2, attempt, report: left })).not.toBe(identity({ taskId: T1, attempt, report: left }));
      }
    }));
    expect(AGAIN.id).not.toBe(RECORD.id);
    expect(problemKeyOf(AGAIN)).toBe(problemKeyOf(RECORD));
  });

  it("round-trips through the State File", () => {
    fc.assert(fc.property(problemReportArbitrary, (report) => {
      const record = recordOf(report);
      expect(value(parseProblemReportRecord(wire(record), []))).toEqual(record);
    }));
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["an id of other content", { id: recordOf(SCOPE_NEED).id }, `id must be ${RECORD.id}`],
    ["an id of another attempt", { id: AGAIN.id }, `id must be ${RECORD.id}`],
    ["an extra field", { note: "x" }, "must have exactly"],
    ["another schema", { schemaVersion: 2 }, "unsupported schemaVersion"],
    ["Wave 0", { wave: 0 }, "wave must be a positive integer"],
    ["half a Wave", { wave: 1.5 }, "wave must be a positive integer"],
    ["a Wave that is text", { wave: "1" }, "wave must be a positive integer"],
    ["a malformed Task id", { taskId: "one" }, "T"],
    ["a malformed attempt", { attempt: "abc" }, "attempt"],
    ["a malformed report", { report: { ...BUG, line: 0 } }, "line must be a positive integer"],
  ])("refuses %s", (_label, patch, message) => {
    expect(refusal(parseProblemReportRecord({ ...RECORD, ...patch }, []))).toContain(message);
  });

  it("refuses what is no record at all", () => {
    for (const raw of [null, "problem", [RECORD]]) expect(refusal(parseProblemReportRecord(raw, []))).toContain("must have exactly");
  });

  it("refuses a report recorded twice", () => {
    expect(refusal(parseProblemReportRecord(RECORD, [RECORD]))).toContain(`repeats report ${RECORD.id}`);
  });
});

describe("appendProblemRecords", () => {
  it("appends each problem once with its Wave, and returns the same list when nothing is new", () => {
    const reported = [BUG, SCOPE_NEED, BUG].map((report) => ({ taskId: RECORD.taskId, attempt: RECORD.attempt, report }));
    const records = appendProblemRecords([], [], reported, 1);
    expect(records).toEqual([RECORD, recordOf(SCOPE_NEED)]);
    expect(appendProblemRecords(records, [], reported, 1)).toBe(records);
    expect(appendProblemRecords([], [], reported.slice(0, 1), 4)).toMatchObject([{ wave: 4 }]);
  });

  it("agrees with the State File's rule over any answers: whatever it appends loads", () => {
    const attempts = ["09", "10", "11"].map((hour) => reportingAttempt("T1", 1, `2026-12-24T${hour}:00:00.000Z`));
    const decisions = fc.constantFrom(null, decisionOf("fixed"), decisionOf("dismissed"), decisionOf("filed", "later", "#12"));
    fc.assert(fc.property(fc.array(decisions, { minLength: 3, maxLength: 3 }), (chosen) => {
      const log = attempts.reduce<{ records: readonly ProblemReportRecord[]; answers: readonly ProblemReportAnswer[] }>(({ records, answers }, attempt, index) => {
        const next = appendProblemRecords(records, answers, [{ taskId: attempt.taskId, attempt: attempt.authorityDigest, report: BUG }], 1);
        const [last, decision] = [next.at(-1), chosen[index] ?? null];
        const answered = last === undefined || decision === null || answers.some(({ reportId }) => reportId === last.id);
        return { records: next, answers: answered ? answers : [...answers, { schemaVersion: 1, reportId: last.id, ...decision }] };
      }, { records: [], answers: [] });
      const graph = graphFixture([taskFixture({ id: "T1", description: "ledger", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [] })]);
      expect(parseTaskGraph(wire({ ...graph, problem_reports: log.records, problem_report_answers: log.answers }))).toMatchObject({ ok: true });
    }));
  });
});

describe("parseProblemReportDecision", () => {
  it.each(["#12", "peterstorm/loom#331", "https://github.com/peterstorm/loom/issues/331"])("files a report as %s", (reference) => {
    expect(value(parseProblemReportDecision({ answer: "filed", reason: "not in this run", reference }))).toEqual({ answer: "filed", reason: "not in this run", reference });
  });

  it.each<[string, string, unknown, unknown, string]>([
    ["an unknown answer", "ignored", "x", null, "must be one of fixed, dismissed, filed"],
    ["a filed report without its reference", "filed", "later", null, "names its reference"],
    ["a reference that is prose", "filed", "later", "the backlog", "must be an issue id"],
    ["an unsafe URL", "filed", "later", "http://example.test/1", "must be an issue id"],
    ["a reference that is not text", "filed", "later", 12, "reference must be non-empty text"],
    ["issue zero", "filed", "later", "#0", "must be an issue id"],
    ["a reference on a fix", "fixed", "done", "#12", "belongs to a filed report, not to a fixed one"],
    ["a reference on a dismissal", "dismissed", "no", "#12", "not to a dismissed one"],
    ["a blank reason", "fixed", " ", null, "reason must be non-empty"],
    ["a reason that is too long", "fixed", "x".repeat(MAX_ANSWER_TEXT_LENGTH + 1), null, `at most ${MAX_ANSWER_TEXT_LENGTH}`],
  ])("refuses %s", (_label, answer, reason, reference, message) => {
    expect(refusal(parseProblemReportDecision({ answer, reason, reference }))).toContain(message);
  });
});

describe("parseProblemReportAnswer", () => {
  it("round-trips, and answers only a recorded report, once", () => {
    const answer = value(parseProblemReportAnswer(wire(ANSWER), [], [RECORD]));
    expect(answer).toEqual(ANSWER);
    expect(refusal(parseProblemReportAnswer(ANSWER, [answer], [RECORD]))).toContain("a second time");
    expect(refusal(parseProblemReportAnswer(ANSWER, [], []))).toContain("names no entry of problem_reports");
    expect(refusal(parseProblemReportAnswer({ ...ANSWER, reference: "#1" }, [], [RECORD]))).toContain("not to a fixed one");
    expect(refusal(parseProblemReportAnswer({ ...ANSWER, by: "me" }, [], [RECORD]))).toContain("must have exactly");
    expect(refusal(parseProblemReportAnswer({ ...ANSWER, schemaVersion: 2 }, [], [RECORD]))).toContain("unsupported schemaVersion");
  });
});

describe("the State File", () => {
  const graph = graphFixture([taskFixture({ id: "T1", description: "ledger", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: ["src/a.ts"] })]);
  const load = (lists: Record<string, unknown>) => parseTaskGraph(wire({ ...graph, ...lists }));

  it("loads without either list, and adds neither", () => {
    const loaded = value(load({}));
    expect(loaded).not.toHaveProperty("problem_reports");
    expect(loaded).not.toHaveProperty("problem_report_answers");
  });

  it("keeps both lists, and a report whose Task is no longer in the roster", () => {
    const removed = recordOf(CONTRACT_WRONG, reportingAttempt("T9", 3));
    const lists = { problem_reports: [RECORD, removed], problem_report_answers: [ANSWER] };
    expect(value(load(lists))).toMatchObject(lists);
  });

  it("loads a problem recorded again after its fix, and refuses one whose earlier record is open, dismissed or filed", () => {
    const lists = { problem_reports: [RECORD, AGAIN], problem_report_answers: [ANSWER] };
    expect(value(load(lists))).toMatchObject(lists);
    const refused = `${RECORD.id} again, which is not answered fixed`;
    expect(refusal(load({ problem_reports: [RECORD, AGAIN] }))).toContain(refused);
    for (const decision of [decisionOf("dismissed"), decisionOf("filed", "later", "#12")]) {
      expect(refusal(load({ ...lists, problem_report_answers: [{ ...ANSWER, ...decision }] }))).toContain(refused);
    }
    // The later record's own answer does not stand in for the earlier one's.
    expect(refusal(load({ ...lists, problem_report_answers: [{ ...ANSWER, reportId: AGAIN.id }] }))).toContain(refused);
    expect(load({ problem_reports: [RECORD, recordOf(BUG, reportingAttempt("T2"))] }).ok).toBe(true);
  });

  it("refuses a changed record, a repeated one, and an answer to none, each by its place", () => {
    const refused = (lists: Record<string, unknown>): string => JSON.stringify(load(lists));
    expect(refused({ problem_reports: [{ ...RECORD, report: SCOPE_NEED }] })).toMatch(/"ok":false.*problem_reports\[0\]/);
    expect(refused({ problem_reports: [RECORD, RECORD] })).toMatch(/"ok":false.*problem_reports\[1\]/);
    expect(refused({ problem_report_answers: [ANSWER] })).toMatch(/"ok":false.*problem_report_answers\[0\]/);
    expect(refused({ problem_reports: "none" })).toContain("\"ok\":false");
  });
});
