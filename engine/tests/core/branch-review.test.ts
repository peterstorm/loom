/** Whether a branch is reviewed as it stands (loom#425), judged over records alone. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { earlierFixRounds, judgeBranchReview, parseBranchRecord, renderBranchReview,
  type BranchReviewRecord, type ChangedFile, type FixRoundRecord, type PlacedReview } from "../../src/core/branch-review";
import { sha256Hex } from "../../src/core/digest";
import { parseGitSha, type GitSha } from "../../src/core/git-sha";

const sha = (index: number): GitSha => {
  const parsed = parseGitSha(index.toString(16).padStart(40, "0"));
  if (parsed === null) throw new Error("fixture commit");
  return parsed;
};
const bytes = (text: string): string => sha256Hex(text);
const file = (path: string, text: string | null): ChangedFile => ({ path, sha256: text === null ? null : bytes(text) });
const digestOf = (run: string): string => sha256Hex(`result ${run}`);

/** A review at commit `at` of a linear branch whose commits are 1, 2, 3, …; commit 0 is the branch point. */
function review(run: string, at: number, reviewed: readonly ChangedFile[], rest: Partial<BranchReviewRecord> = {}): PlacedReview {
  return {
    record: {
      schemaVersion: 1, kind: "branch-review", publication: { locator: `/runs/${run}`, runId: run, resultDigest: digestOf(run) },
      reviewKind: "all", headRevision: sha(at), survivingCriticals: 0, answers: [], reviewed, ...rest,
    },
    commits: new Set(Array.from({ length: at }, (_, index) => sha(index + 1))),
  };
}
const answers = (...runs: readonly string[]) => runs.map(digestOf);

describe("judgeBranchReview", () => {
  it("has nothing to say about a branch that changed nothing", () => {
    expect(judgeBranchReview([], [])).toEqual({ kind: "unchanged" });
  });

  it("asks for a full review when nothing was recorded", () => {
    expect(judgeBranchReview([file("a", "1")], [])).toEqual({ kind: "unread", paths: ["a"], standing: [], next: { kind: "full-review" } });
  });

  it("is reviewed when one clean review read every path as it is, deletions included", () => {
    const changed = [file("a", "1"), file("gone", null)];
    expect(judgeBranchReview(changed, [review("r1", 1, changed)])).toEqual({ kind: "reviewed", paths: 2, runs: ["r1"] });
  });

  it("sends a fix nobody read to a Fix Review of the round it follows", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")]);
    expect(judgeBranchReview([file("a", "2"), file("b", "1")], [first])).toEqual({
      kind: "unread", paths: ["a"], standing: [], next: { kind: "fix-review", since: [first.record.publication] },
    });
  });

  it("is reviewed once a Fix Review read the fix, though the first round had criticals", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: 2 });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1") });
    expect(judgeBranchReview([file("a", "2"), file("b", "1")], [first, fix])).toEqual({ kind: "reviewed", paths: 2, runs: ["r1", "f1"] });
  });

  it("stands on the Fix Review's own critical, then asks for a review since that one", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: 1 });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1"), survivingCriticals: 1 });
    const standing = [{ runId: "f1", survivingCriticals: 1 }];
    expect(judgeBranchReview([file("a", "2")], [first, fix])).toEqual({ kind: "criticals-stand", reviews: standing });
    expect(judgeBranchReview([file("a", "3")], [first, fix])).toEqual({
      kind: "unread", paths: ["a"], standing, next: { kind: "fix-review", since: [fix.record.publication] },
    });
  });

  it("answers every slice of a sliced review in one Fix Review, and only the slices with criticals", () => {
    const slices = [
      review("s1", 1, [file("a", "1")], { survivingCriticals: 1 }),
      review("s2", 1, [file("b", "1")], { survivingCriticals: 1 }),
      review("s3", 1, [file("c", "1")]),
    ] as const;
    expect(judgeBranchReview([file("a", "2"), file("b", "1"), file("c", "1")], slices)).toMatchObject({
      kind: "unread", paths: ["a"], next: { kind: "fix-review", since: [slices[0].record.publication, slices[1].record.publication] },
    });
  });

  it("lets later full reviews answer an earlier one once they read again all it read, whole or in slices", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: 1 });
    const changed = [file("a", "2"), file("b", "1")];
    const [a, b] = [[file("a", "2")], [file("b", "1")]] as const;
    expect(judgeBranchReview(changed, [first, review("r2", 2, changed)])).toMatchObject({ kind: "reviewed" });
    expect(judgeBranchReview(changed, [first, review("s1", 2, a), review("s2", 2, b)])).toMatchObject({ kind: "reviewed" });
    // One slice alone did not look at `b` again, where the critical may be.
    expect(judgeBranchReview(changed, [first, review("s1", 2, a)])).toMatchObject({ kind: "criticals-stand" });
    // A review of the same head, and a Fix Review that does not name the first, answer nothing.
    expect(judgeBranchReview(changed, [first, review("r2", 1, changed)])).toMatchObject({ kind: "criticals-stand" });
    expect(judgeBranchReview(changed, [first, review("f1", 2, changed, { reviewKind: "fix" })])).toMatchObject({ kind: "criticals-stand" });
  });

  it("drops the criticals of a review once nothing it read is changed any more", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: 1 });
    const second = review("r2", 2, [file("b", "1")]);
    expect(judgeBranchReview([file("b", "1")], [first, second])).toMatchObject({ kind: "reviewed" });
  });

  it("does not take a comments or types review as having read the code", () => {
    const changed = [file("a", "1")];
    expect(judgeBranchReview(changed, [review("r1", 1, changed, { reviewKind: "comments" })])).toEqual({
      kind: "unread", paths: ["a"], standing: [], next: { kind: "full-review" },
    });
  });

  it("leaves out criticals of uncommitted work on the branch point unless the change still holds its bytes", () => {
    const elsewhere = review("other", 0, [file("z", "1")], { survivingCriticals: 1 });
    const mine = review("r1", 1, [file("a", "1")]);
    expect(judgeBranchReview([file("a", "1")], [elsewhere, mine])).toMatchObject({ kind: "reviewed" });
    const here = review("dirty", 0, [file("a", "1")], { survivingCriticals: 1 });
    expect(judgeBranchReview([file("a", "1")], [here])).toMatchObject({ kind: "criticals-stand" });
  });

  it("gives the same answer in whatever order the records are read", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: 1 });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1") });
    const changed = [file("a", "2")];
    expect(judgeBranchReview(changed, [fix, first])).toEqual(judgeBranchReview(changed, [first, fix]));
  });

  it("is never reviewed while some changed path holds bytes no vouching review read", () => {
    const path = fc.constantFrom("a", "b", "c");
    const text = fc.constantFrom("1", "2", null);
    const row = fc.tuple(path, text).map(([name, content]) => file(name, content));
    const rows = fc.uniqueArray(row, { selector: ({ path: name }) => name, minLength: 1 });
    const placed = fc.record({ at: fc.integer({ min: 0, max: 3 }), rows, criticals: fc.integer({ min: 0, max: 1 }),
      reviewKind: fc.constantFrom("all" as const, "fix" as const, "comments" as const) });
    fc.assert(fc.property(rows, fc.array(placed, { maxLength: 4 }), (changed, reviews) => {
      const verdict = judgeBranchReview(changed, reviews.map(({ at, rows: read, criticals, reviewKind }, index) =>
        review(`r${index}`, at, read, { survivingCriticals: criticals, reviewKind })));
      const read = new Set(reviews.filter(({ reviewKind }) => reviewKind !== "comments").flatMap(({ rows: seen }) => seen.map((one) => `${one.path}:${one.sha256}`)));
      const everyPathRead = changed.every((one) => read.has(`${one.path}:${one.sha256}`));
      expect(verdict.kind === "unread").toBe(!everyPathRead);
      if (reviews.every(({ criticals }) => criticals === 0)) expect(verdict.kind).toBe(everyPathRead ? "reviewed" : "unread");
    }));
  });
});

describe("renderBranchReview", () => {
  it("prints the exact input of the Fix Review it asks for", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: 1 });
    const text = renderBranchReview(judgeBranchReview([file("a", "2")], [first]));
    expect(text).toContain("no review has read 1 changed file as it is now: a.");
    expect(text).toContain("Criticals not yet answered: r1 (1).");
    expect(text).toContain(JSON.stringify({ kind: "fix", files: null, dryRun: false, since: [first.record.publication] }));
  });

  it("names ten unread files and counts the rest", () => {
    const changed = Array.from({ length: 12 }, (_, index) => file(`f${index}`, "1"));
    const text = renderBranchReview(judgeBranchReview(changed, []));
    expect(text).toContain("f9 and 2 more");
    expect(text).toContain("Run a full review of the branch.");
  });

  it("words the other verdicts", () => {
    const changed = [file("a", "1")];
    expect(renderBranchReview({ kind: "unchanged" })).toBe("Branch Review: nothing to review.");
    expect(renderBranchReview(judgeBranchReview(changed, [review("r1", 1, changed)]))).toContain("reviewed. 1 changed file, every one read as it is now, by r1.");
    expect(renderBranchReview(judgeBranchReview(changed, [review("r1", 1, changed, { survivingCriticals: 3 })]))).toContain("criticals stand in r1 (3)");
  });
});

describe("branch records", () => {
  const round = (run: string, at: number): FixRoundRecord =>
    ({ schemaVersion: 1, kind: "fix-round", publication: { locator: `/runs/${run}`, runId: run, dispositionDigest: digestOf(run) }, headRevision: sha(at) });

  it("reads back what it wrote, and refuses another shape naming the field", () => {
    const record = review("r1", 1, [file("a", "1"), file("gone", null)], { reviewKind: "fix", answers: answers("r0") }).record;
    expect(parseBranchRecord(JSON.parse(JSON.stringify(record)))).toEqual({ ok: true, value: record });
    expect(parseBranchRecord(round("p1", 2))).toEqual({ ok: true, value: round("p1", 2) });
    expect(parseBranchRecord({ ...record, headRevision: "main" })).toEqual({ ok: false, error: "headRevision: expected a commit name" });
    expect(parseBranchRecord({ ...record, reviewKind: "deep" })).toEqual({ ok: false, error: "reviewKind: expected a review kind" });
    expect(parseBranchRecord({ ...record, extra: 1 }).ok).toBe(false);
    expect(parseBranchRecord(null).ok).toBe(false);
  });

  it("counts a round as earlier when it closed on this branch before the head, never at it", () => {
    const commits = new Set([sha(1), sha(2), sha(3)]);
    expect(earlierFixRounds([round("p1", 1), round("p3", 3), round("p9", 9)], sha(3), commits)).toEqual([round("p1", 1)]);
  });
});
