/**
 * How a reopen scope stands (ADR-0159), and the one rule that pairs each
 * grant that must have ended with an escalation of its own reopening's
 * lineage: the standing `rescope-reopening` decides on, the bound the State
 * File parses with, and the hint status and `remediate` print.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ImplementationAttemptSettlementReceipt } from "../../src/core/implementation-completion";
import { parseReopenScope, type RecordedReopenNeeds, type RescopeNeeds } from "../../src/core/reopen-scope";
import {
  endedScopeHint,
  reopenScopeStanding,
  unpairedScopeGrant,
  type ReopenScopeGraph,
  type ReopenScopeStanding,
} from "../../src/core/reopen-scope-standing";
import {
  endedScopeNote,
  parseReopeningRescopeArgs,
  reopeningRescopeArgs,
  reopeningRescopeCommand,
} from "../../src/core/reopening-rescope";
import { parseTaskId } from "../../src/core/task-id";
import { reopenedTaskIds } from "../../src/core/task-revalidation";
import type { PendingReopeningRescopeAudit, TaskReopeningAudit } from "../../src/types";
import { value } from "../fixtures/parse-result";

type Transition = ImplementationAttemptSettlementReceipt["transition"];
const TRANSITIONS: readonly Transition[] = ["implemented", "retry-required", "escalation-required", "infrastructure-blocked", "escalation-remediated"];

const id = (raw: string) => value(parseTaskId(raw));
const receipts = (...transitions: readonly Transition[]) => transitions.map((transition) => ({ transition }));

/** A reopening of Wave 1 naming `named` (sweeping `swept`), recording `needs` when given. */
const reopening = (named: readonly string[], needs?: RecordedReopenNeeds, swept: readonly string[] = []): TaskReopeningAudit => {
  const [first, ...rest] = named.map(id);
  if (first === undefined) throw new Error("a reopening names a Task");
  return {
    schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, reason: "a Finding", abandonedRunId: null,
    ...(needs === undefined ? {} : { needs }),
    ...value(reopenedTaskIds([first, ...rest], swept.map(id))),
  };
};

/** A re-scope of reopening `at` for T1 to `needs`. */
const rescope = (at: number, needs: RescopeNeeds = "refactor"): PendingReopeningRescopeAudit =>
  ({ schemaVersion: 1, kind: "pending-reopening-rescoped", wave: 1, taskId: id("T1"), reopening: at, needs, reason: "the Finding" });

const T1 = (history: readonly Transition[], extra: Readonly<Record<string, unknown>> = {}) =>
  ({ id: "T1", wave: 1, implementation_attempt_history: receipts(...history), ...extra });

const standing = (graph: ReopenScopeGraph, history: readonly Transition[]): ReopenScopeStanding => reopenScopeStanding(graph, T1(history));

const REFACTOR_SCOPE = value(parseReopenScope(
  { needs: "refactor", implementationFiles: ["src/a.ts"], testFiles: ["src/a.test.ts"], reopening: 0 },
  { fileList: ["src/a.ts", "src/a.test.ts"], deleted: [], support: [] },
));

describe("reopenScopeStanding", () => {
  it("counts no escalation from before the Task's last implemented receipt toward the scope's end", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "refactor")] };
    expect(standing(graph, ["retry-required", "escalation-required", "escalation-remediated", "implemented"])).toEqual({
      kind: "unaccounted", reopening: 0, needs: "refactor", grants: 1, escalations: 0,
    });
    expect(standing(graph, ["escalation-required", "implemented"])).toMatchObject({ kind: "unaccounted", escalations: 0 });
  });

  it("is not-reopened for a Task the latest reopening swept as a Distill Task", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "refactor"), reopening(["T2", "T1"], undefined, ["T1"])] };
    expect(standing(graph, ["retry-required", "escalation-required"])).toEqual({ kind: "not-reopened" });
    expect(standing({}, [])).toEqual({ kind: "not-reopened" });
  });

  it("is full for a reopening that granted no scope", () => {
    expect(standing({ task_reopening_history: [reopening(["T1"])] }, ["implemented"])).toEqual({ kind: "full", reopening: 0 });
  });

  it("needs one escalation of the open lineage per grant: two grants and one escalation are unaccounted, two escalations ended", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "comments")], reopening_rescope_history: [rescope(0)] };
    expect(standing(graph, ["implemented", "retry-required", "escalation-required"])).toEqual({
      kind: "unaccounted", reopening: 0, needs: "refactor", grants: 2, escalations: 1,
    });
    expect(standing(graph, ["implemented", "retry-required", "escalation-required", "escalation-remediated", "retry-required", "escalation-required"]))
      .toEqual({ kind: "ended-by-escalation", reopening: 0, needs: "refactor" });
  });

  it("is full once the last grant was widened, and still pairs an earlier grant with an escalation (ADR-0189)", () => {
    const widened = { task_reopening_history: [reopening(["T1"], "tests")], reopening_rescope_history: [rescope(0, "implementation")] };
    expect(standing(widened, ["implemented"])).toEqual({ kind: "full", reopening: 0 });
    // Narrowed after the widening: only the narrowing is left to be ended by an escalation.
    const narrowed = { ...widened, reopening_rescope_history: [rescope(0, "implementation"), rescope(0)] };
    expect(standing(narrowed, ["implemented"])).toEqual({ kind: "unaccounted", reopening: 0, needs: "refactor", grants: 1, escalations: 0 });
    expect(standing(narrowed, ["implemented", "retry-required", "escalation-required"]))
      .toEqual({ kind: "ended-by-escalation", reopening: 0, needs: "refactor" });
  });

  it("is in-force for a Task that carries a scope, whatever its history", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "refactor")] };
    for (const history of [[], ["implemented"], ["retry-required", "escalation-required"]] as const) {
      expect(reopenScopeStanding(graph, T1(history, { reopen_scope: REFACTOR_SCOPE })))
        .toEqual({ kind: "in-force", reopening: 0, scope: REFACTOR_SCOPE });
    }
  });

  it("stands the same whatever settled lineages precede the reopening's own", () => {
    const transition = fc.constantFrom(...TRANSITIONS);
    const earlier = fc.array(transition, { maxLength: 6 }).map((lineage): readonly Transition[] => [...lineage, "implemented"]);
    const graphs = fc.record({
      needs: fc.constantFrom<RecordedReopenNeeds>("tests", "comments", "refactor"),
      rescopes: fc.nat({ max: 2 }),
    }).map(({ needs, rescopes }): ReopenScopeGraph => ({
      task_reopening_history: [reopening(["T1"], needs)],
      reopening_rescope_history: Array.from({ length: rescopes }, () => rescope(0)),
    }));
    const ownLineage = fc.array(fc.constantFrom<Transition>("retry-required", "escalation-required", "escalation-remediated", "infrastructure-blocked"), { maxLength: 8 });
    fc.assert(fc.property(graphs, fc.array(earlier, { maxLength: 3 }), ownLineage, (graph, prefixes, own) => {
      expect(standing(graph, [...prefixes.flat(), ...own])).toEqual(standing(graph, own));
    }));
  });
});

describe("unpairedScopeGrant: one rule for the standing and the State File", () => {
  /** T1 reopened full (0), then reopened for a refactor (1) after an implemented receipt. */
  const twoReopenings = (rescopes: readonly PendingReopeningRescopeAudit[]): ReopenScopeGraph => ({
    task_reopening_history: [reopening(["T1"]), reopening(["T1"], "refactor")],
    reopening_rescope_history: rescopes,
  });
  /** One escalation, in the first lineage, then the two implemented receipts the reopenings followed. */
  const EARLIER_ESCALATION: readonly Transition[] = ["retry-required", "escalation-required", "escalation-remediated", "implemented", "implemented"];

  it("refuses a re-grant paid for by an escalation of an earlier reopening's lineage, which a count of the whole history admits", () => {
    expect(EARLIER_ESCALATION.filter((transition) => transition === "escalation-required")).toHaveLength(1);
    expect(unpairedScopeGrant(twoReopenings([rescope(1)]), T1(EARLIER_ESCALATION), "re-grants"))
      .toEqual({ reopening: 1, needs: "refactor", grants: 2, escalations: 0 });
    // The same escalation pays for a re-grant of the reopening whose lineage holds it.
    expect(unpairedScopeGrant(twoReopenings([rescope(0), rescope(0)]), T1(EARLIER_ESCALATION), "re-grants")).toBeNull();
  });

  it("lets the first reopening own the first lineage: a Task implemented before receipts were kept holds none before it", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "refactor")], reopening_rescope_history: [rescope(0)] };
    expect(unpairedScopeGrant(graph, T1(["retry-required", "escalation-required", "escalation-remediated", "implemented"]), "re-grants")).toBeNull();
  });

  it("pairs each re-grant with an escalation of its reopening's own lineage, in order", () => {
    const paid = [...EARLIER_ESCALATION, "retry-required", "escalation-required"] as const;
    expect(unpairedScopeGrant(twoReopenings([rescope(1)]), T1(paid), "re-grants")).toBeNull();
    expect(unpairedScopeGrant(twoReopenings([rescope(1), rescope(1)]), T1(paid), "re-grants"))
      .toEqual({ reopening: 1, needs: "refactor", grants: 3, escalations: 1 });
  });

  it("asks an escalation of a replaced grant, never of a widened one (ADR-0189)", () => {
    const reopened = [reopening(["T1"], "comments")];
    const after = (...needs: readonly RescopeNeeds[]) =>
      unpairedScopeGrant({ task_reopening_history: reopened, reopening_rescope_history: needs.map((each) => rescope(0, each)) }, T1([]), "re-grants");
    expect(after("implementation")).toBeNull();
    expect(after("implementation", "refactor")).toBeNull();
    expect(after("implementation", "refactor", "implementation", "comments")).toBeNull();
    // The widening ends the second grant; the first was replaced directly, so an escalation must have ended it.
    expect(after("refactor", "implementation")).toEqual({ reopening: 0, needs: "comments", grants: 1, escalations: 0 });
  });

  it("never refuses a reopening whose grants need no escalation, receipts or not", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "comments"), reopening(["T1"]), reopening(["T1"], "tests")] };
    expect(unpairedScopeGrant(graph, T1([]), "re-grants")).toBeNull();
  });

  it("asks every grant of the latest reopening to have ended only for the standing, on the open lineage", () => {
    const graph = { task_reopening_history: [reopening(["T1"], "refactor")] };
    expect(unpairedScopeGrant(graph, T1(["retry-required"]), "re-grants")).toBeNull();
    expect(unpairedScopeGrant(graph, T1(["retry-required"]), "every-grant")).toEqual({ reopening: 0, needs: "refactor", grants: 1, escalations: 0 });
  });
});

describe("the ended-scope hint and the command it prints", () => {
  it("names a restorable scope, a tests-only one, and one no escalation accounts for; nothing otherwise", () => {
    const at = { id: "T4", wave: 3 };
    expect(endedScopeHint({ kind: "ended-by-escalation", reopening: 2, needs: "comments" }, at))
      .toEqual({ kind: "restorable", taskId: "T4", wave: 3, reopening: 2, needs: "comments" });
    expect(endedScopeHint({ kind: "ended-by-escalation", reopening: 2, needs: "tests" }, at)).toEqual({ kind: "tests-only", taskId: "T4", reopening: 2 });
    expect(endedScopeHint({ kind: "unaccounted", reopening: 2, needs: "refactor", grants: 2, escalations: 1 }, at))
      .toEqual({ kind: "unaccounted", taskId: "T4", reopening: 2, needs: "refactor", grants: 2, escalations: 1 });
    for (const quiet of [{ kind: "not-reopened" }, { kind: "full", reopening: 0 }, { kind: "in-force", reopening: 0, scope: REFACTOR_SCOPE }] as const) {
      expect(endedScopeHint(quiet, at)).toBeNull();
    }
  });

  it("renders each hint, a restorable one with the command the CLI parses", () => {
    expect(endedScopeNote({ kind: "restorable", taskId: "T4", wave: 3, reopening: 2, needs: "comments" })).toContain(
      `before dispatching: ${reopeningRescopeCommand({
        wave: 3, taskId: "T4", needs: "comments", runsRoot: "<wave-gate-runs-dir>", reason: "<why the Finding needs comments only>",
      })}`,
    );
    expect(endedScopeNote({ kind: "tests-only", taskId: "T4", reopening: 2 }))
      .toContain("rescope-reopening does not restore a tests-only scope: let the full re-implementation settle, then reopen it with --needs tests");
    expect(endedScopeNote({ kind: "unaccounted", taskId: "T4", reopening: 2, needs: "refactor", grants: 2, escalations: 1 })).toBe(
      "T4's reopening 2 scoped it to --needs refactor 2 time(s), and it carries no scope now, yet the lineage after that reopening " +
        "records 1 escalation(s): how that scope ended cannot be told, so rescope-reopening refuses it (reopening-scoped), and the " +
        "attempt remediate dispatches is a full re-implementation that owes the I6 red-then-green order. Let it settle, then reopen " +
        "it with --needs refactor instead (helper orchestration reopen-task)",
    );
    expect(reopeningRescopeCommand({ wave: 1, taskId: "T1", needs: "refactor", reason: "it's a refactor" }))
      .toBe("helper orchestration rescope-reopening --wave '1' --task 'T1' --needs 'refactor' --reason 'it'\\''s a refactor'");
  });

  it("prints arguments the rescope-reopening parser reads back as the same request", () => {
    // A parsed value: the parser trims a reason, and refuses a value that is a flag.
    const word = fc.stringMatching(/^[A-Za-z0-9<>' ._/-]{1,24}$/).filter((text) => text === text.trim() && text.length > 0 && !text.startsWith("-"));
    const requests = fc.record({
      wave: fc.integer({ min: 1, max: 999 }),
      task: fc.stringMatching(/^T[1-9][0-9]{0,3}$/),
      needs: fc.constantFrom("comments", "refactor", "implementation"),
      runsRoot: word,
      reason: word,
    }).map(({ wave, task, needs, runsRoot, reason }) => value(parseReopeningRescopeArgs([
      "--wave", String(wave), "--task", task, "--needs", needs, ...(needs === "comments" ? ["--runs-root", runsRoot] : []), "--reason", reason,
    ])));
    fc.assert(fc.property(requests, (request) => {
      expect(parseReopeningRescopeArgs(reopeningRescopeArgs(request))).toEqual({ ok: true, value: request });
    }));
  });
});
