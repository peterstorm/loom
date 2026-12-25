/** Which reviews to start for what a branch owes (loom#492): every one has to fit the budget its start checks. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { describePlan, planReview, type FileSize, type FixReviewOwed, type FullReviewOwed } from "../../src/core/branch-review-plan";
import { sha256Hex } from "../../src/core/digest";
import { parseGitSha, type GitSha } from "../../src/core/git-sha";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS as BUDGET } from "../../src/core/standalone-read-coverage";
import { parseStandaloneStartInput } from "../../src/handlers/helpers/programs/registration";

function commit(name: string): GitSha {
  const parsed = parseGitSha(name.repeat(40));
  if (parsed === null) throw new Error("fixture commit");
  return parsed;
}
const REVIEWED_HEAD = commit("a");
const PUBLICATION = { locator: "/runs/r1", runId: "r1", resultDigest: sha256Hex("r1") };

/** Everything `sizes` names is changed and owed, but for `rest`. */
const full = (sizes: readonly FileSize[], rest: Partial<FullReviewOwed> = {}): FullReviewOwed => {
  const paths = sizes.map(({ path }) => path);
  return { kind: "full-review", changed: paths, alsoRead: [], owed: paths, ...rest };
};
const fix = (otherwise: FullReviewOwed): FixReviewOwed =>
  ({ kind: "fix-review", since: [PUBLICATION], reviewedHead: REVIEWED_HEAD, changed: otherwise.changed, alsoRead: [], otherwise });
const sizes = (of: Readonly<Record<string, number>>): readonly FileSize[] => Object.entries(of).map(([path, units]) => ({ path, units }));
/** The start inputs an answer prints, each as `start` reads it. */
const printedInputs = (text: string) => text.split("\n").flatMap((line) => {
  const at = line.indexOf('{"kind"');
  return at < 0 ? [] : [parseStandaloneStartInput(JSON.parse(line.slice(at)))];
});

describe("planReview", () => {
  it("keeps a Fix Review that fits, exactly at the budget too, and measures the change since the reviewed head", () => {
    const measured: unknown[] = [];
    const plan = planReview(fix(full(sizes({ a: 1, b: 1 }))), (since, { changed, alsoRead }) => {
      measured.push([since, changed, alsoRead]);
      return sizes({ a: BUDGET - 1, b: 1 });
    });
    expect(plan).toEqual({ kind: "fix-review", since: [PUBLICATION] });
    expect(measured).toEqual([[REVIEWED_HEAD, ["a", "b"], []]]);
  });

  it("asks for one full review when the fix is too large for a Fix Review and the branch's whole change is not", () => {
    const files = sizes({ a: BUDGET, b: 1 });
    expect(planReview(fix(full(files)), (since) => since === null ? sizes({ a: 5, b: 5 }) : files)).toEqual({ kind: "full-review", changed: ["a", "b"], alsoRead: [] });
  });

  it("splits a change one review cannot read into the owed files alone, in order", () => {
    const files = sizes({ a: BUDGET - 10, b: 10, c: 1, d: BUDGET, read: 5 });
    expect(planReview(fix(full(files, { owed: ["a", "b", "c", "d"] })), () => files))
      .toEqual({ kind: "split", slices: [["a", "b"], ["c"], ["d"]], unreadable: [] });
  });

  it("names a file no review can read, and still plans the others", () => {
    const files: readonly FileSize[] = [{ path: "a", units: 1 }, { path: "golden", units: BUDGET + 1 }, { path: "link", refused: "it is a symlink" }];
    const unreadable = [{ path: "golden", refused: `its own diff is ${BUDGET + 1} units` }, { path: "link", refused: "it is a symlink" }];
    expect(planReview(full(files), () => files)).toEqual({ kind: "split", slices: [["a"]], unreadable });
    expect(planReview(full(files, { owed: ["golden"] }), () => files)).toEqual({ kind: "split", slices: [], unreadable: unreadable.slice(0, 1) });
  });

  it("covers every owed file once, in reviews that each fit, for any sizes", () => {
    const units = fc.oneof(fc.integer({ min: 0, max: BUDGET }), fc.integer({ min: BUDGET + 1, max: 2 * BUDGET }), fc.integer({ min: 0, max: 50 }));
    const files = fc.array(fc.tuple(units, fc.boolean()), { minLength: 1, maxLength: 12 })
      .map((rows) => rows.map(([size, owed], index) => ({ path: `f${index}`, units: size, owed })));
    fc.assert(fc.property(files, (rows) => {
      const owed = rows.filter((row) => row.owed).map(({ path }) => path);
      const plan = planReview(full(rows, { owed }), () => rows);
      const total = (paths: readonly string[]): number => rows.filter(({ path }) => paths.includes(path)).reduce((sum, row) => sum + row.units, 0);
      if (plan.kind !== "split") {
        expect(total(rows.map(({ path }) => path))).toBeLessThanOrEqual(BUDGET);
        return;
      }
      for (const slice of plan.slices) expect(total(slice)).toBeLessThanOrEqual(BUDGET);
      for (const { path } of plan.unreadable) expect(total([path])).toBeGreaterThan(BUDGET);
      expect([...plan.slices.flat(), ...plan.unreadable.map(({ path }) => path)].sort()).toEqual([...owed].sort());
    }));
  });
});

describe("describePlan", () => {
  const input = (value: unknown) => ({ ok: true, value });

  it("prints an input start accepts for each review", () => {
    expect(printedInputs(describePlan({ kind: "fix-review", since: [PUBLICATION] }))).toEqual([input({ kind: "fix", files: null, dryRun: false, since: [PUBLICATION] })]);
    expect(printedInputs(describePlan({ kind: "full-review", changed: ["a"], alsoRead: [] }))).toEqual([input({ kind: "all", files: null, dryRun: false })]);
    const beside = describePlan({ kind: "full-review", changed: ["a"], alsoRead: ["caller"] });
    expect(beside).toContain("the owed files it does not change, caller:");
    expect(printedInputs(beside)).toEqual([input({ kind: "all", files: ["a", "caller"], dryRun: false })]);
    expect(printedInputs(describePlan({ kind: "split", slices: [["a", "b"], ["c"]], unreadable: [] })))
      .toEqual([input({ kind: "all", files: ["a", "b"], dryRun: false }), input({ kind: "all", files: ["c"], dryRun: false })]);
  });

  it("says why no review can read a file, and what is left to do about it", () => {
    const unreadable = [{ path: "golden", refused: "its own diff is 9 units" }] as const;
    const alone = describePlan({ kind: "split", slices: [], unreadable });
    expect(alone).toContain("No review can read golden (its own diff is 9 units), so the branch cannot read as reviewed while it changes it this way.");
    expect(alone).toContain("the operator's decision");
    expect(alone).not.toContain("in a run of its own");
    const both = describePlan({ kind: "split", slices: [["a"]], unreadable: [...unreadable, { path: "link", refused: "it is a symlink" }] });
    expect(both).toContain("while it changes them this way");
    expect(both).toContain(`over the ${BUDGET} units one review can read. Review each part in a run of its own:`);
    expect(printedInputs(both)).toHaveLength(1);
  });
});
