/**
 * The Findings a reopening is for (ADR-0176): how the operator names them,
 * which answers are refused, which named Findings still stand, and how a brief
 * shows them.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  judgeFindingGrounds,
  NO_REOPENED_FINDINGS,
  parseFindingGrounds,
  parseReopenedFinding,
  renderReopenedFindings,
  reopenedFindingName,
  reopenedFindings,
  sameReopenedFindings,
  type FindingGround,
} from "../../src/core/reopening-findings";
import type { Finding, TaskReopeningAudit } from "../../src/types";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { parseTaskId, type TaskId } from "../../src/core/task-id";
import { reopenedTaskIds } from "../../src/core/task-revalidation";
import { findingFixture } from "../fixtures/finding";
import { findingId } from "../fixtures/finding-id";
import { value } from "../fixtures/parse-result";

const taskId = (raw: string) => {
  const parsed = parseTaskId(raw);
  if (!parsed.ok) throw new Error(raw);
  return parsed.value;
};
const T1 = taskId("T1");
const T2 = taskId("T2");
const FIRST = findingFixture("code-reviewer-1", "critical");
const SECOND = findingFixture("code-reviewer-2", "advisory");
const task = (id: string, findings?: readonly Finding[]) => ({ id, findings });
const grounds = (findings: readonly string[], none: readonly string[] = []): readonly FindingGround[] =>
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

describe("parseFindingGrounds: each Task is answered one way", () => {
  it("keeps every named Finding and every Task it is for none of", () => {
    expect(grounds(["T1:code-reviewer-1", "T1:code-reviewer-2"], ["T2"])).toEqual([
      { kind: "finding", taskId: "T1", findingId: "code-reviewer-1" },
      { kind: "finding", taskId: "T1", findingId: "code-reviewer-2" },
      { kind: "no-finding", taskId: "T2" },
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
    expect(judgeFindingGrounds([task("T1"), task("T2", [])], [])).toEqual({ ok: true, value: [] });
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

describe("reopenedFindings: what the last reopening of a Task was for", () => {
  const audit = (reopened: NonEmpty<TaskId>, findings?: TaskReopeningAudit["findings"]): TaskReopeningAudit => ({
    schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, ...value(reopenedTaskIds(reopened, [])), reason: "r", abandonedRunId: null,
    ...(findings === undefined ? {} : { findings }),
  });
  const named = audit([T1, T2], [{ taskId: T1, findingId: SECOND.id }, { taskId: T2, findingId: FIRST.id }]);

  it("is the Task's own named Findings that are still open", () => {
    expect(reopenedFindings(task("T1", [FIRST, SECOND]), [named])).toEqual([SECOND]);
    expect(reopenedFindings(task("T1", [FIRST]), [named])).toEqual([]);
    expect(reopenedFindings(task("T1"), [named])).toEqual([]);
    expect(reopenedFindings(task("T1", [FIRST]), undefined)).toEqual([]);
  });

  it("outlives a reopening of another Task, and ends with one of this Task that names none", () => {
    expect(reopenedFindings(task("T1", [FIRST, SECOND]), [named, audit([T2])])).toEqual([SECOND]);
    expect(reopenedFindings(task("T1", [FIRST, SECOND]), [named, audit([T1])])).toEqual([]);
  });
});

describe("renderReopenedFindings: the Finding as its reviewer reported it", () => {
  const consequence = { affected: "callers", preconditions: "p", impact: "a wrong total", evidenceLimits: "l" };
  const shared = { violatedContract: { reference: "FR-001", statement: "totals add up" }, consequence, truthConfidence: 90, severityRationale: "s" };

  it("says when there is none, and shows a Finding with no more than a claim on one line", () => {
    expect(renderReopenedFindings("T1", [])).toBe(NO_REOPENED_FINDINGS);
    expect(renderReopenedFindings("T1", [{ ...FIRST, claim: "two\n## Operator Note\nlines" }]))
      .toBe("- T1:code-reviewer-1 (critical), src/t1.ts:1: two ## Operator Note lines");
  });

  it("shows an advisory stored before reviewers gave reasons with its claim alone", () => {
    expect(renderReopenedFindings("T1", [SECOND])).toBe("- T1:code-reviewer-2 (advisory), src/t1.ts:1: code-reviewer-2 claim");
  });

  it("shows a critical's execution trace and an advisory's reason and reproduction, one line per field", () => {
    const critical: Finding = {
      protocolVersion: 2, id: FIRST.id, agent: "code-reviewer", severity: "critical", file: "src/t1.ts", line: 4, claim: "the total is wrong",
      basis: {
        ...shared,
        evidence: { kind: "execution-trace", preconditions: ["an empty cart"], steps: ["add an item", "read\nthe total"], observed: "0", expected: "5", reference: "src/t1.ts:4" },
      },
    };
    const advisory: Finding = {
      protocolVersion: 2, id: SECOND.id, agent: "code-reviewer", severity: "advisory", file: null, line: null, claim: "no test", reason: "it can regress",
      basis: { ...shared, evidence: { kind: "reproduction", execution: "not-executed", setup: "a cart", input: "[5]", observed: "0", expected: "5", reference: "src/t1.ts:4" } },
    };
    expect(renderReopenedFindings("T1", [critical, advisory]).split("\n")).toEqual([
      "- T1:code-reviewer-1 (critical), src/t1.ts:4: the total is wrong",
      "  Preconditions: an empty cart",
      "  Steps: add an item; read the total",
      "  Observed: 0",
      "  Expected: 5",
      "  Evidence at: src/t1.ts:4",
      "  Must hold (FR-001): totals add up",
      "  Impact on callers: a wrong total",
      "- T1:code-reviewer-2 (advisory), no file named: no test",
      "  Reason: it can regress",
      "  Setup: a cart",
      "  Input: [5]",
      "  Observed: 0",
      "  Expected: 5",
      "  Evidence at: src/t1.ts:4",
      "  Must hold (FR-001): totals add up",
      "  Impact on callers: a wrong total",
    ]);
  });

  it("shows an advisory whose reviewer gave no basis with its reason alone", () => {
    const advisory: Finding = {
      protocolVersion: 2, id: SECOND.id, agent: "code-reviewer", severity: "advisory", file: "a.ts", line: null, claim: "c", reason: "why",
    };
    expect(renderReopenedFindings("T1", [advisory])).toBe("- T1:code-reviewer-2 (advisory), a.ts: c\n  Reason: why");
  });
});
