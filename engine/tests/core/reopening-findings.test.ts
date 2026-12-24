/**
 * The Findings a reopening is for (ADR-0176): how the operator names them,
 * which answers are refused, and which named Findings still stand.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  judgeFindingGrounds,
  parseFindingGrounds,
  parseReopenedFinding,
  reopenedFindingName,
  reopenedFindings,
  sameReopenedFindings,
  type FindingGrounds,
} from "../../src/core/reopening-findings";
import type { Finding, TaskReopeningAudit } from "../../src/types";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { parseTaskId, type TaskId } from "../../src/core/task-id";
import { reopenedTaskIds } from "../../src/core/task-revalidation";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { disposition, fixed } from "../fixtures/advisory-disposition";
import { findingFixture } from "../fixtures/finding";
import { findingId } from "../fixtures/finding-id";
import { value } from "../fixtures/parse-result";

const taskId = (raw: string) => value(parseTaskId(raw));
const T1 = taskId("T1");
const T2 = taskId("T2");
const FIRST = findingFixture("code-reviewer-1", "critical");
const SECOND = findingFixture("code-reviewer-2", "advisory");
const task = (id: string, findings?: readonly Finding[]) => ({ id, findings });
const grounds = (findings: readonly string[], none: readonly string[] = []): FindingGrounds =>
  value(parseFindingGrounds([T1, T2], findings, none));

describe("naming a Finding of a Task", () => {
  it("reads back every name it prints (property)", () => {
    fc.assert(fc.property(fc.nat(), fc.constantFrom("code-reviewer", "comment-analyzer"), fc.integer({ min: 1, max: 999 }), (task, agent, ordinal) => {
      const named = { taskId: taskId(`T${task}`), findingId: findingId(`${agent}-${ordinal}`) };
      expect(parseReopenedFinding(reopenedFindingName(named))).toEqual(named);
    }));
  });

  it.each(["", "T1", "T1:", ":code-reviewer-1", "code-reviewer-1", "t1:code-reviewer-1", "T1:code reviewer", "T1:a:b"])("refuses %j", (raw) => {
    expect(parseReopenedFinding(raw)).toBeNull();
  });
});

describe("parseFindingGrounds: at most one answer per Task", () => {
  it("keeps every named Finding and every Task it is for none of", () => {
    expect([...grounds(["T1:code-reviewer-1", "T1:code-reviewer-2"], ["T2"])]).toEqual([
      ["T1", { kind: "findings", findings: [{ taskId: "T1", findingId: "code-reviewer-1" }, { taskId: "T1", findingId: "code-reviewer-2" }] }],
      ["T2", { kind: "no-finding" }],
    ]);
  });

  it.each<[string, readonly string[], readonly string[], string]>([
    ["a malformed name", ["T1-code-reviewer-1"], [], "--finding must be <task-id>:<finding-id>, not 'T1-code-reviewer-1'"],
    ["a Finding of a Task not reopened", ["T3:code-reviewer-1"], [], "--finding T3:code-reviewer-1 is of a Task no --task names"],
    ["a repeated Finding", ["T1:code-reviewer-1", "T1:code-reviewer-1"], [], "--finding T1:code-reviewer-1 is given twice"],
    ["no Finding of a Task not reopened", [], ["T3"], "--no-finding T3 is not a Task a --task names"],
    ["no Finding of a Task twice", [], ["T1", "T1"], "--no-finding T1 is given twice"],
    ["both answers for one Task", ["T1:code-reviewer-1"], ["T1"], "T1 is given both --finding and --no-finding"],
  ])("refuses %s", (_name, findings, none, error) => {
    expect(parseFindingGrounds([T1, T2], findings, none)).toEqual({ ok: false, error });
  });
});

describe("judgeFindingGrounds: no open Finding is passed over in silence", () => {
  it("names the Findings in Task then Finding order, however they were typed", () => {
    const typed = grounds(["T2:code-reviewer-1", "T1:code-reviewer-2", "T1:code-reviewer-1"]);
    expect(judgeFindingGrounds([task("T1", [FIRST, SECOND]), task("T2", [FIRST])], typed)).toEqual({
      ok: true,
      value: [
        { taskId: "T1", findingId: "code-reviewer-1" },
        { taskId: "T1", findingId: "code-reviewer-2" },
        { taskId: "T2", findingId: "code-reviewer-1" },
      ],
    });
  });

  it("asks nothing of a Task with no open Finding, and takes an answer that it is for none", () => {
    expect(judgeFindingGrounds([task("T1"), task("T2", [])], grounds([]))).toEqual({ ok: true, value: [] });
    expect(judgeFindingGrounds([task("T1", [FIRST]), task("T2")], grounds([], ["T1", "T2"]))).toEqual({ ok: true, value: [] });
  });

  it("refuses a Task whose open Findings the request does not answer, listing them, though another Task is answered", () => {
    const result = judgeFindingGrounds([task("T1", [FIRST]), task("T2", [FIRST, SECOND])], grounds(["T1:code-reviewer-1"]));
    expect(result).toMatchObject({ ok: false, error: { kind: "findings-unnamed" } });
    if (!result.ok) {
      expect(result.error.message).toContain("T2 has open Findings (T2:code-reviewer-1, T2:code-reviewer-2)");
      expect(result.error.message).toContain("--no-finding T2");
    }
  });

  it("refuses a Finding that is not open on its Task, saying which are", () => {
    expect(judgeFindingGrounds([task("T1", [SECOND])], grounds(["T1:code-reviewer-1"]))).toEqual({
      ok: false,
      error: { kind: "finding-not-open", message: "T1:code-reviewer-1 is not an open Finding of T1; its open Findings are T1:code-reviewer-2" },
    });
    expect(judgeFindingGrounds([task("T1")], grounds(["T1:code-reviewer-1"]))).toEqual({
      ok: false,
      error: { kind: "finding-not-open", message: "T1:code-reviewer-1 is not an open Finding of T1; it has none" },
    });
  });
});

describe("sameReopenedFindings", () => {
  const one = { taskId: T1, findingId: FIRST.id };
  const other = { taskId: T2, findingId: FIRST.id };
  it("compares Task and Finding, in any order", () => {
    expect(sameReopenedFindings([], [])).toBe(true);
    expect(sameReopenedFindings([one, other], [other, one])).toBe(true);
    expect(sameReopenedFindings([one], [other])).toBe(false);
    expect(sameReopenedFindings([one], [])).toBe(false);
    expect(sameReopenedFindings([one], [one, other])).toBe(false);
  });
});

describe("reopenedFindings: what the operator last reopened a Task for", () => {
  const audit = (reopened: NonEmpty<TaskId>, findings?: TaskReopeningAudit["findings"], swept: readonly TaskId[] = []): TaskReopeningAudit => ({
    schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, ...value(reopenedTaskIds(reopened, swept)), reason: "r", abandonedRunId: null,
    ...(findings === undefined ? {} : { findings }),
  });
  const named = audit([T1, T2], [{ taskId: T1, findingId: SECOND.id }, { taskId: T2, findingId: FIRST.id }]);
  const after = (...task_reopening_history: readonly TaskReopeningAudit[]) => ({ task_reopening_history });

  it("is the Task's own named Findings that are still open", () => {
    expect(reopenedFindings(after(named), task("T1", [FIRST, SECOND]))).toEqual([SECOND]);
    expect(reopenedFindings(after(named), task("T1", [FIRST]))).toEqual([]);
    expect(reopenedFindings(after(named), task("T1"))).toEqual([]);
    expect(reopenedFindings({}, task("T1", [FIRST]))).toEqual([]);
  });

  it("outlives a reopening of another Task, and ends with one of this Task that names none", () => {
    expect(reopenedFindings(after(named, audit([T2])), task("T1", [FIRST, SECOND]))).toEqual([SECOND]);
    expect(reopenedFindings(after(named, audit([T1])), task("T1", [FIRST, SECOND]))).toEqual([]);
  });

  it("outlives a reopening that only swept the Task back, which nobody reopened it for", () => {
    const sibling = audit([T1, T2], [{ taskId: T2, findingId: FIRST.id }], [T1]);
    expect(reopenedFindings(after(named, sibling), task("T1", [FIRST, SECOND]))).toEqual([SECOND]);
  });

  it("leaves out a Finding deferred or dismissed since, but not one recorded fixed", () => {
    const advisory = { kind: "finding", taskId: "T1", findingId: SECOND.id } as const;
    const decided = (record: AdvisoryDisposition) => reopenedFindings({ ...after(named), advisory_dispositions: [record] }, task("T1", [FIRST, SECOND]));
    expect(decided(disposition({ advisory, decision: "dismissed", target: null }))).toEqual([]);
    expect(decided(disposition({ advisory }))).toEqual([]);
    expect(decided(fixed(advisory))).toEqual([SECOND]);
  });
});
