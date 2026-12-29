/** The contract review (ADR-0170): which contracts are owed one, which one a start names, and what its reviewers are asked. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BranchReviewRecord, Recorded } from "../../src/core/branch-review";
import {
  contractReviewHeads, contractUnderReview, owedContractReview, renderContractReviewLens, renderContractReviewRefusal, renderOwedContractReview, writtenContracts,
  type ReviewPlacement, type WrittenContract,
} from "../../src/core/contract-review";
import { renderLifecycleLens, type LifecycleReading } from "../../src/core/contract-lifecycles";
import { CONTRACT_SURFACE_RULE } from "../../src/core/contract-surface-section";
import { sha256Hex } from "../../src/core/digest";
import { parseGitSha } from "../../src/core/git-sha";
import { deriveLoomStatusFromParsedGraph } from "../../src/core/loom-status";
import type { Task } from "../../src/types";
import { digest } from "../fixtures/acceptance-fixtures";
import { contract, contractRevision, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { DELIVERY_BLOCK } from "../fixtures/delivery-lifecycle";
import { graphObservedAt } from "../fixtures/graph-agents";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const INGRESS = surface("ingress");
const FILES = [INGRESS.types, INGRESS.acceptance] as const;
const CT1 = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001", "AS-002"], freeze: { state: "awaiting-red" } });
const FROZEN = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001"],
  freeze: { state: "frozen", wave: 1, paths: frozenPaths(INGRESS, "a"), roster: [{ file: INGRESS.acceptance, name: "AS-001: wins", anchors: ["AS-001"] }] } });
const REVISED = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001"],
  freeze: { state: "revised", paths: frozenPaths(INGRESS, "a") }, revisions: [contractRevision(INGRESS, 1), contractRevision(INGRESS, 2)] });
const commit = (fill: string) => {
  const parsed = parseGitSha(fill.repeat(40));
  if (parsed === null) throw new Error("fixture commit");
  return parsed;
};
const POPULATED = commit("a");
const writer = (start?: string) => taskFixture({
  id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...FILES],
  spec_anchors: [], spec_contributions: [], new_tests_required: false, status: "implemented", ...(start === undefined ? {} : { start_sha: start }),
});
const written = writer(POPULATED);
const graph = (contractTask: Task, contracts = [CT1]) =>
  ({ ...graphFixture([contractTask, task("T2", 1, ["src/other.ts"])]), acceptance_contracts: contracts });
const OWED: WrittenContract = { id: "CT-1", contractTask: "T1", population: { kind: "recorded", commit: POPULATED }, files: FILES };

describe("writtenContracts", () => {
  it("names a contract its Task has written in the current Wave", () => {
    expect(writtenContracts(graph(written))).toEqual([OWED]);
  });

  it.each([
    [undefined, { kind: "not-recorded" }],
    ["", { kind: "not-recorded" }],
    ["main", { kind: "malformed", recorded: "main" }],
  ] as const)("reads a start_sha of %j as %j", (start, population) => {
    expect(writtenContracts(graph(writer(start)))).toEqual([{ ...OWED, population }]);
  });

  it("names none before the Task settles, once the contract is frozen, or in another Wave", () => {
    expect(writtenContracts(graph(task("T1", 1, FILES)))).toEqual([]);
    expect(writtenContracts(graph(written, [FROZEN]))).toEqual([]);
    expect(writtenContracts({ ...graph(written), current_wave: 2 })).toEqual([]);
    expect(writtenContracts({ ...graph(written), acceptance_contracts: undefined })).toEqual([]);
    expect(writtenContracts({ ...graph(written), tasks: [] })).toEqual([]);
  });
});

describe("contractReviewHeads", () => {
  const recorded = (head: string, reviewKind: BranchReviewRecord["reviewKind"], paths: readonly string[]): Recorded => ({
    sequence: 1,
    record: {
      schemaVersion: 1, kind: "branch-review", publication: { locator: `/runs/${head}`, runId: head, resultDigest: sha256Hex(head) },
      reviewKind, headRevision: commit(head), survivingCriticals: [], answers: [], reviewed: paths.map((path) => ({ path, sha256: null })),
    },
  });

  it("holds the head of each contract review that read every file, and of no other review", () => {
    expect(contractReviewHeads([
      recorded("b", "contract", FILES),
      recorded("c", "all", FILES),
      recorded("d", "contract", [INGRESS.types]),
      recorded("e", "contract", ["src/extra.ts", ...FILES]),
      { sequence: 2, record: { schemaVersion: 1, kind: "fix-round", publication: { locator: "/runs/f", runId: "f", dispositionDigest: sha256Hex("f") }, headRevision: commit("f") } },
    ], FILES)).toEqual([commit("b"), commit("e")]);
  });
});

describe("owedContractReview", () => {
  const SINCE: ReviewPlacement = { kind: "since-population" };
  const NOT_SINCE: ReviewPlacement = { kind: "not-since-population" };
  const unknown = (reason: string): ReviewPlacement => ({ kind: "unknown", reason });

  it("owes nothing once one review of this orchestration is on record, whatever the others are", () => {
    const placement = fc.oneof(fc.constantFrom(SINCE, NOT_SINCE), fc.string().map(unknown));
    fc.assert(fc.property(fc.array(placement), fc.array(placement), (before, after) => {
      expect(owedContractReview(OWED, { ok: true, value: [...before, SINCE, ...after] })).toBeNull();
    }));
  });

  it("owes one when no review is on record, or only older ones", () => {
    for (const value of [[], [NOT_SINCE, NOT_SINCE]]) {
      expect(owedContractReview(OWED, { ok: true, value })).toEqual({ contract: OWED, standing: { kind: "unreviewed" } });
    }
  });

  it("cannot tell when the records cannot be read, or a review cannot be placed", () => {
    expect(owedContractReview(OWED, { ok: false, error: "ledger is not JSON" })).toEqual({ contract: OWED, standing: { kind: "unknown", reason: "ledger is not JSON" } });
    expect(owedContractReview(OWED, { ok: true, value: [NOT_SINCE, unknown("git timed out")] }))
      .toEqual({ contract: OWED, standing: { kind: "unknown", reason: "git timed out" } });
  });
});

describe("the owed review in status", () => {
  const unreviewed = { contract: OWED, standing: { kind: "unreviewed" } } as const;
  const DEPS = {
    loadPlanModels: () => ({ kind: "none" as const }),
    filePresence: () => ({ ok: true as const, exists: true }),
    implementationReservations: graphObservedAt(Date.parse("2026-12-24T12:00:00.000Z")),
  };
  const next = (contractReviews?: readonly (typeof unreviewed)[]) =>
    deriveLoomStatusFromParsedGraph({ ok: true, value: graph(written) }, { ...DEPS, ...(contractReviews === undefined ? {} : { contractReviews }) }).next;

  it("is a reason on the contract Task with the exact start input, and leaves the owed action alone", () => {
    const message = "T1 has written CT-1's files and no contract review has read them. The next Wave Gate freezes them; before it starts, run a "
      + `standalone-review with input {"kind":"contract","files":["${INGRESS.types}","${INGRESS.acceptance}"],"dryRun":false}`;
    expect(renderOwedContractReview(unreviewed)).toBe(message);
    expect(next([unreviewed]).reasons).toEqual([...next().reasons, { kind: "contract-review-owed", message, taskId: "T1" }]);
    expect(next([unreviewed]).action).toEqual(next().action);
  });

  it("says when the records cannot tell", () => {
    expect(renderOwedContractReview({ contract: OWED, standing: { kind: "unknown", reason: "ledger is not JSON" } }))
      .toContain("status cannot tell whether a contract review has read them (ledger is not JSON)");
  });
});

describe("contractUnderReview", () => {
  const refusal = (from: Parameters<typeof contractUnderReview>[0], files: readonly string[] = FILES): string | null => {
    const refused = contractUnderReview(from, files);
    return refused.ok ? null : renderContractReviewRefusal(refused.error);
  };

  it("takes exactly one written contract's files, in any order", () => {
    expect(contractUnderReview(graph(written), [...FILES].reverse())).toEqual({ ok: true, value: CT1 });
  });

  it.each([[[INGRESS.types]], [[...FILES, "src/extra.ts"]], [[...FILES, INGRESS.types]], [[]]])("refuses %j, naming the declared contracts", (files) => {
    expect(refusal(graph(written), files))
      .toBe(`a contract review's files are exactly one Acceptance Contract's (CT-1: ["${INGRESS.types}","${INGRESS.acceptance}"])`);
  });

  it("takes a revised contract, whichever Wave its Task wrote it in", () => {
    expect(contractUnderReview({ ...graph(written, [REVISED]), current_wave: 2 }, FILES)).toEqual({ ok: true, value: REVISED });
  });

  it("refuses a frozen contract, and says when the TaskGraph has none", () => {
    expect(refusal(graph(written, [FROZEN]))).toBe(
      "CT-1 is already frozen, and a contract review comes before the freeze, or after a Contract Revision until the next Wave Gate freezes it again");
    expect(refusal({ ...graph(written), acceptance_contracts: undefined })).toContain("(the TaskGraph has none)");
  });

  it("refuses a contract its Task has not written in the current Wave, as status owes no review of it", () => {
    for (const from of [graph(task("T1", 1, FILES)), { ...graph(written), current_wave: 2 }]) {
      expect(refusal(from)).toBe("T1 has not written CT-1 in the current Wave, so a review would read files that are still to change; start it once T1 is implemented");
      expect(writtenContracts(from)).toEqual([]);
    }
  });
});

describe("renderContractReviewLens", () => {
  const NONE = { kind: "none" } as const;
  const DECLARED: LifecycleReading = {
    kind: "declared", plan: { path: "plan.md", sha256: digest("a"), accepted: null }, lifecycles: [{ id: "LC-1", title: "Delivery lifecycle", text: DELIVERY_BLOCK }],
  };

  it("puts the plan's lifecycles between the types and the tests, and changes no other word", () => {
    const [plain, shown] = [renderContractReviewLens(CT1, NONE), renderContractReviewLens(CT1, DECLARED)];
    const added = `${renderLifecycleLens(DECLARED).join("\n\n")}\n\n`;
    expect(shown.replace(added, "")).toBe(plain);
    expect(shown.indexOf(CONTRACT_SURFACE_RULE)).toBeLessThan(shown.indexOf(added));
    expect(shown.indexOf(added)).toBeLessThan(shown.indexOf("### The acceptance tests"));
  });

  it("tells the reviewers of a revised contract what was revised, and not that no code exists", () => {
    const lens = renderContractReviewLens(REVISED, NONE);
    expect(lens).toContain("as Contract Revision 2 left it");
    expect(lens).toContain("**Reason for the revision:** the sketch missed a case");
    expect(lens).toContain("Code may already be built against it");
    expect(lens).not.toContain("does not exist yet");
    expect(renderContractReviewLens(CT1, NONE)).not.toContain("revision:");
  });

  it("gives the reviewers the contract, the surface questions and the test questions", () => {
    const lens = renderContractReviewLens(CT1, NONE);
    for (const part of ["### CT-1: CT-1 title", CT1.statement, `**Types file:** \`${INGRESS.types}\``,
      `- \`${INGRESS.acceptance}\` decides AS-001, AS-002`, CONTRACT_SURFACE_RULE, "Name a wrong implementation every test would accept", "fails on purpose"]) {
      expect(lens).toContain(part);
    }
  });

  it("asks nothing about types a contract does not declare", () => {
    const untyped = { ...CT1, types: { kind: "none", reason: "strings only" } } as const;
    const lens = renderContractReviewLens(untyped, NONE);
    expect(lens).toContain("**Types file:** none");
    expect(lens).not.toContain("The declared types");
    expect(renderContractReviewLens(untyped, DECLARED)).toBe(lens);
  });
});
