/** Whether a branch is reviewed as it stands (loom#425), judged over records alone. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { judgeBranchReview, latestEarlierFixRound, parseRecorded, placementOf, renderBranchReview,
  type BranchReviewRecord, type BranchReviewVerdict, type ChangedFile, type FixRoundRecord, type PlacedReview } from "../../src/core/branch-review";
import { sha256Hex } from "../../src/core/digest";
import { planFixReview, planFullReview, type BranchFiles } from "../../src/core/branch-review-plan";
import { parseGitSha, type GitSha } from "../../src/core/git-sha";

const sha = (index: number): GitSha => {
  const parsed = parseGitSha(index.toString(16).padStart(40, "0"));
  if (parsed === null) throw new Error("fixture commit");
  return parsed;
};
const bytes = (text: string): string => sha256Hex(text);
const file = (path: string, text: string | null): ChangedFile => ({ path, sha256: text === null ? null : bytes(text) });
const digestOf = (run: string): string => sha256Hex(`result ${run}`);

/** The branch's commits up to the one at `at`, newest first, as Git lists them. */
const commitsTo = (at: number): ReadonlySet<GitSha> => new Set(Array.from({ length: at }, (_, index) => sha(at - index)));
/** One surviving critical in each named file; null is a critical that names none. */
const criticalsIn = (...files: readonly (string | null)[]) => files.map((file) => ({ file }));

/** Every path these tests name: a branch that changed them all after each review. */
const EVERY_PATH: ReadonlySet<string> = new Set(["a", "b", "c", "caller", "z"]);

/** A review at commit `at` of a linear branch whose commits are 1, 2, 3, …; commit 0 is the branch point. */
function review(run: string, at: number, reviewed: readonly ChangedFile[], rest: Partial<BranchReviewRecord> = {}, runExists = true): PlacedReview {
  return {
    runExists,
    sequence: at + 1,
    changedAfter: EVERY_PATH,
    undone: new Set(),
    record: {
      schemaVersion: 1, kind: "branch-review", publication: { locator: `/runs/${run}`, runId: run, resultDigest: digestOf(run) },
      reviewKind: "all", headRevision: sha(at), survivingCriticals: [], answers: [], reviewed, ...rest,
    },
    placement: placementOf(sha(at), commitsTo(at)),
  };
}
/** The verdict over `placed` reviews of the branch, and those recorded `elsewhere`. */
const judge = (changed: readonly ChangedFile[], placed: readonly PlacedReview[], elsewhere: readonly PlacedReview[] = []) =>
  judgeBranchReview(changed, { head: sha(3), placed, elsewhere });
/** The answer in words, where every file is small and a Fix Review's preflight lets it through. */
function render(verdict: BranchReviewVerdict): string {
  if (!("next" in verdict)) return renderBranchReview(verdict);
  const { next } = verdict;
  const small: BranchFiles = {
    measure: (scope) => scope.map((path) => ({ kind: "readable", path, units: 1 })),
    importsAmong: () => ({ between: [], unknown: [] }),
  };
  return renderBranchReview({ ...verdict, next: next.kind === "full-review" ? planFullReview(next, small) : planFixReview(next, { kind: "prepared", files: [] }, small) });
}
const answers = (...runs: readonly string[]) => runs.map(digestOf);

describe("judgeBranchReview", () => {
  it("has nothing to say about a branch that changed nothing", () => {
    expect(judge([], [])).toEqual({ kind: "unchanged" });
  });

  it("asks for a full review when nothing was recorded", () => {
    expect(judge([file("a", "1")], [])).toEqual({
      kind: "unread", paths: ["a"], standing: [], uncounted: [], next: { kind: "full-review", changed: ["a"], alsoRead: [], owed: ["a"] },
    });
  });

  it("is reviewed when one clean review read every path as it is, deletions included", () => {
    const changed = [file("a", "1"), file("gone", null)];
    expect(judge(changed, [review("r1", 1, changed)])).toEqual({ kind: "reviewed", paths: 2, runs: ["r1"] });
  });

  it("sends a fix nobody read to a Fix Review of the round it follows", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")]);
    expect(judge([file("a", "2"), file("b", "1")], [first])).toEqual({
      kind: "unread", paths: ["a"], standing: [], uncounted: [], next: {
        kind: "fix-review", since: [first.record.publication], repair: "made",
        otherwise: { kind: "full-review", changed: ["a", "b"], alsoRead: [], owed: ["a"] },
      },
    });
  });

  it("is reviewed once a Fix Review read the fix, though the first round had criticals", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: criticalsIn("a", "a") });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1") });
    expect(judge([file("a", "2"), file("b", "1")], [first, fix])).toEqual({ kind: "reviewed", paths: 2, runs: ["r1", "f1"] });
  });

  it("stands on the Fix Review's own critical, then asks for a review since that one", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1"), survivingCriticals: criticalsIn("a") });
    const standing = [{ runId: "f1", survivingCriticals: 1 }];
    expect(judge([file("a", "2")], [first, fix])).toMatchObject({ kind: "criticals-stand", reviews: standing, next: { kind: "fix-review", since: [fix.record.publication] } });
    expect(judge([file("a", "3")], [first, fix])).toMatchObject({
      kind: "unread", paths: ["a"], standing, next: { kind: "fix-review", since: [fix.record.publication] },
    });
  });

  it("answers every slice of a sliced review in one Fix Review, and only the slices with criticals", () => {
    const slices = [
      review("s1", 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") }),
      review("s2", 1, [file("b", "1")], { survivingCriticals: criticalsIn("b") }),
      review("s3", 1, [file("c", "1")]),
    ] as const;
    expect(judge([file("a", "2"), file("b", "1"), file("c", "1")], slices)).toMatchObject({
      kind: "unread", paths: ["a"], next: { kind: "fix-review", since: [slices[0].record.publication, slices[1].record.publication] },
    });
  });

  it("leaves a critical standing when the Fix Review that names its review never had its file in view", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: criticalsIn("a", "b") });
    const changed = [file("a", "2"), file("b", "1")];
    const fixing = (...read: readonly ChangedFile[]) => review("f1", 2, read, { reviewKind: "fix", answers: answers("r1") });
    expect(judge(changed, [first, fixing(file("a", "2"))])).toMatchObject({
      kind: "criticals-stand", reviews: [{ runId: "r1", survivingCriticals: 1 }], next: { kind: "fix-review", since: [first.record.publication] },
    });
    expect(judge(changed, [first, fixing(file("a", "2"), file("b", "1"))])).toMatchObject({ kind: "reviewed" });
  });

  it("keeps a critical in a file the branch never changed: only a review that reads it can answer", () => {
    const untouched = { changedAfter: new Set(["a"]) };
    const named = { ...review("r1", 1, [file("a", "1"), file("caller", "1")], { survivingCriticals: criticalsIn("caller") }), ...untouched };
    expect(judge([file("a", "1")], [named])).toMatchObject({ kind: "criticals-stand", reviews: [{ runId: "r1", survivingCriticals: 1 }] });
    const unplaced = { ...review("r1", 1, [file("caller", "1")], { survivingCriticals: criticalsIn(null) }), ...untouched };
    expect(judge([file("a", "1")], [unplaced, review("r2", 2, [file("a", "1")])])).toMatchObject({ kind: "criticals-stand" });
  });

  it("takes a successor's word for every critical it inherits, and a Fix Review's for one that names no file", () => {
    const changed = [file("a", "2"), file("b", "1")];
    const read = [file("a", "1"), file("b", "1")];
    const successor = review("s1", 2, [file("a", "2")], { reviewKind: "code", answers: answers("r1") });
    expect(judge(changed, [review("r1", 1, read, { survivingCriticals: criticalsIn("b") }), successor])).toMatchObject({ kind: "reviewed" });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1") });
    expect(judge(changed, [review("r1", 1, read, { survivingCriticals: criticalsIn(null) }), fix])).toMatchObject({ kind: "reviewed" });
  });

  it("asks for a full review when a review it must name is gone, or there are more than one start takes", () => {
    const changed = [file("a", "2")];
    const gone = review("r1", 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") }, false);
    expect(judge(changed, [gone])).toMatchObject({ kind: "unread", next: { kind: "full-review" } });
    const clean = [review("r1", 1, [file("a", "1")], {}, false), review("r2", 1, [file("a", "1")])] as const;
    expect(judge(changed, clean)).toMatchObject({ next: { kind: "fix-review", since: [clean[1].record.publication] } });
    const slices = (count: number) => Array.from({ length: count }, (_, index) => review(`s${index}`, 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") }));
    expect(judge(changed, slices(16))).toMatchObject({ next: { kind: "fix-review" } });
    expect(judge(changed, slices(17))).toMatchObject({ next: { kind: "full-review" } });
  });

  it("lets later full reviews answer an earlier one once they read again all it read, whole or in slices", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: criticalsIn(null) });
    const changed = [file("a", "2"), file("b", "1")];
    const [a, b] = [[file("a", "2")], [file("b", "1")]] as const;
    expect(judge(changed, [first, review("r2", 2, changed)])).toMatchObject({ kind: "reviewed" });
    expect(judge(changed, [first, review("s1", 2, a), review("s2", 2, b)])).toMatchObject({ kind: "reviewed" });
    // One slice alone did not look at `b` again, where the critical may be; one that names `a` is answered.
    expect(judge(changed, [first, review("s1", 2, a)])).toMatchObject({ kind: "criticals-stand" });
    const named = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: criticalsIn("a") });
    expect(judge(changed, [named, review("s1", 2, a)])).toMatchObject({ kind: "reviewed" });
    // A review of the same head, and a Fix Review that does not name the first, answer nothing.
    expect(judge(changed, [first, review("r2", 1, changed)])).toMatchObject({ kind: "criticals-stand" });
    expect(judge(changed, [first, review("f1", 2, changed, { reviewKind: "fix" })])).toMatchObject({ kind: "criticals-stand" });
  });

  it("keeps the criticals of a file the branch no longer changes until a review reads it, and names the file when only a full review can", () => {
    const first = (runExists: boolean) => review("r1", 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") }, runExists);
    const undone = (runExists: boolean) => ({ ...first(runExists), undone: new Set(["a"]) });
    const changed = [file("b", "1")];
    const later = review("r2", 2, changed);
    expect(judge(changed, [undone(true), later])).toMatchObject({ kind: "unread", paths: ["a"], standing: [{ runId: "r1" }], next: { kind: "fix-review" } });
    const owed = judge(changed, [undone(false), later]);
    expect(owed).toMatchObject({ kind: "unread", standing: [{ runId: "r1" }], next: { kind: "full-review", alsoRead: ["a"] } });
    expect(render(owed)).toContain("the owed files it does not change, a:");
    const read = review("r2", 2, [...changed, file("a", "0")]);
    expect(judge(changed, [undone(false), read])).toMatchObject({ kind: "reviewed" });
  });

  it.each(["errors", "tests", "types", "comments", "architecture", "simplify", "plan-design", "contract"] as const)("does not take a %s review as having read the code", (reviewKind) => {
    const changed = [file("a", "1")];
    const verdict = judge(changed, [review("r1", 1, changed, { reviewKind })]);
    expect(verdict).toMatchObject({ kind: "unread", paths: ["a"], standing: [], uncounted: [{ runId: "r1", reviewKind }], next: { kind: "full-review", alsoRead: [] } });
    expect(render(verdict)).toContain(`Not counted: r1 (${reviewKind}). Only these kinds count as having read the code: all, code, fix.`);
  });

  it("names a review as not counted only while it read an unread file as it is now", () => {
    const [a, b] = [file("a", "1"), file("b", "1")];
    const errors = review("e1", 1, [a], { reviewKind: "errors" });
    expect(judge([file("a", "2")], [errors])).toMatchObject({ kind: "unread", uncounted: [] });
    expect(judge([a, b], [errors, review("r1", 1, [a])])).toMatchObject({ kind: "unread", paths: ["b"], uncounted: [] });
    expect(render(judge([a, b], [errors, review("r1", 1, [a])]))).not.toContain("Not counted");
  });

  it("leaves out criticals of uncommitted work on the branch point unless the change still holds its bytes", () => {
    const elsewhere = review("other", 0, [file("z", "1")], { survivingCriticals: criticalsIn("z") });
    const mine = review("r1", 1, [file("a", "1")]);
    expect(judge([file("a", "1")], [elsewhere, mine])).toMatchObject({ kind: "reviewed" });
    const here = review("dirty", 0, [file("a", "1")], { survivingCriticals: criticalsIn("a") });
    expect(judge([file("a", "1")], [here])).toMatchObject({ kind: "criticals-stand" });
  });

  it("does not let a review of other work at the branch point stand in for the first full review", () => {
    const elsewhere = review("other", 0, [file("z", "1")]);
    expect(judge([file("a", "1")], [elsewhere])).toMatchObject({ kind: "unread", paths: ["a"], standing: [], next: { kind: "full-review", alsoRead: [] } });
    const here = review("dirty", 0, [file("a", "1")]);
    expect(judge([file("a", "1"), file("b", "1")], [here])).toMatchObject({ kind: "unread", paths: ["b"], next: { kind: "fix-review" } });
  });

  it("gives the same answer in whatever order the records are read", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") });
    const fix = review("f1", 2, [file("a", "2")], { reviewKind: "fix", answers: answers("r1") });
    const changed = [file("a", "2")];
    expect(judge(changed, [fix, first])).toEqual(judge(changed, [first, fix]));
  });

  it("does not take an undone repair for reviewed, though an earlier review read those bytes", () => {
    const first = review("r1", 1, [file("a", "1"), file("b", "1")], { survivingCriticals: criticalsIn("a") });
    for (const repair of [review("f1", 2, [file("a", "2"), file("b", "2")], { reviewKind: "fix", answers: answers("r1") }), review("r2", 2, [file("a", "2"), file("b", "2")])]) {
      expect(judge([file("a", "2"), file("b", "2")], [first, repair])).toMatchObject({ kind: "reviewed" });
      expect(judge([file("a", "1"), file("b", "2")], [first, repair])).toMatchObject({ kind: "unread", paths: ["a"], next: { kind: "fix-review", since: [repair.record.publication] } });
      // The repair may have been made in another file than the critical's.
      expect(judge([file("a", "2"), file("b", "1")], [first, repair])).toMatchObject({ kind: "unread", paths: ["b"] });
      // Put back to the main branch's version, the file is no longer changed at all.
      const undone = { ...repair, undone: new Set(["b"]) };
      expect(judge([file("a", "2")], [first, undone])).toMatchObject({ kind: "unread", paths: ["b"], next: { kind: "fix-review" } });
      // Uncommitted, the repair left no trace in Git: only a full review naming the file can read it.
      expect(judge([file("a", "2")], [first, { ...undone, changedAfter: new Set<string>() }])).toMatchObject({ next: { kind: "full-review", alsoRead: ["b"] } });
      expect(judge([file("a", "2")], [first, repair])).toMatchObject({ kind: "reviewed" });
    }
  });

  it("keeps a critical whose review left the history while the file holds the bytes it read", () => {
    const changed = [file("a", "1"), file("b", "2")];
    const before = review("r1", 1, [file("a", "1"), file("b", "1")]);
    const lost = { ...review("r2", 9, [file("a", "1"), file("b", "1")], { survivingCriticals: criticalsIn("a") }), sequence: 5 };
    const fix = { ...review("f1", 2, [file("b", "2")], { reviewKind: "fix", answers: answers("r1") }), sequence: 6 };
    expect(judge(changed, [before, fix])).toMatchObject({ kind: "reviewed" });
    expect(judge(changed, [before, fix], [lost])).toMatchObject({ kind: "criticals-stand", reviews: [{ runId: "r2", survivingCriticals: 1 }], next: { kind: "full-review", owed: ["a"] } });
    // Repaired bytes are other bytes; a full review recorded later, or one that names it, read these.
    expect(judge([file("a", "2")], [review("r3", 2, [file("a", "2")])], [lost])).toMatchObject({ kind: "reviewed" });
    expect(judge(changed, [before, { ...review("r3", 2, changed), sequence: 7 }], [lost])).toMatchObject({ kind: "reviewed" });
    expect(judge(changed, [before, { ...review("r3", 2, changed), sequence: 5 }], [lost])).toMatchObject({ kind: "criticals-stand" });
    const named = (...read: readonly ChangedFile[]) => ({ ...review("f0", 9, read, { reviewKind: "fix", answers: answers("r2") }), sequence: 1 });
    expect(judge(changed, [before, fix], [lost, named(...changed)])).toMatchObject({ kind: "reviewed" });
    // It called the critical repaired by another version of b, which is gone too.
    expect(judge(changed, [before, fix], [lost, named(file("a", "1"), file("b", "3"))])).toMatchObject({ kind: "criticals-stand" });
  });

  it("takes the later record of two reviews of one head, and never a second opinion on the same bytes", () => {
    const at = (run: string, text: string, sequence: number, rest: Partial<BranchReviewRecord> = {}) =>
      ({ ...review(run, 1, [file("a", text)], rest), sequence, changedAfter: new Set<string>() });
    const first = at("r1", "1", 1, { survivingCriticals: criticalsIn("a") });
    const uncommitted = at("f1", "2", 2, { reviewKind: "fix", answers: answers("r1") });
    expect(judge([file("a", "2")], [first, uncommitted])).toMatchObject({ kind: "reviewed" });
    expect(judge([file("a", "1")], [first, uncommitted])).toMatchObject({ kind: "unread", paths: ["a"], next: { kind: "full-review" } });
    expect(judge([file("a", "1")], [first, at("r2", "1", 2)])).toMatchObject({ kind: "criticals-stand" });
    expect(judge([file("a", "2")], [first, at("r2", "2", 2)])).toMatchObject({ kind: "reviewed" });
    // The critical was in committed code that uncommitted work elsewhere broke; that work is gone.
    const beside = (text: string) => ({ reviewed: [file("a", "1"), file("b", text)] });
    const broken = at("r1", "1", 1, { survivingCriticals: criticalsIn("a"), ...beside("2") });
    expect(judge([file("a", "1")], [broken, at("r2", "1", 2, beside("1"))])).toMatchObject({ kind: "reviewed" });
    expect(judge([file("a", "1")], [broken, at("r2", "1", 2, beside("2"))])).toMatchObject({ kind: "criticals-stand" });
  });

  it("asks for a full review of the critical's file when the branch moved on without changing anything", () => {
    const named = { ...review("r1", 1, [file("caller", "1")], { survivingCriticals: criticalsIn("caller") }), changedAfter: new Set<string>() };
    const clean = review("r0", 1, [file("a", "1")]);
    expect(judge([file("a", "1")], [clean, named])).toMatchObject({ kind: "criticals-stand", next: { kind: "full-review", alsoRead: ["caller"] } });
    // At the reviewed head itself, the commit that repairs it is still to come.
    const atHead = { ...named, record: { ...named.record, headRevision: sha(3) }, placement: placementOf(sha(3), commitsTo(3)) };
    expect(judge([file("a", "1")], [clean, atHead])).toMatchObject({ kind: "criticals-stand", next: { kind: "fix-review", repair: "to-come" } });
  });

  it("asks for a Fix Review only when it would read everything unread", () => {
    const slice = { ...review("r1", 1, [file("a", "1")]), changedAfter: new Set(["a"]) };
    expect(judge([file("a", "2")], [slice])).toMatchObject({ next: { kind: "fix-review" } });
    expect(judge([file("a", "1"), file("b", "1")], [slice])).toMatchObject({ kind: "unread", paths: ["b"], next: { kind: "full-review" } });
    expect(judge([file("a", "2"), file("b", "1")], [slice])).toMatchObject({ kind: "unread", next: { kind: "full-review" } });
  });

  describe("over any branch", () => {
    const text = fc.constantFrom("1", "2", null);
    const rows = fc.uniqueArray(fc.tuple(fc.constantFrom("a", "b", "c"), text).map(([name, content]) => file(name, content)), { selector: ({ path }) => path, minLength: 1 });
    const placed = fc.array(fc.record({ at: fc.integer({ min: 0, max: 3 }), rows, criticals: fc.integer({ min: 0, max: 1 }),
      reviewKind: fc.constantFrom("all" as const, "fix" as const, "comments" as const) })
      .map(({ at, rows: read, criticals, reviewKind }) => ({ at, read, rest: { reviewKind, survivingCriticals: read.slice(0, criticals).map(({ path }) => ({ file: path })) } })), { maxLength: 4 })
      .map((drafts) => drafts.map(({ at, read, rest }, index) => ({ ...review(`r${index}`, at, read, rest), undone: new Set(read.map(({ path }) => path)) })));

    it("is reviewed only when every changed path was read as it is by a review that vouches for code", () => {
      fc.assert(fc.property(rows, placed, placed, (changed, onBranch, elsewhere) => {
        if (judge(changed, onBranch, elsewhere).kind !== "reviewed") return;
        for (const { path, sha256 } of changed) {
          expect(onBranch.some(({ record }) => record.reviewKind !== "comments" && record.reviewed.some((one) => one.path === path && one.sha256 === sha256))).toBe(true);
        }
      }));
    });

    it("can always be reviewed: a later clean full review of the change and of what the answer names settles it", () => {
      fc.assert(fc.property(rows, placed, placed, (changed, onBranch, elsewhere) => {
        const gone = onBranch.map((one) => ({ ...one, runExists: false }));
        const verdict = judge(changed, gone, elsewhere);
        if (verdict.kind === "unchanged" || verdict.kind === "reviewed") return;
        if (verdict.next.kind !== "full-review") throw new Error("no Run is left to start a Fix Review from");
        const last = { ...review("last", 4, [...changed, ...verdict.next.alsoRead.map((path) => file(path, "0"))]), sequence: 100 };
        expect(judge(changed, [...gone, last], elsewhere)).toMatchObject({ kind: "reviewed" });
        // Reviews of the owed files alone settle it too, each file in a run of its own: that is how a large change is split.
        const present = (path: string): ChangedFile => changed.find((one) => one.path === path) ?? file(path, "0");
        const slices = verdict.next.owed.map((path, index) => ({ ...review(`slice${index}`, 4, [present(path)]), sequence: 100 }));
        expect(judge(changed, [...gone, ...slices], elsewhere)).toMatchObject({ kind: "reviewed" });
      }));
    });
  });
});

describe("renderBranchReview", () => {
  it("prints the exact input of the Fix Review it asks for", () => {
    const first = review("r1", 1, [file("a", "1")], { survivingCriticals: criticalsIn("a") });
    const text = render(judge([file("a", "2")], [first]));
    expect(render(judge([file("a", "1")], [first]))).toContain(JSON.stringify({ kind: "fix", files: null, dryRun: false, since: [first.record.publication] }));
    expect(text).toContain("1 file never reviewed, or changed since the last review of it: a.");
    expect(text).toContain("Criticals not yet answered: r1 (1).");
    expect(text).toContain(JSON.stringify({ kind: "fix", files: null, dryRun: false, since: [first.record.publication] }));
  });

  it("names ten unread files and counts the rest", () => {
    const changed = Array.from({ length: 12 }, (_, index) => file(`f${index}`, "1"));
    const text = render(judge(changed, []));
    expect(text).toContain("f9 and 2 more");
    expect(text).toContain("Run a full review of the branch: start");
  });

  it("words the other verdicts", () => {
    const changed = [file("a", "1")];
    expect(render({ kind: "unchanged" })).toBe("Branch Review: nothing to review.");
    expect(render(judge(changed, [review("r1", 1, changed)]))).toContain("reviewed. 1 changed file, every one read as it is now, by r1.");
    expect(render(judge(changed, [review("r1", 1, changed, { survivingCriticals: criticalsIn("a", "a", null) })]))).toContain("criticals stand in r1 (3)");
  });
});

describe("branch records", () => {
  const round = (run: string, at: number): FixRoundRecord =>
    ({ schemaVersion: 1, kind: "fix-round", publication: { locator: `/runs/${run}`, runId: run, dispositionDigest: digestOf(run) }, headRevision: sha(at) });

  it("reads back what it wrote, and refuses another shape naming the field", () => {
    const record = review("r1", 1, [file("a", "1"), file("gone", null)], { reviewKind: "fix", answers: answers("r0") }).record;
    const kept = (value: unknown, sequence = 1) => ({ sequence, record: value });
    expect(parseRecorded(JSON.parse(JSON.stringify(kept(record))))).toEqual({ ok: true, value: kept(record) });
    expect(parseRecorded(kept(round("p1", 2)))).toEqual({ ok: true, value: kept(round("p1", 2)) });
    expect(parseRecorded(kept({ ...record, headRevision: "main" }))).toEqual({ ok: false, error: "record.headRevision: expected a commit name" });
    expect(parseRecorded(kept({ ...record, reviewKind: "deep" }))).toEqual({ ok: false, error: "record.reviewKind: expected a review kind" });
    for (const raw of [kept({ ...record, extra: 1 }), kept({ ...record, reviewed: [] }), kept(record, 0), record, null]) expect(parseRecorded(raw).ok).toBe(false);
  });

  it("reads a contract review with the plan it showed, and one that names none, as every record before ADR-0222", () => {
    const { record } = review("c1", 1, [file("a", "1")], { reviewKind: "contract" });
    const parsed = (fields: object) => parseRecorded({ sequence: 1, record: { ...record, ...fields } });
    expect(parsed({})).toEqual({ ok: true, value: { sequence: 1, record } });
    expect(parsed({ lifecyclePlan: digestOf("plan") })).toEqual({ ok: true, value: { sequence: 1, record: { ...record, lifecyclePlan: digestOf("plan") } } });
    for (const lifecyclePlan of [null, "", "docs/plan.md"]) expect(parsed({ lifecyclePlan }).ok).toBe(false);
  });

  it("finds the latest round closed on this branch before the head, never one at it, whatever order they are read in", () => {
    const rounds = [round("p2", 2), round("p1", 1), round("p3", 3), round("p9", 9)];
    for (const read of [rounds, [...rounds].reverse()]) expect(latestEarlierFixRound(read, sha(3), commitsTo(3))).toEqual(round("p2", 2));
    expect(latestEarlierFixRound([round("p3", 3), round("p9", 9)], sha(3), commitsTo(3))).toBeNull();
  });
});
