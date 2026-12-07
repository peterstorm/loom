/**
 * Orchestration Completion (pure): a finished graph has Tasks, every one
 * completed, and no active Wave Gate run; every unmet condition is named.
 */

import { describe, expect, it } from "vitest";
import {
  completedGraphArchiveLeaf,
  completionArchive,
  describeCompletionShortfall,
  leftoverDeferrals,
  judgeOrchestrationCompletion,
  renderCompletionRefusal,
} from "../../src/core/orchestration-completion";
import { activeWaveGateFixture, graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { RUN_RETRO_SKIPPED } from "../fixtures/retro-record";
import { advisoryDisposition, type AdvisoryDispositionInput } from "../../src/core/advisory-disposition-wire";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { findingFixture } from "../fixtures/finding";
import type { Task, TaskGraph } from "../../src/types";
import { value } from "../fixtures/parse-result";
import { storedDisposition } from "../fixtures/stored-disposition";

/** A graph whose run retro is recorded, so only the conditions under test decide. */
const retroed = (tasks: readonly Task[]): TaskGraph => ({ ...graphFixture([...tasks]), retro_records: RUN_RETRO_SKIPPED });

const task = (id: string, status: "pending" | "implemented" | "completed") =>
  taskFixture({ id, description: id, wave: 1, depends_on: [], agent: "code-implementer-agent", status });

describe("judgeOrchestrationCompletion", () => {
  it("is complete when every Task is completed and no Wave Gate is active", () => {
    expect(judgeOrchestrationCompletion(retroed([task("T1", "completed"), task("T2", "completed")])))
      .toEqual({ kind: "complete" });
  });

  it("refuses a finished run without a run-scope retro, naming how to record or skip it (ADR-0083)", () => {
    expect(judgeOrchestrationCompletion(graphFixture([task("T1", "completed")])))
      .toEqual({ kind: "incomplete", shortfalls: [{ kind: "retro-missing" }] });
    const waveOnly: TaskGraph = {
      ...graphFixture([task("T1", "completed")]),
      retro_records: [{ schemaVersion: 1, kind: "retro-recorded", scope: { kind: "wave", wave: 1 }, path: ".claude/retros/w1.md", digest: "a".repeat(64) }],
    };
    expect(judgeOrchestrationCompletion(waveOnly).kind).toBe("incomplete");
  });

  it("names every Task that is not completed", () => {
    expect(judgeOrchestrationCompletion(retroed([task("T1", "completed"), task("T2", "implemented"), task("T3", "pending")])))
      .toEqual({
        kind: "incomplete",
        shortfalls: [
          { kind: "task-not-completed", taskId: "T2", status: "implemented" },
          { kind: "task-not-completed", taskId: "T3", status: "pending" },
        ],
      });
  });

  it("refuses while a Wave Gate run is registered as active", () => {
    const graph = { ...graphFixture([task("T1", "completed")]), active_wave_gate: activeWaveGateFixture({ runId: "wg-1", wave: 1, authorityDigest: "a".repeat(64) }) };
    const completion = judgeOrchestrationCompletion(graph);
    expect(completion.kind).toBe("incomplete");
    if (completion.kind === "incomplete") expect(describeCompletionShortfall(completion.shortfalls[0])).toBe("Wave Gate run wg-1 is still registered as active");
  });

  it("refuses a graph with no Tasks", () => {
    expect(judgeOrchestrationCompletion(retroed([])))
      .toEqual({ kind: "incomplete", shortfalls: [{ kind: "no-tasks" }] });
  });
});

describe("renderCompletionRefusal", () => {
  it("lists every reason and both ways forward", () => {
    expect(renderCompletionRefusal("active_task_graph.json", [{ kind: "task-not-completed", taskId: "T2", status: "implemented" }, { kind: "no-tasks" }]))
      .toBe([
        "complete-orchestration: refusing — the orchestration is not finished (active_task_graph.json left in place):",
        "  - Task T2 is implemented, not completed",
        "  - the TaskGraph has no Tasks",
        "Finish the remaining Waves, or abort deliberately with `helper cleanup-state`.",
      ].join("\n"));
  });
});

describe("completedGraphArchiveLeaf", () => {
  const at = Date.UTC(2026, 9, 21, 9, 2, 7, 431);

  it("names the issue and a UTC second stamp", () => {
    expect(completedGraphArchiveLeaf({ github_issue: 123 }, at)).toBe("completed_task_graph-issue-123-20261021T090207Z.json");
  });

  it("says when the graph has no issue", () => {
    expect(completedGraphArchiveLeaf({}, at)).toBe("completed_task_graph-no-issue-20261021T090207Z.json");
  });
});

describe("completionArchive exports the deferrals that outlive the run (ADR-0131)", () => {
  const at = Date.UTC(2026, 11, 7, 10, 0, 0);
  const open = findingFixture("code-reviewer-1", "advisory", "src/codec.ts");
  const resolvedId = "code-reviewer-2";
  const record = (overrides: Partial<AdvisoryDispositionInput>): AdvisoryDisposition =>
    value(advisoryDisposition({
      wave: 1, advisory: { kind: "finding", taskId: "T1", findingId: open.id }, decision: "deferred", reason: "past this run",
      target: { kind: "after-run" }, anchor: { kind: "task", digest: "c".repeat(64) }, ...overrides,
    }));
  const LEGACY = storedDisposition({
    schemaVersion: 1, wave: 1, taskId: "T2", findingId: "legacy-advisory-1", decision: "deferred",
    reason: "before typed targets", target: "Wave 9 codec follow-up", anchor: "d".repeat(64),
  });
  const graph = (records: readonly AdvisoryDisposition[]): TaskGraph => ({
    ...retroed([
      { ...task("T1", "completed"), findings: [open], advisory_findings: [open.claim] },
      { ...task("T2", "completed"), advisory_findings: ["the legacy point"] },
      { ...task("T3", "completed"), wave: 2 },
    ]),
    github_issue: 330,
    advisory_dispositions: records,
  });

  it("lists each standing after-run and free-text deferral still active, with its claim, grouped by target", () => {
    const records = [
      record({}),
      record({ advisory: { kind: "finding", taskId: "T1", findingId: resolvedId } }),
      record({ advisory: { kind: "spec-check-high", claim: "FR-004 accepts an empty name" }, anchor: null }),
      LEGACY,
    ];
    expect(leftoverDeferrals(graph(records)).map(({ identity, target, claim }) => [identity, target, claim])).toEqual([
      ["T1:code-reviewer-1", "after-run", `src/codec.ts:1: ${open.claim}`],
      [expect.stringMatching(/^spec-check:high-/), "after-run", "FR-004 accepts an empty name"],
      ["T2:legacy-advisory-1", "Wave 9 codec follow-up", "the legacy point"],
    ]);
    const archive = completionArchive(graph(records), at);
    expect(archive.archiveLeaf).toBe("completed_task_graph-issue-330-20261207T100000Z.json");
    expect(archive.companions.map(({ leaf }) => leaf)).toEqual(["deferred_advisories-issue-330-20261207T100000Z.md"]);
    const text = archive.companions[0]!.text;
    expect(text).toContain("# Deferred advisories left by issue #330");
    expect(text).toContain("## After the run");
    expect(text).toContain("## Free-text target: Wave 9 codec follow-up");
    expect(text).toContain(`- **T1:code-reviewer-1** (deferred in Wave 1) src/codec.ts:1: ${open.claim}\n  - Deferred because: past this run`);
  });

  it("exports nothing for a deferral to a Task, one decided again, or a run with none", () => {
    expect(completionArchive(graph([record({ target: { kind: "task", taskId: "T3" } })]), at).companions).toEqual([]);
    expect(completionArchive(graph([record({}), record({ decision: "dismissed", target: null })]), at).companions).toEqual([]);
    expect(completionArchive(graph([]), at).companions).toEqual([]);
  });
});
