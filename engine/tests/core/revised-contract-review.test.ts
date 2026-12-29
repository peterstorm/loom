/** The review a Contract Revision of a lifecycle's types owes (ADR-0222): once per types bytes, settled by digest, and never a refusal. */
import { describe, expect, it } from "vitest";
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import type { BranchReviewRecord, Recorded } from "../../src/core/branch-review";
import type { LifecycleReading } from "../../src/core/contract-lifecycles";
import { deriveLoomStatusFromParsedGraph } from "../../src/core/loom-status";
import {
  owedRevisionReview, renderOwedRevisionReview, reviewedAtDigest, revisedTypes, type OwedRevisionReview, type RevisedTypes,
} from "../../src/core/revised-contract-review";
import { digest } from "../fixtures/acceptance-fixtures";
import { contract, contractRevision, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { graphObservedAt } from "../fixtures/graph-agents";
import { graphFixture } from "../fixtures/task-lifecycle";

const DELIVERY = surface("delivery");
const FILES = [DELIVERY.types, DELIVERY.acceptance] as const;
const revised = (revisions: AcceptanceContract["revisions"]): AcceptanceContract =>
  contract({ id: "CT-1", surface: DELIVERY, anchors: ["AS-001"], freeze: { state: "revised", paths: frozenPaths(DELIVERY, "a") }, revisions });
const TYPES_REVISED = revised([contractRevision(DELIVERY, 1)]);
const graph = (contracts: readonly AcceptanceContract[] | undefined) => ({ acceptance_contracts: contracts });
const REVISED: RevisedTypes = { id: "CT-1", contractTask: "T1", revision: 1, types: { path: DELIVERY.types, sha256: digest("a") }, files: FILES };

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

describe("reviewedAtDigest", () => {
  const recorded = (reviewKind: BranchReviewRecord["reviewKind"], reviewed: BranchReviewRecord["reviewed"]): Recorded => ({
    sequence: 1,
    record: {
      schemaVersion: 1, kind: "branch-review", publication: { locator: "/runs/1", runId: "1", resultDigest: digest("d") },
      reviewKind, headRevision: "b".repeat(40) as never, survivingCriticals: [], answers: [], reviewed,
    },
  });

  it("holds only for a contract review that read the types file at exactly these bytes", () => {
    const here = { path: DELIVERY.types, sha256: digest("a") };
    expect(reviewedAtDigest([recorded("contract", [{ path: DELIVERY.acceptance, sha256: digest("b") }, here])], REVISED)).toBe(true);
    for (const records of [
      [], [recorded("all", [here])], [recorded("contract", [{ ...here, sha256: digest("b") }])], [recorded("contract", [{ ...here, sha256: null }])],
      [recorded("contract", [{ ...here, path: DELIVERY.acceptance }])],
      [{ sequence: 2, record: { schemaVersion: 1, kind: "fix-round", publication: { locator: "/runs/f", runId: "f", dispositionDigest: digest("f") }, headRevision: "f".repeat(40) as never } } satisfies Recorded],
    ]) expect(reviewedAtDigest(records, REVISED)).toBe(false);
  });
});

const block = (id: string) => ({ id, title: id, text: `### ${id}: ${id}` });
const DECLARED: LifecycleReading = { kind: "declared", plan: { path: "plan.md", sha256: digest("a"), accepted: null }, lifecycles: [block("LC-1"), block("LC-2")] };
const UNREAD: LifecycleReading = { kind: "unread", reason: "plan.md: ENOENT" };
const YES = { ok: true, value: true } as const;
const NO = { ok: true, value: false } as const;
const BROKEN = { ok: false, error: "ledger is not JSON" } as const;

describe("owedRevisionReview", () => {
  const standing = (reading: LifecycleReading, reviewed: typeof YES | typeof NO | typeof BROKEN) => owedRevisionReview(REVISED, reading, reviewed)?.standing ?? null;

  it("is owed while no review read these types and the plan declares a lifecycle", () => {
    expect(owedRevisionReview(REVISED, DECLARED, NO)).toEqual({ contract: REVISED, standing: { kind: "unreviewed", lifecycles: ["LC-1", "LC-2"] } });
  });

  it("is not owed without a lifecycle, whatever the ledger says, nor once these types were read, whatever the plan says", () => {
    for (const reviewed of [YES, NO, BROKEN]) expect(standing({ kind: "none" }, reviewed)).toBeNull();
    for (const reading of [DECLARED, UNREAD]) expect(standing(reading, YES)).toBeNull();
  });

  it("cannot tell when the plan, the ledger or both cannot be read, and gives every reason", () => {
    expect(standing(UNREAD, NO)).toEqual({ kind: "unknown", reason: "plan.md: ENOENT" });
    expect(standing(DECLARED, BROKEN)).toEqual({ kind: "unknown", reason: "ledger is not JSON" });
    expect(standing(UNREAD, BROKEN)).toEqual({ kind: "unknown", reason: "plan.md: ENOENT; ledger is not JSON" });
  });
});

describe("the owed review in status", () => {
  const owed: OwedRevisionReview = { contract: REVISED, standing: { kind: "unreviewed", lifecycles: ["LC-1", "LC-2"] } };
  const INPUT = `{"kind":"contract","files":["${DELIVERY.types}","${DELIVERY.acceptance}"],"dryRun":false}`;

  it("is a reason on the contract Task with the exact start input, and leaves the owed action alone", () => {
    const message = "Contract Revision 1 changed CT-1's types file. The plan declares LC-1, LC-2, and no contract review has compared the changed types with them. "
      + `It blocks nothing; before the next Wave Gate freezes them, run a standalone-review with input ${INPUT}`;
    expect(renderOwedRevisionReview(owed)).toBe(message);
    const next = (revisionReviews?: readonly OwedRevisionReview[]) => deriveLoomStatusFromParsedGraph(
      { ok: true, value: graphFixture([task("T1", 1, FILES)]) },
      {
        loadPlanModels: () => ({ kind: "none" as const }), filePresence: () => ({ ok: true as const, exists: true }),
        implementationReservations: graphObservedAt(Date.parse("2026-12-29T12:00:00.000Z")), ...(revisionReviews === undefined ? {} : { revisionReviews }),
      },
    ).next;
    expect(next([owed]).reasons).toEqual([...next().reasons, { kind: "contract-review-owed", message, taskId: "T1" }]);
    expect(next([owed]).action).toEqual(next().action);
  });

  it("says when Loom cannot tell, still with the input", () => {
    const message = renderOwedRevisionReview({ contract: REVISED, standing: { kind: "unknown", reason: "plan.md: ENOENT" } });
    expect(message).toContain("Loom cannot tell whether they still need to be compared with a lifecycle of the plan (plan.md: ENOENT). ");
    expect(message).toContain(INPUT);
  });
});
