/**
 * core/fix-round-disposition (loom#412, ADR-0160): the Fix Round rules every
 * v2 standalone disposition keeps. The rules a record keeps on its own are
 * part of the published record's schema, so they are exercised through it,
 * the one parser every reader uses; the correction rule takes the corrected
 * revision too. Reports come from the pure assessment, so every case is a
 * record the engine could actually build.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { checkFixRoundCorrection } from "../../src/core/fix-round-disposition";
import { convergenceReportOf } from "../../src/core/fix-round-convergence";
import { nonEmptyOf, type NonEmpty } from "../../src/core/orchestration-contract";
import { brokenFixRoundRule, standaloneDispositionSchema, type FixRoundConvergenceRecord,
  type StandaloneDispositionRecordV2, type StandalonePublicationReference } from "../../src/core/standalone-lineage-contract";
import { fixRoundConvergenceFixture } from "../fixtures/standalone-disposition-publication";

const reference = (run: string): StandalonePublicationReference =>
  Object.freeze({ locator: `/project/runs/${run}`, runId: run, resultDigest: run.length.toString(16).padStart(64, "0") });
const ROUND_1 = reference("review-1");
const ROUND_2 = reference("review-2");
const PREVIOUS = Object.freeze({ locator: "/project/runs/policy-1", runId: "policy-1", dispositionDigest: "b".repeat(64) });
const origin = (index: number): string => index.toString(16).padStart(64, "c");

type Entry = Readonly<{ decision: "accepted" | "deferred" | "dismissed"; instruction: string | null }>;

/** A v2 record as stored: JSON data, with the round its convergence implies unless overridden. */
const stored = (convergence: FixRoundConvergenceRecord, entries: readonly Entry[], overrides: Readonly<Record<string, unknown>> = {}): unknown =>
  JSON.parse(JSON.stringify({
    schemaVersion: 2, source: convergence.rounds.at(-1), provenance: "DECLARED", revision: { kind: "initial" },
    round: convergence.rounds.length === 1 ? { kind: "first" } : { kind: "later", previous: PREVIOUS },
    entries: entries.map((entry, index) => ({ origin: origin(index), reason: "Declared reason", ...entry })),
    convergence, ...overrides,
  }));

/** What reading the record gives: the record, or the Fix Round rule it broke (a shape fault fails the test). */
function read(raw: unknown): Readonly<{ ok: true; record: StandaloneDispositionRecordV2 }> | Readonly<{ ok: false; rule: string }> {
  const parsed = standaloneDispositionSchema.safeParse(raw);
  if (parsed.success) {
    if (parsed.data.schemaVersion !== 2) throw new Error("fixture is not a v2 record");
    return { ok: true, record: parsed.data };
  }
  const rule = brokenFixRoundRule(parsed.error.issues);
  if (rule === null) throw new Error(`a shape fault, not a Fix Round rule: ${parsed.error.message}`);
  return { ok: false, rule };
}
const record = (...args: Parameters<typeof stored>): StandaloneDispositionRecordV2 => {
  const result = read(stored(...args));
  if (!result.ok) throw new Error(result.rule);
  return result.record;
};

/** Round 2: its advisories default to deferred. */
const deferredByDefault = (rounds: NonEmpty<StandalonePublicationReference> = nonEmptyOf(ROUND_1, ROUND_2)) =>
  fixRoundConvergenceFixture(rounds, { later: rounds.slice(1).map(() => ({ selfInflicted: 2, earlier: 0, untraceable: 0 })) });

describe("the round chain", () => {
  it("accepts a first round whose convergence covers only its own review", () => {
    expect(read(stored(fixRoundConvergenceFixture(nonEmptyOf(ROUND_1)), [{ decision: "accepted", instruction: null }])).ok).toBe(true);
  });

  it("refuses a convergence that does not end with the round the disposition closes", () => {
    expect(read(stored(deferredByDefault(), [], { source: ROUND_1 }))).toEqual({ ok: false,
      rule: "A disposition's convergence must end with the round it closes: its last round is not this disposition's source." });
  });

  it("refuses a round named twice", () => {
    expect(read(stored(deferredByDefault(nonEmptyOf(ROUND_1, ROUND_2, ROUND_1)), [], { source: ROUND_1 })))
      .toEqual({ ok: false, rule: "A Fix Round appears twice in the disposition's convergence." });
  });

  it("refuses a report over other rounds than the recorded ones", () => {
    const report = deferredByDefault(nonEmptyOf(reference("review-0"), ROUND_2)).report;
    expect(read(stored({ rounds: nonEmptyOf(ROUND_1, ROUND_2), report }, []))).toEqual({ ok: false,
      rule: "The convergence report must cover exactly the rounds the disposition records, in order." });
  });

  it("refuses a first round whose convergence covers earlier rounds, and a later round that covers only itself", () => {
    expect(read(stored(deferredByDefault(), [], { round: { kind: "first" } }))).toEqual({ ok: false, rule: "A first Fix Round's convergence covers only that round." });
    expect(read(stored(fixRoundConvergenceFixture(nonEmptyOf(ROUND_2)), [], { round: { kind: "later", previous: PREVIOUS } }))).toEqual({ ok: false,
      rule: "A later Fix Round's convergence covers the rounds before it as well." });
  });
});

describe("a correction", () => {
  const correcting = { revision: { kind: "correction", previousDigest: "d".repeat(64) } };

  it("keeps the round and the convergence of the v2 revision it corrects", () => {
    const corrected = record(deferredByDefault(), [{ decision: "deferred", instruction: null }]);
    expect(checkFixRoundCorrection(record(deferredByDefault(), [{ decision: "dismissed", instruction: null }], correcting), corrected).ok).toBe(true);
    const moved = record(fixRoundConvergenceFixture(nonEmptyOf(ROUND_2)), [], correcting);
    expect(checkFixRoundCorrection(moved, corrected)).toEqual({ ok: false, error: { message: "A correction keeps the Fix Round and the convergence of the revision it corrects." } });
  });

  it("of a v1 revision records its own round", () => {
    const v1 = standaloneDispositionSchema.parse({ schemaVersion: 1, source: ROUND_1, provenance: "DECLARED", revision: { kind: "initial" }, entries: [] });
    expect(checkFixRoundCorrection(record(fixRoundConvergenceFixture(nonEmptyOf(ROUND_1)), [], correcting), v1).ok).toBe(true);
  });
});

describe("the advisory default", () => {
  it("refuses an uninstructed acceptance when the round defers its advisories by default, and names it", () => {
    const refused = read(stored(deferredByDefault(), [{ decision: "deferred", instruction: null }, { decision: "accepted", instruction: null }]));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.rule).toContain(`1 accepted advisory has no operator instruction: ${origin(1)}.`);
    expect(refused.rule).toContain("advisory default: deferred");
  });

  it("names three uninstructed acceptances and counts the rest", () => {
    const refused = read(stored(deferredByDefault(), Array.from({ length: 5 }, () => ({ decision: "accepted" as const, instruction: null }))));
    expect(refused.ok ? "" : refused.rule).toContain(`5 accepted advisories have no operator instruction: ${origin(0)}, ${origin(1)}, ${origin(2)} and 2 more.`);
  });

  it("accepts an acceptance that quotes the operator", () => {
    expect(read(stored(deferredByDefault(), [{ decision: "accepted", instruction: "accept the five, file the rest as one issue" }])).ok).toBe(true);
  });

  it("refuses an uninstructed acceptance in a later round while a critical survives too (loom#425)", () => {
    const blocked = fixRoundConvergenceFixture(nonEmptyOf(ROUND_1, ROUND_2), { survivingCriticals: 1, later: [{ selfInflicted: 2, earlier: 0, untraceable: 0 }] });
    expect(blocked.report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
    expect(read(stored(blocked, [{ decision: "accepted", instruction: null }])).ok).toBe(false);
  });

  it("keeps a record published under schema 1, which triaged on merit while a critical survived", () => {
    const { rounds, report } = fixRoundConvergenceFixture(nonEmptyOf(ROUND_1, ROUND_2));
    const headRevision = report.rounds[0].headRevision;
    const published = convergenceReportOf({ schemaVersion: 1, first: { runId: "review-1", headRevision, survivingCriticals: 0, advisories: 1 },
      later: [{ runId: "review-2", headRevision, survivingCriticals: 1, attribution: { selfInflicted: 2, earlier: 0, untraceable: 0 } }] });
    expect(read(stored({ rounds, report: published }, [{ decision: "accepted", instruction: null }])).ok).toBe(true);
  });

  it("refuses exactly the later rounds with an uninstructed acceptance, whatever else is decided", () => {
    const entry = fc.record({ decision: fc.constantFrom("accepted" as const, "deferred" as const, "dismissed" as const),
      instruction: fc.option(fc.constantFrom("accept it", "yes, fix that one"), { nil: null }) });
    fc.assert(fc.property(fc.array(entry, { maxLength: 8 }), fc.boolean(), (entries, critical) => {
      const convergence = fixRoundConvergenceFixture(nonEmptyOf(ROUND_1, ROUND_2),
        { survivingCriticals: critical ? 1 : 0, later: [{ selfInflicted: 1, earlier: 1, untraceable: 0 }] });
      const uninstructed = entries.some(({ decision, instruction }) => decision === "accepted" && instruction === null);
      expect(read(stored(convergence, entries)).ok).toBe(!uninstructed);
    }));
  });
});
