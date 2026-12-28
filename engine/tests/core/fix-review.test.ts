/** The Fix Review's rules (loom#425): what one may vouch for, and what its reviewers are asked. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FIX_REVIEWERS, fixReviewScope, renderFixReviewLens, unreadFoundations, type FileBytes } from "../../src/core/fix-review";
import { FIX_REVIEW_KIND } from "../../src/core/standalone-review-kinds";
import { selectStandaloneReviewers, standaloneReviewProfile } from "../../src/core/standalone-review-scope";

const never = () => false;

describe("unreadFoundations", () => {
  it("accepts a path the branch had not touched at the reviewed head", () => {
    expect(unreadFoundations([{ path: "a", atReviewedHead: "1", atBranchPoint: "1" }, { path: "new", atReviewedHead: null, atBranchPoint: null }], never)).toBeNull();
  });

  it("names a path the branch had already changed when nobody read those bytes", () => {
    expect(unreadFoundations([{ path: "a", atReviewedHead: "2", atBranchPoint: "1" }], never)).toEqual(["a"]);
    expect(unreadFoundations([{ path: "gone", atReviewedHead: null, atBranchPoint: "1" }], never)).toEqual(["gone"]);
  });

  it("accepts the same path once a review read exactly those bytes there", () => {
    const readAt = (bytes: FileBytes) => (path: string, seen: FileBytes) => path === "a" && seen === bytes;
    const changed = [{ path: "a", atReviewedHead: "2", atBranchPoint: "1" }];
    expect(unreadFoundations(changed, readAt("2"))).toBeNull();
    expect(unreadFoundations(changed, readAt("1"))).toEqual(["a"]);
  });

  it("never names a path more once more has been read", () => {
    const bytes: fc.Arbitrary<FileBytes> = fc.constantFrom("1", "2", null);
    const foundation = fc.record({ path: fc.constantFrom("a", "b", "c"), atReviewedHead: bytes, atBranchPoint: bytes });
    const key = (path: string, seen: FileBytes) => `${path}:${seen}`;
    fc.assert(fc.property(fc.array(foundation), fc.array(foundation), fc.array(foundation), (foundations, read, more) => {
      const reads = (rows: typeof read) => { const seen = new Set(rows.map((row) => key(row.path, row.atReviewedHead))); return (path: string, at: FileBytes) => seen.has(key(path, at)); };
      const before: readonly string[] = unreadFoundations(foundations, reads(read)) ?? [];
      const after = unreadFoundations(foundations, reads([...read, ...more])) ?? [];
      expect(after.every((path) => before.includes(path))).toBe(true);
    }));
  });
});

describe("fixReviewScope", () => {
  const critical = (file: string | null) => ({ id: "c", runId: "r", file, line: null, claim: "x" });
  it("adds each critical's file the change left alone, once", () => {
    expect(fixReviewScope(["b"], [critical("b"), critical("c"), critical("a"), critical("c"), critical(null)])).toEqual(["b", "a", "c"]);
    expect(fixReviewScope(["b"], [])).toEqual(["b"]);
  });
});

describe("the fix review kind", () => {
  it("has the same two reviewers whatever the fixes touch, and no successor", () => {
    const profile = standaloneReviewProfile([FIX_REVIEW_KIND]);
    expect(profile.successor).toMatchObject({ kind: "refused" });
    expect(profile.readObligation).toBe("baseline-diff");
    expect(selectStandaloneReviewers({
      requestedKinds: [FIX_REVIEW_KIND], docsOnly: false, sourceOrTestChanged: true, commentsChanged: true, typesChanged: true,
      additions: 9_000, fileCount: 80, newStructure: true, languages: ["ts"],
    })).toEqual(FIX_REVIEWERS);
  });
});

describe("renderFixReviewLens", () => {
  it("lists every critical the fixes must repair, with its run and place", () => {
    const lens = renderFixReviewLens([
      { id: "code-reviewer-1", runId: "run.one", file: "src/a.ts", line: 7, claim: "Loses the guard" },
      { id: "code-reviewer-1", runId: "run.two", file: "src/b.ts", line: null, claim: "Drops the row" },
      { id: "silent-failure-hunter-2", runId: "run.two", file: null, line: null, claim: "Reads as success" },
    ]);
    expect(lens).toContain("- `code-reviewer-1` (run.one, src/a.ts:7): Loses the guard");
    expect(lens).toContain("- `code-reviewer-1` (run.two, src/b.ts): Drops the row");
    expect(lens).toContain("- `silent-failure-hunter-2` (run.two, no file named): Reads as success");
    expect(lens).toContain("Do not report advisories");
  });

  it("asks how the repairs act on each other", () => {
    expect(renderFixReviewLens([])).toContain("- Do the repairs work together?");
  });

  it("says so when no critical was left standing", () => {
    expect(renderFixReviewLens([])).toContain("The earlier review left no critical standing.");
  });
});
