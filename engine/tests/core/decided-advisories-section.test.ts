/**
 * The decided-advisories section of a Task reviewer's packet and the Task's
 * brief section (ADR-0131, loom#249, loom#319): a reviewer reads each standing
 * deferral or dismissal of the Task's own advisories and each deferral routed
 * to it, bound to the records its Review Run was installed with; the brief
 * carries the routed deferrals and the Task's own `fixed` advisories.
 */
import { describe, expect, it } from "vitest";
import { taskAdvisoryObligations } from "../../src/core/advisory-disposition";
import { advisoryDisposition, type AdvisoryDispositionInput } from "../../src/core/advisory-disposition-wire";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { packetDispositions, renderDecidedAdvisories } from "../../src/core/decided-advisories-section";
import { NO_DEFERRED_ADVISORIES, renderTaskAdvisories } from "../../src/core/implementation-brief";
import type { CurrentReviewRun } from "../../src/core/findings-shape";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import type { Finding, Task, TaskGraph } from "../../src/types";
import { findingFixture } from "../fixtures/finding";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { NO_TASK_ADVISORIES } from "../fixtures/task-advisories";
import { value } from "../fixtures/parse-result";
import { dispositionCount } from "../fixtures/disposition-count";

const DISMISSED = findingFixture("code-reviewer-1", "advisory", "src/codec.ts");
const DEFERRED = findingFixture("code-reviewer-2", "advisory", null);
const FIXED = findingFixture("code-reviewer-3", "advisory", "src/codec.ts");
const UNDECIDED = findingFixture("code-reviewer-4", "advisory", "src/codec.ts");

const task = (id: string, wave: number, findings: readonly Finding[], extra: Partial<Task> = {}): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: [], status: wave === 1 ? "implemented" : "pending",
  findings, advisory_findings: findings.map(({ claim }) => claim), ...extra,
});

const record = (findingId: string, overrides: Partial<AdvisoryDispositionInput> = {}): AdvisoryDisposition =>
  value(advisoryDisposition({
    wave: 1, advisory: { kind: "finding", taskId: "T1", findingId }, decision: "dismissed", reason: `${findingId} reason`,
    target: null, anchor: { kind: "task", digest: "e".repeat(64) }, ...overrides,
  }));

const RECORDS = [
  record(DISMISSED.id),
  record(DEFERRED.id, { decision: "deferred", target: { kind: "task", taskId: "T2" } }),
  record(FIXED.id, { decision: "fixed", anchor: null }),
];

const graph = (records: readonly AdvisoryDisposition[] = RECORDS): TaskGraph => ({
  ...graphFixture([task("T1", 1, [DISMISSED, DEFERRED, FIXED, UNDECIDED]), task("T2", 2, []), task("T3", 2, [])]),
  advisory_dispositions: records,
});
const byId = (g: TaskGraph, id: string): Task => g.tasks.find((candidate) => candidate.id === id)!;

describe("renderDecidedAdvisories: what a reviewer of the Task is told was decided", () => {
  it("lists the source Task's standing deferrals and dismissals with their reasons, never a fix or an undecided one", () => {
    const text = renderDecidedAdvisories(graph(), byId(graph(), "T1"))!;
    expect(text).toContain("Decided advisories for Task T1");
    expect(text).toContain("Do not raise one of these again unless you name what changed that defeats its reason");
    expect(text).toContain(`- T1:code-reviewer-1 [dismissed] src/codec.ts:1: ${DISMISSED.claim}\n  Reason: code-reviewer-1 reason`);
    expect(text).toContain(`- T1:code-reviewer-2 [deferred to T2] no file named: ${DEFERRED.claim}`);
    expect(text).not.toContain("code-reviewer-3");
    expect(text).not.toContain("code-reviewer-4");
    expect(text).not.toContain("Deferred to this Task by an earlier Wave");
  });

  it("tells the target Task's reviewers what was routed to it, where from and why", () => {
    const routed = { ...graph(), current_wave: 2 };
    const text = renderDecidedAdvisories(routed, byId(routed, "T2"))!;
    expect(text).toContain("Deferred to this Task by an earlier Wave. Judge whether this Task resolved each");
    expect(text).toContain(`- T1:code-reviewer-2 (deferred in Wave 1) from T1, no file named: ${DEFERRED.claim}\n  Deferred because: code-reviewer-2 reason`);
    expect(renderDecidedAdvisories(routed, byId(routed, "T3"))).toBeNull();
  });

  it("is absent when no decision concerns the Task, so its packet keeps its bytes", () => {
    expect(renderDecidedAdvisories(graph([]), byId(graph([]), "T1"))).toBeNull();
    expect(renderDecidedAdvisories(graph([RECORDS[2]!]), byId(graph(), "T1"))).toBeNull();
  });
});

describe("packetDispositions: a packet is bound to the records its Review Run was installed with", () => {
  const CURRENT_RUN: CurrentReviewRun = {
    generation: 1, packet_id: "b".repeat(64), head_sha: "2".repeat(40), expected_agents: ["code-reviewer"], prior_finding_ids: [],
    workspace_scope: ["src/codec.ts"], workspace_head_sha: "3".repeat(40), wave_gate_run_id: "run.a", wave_gate_authority_digest: "a".repeat(64),
    reviewer_protocol: REVIEWER_PROTOCOL_V2, evidence: [],
    slot_authority: [{ agent: "code-reviewer", slot_id: "review-slot:current", attempted: 1, request_id: "request.1", context_digest: "d".repeat(64) }],
  };
  const withRun = (seen: number | undefined): Task => ({
    ...byId(graph(), "T1"),
    review_run: seen === undefined ? CURRENT_RUN : { ...CURRENT_RUN, dispositions_seen: dispositionCount(seen) },
  });

  it("reads every record with no run installed, only the first dispositions_seen with one, and none on a run installed before the count", () => {
    expect(packetDispositions(graph(), byId(graph(), "T1"))).toEqual(RECORDS);
    expect(packetDispositions(graph(), withRun(1))).toEqual(RECORDS.slice(0, 1));
    expect(packetDispositions(graph(), withRun(undefined))).toEqual([]);
  });

  it("does not change an issued packet when a decision is recorded while its run collects", () => {
    const installed = withRun(1);
    const before = renderDecidedAdvisories(graph(RECORDS.slice(0, 1)), installed);
    expect(renderDecidedAdvisories(graph(), installed)).toBe(before);
    expect(before).toContain("T1:code-reviewer-1");
  });
});

describe("renderTaskAdvisories: the brief's {deferred_advisories} section", () => {
  it("lists the deferrals routed to the Task, and the Task's own advisories recorded fixed", () => {
    const routed = { ...graph(), current_wave: 2 };
    expect(renderTaskAdvisories(taskAdvisoryObligations(routed, byId(routed, "T2")))).toBe([
      "Deferred to this Task:",
      `- T1:code-reviewer-2 (deferred in Wave 1) from T1, no file named: ${DEFERRED.claim}`,
      "  Deferred because: code-reviewer-2 reason",
    ].join("\n"));
    expect(renderTaskAdvisories(taskAdvisoryObligations(graph(), byId(graph(), "T1")))).toBe([
      "Recorded fixed on this Task, still open until a reviewer judges it resolved:",
      `- T1:code-reviewer-3, src/codec.ts:1: ${FIXED.claim}`,
      "  Recorded fixed: code-reviewer-3 reason",
    ].join("\n"));
  });

  it("says so when nothing is routed to the Task", () => {
    expect(renderTaskAdvisories(taskAdvisoryObligations(graph(), byId(graph(), "T3")))).toBe(NO_DEFERRED_ADVISORIES);
    expect(renderTaskAdvisories(NO_TASK_ADVISORIES)).toBe(NO_DEFERRED_ADVISORIES);
  });

  it("drops a fixed advisory once a reviewer resolved it", () => {
    const resolved = { ...graph(), tasks: graph().tasks.map((t) => (t.id === "T1" ? { ...t, findings: [DISMISSED, DEFERRED, UNDECIDED] } : t)) };
    expect(taskAdvisoryObligations(resolved, byId(resolved, "T1")).fixed).toEqual([]);
  });
});
