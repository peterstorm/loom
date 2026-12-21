/**
 * core/fix-round-disposition (loom#412, ADR-0158): the Fix Round rules every
 * v2 standalone disposition keeps. Records are built through the published
 * record's own schema, and their reports through the pure assessment, so
 * every case is a record the engine could actually read.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { checkFixRoundDisposition } from "../../src/core/fix-round-disposition";
import { nonEmptyOf, type NonEmpty } from "../../src/core/orchestration-contract";
import { standaloneDispositionSchema, type FixRoundConvergenceRecord, type StandaloneDispositionRecord,
  type StandaloneDispositionRecordV2, type StandalonePublicationReference } from "../../src/core/standalone-lineage-contract";
import { fixRoundConvergenceFixture } from "../fixtures/standalone-disposition-publication";

const reference = (run: string): StandalonePublicationReference =>
  Object.freeze({ locator: `/project/runs/${run}`, runId: run, resultDigest: run.length.toString(16).padStart(64, "0") });
const ROUND_1 = reference("review-1");
const ROUND_2 = reference("review-2");
const PREVIOUS = Object.freeze({ locator: "/project/runs/policy-1", runId: "policy-1", dispositionDigest: "b".repeat(64) });
const origin = (index: number): string => index.toString(16).padStart(64, "c");

type Entry = Readonly<{ decision: "accepted" | "deferred" | "dismissed"; instruction: string | null }>;

/** A published v2 record, parsed by the schema every reader uses. */
function record(convergence: FixRoundConvergenceRecord, entries: readonly Entry[], overrides: Readonly<Record<string, unknown>> = {}): StandaloneDispositionRecordV2 {
  const source = convergence.rounds.at(-1);
  const parsed = standaloneDispositionSchema.parse({
    schemaVersion: 2, source, provenance: "DECLARED", revision: { kind: "initial" },
    round: convergence.rounds.length === 1 ? { kind: "first" } : { kind: "later", previous: PREVIOUS },
    entries: entries.map((entry, index) => ({ origin: origin(index), reason: "Declared reason", ...entry })),
    convergence: { rounds: convergence.rounds, report: JSON.parse(JSON.stringify(convergence.report)) },
    ...overrides,
  });
  if (parsed.schemaVersion !== 2) throw new Error("fixture is not a v2 record");
  return parsed;
}

/** Round 2 with no surviving critical: its advisories default to deferred. */
const deferredByDefault = (rounds: NonEmpty<StandalonePublicationReference> = nonEmptyOf(ROUND_1, ROUND_2)) =>
  fixRoundConvergenceFixture(rounds, { later: rounds.slice(1).map(() => ({ selfInflicted: 2, earlier: 0, untraceable: 0 })) });
const check = (checked: StandaloneDispositionRecordV2, corrected: StandaloneDispositionRecord | null = null) =>
  checkFixRoundDisposition(checked, corrected);

describe("the round chain", () => {
  it("accepts a first round whose convergence covers only its own review", () => {
    const first = record(fixRoundConvergenceFixture(nonEmptyOf(ROUND_1)), [{ decision: "accepted", instruction: null }]);
    expect(check(first)).toEqual({ ok: true, value: first });
  });

  it("refuses a convergence that does not end with the round the disposition closes", () => {
    const refused = check(record(deferredByDefault(), [], { source: ROUND_1 }));
    expect(refused).toEqual({ ok: false, error: { message:
      "A disposition's convergence must end with the round it closes: its last round is not this disposition's source." } });
  });

  it("refuses a round named twice", () => {
    expect(check(record(deferredByDefault(nonEmptyOf(ROUND_1, ROUND_2, ROUND_1)), [], { source: ROUND_1 }))).toEqual({ ok: false, error: { message: "A Fix Round appears twice in the disposition's convergence." } });
  });

  it("refuses a report over other rounds than the recorded ones", () => {
    const report = deferredByDefault(nonEmptyOf(reference("review-0"), ROUND_2)).report;
    expect(check(record({ rounds: nonEmptyOf(ROUND_1, ROUND_2), report }, [])).ok).toBe(false);
  });

  it("refuses a first round whose convergence covers earlier rounds, and a later round that covers only itself", () => {
    const chain = deferredByDefault();
    expect(check(record(chain, [], { round: { kind: "first" } }))).toEqual({ ok: false, error: { message: "A first Fix Round's convergence covers only that round." } });
    const alone = fixRoundConvergenceFixture(nonEmptyOf(ROUND_2));
    expect(check(record(alone, [], { round: { kind: "later", previous: PREVIOUS } }))).toEqual({ ok: false, error: {
      message: "A later Fix Round's convergence covers the rounds before it as well." } });
  });
});

describe("a correction", () => {
  it("keeps the round and the convergence of the v2 revision it corrects", () => {
    const corrected = record(deferredByDefault(), [{ decision: "deferred", instruction: null }]);
    const correction = record(deferredByDefault(), [{ decision: "dismissed", instruction: null }],
      { revision: { kind: "correction", previousDigest: "d".repeat(64) } });
    expect(check(correction, corrected).ok).toBe(true);
    const moved = record(fixRoundConvergenceFixture(nonEmptyOf(ROUND_2)), [], { revision: { kind: "correction", previousDigest: "d".repeat(64) } });
    expect(check(moved, corrected)).toEqual({ ok: false, error: { message: "A correction keeps the Fix Round and the convergence of the revision it corrects." } });
  });

  it("of a v1 revision records its own round", () => {
    const v1 = standaloneDispositionSchema.parse({ schemaVersion: 1, source: ROUND_1, provenance: "DECLARED", revision: { kind: "initial" }, entries: [] });
    expect(check(record(fixRoundConvergenceFixture(nonEmptyOf(ROUND_1)), []), v1).ok).toBe(true);
  });
});

describe("the advisory default", () => {
  it("refuses an uninstructed acceptance when the round defers its advisories by default, and names it", () => {
    const refused = check(record(deferredByDefault(), [{ decision: "deferred", instruction: null }, { decision: "accepted", instruction: null }]));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.message).toContain(`1 accepted advisory has no operator instruction: ${origin(1)}.`);
    expect(refused.error.message).toContain("advisory default: deferred");
  });

  it("names three uninstructed acceptances and counts the rest", () => {
    const refused = check(record(deferredByDefault(), Array.from({ length: 5 }, () => ({ decision: "accepted" as const, instruction: null }))));
    expect(refused.ok ? "" : refused.error.message).toContain(`5 accepted advisories have no operator instruction: ${origin(0)}, ${origin(1)}, ${origin(2)} and 2 more.`);
  });

  it("accepts an acceptance that quotes the operator", () => {
    expect(check(record(deferredByDefault(), [{ decision: "accepted", instruction: "accept the five, file the rest as one issue" }])).ok).toBe(true);
  });

  it("triages on merit while a critical survives: an uninstructed acceptance stands", () => {
    const blocked = fixRoundConvergenceFixture(nonEmptyOf(ROUND_1, ROUND_2), { survivingCriticals: 1, later: [{ selfInflicted: 2, earlier: 0, untraceable: 0 }] });
    expect(blocked.report.advisoryDefault).toBe("triage-on-merit");
    expect(check(record(blocked, [{ decision: "accepted", instruction: null }])).ok).toBe(true);
  });

  it("refuses exactly the deferred-default records with an uninstructed acceptance, whatever else is decided", () => {
    const entry = fc.record({ decision: fc.constantFrom("accepted" as const, "deferred" as const, "dismissed" as const),
      instruction: fc.option(fc.constantFrom("accept it", "yes, fix that one"), { nil: null }) });
    fc.assert(fc.property(fc.array(entry, { maxLength: 8 }), fc.boolean(), (entries, critical) => {
      const convergence = fixRoundConvergenceFixture(nonEmptyOf(ROUND_1, ROUND_2),
        { survivingCriticals: critical ? 1 : 0, later: [{ selfInflicted: 1, earlier: 1, untraceable: 0 }] });
      const uninstructed = entries.some(({ decision, instruction }) => decision === "accepted" && instruction === null);
      expect(check(record(convergence, entries)).ok).toBe(!(uninstructed && !critical));
    }));
  });
});
