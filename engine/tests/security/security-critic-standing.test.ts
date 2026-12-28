/**
 * Where a run stands with its coverage critic (ADR-0218).
 *
 *   INV-C1  no run is `complete` without a critic's answer that says no work
 *           remains and that judged every hunt the ledger holds;
 *   INV-C2  a run a critic holds back is never ready to publish, and the refusal
 *           names both ways out;
 *   INV-C3  a waived critic always leaves the run `incomplete`;
 *   INV-C4  a deferral after the critic never makes its answer outdated.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SECURITY_INCOMPLETE_REASONS } from "../../src/core/security-audit-contract";
import {
  TERMINAL_DISPOSITIONS,
  assignUnits,
  deferUnit,
  mergeCritic,
  parseCoverageSeeds,
  parseCriticResult,
  recordUnitResult,
  type CoverageCriticResult,
  type CoverageLedger,
  type CoverageProposal,
  type TerminalDisposition,
} from "../../src/core/security-coverage";
import {
  criticGaps,
  criticRecordOf,
  criticStandingOf,
  describeCriticStanding,
  parseCriticRecord,
  type CriticRecord,
} from "../../src/core/security-critic-standing";
import { reportRun } from "../../src/core/security-run-report";
import { HUNTER_AGENT, aCriticDocument, aCriticResult, aRunMetadata, nSeeds, ok } from "./fixtures";

const OPEN_RUN = aRunMetadata({ runStatus: "in_progress" });
const DEFERRAL = { cause: "validation_budget_exhausted", reason: "out of budget" } as const;
const WAIVED: CriticRecord = { schemaVersion: 1, answer: "waived", cause: "critic_budget_exhausted", reason: "no invocation left for a critic" };

const start = (count: number): CoverageLedger => ok(parseCoverageSeeds(nSeeds(count)));
const idAt = (index: number): string => {
  const [unit] = ok(parseCoverageSeeds([nSeeds(index + 1)[index]]));
  return unit!.coverage_id;
};
const hunt = (ledger: CoverageLedger, coverageId: string, status: TerminalDisposition = "covered"): CoverageLedger => {
  const { ledger: inFlight, assigned } = ok(assignUnits(ledger, [{ coverageId, agentId: HUNTER_AGENT }]));
  const [{ ownerId: agentId, wave }] = assigned as readonly [(typeof assigned)[number]];
  return ok(recordUnitResult(inFlight, {
    coverageId, wave, agentId, status, reviewedPaths: ["src/a.ts"],
    checks: [{ agent_id: agentId, reviewed_paths: ["src/a.ts"], invariant: "bound parameters", method: "source", result: "read", artifact: null }],
    fingerprints: status === "candidate" ? ["a:1"] : [],
    unresolved: status === "blocked" ? ["the sink is generated"] : [],
  }));
};
const proposalAt = (index: number): CoverageProposal => {
  const seed = nSeeds(index + 1)[index]!;
  return {
    refs: seed.refs, startingPaths: seed.starting_paths, ordinaryAttackClassBlock: null, selectedCompanionBlocks: [], excludedBlocks: [],
  } as CoverageProposal;
};
const merge = (ledger: CoverageLedger, critic: CoverageCriticResult) => ({
  ledger: ok(mergeCritic(ledger, critic, { wave: 1, reassignmentReasons: Object.fromEntries(critic.reassignIds.map((id) => [id, "walk it again"])) })).ledger,
  record: criticRecordOf(ledger, critic),
});
const reportOf = (record: CriticRecord | null, ledger: CoverageLedger) => reportRun(OPEN_RUN, ledger, criticStandingOf(record, ledger), []);
const blockersOf = (record: CriticRecord | null, ledger: CoverageLedger): readonly string[] => {
  const { publication } = reportOf(record, ledger);
  if (publication.state !== "open") throw new Error("expected an open run");
  return publication.blockers;
};

describe("a critic's answer is one of two, and neither is a default", () => {
  const violations = (raw: unknown) => {
    const parsed = parseCriticResult(raw);
    return parsed.ok ? [] : parsed.error.violations;
  };

  it("refuses an answer that leaves stop out", () => {
    const { stop: _stop, ...silent } = aCriticDocument();
    expect(violations(silent)).toEqual([{ path: "critic.stop", message: "required" }]);
    expect(violations(aCriticDocument({ stop: "no" }))).toEqual([{ path: "critic.stop", message: "expected a boolean" }]);
  });

  it.each([
    ["a missing unit", { missingUnits: [proposalAt(1)] }],
    ["a reassignment", { reassignIds: [idAt(0)] }],
  ])("refuses stop: true beside %s", (_case, lists) => {
    expect(violations(aCriticDocument({ ...lists, stop: true }))).toEqual([{
      path: "critic.stop", message: "true says no work remains, but missingUnits or reassignIds names a unit; send false, or leave both lists empty",
    }]);
    expect(violations(aCriticDocument({ ...lists, stop: false }))).toEqual([]);
  });

  it("refuses stop: false that names no work", () => {
    expect(violations(aCriticDocument({ stop: false, confirmedExclusions: ["x"], resolvedPriorLeads: ["y"] }))).toEqual([{
      path: "critic.stop", message: "false says work remains, but missingUnits and reassignIds name none; name the units, or send true",
    }]);
  });

  it("parses each to its own value", () => {
    const lists = { confirmedExclusions: ["x"], resolvedPriorLeads: ["y"] };
    expect(ok(parseCriticResult(aCriticDocument(lists)))).toEqual({ answer: "no-work-remains", missingUnits: [], reassignIds: [], ...lists });
    expect(ok(parseCriticResult(aCriticDocument({ ...lists, reassignIds: ["a"] }))))
      .toEqual({ answer: "work-remains", missingUnits: [], reassignIds: ["a"], ...lists });
  });
});

describe("the critic record", () => {
  it("holds what the answer named, once each, and every hunt the critic saw", () => {
    const hunted = hunt(hunt(start(3), idAt(0)), idAt(1), "blocked");
    // A proposal for a cell the ledger holds is still work the critic named.
    const record = criticRecordOf(hunted, aCriticResult({ missingUnits: [proposalAt(2), proposalAt(4)], reassignIds: [idAt(0), idAt(0)] }));
    expect(record).toEqual({
      schemaVersion: 1, answer: "work-remains", namedUnits: [idAt(2), idAt(4), idAt(0)],
      judged: [{ coverageId: idAt(0), wave: 1 }, { coverageId: idAt(1), wave: 1 }],
    });
    expect(ok(parseCriticRecord(JSON.parse(JSON.stringify(record))))).toEqual(record);
    const done = criticRecordOf(hunted, aCriticResult());
    expect(done).toEqual({ schemaVersion: 1, answer: "no-work-remains", judged: record.answer === "waived" ? [] : record.judged });
    expect(ok(parseCriticRecord(JSON.parse(JSON.stringify(done))))).toEqual(done);
  });

  it.each([
    ["no object", null, ["$"]],
    ["an answer outside the three", { schemaVersion: 1, answer: "stop", judged: [] }, ["answer"]],
    ["another version", { schemaVersion: 2, answer: "no-work-remains", judged: [] }, ["schemaVersion"]],
    ["no record of what was judged", { schemaVersion: 1, answer: "no-work-remains" }, ["judged"]],
    ["a hunt with no wave", { schemaVersion: 1, answer: "no-work-remains", judged: [{ coverageId: "a", wave: 0 }] }, ["judged[0].wave"]],
    ["remaining work that names no unit", { schemaVersion: 1, answer: "work-remains", namedUnits: [], judged: [] }, ["namedUnits"]],
    ["a waiver with a blank reason", { ...WAIVED, reason: " " }, ["reason"]],
    ["a waiver with a cause outside the tokens", { ...WAIVED, cause: "tired" }, ["cause"]],
    ["a key no answer has", { ...WAIVED, judged: [] }, ["judged"]],
  ])("refuses %s, naming the field", (_case, raw, paths) => {
    const parsed = parseCriticRecord(raw);
    expect(parsed.ok ? [] : parsed.error.violations.map((entry) => entry.path)).toEqual(paths);
  });
});

describe("the standing", () => {
  const covered = hunt(start(1), idAt(0));
  const done = criticRecordOf(covered, aCriticResult());

  it("is never-merged with no record, and says both ways out", () => {
    expect(criticStandingOf(null, covered)).toEqual({ kind: "never-merged" });
    expect(reportOf(null, covered).status.runStatus).toBe("in_progress");
    expect(blockersOf(null, covered)).toEqual([
      "no coverage critic's answer was merged — merge a critic's answer with `merge-critic`, or record why none will judge this coverage with " +
        "`waive-critic --cause <token> --reason <text>`, which publishes the run as incomplete; the tokens are " + SECURITY_INCOMPLETE_REASONS.join(", "),
    ]);
  });

  it("is no-work-remains while the critic saw every hunt, and only then is the run complete", () => {
    expect(criticStandingOf(done, covered)).toEqual({ kind: "no-work-remains" });
    expect(reportOf(done, covered)).toMatchObject({ status: { runStatus: "complete", incompleteReason: null }, complete: true, publication: { blockers: [] } });
  });

  it("is outdated once a hunt settled that the critic did not see, whichever answer it gave", () => {
    const two = hunt(start(2), idAt(0));
    const early = criticRecordOf(two, aCriticResult());
    const later = hunt(two, idAt(1), "candidate");
    expect(criticStandingOf(early, later)).toEqual({ kind: "outdated", unjudged: [idAt(1)] });
    expect(reportOf(early, later).status.runStatus).toBe("in_progress");
    expect(blockersOf(early, later)).toEqual([expect.stringMatching(/^the coverage critic's last answer predates the hunt of .* — merge a critic's answer .*`waive-critic/)]);
    // The same unit hunted again a wave later is a hunt the critic did not see.
    const { ledger, record } = merge(covered, aCriticResult({ reassignIds: [idAt(0)] }));
    expect(criticStandingOf(record, hunt(ledger, idAt(0)))).toEqual({ kind: "outdated", unjudged: [idAt(0)] });
  });

  it("is work-remains until every unit the critic named is deferred, and then publishes as incomplete", () => {
    const { ledger, record } = merge(covered, aCriticResult({ missingUnits: [proposalAt(1), proposalAt(2)] }));
    const named = [idAt(1), idAt(2)];
    const one = ok(deferUnit(ledger, idAt(1), DEFERRAL));
    expect(criticStandingOf(record, ledger)).toEqual({ kind: "work-remains", namedUnits: named, open: named });
    expect(criticStandingOf(record, one)).toEqual({ kind: "work-remains", namedUnits: named, open: [idAt(2)] });
    expect(blockersOf(record, one)).toContainEqual(expect.stringContaining(`the coverage critic's last answer says work remains: ${idAt(2)} — hunt`));
    const both = ok(deferUnit(one, idAt(2), DEFERRAL));
    expect(criticStandingOf(record, both)).toEqual({ kind: "work-remains", namedUnits: named, open: [] });
    expect(reportOf(record, both)).toMatchObject({ status: { runStatus: "incomplete", incompleteReason: DEFERRAL.cause }, complete: false, publication: { blockers: [] } });
  });

  it("holds the run back when the ledger does not hold a unit the critic named: a merge that stopped half-way", () => {
    const { record } = merge(covered, aCriticResult({ missingUnits: [proposalAt(1)] }));
    expect(criticStandingOf(record, covered)).toMatchObject({ kind: "work-remains", open: [idAt(1)] });
    expect(reportOf(record, covered)).toMatchObject({ status: { runStatus: "in_progress" }, publication: { blockers: [expect.stringContaining("says work remains")] } });
  });

  it("stays open over a named unit that is hunted already: only a deferral discloses it as a gap", () => {
    const { ledger, record } = merge(covered, aCriticResult({ missingUnits: [proposalAt(0)] }));
    expect(ledger).toEqual(covered);
    expect(criticStandingOf(record, ledger)).toMatchObject({ kind: "work-remains", open: [idAt(0)] });
    expect(reportOf(record, ledger).status.runStatus).toBe("in_progress");
  });

  it("is waived with its cause and reason, and leaves the run incomplete under that cause", () => {
    expect(criticStandingOf(WAIVED, covered)).toEqual({ kind: "waived", cause: WAIVED.cause, reason: WAIVED.reason });
    const waived = { status: { runStatus: "incomplete", incompleteReason: WAIVED.cause }, settled: true, complete: false, publication: { state: "open", blockers: [] } };
    expect(reportOf(WAIVED, covered)).toEqual(waived);
    // The run-level cause is the waiver's, also beside a deferral with another.
    expect(reportOf(WAIVED, ok(deferUnit(start(1), idAt(0), DEFERRAL)))).toEqual(waived);
    // It settles no unit.
    expect(reportOf(WAIVED, start(1)).status.runStatus).toBe("in_progress");
  });

  it("reads differently for each standing", () => {
    const named = [idAt(1)];
    expect([
      { kind: "never-merged" } as const,
      { kind: "outdated", unjudged: named } as const,
      { kind: "work-remains", namedUnits: named, open: named } as const,
      { kind: "work-remains", namedUnits: named, open: [] } as const,
      { kind: "no-work-remains" } as const,
      { kind: "waived", cause: "critic_budget_exhausted", reason: "no budget" } as const,
    ].map(describeCriticStanding)).toEqual([
      "no answer was merged",
      `the last answer predates the hunt of ${idAt(1)}`,
      `reported remaining work: ${idAt(1)}`,
      `reported remaining work, all of it deferred: ${idAt(1)}`,
      "reported no remaining work",
      "waived (`critic_budget_exhausted`) — no budget",
    ]);
  });
});

describe("the standing over any run", () => {
  type Step =
    | Readonly<{ kind: "hunt"; pick: number; status: TerminalDisposition }>
    | Readonly<{ kind: "defer"; pick: number }>
    | Readonly<{ kind: "critic"; cells: readonly number[]; reassign: readonly number[] }>
    | Readonly<{ kind: "waive" }>;
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("hunt" as const), pick: fc.nat(), status: fc.constantFrom(...TERMINAL_DISPOSITIONS) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("defer" as const), pick: fc.nat() }) },
    { weight: 3, arbitrary: fc.record({
      kind: fc.constant("critic" as const),
      cells: fc.array(fc.nat({ max: 5 }), { maxLength: 1 }),
      reassign: fc.array(fc.nat(), { maxLength: 1 }),
    }) },
    { weight: 1, arbitrary: fc.constant({ kind: "waive" as const }) },
  );
  /** The run, and what a reader who watched it knows: the last critic's word, and whether a hunt settled since. */
  type Watched = Readonly<{ ledger: CoverageLedger; record: CriticRecord | null; last: "none" | "stop" | "continue" | "waived"; huntedSince: boolean }>;
  const pickOf = <T,>(items: readonly T[], pick: number): T | undefined => items[pick % Math.max(items.length, 1)];
  const applied = (run: Watched, next: Step): Watched => {
    const planned = run.ledger.filter((unit) => unit.status === "planned").map((unit) => unit.coverage_id);
    if (next.kind === "waive") return { ...run, record: WAIVED, last: "waived" };
    if (next.kind === "critic") {
      const settled = run.ledger.filter((unit) => TERMINAL_DISPOSITIONS.some((status) => status === unit.status)).map((unit) => unit.coverage_id);
      const critic = aCriticResult({ missingUnits: next.cells.map(proposalAt), reassignIds: next.reassign.flatMap((pick) => pickOf(settled, pick) ?? []) });
      return { ...merge(run.ledger, critic), last: critic.answer === "no-work-remains" ? "stop" : "continue", huntedSince: false };
    }
    const id = pickOf(planned, next.pick);
    if (id === undefined) return run;
    return next.kind === "hunt"
      ? { ...run, ledger: hunt(run.ledger, id, next.status), huntedSince: true }
      : { ...run, ledger: ok(deferUnit(run.ledger, id, DEFERRAL)) };
  };
  const watched: fc.Arbitrary<Watched> = fc.tuple(fc.integer({ min: 1, max: 3 }), fc.array(step, { maxLength: 10 }))
    .map(([count, steps]) => steps.reduce(applied, { ledger: start(count), record: null, last: "none", huntedSince: false }));

  it("INV-C1, INV-C3: is complete only under a current no-work-remains, and never under a waiver", () => {
    const seen = new Set<string>();
    fc.assert(fc.property(watched, ({ ledger, record, last, huntedSince }) => {
      const { status, complete } = reportOf(record, ledger);
      seen.add(status.runStatus);
      expect(complete).toBe(status.runStatus === "complete");
      if (complete) expect({ last, huntedSince }).toEqual({ last: "stop", huntedSince: false });
      if (last === "waived") expect(complete).toBe(false);
    }), { numRuns: 500 });
    // Not vacuous: every status was reached.
    expect([...seen].sort()).toEqual(["complete", "in_progress", "incomplete"]);
  });

  it("INV-C2: holds publication back exactly while the critic has a gap or the ledger does, and ready means a status to commit", () => {
    const kinds = new Set<string>();
    fc.assert(fc.property(watched, ({ ledger, record }) => {
      const standing = criticStandingOf(record, ledger);
      kinds.add(standing.kind);
      const blockers = blockersOf(record, ledger);
      for (const { fact, remedy } of criticGaps(standing)) {
        expect(blockers).toContain(`${fact} — ${remedy}`);
        expect(remedy).toContain("`merge-critic`");
        expect(remedy).toContain("`waive-critic");
      }
      expect(reportOf(record, ledger).status.runStatus === "in_progress").toBe(blockers.length > 0);
    }), { numRuns: 500 });
    expect([...kinds].sort()).toEqual(["never-merged", "no-work-remains", "outdated", "waived", "work-remains"]);
  });

  it("INV-C4: is not made outdated by a deferral", () => {
    fc.assert(fc.property(watched, fc.nat(), (run, pick) => {
      const before = criticStandingOf(run.record, run.ledger).kind;
      const after = applied(run, { kind: "defer", pick });
      expect(criticStandingOf(after.record, after.ledger).kind).toBe(before);
    }), { numRuns: 300 });
  });
});
