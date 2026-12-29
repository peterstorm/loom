/**
 * Where a run stands with its coverage critic (ADR-0218).
 *
 *   INV-C1  no run is `complete` without a critic's answer that says no work
 *           remains and that was briefed on every hunt the ledger holds;
 *   INV-C2  a run a critic holds back is never ready to publish, and the refusal
 *           names both ways out;
 *   INV-C3  a waived critic always leaves the run `incomplete`;
 *   INV-C4  a deferral after the critic never makes its answer outdated;
 *   INV-C5  an answer to a brief of other hunts is never recorded.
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
  parseLedger,
  recordUnitResult,
  type CoverageLedger,
  type CoverageProposal,
  type TerminalDisposition,
} from "../../src/core/security-coverage";
import {
  criticBriefId,
  criticHoldOf,
  criticRecordOf,
  criticStandingOf,
  describeCriticStanding,
  parseCriticRecord,
  renderCriticBrief,
  waiveCritic,
  type CriticRecord,
  type CriticStanding,
} from "../../src/core/security-critic-standing";
import { reportRun } from "../../src/core/security-run-report";
import { HUNTER_AGENT, STOPPED, aCriticDocument, aCriticResult, aRunMetadata, nSeeds, ok } from "./fixtures";

const RUN = "audit-1";
const OPEN_RUN = aRunMetadata({ runStatus: "in_progress" });
const DEFERRAL = { cause: "validation_budget_exhausted", reason: "out of budget" } as const;
const WAIVER = { cause: "critic_budget_exhausted", reason: "no invocation left for a critic" } as const;
const WAIVED: CriticRecord = { schemaVersion: 1, answer: "waived", ...WAIVER, namedUnits: [] };

const start = (count: number): CoverageLedger => ok(parseCoverageSeeds(nSeeds(count)));
const idAt = (index: number): string => {
  const [unit] = ok(parseCoverageSeeds([nSeeds(index + 1)[index]]));
  return unit!.coverage_id;
};
const assign = (ledger: CoverageLedger, coverageId: string) => ok(assignUnits(ledger, [{ coverageId, agentId: HUNTER_AGENT }]));
const hunt = (ledger: CoverageLedger, coverageId: string, status: TerminalDisposition = "covered", reviewed = "src/a.ts"): CoverageLedger => {
  const { ledger: inFlight, assigned } = assign(ledger, coverageId);
  const [{ ownerId: agentId, wave }] = assigned as readonly [(typeof assigned)[number]];
  return ok(recordUnitResult(inFlight, {
    coverageId, wave, agentId, status, reviewedPaths: [reviewed],
    checks: [{ agent_id: agentId, reviewed_paths: [reviewed], invariant: "bound parameters", method: "source", result: "read", artifact: null }],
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
type Lists = Omit<NonNullable<Parameters<typeof aCriticResult>[0]>, "brief">;
/** The answer of a critic briefed on `ledger`. */
const answerOn = (ledger: CoverageLedger, lists: Lists = {}) => aCriticResult({ ...lists, brief: criticBriefId(RUN, ledger) });
const recordOf = (ledger: CoverageLedger, lists: Lists = {}): CriticRecord => ok(criticRecordOf(RUN, ledger, answerOn(ledger, lists)));
const merge = (ledger: CoverageLedger, lists: Lists) => {
  const critic = answerOn(ledger, lists);
  const reassignmentReasons = Object.fromEntries(critic.reassignIds.map((id) => [id, "walk it again"]));
  return { ledger: ok(mergeCritic(ledger, critic, { wave: 1, reassignmentReasons })).ledger, record: ok(criticRecordOf(RUN, ledger, critic)) };
};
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

  it("refuses an answer that leaves stop or its brief out", () => {
    const { stop: _stop, ...silent } = aCriticDocument();
    expect(violations(silent)).toEqual([{ path: "critic.stop", message: "required" }]);
    expect(violations(aCriticDocument({ stop: "no" }))).toEqual([{ path: "critic.stop", message: "expected a boolean" }]);
    const { brief: _brief, ...unbriefed } = aCriticDocument();
    expect(violations(unbriefed)).toEqual([{ path: "critic.brief", message: "required" }]);
    expect(violations(aCriticDocument({ brief: " " })).map(({ path }) => path)).toEqual(["critic.brief"]);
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
    const statement = { brief: "critic-0123456789ab", confirmedExclusions: ["x"], resolvedPriorLeads: ["y"] };
    const parsed = (lists: Lists) => ok(parseCriticResult(aCriticDocument({ ...statement, ...lists })));
    expect(parsed({})).toEqual({ answer: "no-work-remains", missingUnits: [], reassignIds: [], ...statement });
    expect(parsed({ reassignIds: ["a"] })).toEqual({ answer: "work-remains", names: "reassignments", missingUnits: [], reassignIds: ["a"], ...statement });
    expect(parsed({ missingUnits: [proposalAt(1)], reassignIds: ["a"] }))
      .toMatchObject({ answer: "work-remains", names: "proposals", missingUnits: [{ startingPaths: proposalAt(1).startingPaths }], reassignIds: ["a"], ...statement });
  });
});

describe("the critic's brief", () => {
  const one = hunt(start(3), idAt(0));

  it("has one id for the same hunts, which an assignment and a deferral do not change", () => {
    const id = criticBriefId(RUN, one);
    expect(id).toMatch(/^critic-[0-9a-f]{12}$/);
    expect(criticBriefId(RUN, hunt(start(3), idAt(0)))).toBe(id);
    expect(criticBriefId(RUN, assign(one, idAt(1)).ledger)).toBe(id);
    expect(criticBriefId(RUN, ok(deferUnit(one, idAt(1), DEFERRAL)))).toBe(id);
  });

  it.each([
    ["another hunt settled", hunt(one, idAt(1))],
    ["the hunt was sent back", merge(one, { reassignIds: [idAt(0)] }).ledger],
    ["the hunt ended another way", hunt(start(3), idAt(0), "blocked")],
    ["the hunt read other files", hunt(start(3), idAt(0), "covered", "src/b.ts")],
  ])("has another id once %s", (_case, ledger) => {
    expect(criticBriefId(RUN, ledger)).not.toBe(criticBriefId(RUN, one));
  });

  it("has another id in another run over the same hunts", () => {
    expect(criticBriefId("audit-2", one)).not.toBe(criticBriefId(RUN, one));
  });

  it("names the run, the id to state, every hunt to judge and what is still in flight", () => {
    const again = hunt(merge(one, { reassignIds: [idAt(0)] }).ledger, idAt(0), "candidate");
    const ledger = assign(hunt(again, idAt(1), "blocked"), idAt(2)).ledger;
    const run = { runId: RUN, directory: "/runs/a" };
    expect(renderCriticBrief(run, ledger)).toBe([
      `critic brief ${criticBriefId(RUN, ledger)}`,
      "State that id as `brief` in your answer, copied exactly.",
      "Judge the coverage of security-audit run audit-1, in /runs/a.",
      "",
      "Hunts to judge: 2",
      `- ${idAt(0)} (candidate, wave 2)`,
      `- ${idAt(1)} (blocked, wave 1)`,
      "",
      `Still in flight: ${idAt(2)}. An answer merged after one of these settles is refused.`,
    ].join("\n"));
    expect(renderCriticBrief(run, one)).toMatch(/\nHunts to judge: 1\n- [^\n]* \(covered, wave 1\)$/);
  });
});

describe("the critic record", () => {
  it("holds what the answer named, once each, and every hunt the critic was briefed on", () => {
    const hunted = hunt(hunt(start(3), idAt(0)), idAt(1), "blocked");
    const judged = [{ coverageId: idAt(0), wave: 1 }, { coverageId: idAt(1), wave: 1 }];
    // A proposal for a cell the ledger holds is still work the critic named.
    const record = recordOf(hunted, { missingUnits: [proposalAt(2), proposalAt(4)], reassignIds: [idAt(0), idAt(2), idAt(0)] });
    expect(record).toEqual({ schemaVersion: 1, answer: "work-remains", namedUnits: [idAt(2), idAt(4), idAt(0)], judged });
    expect(ok(parseCriticRecord(JSON.parse(JSON.stringify(record))))).toEqual(record);
    expect(recordOf(hunted, { reassignIds: [idAt(1), idAt(1)] })).toEqual({ schemaVersion: 1, answer: "work-remains", namedUnits: [idAt(1)], judged });
    const done = recordOf(hunted);
    expect(done).toEqual({ schemaVersion: 1, answer: "no-work-remains", judged });
    expect(ok(parseCriticRecord(JSON.parse(JSON.stringify(done))))).toEqual(done);
  });

  it("does not exist for an answer to another brief, and the refusal does not hand out the right id", () => {
    const early = hunt(start(2), idAt(0));
    const later = hunt(early, idAt(1));
    for (const lists of [{}, { reassignIds: [idAt(0)] }]) {
      const refused = criticRecordOf(RUN, later, answerOn(early, lists));
      expect(refused).toMatchObject({ ok: false, error: { kind: "critic-brief-mismatch" } });
      const message = refused.ok ? "" : refused.error.message;
      expect(message).toContain(`the answer states the brief ${criticBriefId(RUN, early)}, which is not the brief of the hunts this run holds now`);
      expect(message).toContain("`critic-brief`");
      expect(message).toContain("`waive-critic`");
      expect(message).not.toContain(criticBriefId(RUN, later));
    }
    expect(criticRecordOf("audit-2", early, answerOn(early)).ok).toBe(false);
  });

  it.each([
    ["no object", null, ["$"]],
    ["an answer outside the three", { schemaVersion: 1, answer: "stop", judged: [] }, ["answer"]],
    ["another version", { schemaVersion: 2, answer: "no-work-remains", judged: [] }, ["schemaVersion"]],
    ["no record of what was judged", { schemaVersion: 1, answer: "no-work-remains" }, ["judged"]],
    ["a hunt with no wave", { schemaVersion: 1, answer: "no-work-remains", judged: [{ coverageId: "a", wave: 0 }] }, ["judged[0].wave"]],
    ["remaining work that names no unit", { schemaVersion: 1, answer: "work-remains", namedUnits: [], judged: [] }, ["namedUnits[0]"]],
    ["remaining work that names no string", { schemaVersion: 1, answer: "work-remains", namedUnits: ["a", 1], judged: [] }, ["namedUnits[1]"]],
    ["a waiver with a blank reason", { ...WAIVED, reason: " " }, ["reason"]],
    ["a waiver with a cause outside the tokens", { ...WAIVED, cause: "tired" }, ["cause"]],
    ["a waiver that does not say what it replaced", { ...WAIVED, namedUnits: undefined }, ["namedUnits"]],
    ["a key no answer has", { ...WAIVED, judged: [] }, ["judged"]],
  ])("refuses %s, naming the field", (_case, raw, paths) => {
    const parsed = parseCriticRecord(raw);
    expect(parsed.ok ? [] : parsed.error.violations.map((entry) => entry.path)).toEqual(paths);
  });

  it.each([
    ["no object", null, "expected an object"],
    ["an answer outside the three", { schemaVersion: 1, answer: "stop", judged: [] }, "expected one of no-work-remains, work-remains, waived"],
  ])("says of %s what was expected in its place", (_case, raw, message) => {
    expect(parseCriticRecord(raw)).toMatchObject({ ok: false, error: { violations: [{ message }] } });
  });

  it("keeps in a waiver the units the replaced answer named, also through a second waiver", () => {
    const hunted = hunt(start(1), idAt(0));
    const replaced = recordOf(hunted, { missingUnits: [proposalAt(1)] });
    const waived = ok(waiveCritic(replaced, WAIVER));
    expect(waived).toEqual({ ...WAIVED, namedUnits: [idAt(1)] });
    expect(ok(waiveCritic(waived, { ...WAIVER, reason: "still none" }))).toEqual({ ...waived, reason: "still none" });
    expect(ok(parseCriticRecord(JSON.parse(JSON.stringify(waived))))).toEqual(waived);
    // Nothing was named by no answer, or by one that found no work left.
    expect(ok(waiveCritic(null, WAIVER))).toEqual(WAIVED);
    expect(ok(waiveCritic(recordOf(hunted), WAIVER))).toEqual(WAIVED);
    const blank = waiveCritic(replaced, { ...WAIVER, reason: " " });
    expect(blank.ok ? [] : blank.error.violations.map(({ path }) => path)).toEqual(["reason"]);
  });
});

describe("the standing", () => {
  const covered = hunt(start(1), idAt(0));
  const done = recordOf(covered);

  it("is never-merged with no record, and says both ways out", () => {
    expect(criticStandingOf(null, covered)).toEqual({ kind: "never-merged" });
    expect(reportOf(null, covered).status.runStatus).toBe("in_progress");
    expect(blockersOf(null, covered)).toEqual([
      "no coverage critic's answer was merged — merge a critic's answer with `merge-critic`, or record why none will judge this coverage with " +
        "`waive-critic --cause <token> --reason <text>`, which publishes the run as incomplete; the tokens are " + SECURITY_INCOMPLETE_REASONS.join(", "),
    ]);
  });

  it("is no-work-remains while the critic judged every hunt, and only then is the run complete", () => {
    expect(criticStandingOf(done, covered)).toEqual(STOPPED);
    expect(reportOf(done, covered)).toMatchObject({ status: { runStatus: "complete", incompleteReason: null }, complete: true, publication: { blockers: [] } });
  });

  it("is outdated once a hunt settled that the critic did not judge, whichever answer it gave", () => {
    const two = hunt(start(2), idAt(0));
    const early = recordOf(two);
    const later = hunt(two, idAt(1), "candidate");
    expect(criticStandingOf(early, later)).toEqual({ kind: "outdated", unjudged: [idAt(1)] });
    expect(reportOf(early, later).status.runStatus).toBe("in_progress");
    expect(blockersOf(early, later)).toEqual([expect.stringMatching(/^the coverage critic's last answer predates the hunt of .* — merge a critic's answer .*`waive-critic/)]);
    // The same unit hunted again a wave later is a hunt the critic did not judge.
    const { ledger, record } = merge(covered, { reassignIds: [idAt(0)] });
    expect(criticStandingOf(record, hunt(ledger, idAt(0)))).toEqual({ kind: "outdated", unjudged: [idAt(0)] });
  });

  it("is work-open until every unit the critic named is deferred, and then work-deferred, which publishes as incomplete", () => {
    const { ledger, record } = merge(covered, { missingUnits: [proposalAt(1), proposalAt(2)] });
    const named = [idAt(1), idAt(2)];
    const one = ok(deferUnit(ledger, idAt(1), DEFERRAL));
    expect(criticStandingOf(record, ledger)).toEqual({ kind: "work-open", namedUnits: named, open: named });
    expect(criticStandingOf(record, one)).toEqual({ kind: "work-open", namedUnits: named, open: [idAt(2)] });
    expect(blockersOf(record, one)).toContainEqual(expect.stringContaining(`the coverage critic's last answer says work remains: ${idAt(2)} — hunt`));
    const both = ok(deferUnit(one, idAt(2), DEFERRAL));
    expect(criticStandingOf(record, both)).toEqual({ kind: "work-deferred", namedUnits: named, cause: DEFERRAL.cause });
    expect(reportOf(record, both)).toMatchObject({ status: { runStatus: "incomplete", incompleteReason: DEFERRAL.cause }, complete: false, publication: { blockers: [] } });
  });

  it("takes the cause of deferred work from the first deferred unit in ledger order, named by the critic or not (ADR-0131)", () => {
    const { ledger, record } = merge(hunt(start(2), idAt(0)), { missingUnits: [proposalAt(2)] });
    const first = ok(deferUnit(ledger, idAt(1), { cause: "critic_budget_exhausted", reason: "cut" }));
    expect(criticStandingOf(record, first)).toMatchObject({ kind: "work-open", open: [idAt(2)] });
    expect(criticStandingOf(record, ok(deferUnit(first, idAt(2), DEFERRAL)))).toMatchObject({ kind: "work-deferred", cause: "critic_budget_exhausted" });
  });

  it("keeps a named unit open while its deferral names no cause", () => {
    const { ledger, record } = merge(covered, { missingUnits: [proposalAt(1), proposalAt(2)] });
    const both = [1, 2].reduce((current, index) => ok(deferUnit(current, idAt(index), DEFERRAL)), ledger);
    const uncaused = ok(parseLedger(both.map((unit) => (unit.coverage_id === idAt(2) ? { ...unit, deferral_cause: undefined } : unit))));
    expect(criticStandingOf(record, uncaused)).toMatchObject({ kind: "work-open", open: [idAt(2)] });
  });

  it("holds the run back when the ledger does not hold a unit the critic named: a merge that stopped half-way", () => {
    const { record } = merge(covered, { missingUnits: [proposalAt(1)] });
    expect(criticStandingOf(record, covered)).toMatchObject({ kind: "work-open", open: [idAt(1)] });
    expect(reportOf(record, covered)).toMatchObject({ status: { runStatus: "in_progress" }, publication: { blockers: [expect.stringContaining("says work remains")] } });
  });

  it("stays open over a named unit that is hunted already, and says that only a new answer or a waiver clears it", () => {
    const { ledger, record } = merge(covered, { missingUnits: [proposalAt(0)] });
    expect(ledger).toEqual(covered);
    expect(criticStandingOf(record, ledger)).toMatchObject({ kind: "work-open", open: [idAt(0)] });
    expect(reportOf(record, ledger).status.runStatus).toBe("in_progress");
    expect(blockersOf(record, ledger)).toEqual([expect.stringContaining("for one the ledger holds as anything but planned, merge a critic's answer with `merge-critic`, or record")]);
    // Both ways out do clear it.
    expect(reportOf(recordOf(ledger), ledger).status.runStatus).toBe("complete");
    expect(reportOf(ok(waiveCritic(record, WAIVER)), ledger).status).toEqual({ runStatus: "incomplete", incompleteReason: WAIVER.cause });
  });

  it("is waived with its cause and reason, and leaves the run incomplete under that cause", () => {
    expect(criticStandingOf(WAIVED, covered)).toEqual({ kind: "waived", ...WAIVER, namedUnits: [] });
    const waived = { status: { runStatus: "incomplete", incompleteReason: WAIVER.cause }, settled: true, complete: false, publication: { state: "open", blockers: [] } };
    expect(reportOf(WAIVED, covered)).toEqual(waived);
    // The run-level cause is the waiver's, also beside a deferral with another.
    expect(reportOf(WAIVED, ok(deferUnit(start(1), idAt(0), DEFERRAL)))).toEqual(waived);
    // It settles no unit.
    expect(reportOf(WAIVED, start(1)).status.runStatus).toBe("in_progress");
  });

  it.each<readonly [CriticStanding, string]>([
    [{ kind: "never-merged" }, "no answer was merged"],
    [{ kind: "outdated", unjudged: ["a", "b"] }, "the last answer predates the hunt of a, b"],
    [{ kind: "work-open", namedUnits: ["a", "b"], open: ["b"] }, "reported remaining work: b"],
    [{ kind: "work-deferred", namedUnits: ["a", "b"], cause: DEFERRAL.cause }, "reported remaining work, all of it deferred: a, b"],
    [STOPPED, "reported no remaining work"],
    [{ kind: "waived", cause: WAIVER.cause, reason: "no budget", namedUnits: [] }, "waived (`critic_budget_exhausted`) — no budget"],
    [
      { kind: "waived", cause: WAIVER.cause, reason: "no budget", namedUnits: ["a", "b"] },
      "waived (`critic_budget_exhausted`), replacing an answer that named remaining work (a, b) — no budget",
    ],
  ])("reads $kind in its own words", (standing, words) => {
    expect(describeCriticStanding(standing)).toBe(words);
  });
});

describe("the standing over any run", () => {
  type Step =
    | Readonly<{ kind: "hunt"; pick: number; status: TerminalDisposition }>
    | Readonly<{ kind: "defer"; pick: number }>
    | Readonly<{ kind: "brief" }>
    /** `fresh`: the critic was briefed on the run as it is; else on the last brief printed. */
    | Readonly<{ kind: "critic"; fresh: boolean; cells: readonly number[]; reassign: readonly number[] }>
    | Readonly<{ kind: "waive" }>;
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("hunt" as const), pick: fc.nat(), status: fc.constantFrom(...TERMINAL_DISPOSITIONS) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("defer" as const), pick: fc.nat() }) },
    { weight: 1, arbitrary: fc.constant({ kind: "brief" as const }) },
    { weight: 3, arbitrary: fc.record({
      kind: fc.constant("critic" as const),
      fresh: fc.boolean(),
      cells: fc.array(fc.nat({ max: 5 }), { maxLength: 1 }),
      reassign: fc.array(fc.nat(), { maxLength: 1 }),
    }) },
    { weight: 1, arbitrary: fc.constant({ kind: "waive" as const }) },
  );
  /** The run, and what a reader who watched it knows: the brief its next critic
   *  holds and whether a hunt settled since, the last word that was recorded and
   *  whether a hunt settled since the brief that word answers. */
  type Watched = Readonly<{
    ledger: CoverageLedger;
    record: CriticRecord | null;
    briefed: CoverageLedger;
    huntedSinceBrief: boolean;
    last: "none" | "stop" | "continue" | "waived";
    huntedSinceLast: boolean;
    refused: number;
  }>;
  const pickOf = <T,>(items: readonly T[], pick: number): T | undefined => items[pick % Math.max(items.length, 1)];
  const idsIn = (ledger: CoverageLedger, statuses: readonly string[]) =>
    ledger.filter((unit) => statuses.includes(unit.status)).map((unit) => unit.coverage_id);
  const briefedNow = (run: Watched): Watched => ({ ...run, briefed: run.ledger, huntedSinceBrief: false });
  const answered = (run: Watched, { cells, reassign }: Extract<Step, { kind: "critic" }>): Watched => {
    const hunted = idsIn(run.briefed, TERMINAL_DISPOSITIONS);
    const critic = answerOn(run.briefed, { missingUnits: cells.map(proposalAt), reassignIds: reassign.flatMap((pick) => pickOf(hunted, pick) ?? []) });
    const record = criticRecordOf(RUN, run.ledger, critic);
    if (!record.ok) return { ...run, refused: run.refused + 1 };
    const reassignmentReasons = Object.fromEntries(critic.reassignIds.map((id) => [id, "walk it again"]));
    const { ledger } = ok(mergeCritic(run.ledger, critic, { wave: 1, reassignmentReasons }));
    return { ...run, ledger, record: record.value, last: critic.answer === "no-work-remains" ? "stop" : "continue", huntedSinceLast: run.huntedSinceBrief };
  };
  const applied = (run: Watched, next: Step): Watched => {
    if (next.kind === "brief") return briefedNow(run);
    if (next.kind === "critic") return answered(next.fresh ? briefedNow(run) : run, next);
    if (next.kind === "waive") return { ...run, record: ok(waiveCritic(run.record, WAIVER)), last: "waived" };
    const id = pickOf(idsIn(run.ledger, ["planned"]), next.pick);
    if (id === undefined) return run;
    return next.kind === "hunt"
      ? { ...run, ledger: hunt(run.ledger, id, next.status), huntedSinceBrief: true, huntedSinceLast: true }
      : { ...run, ledger: ok(deferUnit(run.ledger, id, DEFERRAL)) };
  };
  const watched: fc.Arbitrary<Watched> = fc.tuple(fc.integer({ min: 1, max: 3 }), fc.array(step, { maxLength: 10 }))
    .map(([count, steps]) => {
      const ledger = start(count);
      return steps.reduce(applied, { ledger, record: null, briefed: ledger, huntedSinceBrief: false, last: "none", huntedSinceLast: false, refused: 0 });
    });

  it("INV-C1, INV-C3, INV-C5: is complete only when the last answer found no work left and no hunt settled since its brief, and never under a waiver", () => {
    const seen = new Set<string>();
    let refused = 0;
    fc.assert(fc.property(watched, (run) => {
      const { status, complete } = reportOf(run.record, run.ledger);
      seen.add(status.runStatus);
      refused += run.refused;
      expect(complete).toBe(status.runStatus === "complete");
      if (complete) expect(run).toMatchObject({ last: "stop", huntedSinceLast: false });
      if (run.last === "waived") expect(complete).toBe(false);
    }), { numRuns: 500 });
    // Not vacuous: every status was reached, and answers to an old brief arrived.
    expect([...seen].sort()).toEqual(["complete", "in_progress", "incomplete"]);
    expect(refused).toBeGreaterThan(0);
  });

  it("INV-C2: holds publication back exactly while the critic or the ledger has a gap, and ready means a status to commit", () => {
    const kinds = new Set<string>();
    fc.assert(fc.property(watched, ({ ledger, record }) => {
      const standing = criticStandingOf(record, ledger);
      kinds.add(standing.kind);
      const blockers = blockersOf(record, ledger);
      const hold = criticHoldOf(standing);
      if (hold.kind === "held") {
        expect(blockers).toContain(`${hold.gap.fact} — ${hold.gap.remedy}`);
        expect(hold.gap.remedy).toContain("`merge-critic`");
        expect(hold.gap.remedy).toContain("`waive-critic");
      } else {
        expect(hold.standing).toBe(standing);
        expect(blockers.filter((blocker) => blocker.includes("coverage critic"))).toEqual([]);
      }
      expect(reportOf(record, ledger).status.runStatus === "in_progress").toBe(blockers.length > 0);
    }), { numRuns: 500 });
    expect([...kinds].sort()).toEqual(["never-merged", "no-work-remains", "outdated", "waived", "work-deferred", "work-open"]);
  });

  it("INV-C4: is not made outdated by a deferral", () => {
    fc.assert(fc.property(watched, fc.nat(), (run, pick) => {
      const isOutdated = ({ record, ledger }: Watched): boolean => criticStandingOf(record, ledger).kind === "outdated";
      expect(isOutdated(applied(run, { kind: "defer", pick }))).toBe(isOutdated(run));
    }), { numRuns: 300 });
  });
});
