/** The contract reviews a run owes: one before the first freeze (ADR-0170), one per types bytes after a Contract Revision (ADR-0222), and never a refusal. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import type { BranchReviewRecord, Recorded } from "../../src/core/branch-review";
import type { LifecycleReading } from "../../src/core/contract-lifecycles";
import type { ReviewPlacement, WrittenContract } from "../../src/core/contract-review";
import { deriveLoomStatusFromParsedGraph } from "../../src/core/loom-status";
import {
  comparedAtDigest, owedRevisionReview, owedWrittenReview, renderOwedContractReview, revisedTypes, type OwedContractReview, type RevisedTypes,
} from "../../src/core/owed-contract-review";
import { digest } from "../fixtures/acceptance-fixtures";
import { contract, contractRevision, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { graphObservedAt } from "../fixtures/graph-agents";
import { graphFixture } from "../fixtures/task-lifecycle";

const DELIVERY = surface("delivery");
const FILES = [DELIVERY.types, DELIVERY.acceptance] as const;
const INPUT = `{"kind":"contract","files":["${DELIVERY.types}","${DELIVERY.acceptance}"],"dryRun":false}`;
const WRITTEN: WrittenContract = { id: "CT-1", contractTask: "T1", population: { kind: "not-recorded" }, files: FILES };
const revised = (revisions: AcceptanceContract["revisions"]) =>
  contract({ id: "CT-1", surface: DELIVERY, anchors: ["AS-001"], freeze: { state: "revised", paths: frozenPaths(DELIVERY, "a") }, revisions });
const TYPES_REVISED = revised([contractRevision(DELIVERY, 1)]);
const graph = (contracts: readonly AcceptanceContract[] | undefined) => ({ acceptance_contracts: contracts });
const REVISED: RevisedTypes = { id: "CT-1", contractTask: "T1", revision: 1, types: { path: DELIVERY.types, sha256: digest("a") }, files: FILES };

describe("owedWrittenReview", () => {
  const SINCE: ReviewPlacement = { kind: "since-population" };
  const NOT_SINCE: ReviewPlacement = { kind: "not-since-population" };
  const unknown = (reason: string): ReviewPlacement => ({ kind: "unknown", reason });

  it("owes nothing once one review of this orchestration is on record, whatever the others are", () => {
    const placement = fc.oneof(fc.constantFrom(SINCE, NOT_SINCE), fc.string().map(unknown));
    fc.assert(fc.property(fc.array(placement), fc.array(placement), (before, after) => {
      expect(owedWrittenReview(WRITTEN, { ok: true, value: [...before, SINCE, ...after] })).toBeNull();
    }));
  });

  it("owes one when no review is on record, or only older ones", () => {
    for (const value of [[], [NOT_SINCE, NOT_SINCE]]) {
      expect(owedWrittenReview(WRITTEN, { ok: true, value })).toEqual({ kind: "written", contract: WRITTEN, standing: { kind: "unreviewed" } });
    }
  });

  it("cannot tell when the records cannot be read, or a review cannot be placed", () => {
    expect(owedWrittenReview(WRITTEN, { ok: false, error: "ledger is not JSON" }))
      .toEqual({ kind: "written", contract: WRITTEN, standing: { kind: "unknown", reason: "ledger is not JSON" } });
    expect(owedWrittenReview(WRITTEN, { ok: true, value: [NOT_SINCE, unknown("git timed out")] }))
      .toEqual({ kind: "written", contract: WRITTEN, standing: { kind: "unknown", reason: "git timed out" } });
  });
});

describe("revisedTypes", () => {
  it("names a revised contract with the revision that last changed its types file", () => {
    expect(revisedTypes(graph([TYPES_REVISED]))).toEqual([REVISED]);
    expect(revisedTypes(graph([revised([contractRevision(DELIVERY, 1), contractRevision(DELIVERY, 2)])]))).toEqual([{ ...REVISED, revision: 2 }]);
  });

  it("keeps naming it when a later revision changed only the tests", () => {
    expect(revisedTypes(graph([revised([contractRevision(DELIVERY, 1), contractRevision(DELIVERY, 2, DELIVERY.acceptance)])]))).toEqual([REVISED]);
  });

  it("names none for a revision of the tests alone, a contract without a types file, or any other freeze", () => {
    const frozen = { state: "frozen", wave: 1, paths: frozenPaths(DELIVERY, "a"), roster: [{ file: DELIVERY.acceptance, name: "AS-001: wins", anchors: ["AS-001"] }] } as const;
    expect(revisedTypes(graph([
      revised([contractRevision(DELIVERY, 1, DELIVERY.acceptance)]),
      { ...TYPES_REVISED, types: { kind: "none", reason: "strings only" } },
      { ...TYPES_REVISED, freeze: frozen },
      { ...TYPES_REVISED, freeze: { state: "awaiting-red" } },
    ]))).toEqual([]);
    expect(revisedTypes(graph(undefined))).toEqual([]);
  });
});

describe("comparedAtDigest", () => {
  const HERE = { path: DELIVERY.types, sha256: digest("a") };
  const review = (fields: Partial<BranchReviewRecord> = {}): Recorded => ({
    sequence: 1,
    record: {
      schemaVersion: 1, kind: "branch-review", publication: { locator: "/runs/1", runId: "1", resultDigest: digest("d") },
      reviewKind: "contract", headRevision: "b".repeat(40) as never, survivingCriticals: [], answers: [], reviewed: [HERE], lifecyclePlan: digest("e"), ...fields,
    },
  });
  const FIX_ROUND: Recorded = {
    sequence: 2, record: { schemaVersion: 1, kind: "fix-round", publication: { locator: "/runs/f", runId: "f", dispositionDigest: digest("f") }, headRevision: "f".repeat(40) as never },
  };

  it("holds once one contract review put a plan's lifecycles beside the types file at exactly these bytes", () => {
    expect(comparedAtDigest([FIX_ROUND, review({ reviewed: [{ path: DELIVERY.acceptance, sha256: digest("b") }, HERE] })], REVISED)).toBe(true);
  });

  it.each<[string, readonly Recorded[]]>([
    ["no record", []],
    ["a review of another kind", [review({ reviewKind: "all" })]],
    ["other bytes of the types file", [review({ reviewed: [{ ...HERE, sha256: digest("b") }] })]],
    ["a types file that was absent", [review({ reviewed: [{ ...HERE, sha256: null }] })]],
    ["the same bytes in another file", [review({ reviewed: [{ ...HERE, path: DELIVERY.acceptance }] })]],
    ["a review that put no lifecycle to its reviewers, as every record before ADR-0222", [review({ lifecyclePlan: undefined })]],
    ["the two halves in two reviews", [review({ lifecyclePlan: undefined }), review({ reviewed: [{ ...HERE, sha256: digest("b") }] })]],
    ["a Fix Round", [FIX_ROUND]],
  ])("does not hold for %s", (_what, records) => {
    expect(comparedAtDigest(records, REVISED)).toBe(false);
  });
});

const block = (id: string) => ({ id, title: id, text: `### ${id}: ${id}` });
const DECLARED: LifecycleReading = { kind: "declared", plan: { path: "plan.md", sha256: digest("a"), accepted: null }, lifecycles: [block("LC-1"), block("LC-2")] };
const UNREAD: LifecycleReading = { kind: "unread", reason: "plan.md: ENOENT" };
const YES = { ok: true, value: true } as const;
const NO = { ok: true, value: false } as const;
const BROKEN = { ok: false, error: "ledger is not JSON" } as const;

describe("owedRevisionReview", () => {
  const standing = (reading: LifecycleReading, compared: typeof YES | typeof NO | typeof BROKEN) => owedRevisionReview(REVISED, reading, compared)?.standing ?? null;

  it("is owed while no review compared these types and the plan declares a lifecycle", () => {
    expect(owedRevisionReview(REVISED, DECLARED, NO)).toEqual({ kind: "revised", contract: REVISED, standing: { kind: "unreviewed", lifecycles: ["LC-1", "LC-2"] } });
  });

  it("is not owed without a lifecycle, whatever the ledger says, nor once these types were compared, whatever the plan says", () => {
    for (const compared of [YES, NO, BROKEN]) expect(standing({ kind: "none" }, compared)).toBeNull();
    for (const reading of [DECLARED, UNREAD]) expect(standing(reading, YES)).toBeNull();
  });

  it("cannot tell when the plan, the ledger or both cannot be read, and gives every reason once", () => {
    expect(standing(UNREAD, NO)).toEqual({ kind: "unknown", reason: "plan.md: ENOENT" });
    expect(standing(DECLARED, BROKEN)).toEqual({ kind: "unknown", reason: "ledger is not JSON" });
    expect(standing(UNREAD, BROKEN)).toEqual({ kind: "unknown", reason: "plan.md: ENOENT; ledger is not JSON" });
    expect(standing({ kind: "unread", reason: BROKEN.error }, BROKEN)).toEqual({ kind: "unknown", reason: "ledger is not JSON" });
  });
});

describe("an owed review in status", () => {
  const BEFORE_FREEZE: OwedContractReview = { kind: "written", contract: WRITTEN, standing: { kind: "unreviewed" } };
  const AFTER_REVISION: OwedContractReview = { kind: "revised", contract: REVISED, standing: { kind: "unreviewed", lifecycles: ["LC-1", "LC-2"] } };
  const next = (contractReviews?: readonly OwedContractReview[]) => deriveLoomStatusFromParsedGraph(
    { ok: true, value: graphFixture([task("T1", 1, FILES)]) },
    {
      loadPlanModels: () => ({ kind: "none" as const }), filePresence: () => ({ ok: true as const, exists: true }),
      implementationReservations: graphObservedAt(Date.parse("2026-12-29T12:00:00.000Z")), ...(contractReviews === undefined ? {} : { contractReviews }),
    },
  ).next;

  it.each<[string, OwedContractReview, string]>([
    ["before the first freeze", BEFORE_FREEZE,
      "T1 has written CT-1's files and no contract review has read them. The next Wave Gate freezes them; before it starts, "],
    ["after a Contract Revision", AFTER_REVISION,
      "Contract Revision 1 changed CT-1's types file. The plan declares LC-1, LC-2, and no contract review has compared the changed types with them. "
      + "It blocks nothing; before the next Wave Gate freezes them, "],
  ])("%s is a reason on the contract Task with the exact start input, and leaves the owed action alone", (_when, owed, why) => {
    const message = `${why}run a standalone-review with input ${INPUT}`;
    expect(renderOwedContractReview(owed)).toBe(message);
    expect(next([owed]).reasons).toEqual([...next().reasons, { kind: "contract-review-owed", message, taskId: "T1" }]);
    expect(next([owed]).action).toEqual(next().action);
  });

  it("says when Loom cannot tell, still with the input", () => {
    const unknown = { kind: "unknown", reason: "ledger is not JSON" } as const;
    for (const [owed, said] of [
      [{ ...BEFORE_FREEZE, standing: unknown }, "status cannot tell whether a contract review has read them (ledger is not JSON). "],
      [{ ...AFTER_REVISION, standing: unknown }, "Loom cannot tell whether they still need to be compared with a lifecycle of the plan (ledger is not JSON). "],
    ] as const) {
      expect(renderOwedContractReview(owed)).toContain(said);
      expect(renderOwedContractReview(owed)).toContain(INPUT);
    }
  });
});
