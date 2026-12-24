/** The contract review (ADR-0170): which contracts are owed one, which one a start names, and what its reviewers are asked. */
import { describe, expect, it } from "vitest";
import type { BranchReviewRecord, Recorded } from "../../src/core/branch-review";
import {
  contractReviewHeads, contractUnderReview, renderContractReviewLens, renderContractReviewRefusal, renderOwedContractReview, writtenContracts,
} from "../../src/core/contract-review";
import { CONTRACT_SURFACE_RULE } from "../../src/core/contract-surface-section";
import { sha256Hex } from "../../src/core/digest";
import { parseGitSha } from "../../src/core/git-sha";
import { deriveLoomStatusFromParsedGraph } from "../../src/core/loom-status";
import type { Task } from "../../src/types";
import { contract, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { graphObservedAt } from "../fixtures/graph-agents";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const INGRESS = surface("ingress");
const FILES = [INGRESS.types, INGRESS.acceptance] as const;
const CT1 = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001", "AS-002"], freeze: { state: "awaiting-red" } });
const FROZEN = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001"],
  freeze: { state: "frozen", wave: 1, paths: frozenPaths(INGRESS, "a"), roster: [{ file: INGRESS.acceptance, name: "AS-001: wins", anchors: ["AS-001"] }] } });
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
const graph = (writer: Task, contracts = [CT1]) =>
  ({ ...graphFixture([writer, task("T2", 1, ["src/other.ts"])]), acceptance_contracts: contracts });
const OWED = { id: "CT-1", contractTask: "T1", populatedAt: POPULATED, files: FILES };

describe("writtenContracts", () => {
  it("names a contract its Task has written in the current Wave", () => {
    expect(writtenContracts(graph(written))).toEqual([OWED]);
    expect(writtenContracts(graph(writer()))).toEqual([{ ...OWED, populatedAt: null }]);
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
  it("takes exactly one unfrozen contract's files, in any order", () => {
    expect(contractUnderReview([CT1], [...FILES].reverse())).toEqual({ ok: true, value: CT1 });
  });

  it.each([[[INGRESS.types]], [[...FILES, "src/extra.ts"]], [[]]])("refuses %j, naming the declared contracts", (files) => {
    const refused = contractUnderReview([CT1], files);
    expect(refused.ok ? null : renderContractReviewRefusal(refused.error))
      .toBe(`a contract review's files are exactly one Acceptance Contract's (CT-1: ["${INGRESS.types}","${INGRESS.acceptance}"])`);
  });

  it("refuses a frozen contract, and says when the TaskGraph has none", () => {
    const frozen = contractUnderReview([FROZEN], FILES);
    expect(frozen.ok ? null : renderContractReviewRefusal(frozen.error))
      .toBe("CT-1 is already frozen, and a contract review comes before the freeze; only a Contract Revision changes it now");
    const none = contractUnderReview([], FILES);
    expect(none.ok ? null : renderContractReviewRefusal(none.error)).toContain("(the TaskGraph has none)");
  });
});

describe("renderContractReviewLens", () => {
  it("gives the reviewers the contract, the surface questions and the test questions", () => {
    const lens = renderContractReviewLens(CT1);
    for (const part of ["### CT-1: CT-1 title", CT1.statement, `**Types file:** \`${INGRESS.types}\``,
      `- \`${INGRESS.acceptance}\` decides AS-001, AS-002`, CONTRACT_SURFACE_RULE, "Name a wrong implementation every test would accept", "fails on purpose"]) {
      expect(lens).toContain(part);
    }
  });

  it("asks nothing about types a contract does not declare", () => {
    const lens = renderContractReviewLens({ ...CT1, types: { kind: "none", reason: "strings only" } });
    expect(lens).toContain("**Types file:** none");
    expect(lens).not.toContain("The declared types");
  });
});
