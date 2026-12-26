/** Which reviews to start for what a branch owes (loom#492): every one has to fit the budget its start checks. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { describePlan, fullReviewOf, planFixReview, planFullReview, type FileSize, type FixReviewOwed } from "../../src/core/branch-review-plan";
import { sha256Hex } from "../../src/core/digest";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS as BUDGET } from "../../src/core/standalone-read-coverage";
import { parseStandaloneStartInput } from "../../src/handlers/helpers/programs/registration";

const PUBLICATION = { locator: "/runs/r1", runId: "r1", resultDigest: sha256Hex("r1") };

const readable = (path: string, units: number): FileSize => ({ kind: "readable", path, units });
const sizes = (of: Readonly<Record<string, number>>): readonly FileSize[] => Object.entries(of).map(([path, units]) => readable(path, units));
const LINK = { kind: "unreadable", path: "link", why: "it is a symlink" } as const;
const pathsOf = (files: readonly FileSize[]): readonly string[] => files.map(({ path }) => path);
/** A full review of changed files these sizes name, every one owed but for `owed`. */
const planOf = (files: readonly FileSize[], owed = pathsOf(files)) => planFullReview(fullReviewOf(pathsOf(files), owed), () => files);
const fixOf = (files: readonly FileSize[]): FixReviewOwed => ({ kind: "fix-review", since: [PUBLICATION], repair: "made", otherwise: fullReviewOf(pathsOf(files), pathsOf(files)) });

/** The start inputs an answer prints, each as `start` reads it. */
const printedInputs = (text: string) => text.split("\n").flatMap((line) => {
  const at = line.indexOf('{"kind"');
  return at < 0 ? [] : [parseStandaloneStartInput(JSON.parse(line.slice(at)))];
});

describe("planFixReview", () => {
  const FIX = { kind: "fix-review", since: [PUBLICATION] };
  const unmeasured = (): never => { throw new Error("nothing but the Fix Review is asked for"); };

  it("keeps a Fix Review that can start, exactly at the budget too, and one of a repair still to be made", () => {
    const files = sizes({ a: BUDGET - 1, b: 1 });
    expect(planFixReview(fixOf(files), { kind: "prepared", files }, unmeasured)).toEqual(FIX);
    expect(planFixReview(fixOf(files), { kind: "nothing-yet" }, unmeasured)).toEqual(FIX);
  });

  it("asks for a full review in its place when its start would refuse it, saying why", () => {
    const small = sizes({ a: 5, b: 5 });
    const instead = (noFixReview: string) => ({ kind: "full-review", changed: ["a", "b"], alsoRead: [], noFixReview });
    expect(planFixReview(fixOf(small), { kind: "refused", reason: "nobody read b" }, () => small)).toEqual(instead("nobody read b"));
    expect(planFixReview(fixOf(small), { kind: "prepared", files: sizes({ a: BUDGET, b: 1 }) }, () => small))
      .toEqual(instead(`it would read more than the ${BUDGET} units one review can`));
    expect(planFixReview(fixOf(small), { kind: "prepared", files: [LINK] }, () => small)).toEqual(instead("no review can read link (it is a symlink)"));
  });

  it("splits that full review too when it is too large", () => {
    const files = sizes({ a: BUDGET, b: 1 });
    expect(planFixReview(fixOf(files), { kind: "refused", reason: "nobody read b" }, () => files))
      .toEqual({ kind: "split", slices: [["a"], ["b"]], unreadable: [], noFixReview: "nobody read b" });
  });
});

describe("planFullReview", () => {
  it("measures the changed files and the owed ones beside them", () => {
    const measured: unknown[] = [];
    const plan = planFullReview(fullReviewOf(["a"], ["a", "caller"]), (scope) => { measured.push(scope); return sizes({ a: 1, caller: 1 }); });
    expect(plan).toEqual({ kind: "full-review", changed: ["a"], alsoRead: ["caller"], noFixReview: null });
    expect(measured).toEqual([["a", "caller"]]);
  });

  it("splits a change one review cannot read into the owed files alone, in order", () => {
    const files = sizes({ a: BUDGET - 10, b: 10, c: 1, d: BUDGET, read: 5 });
    expect(planOf(files, ["a", "b", "c", "d"])).toEqual({ kind: "split", slices: [["a", "b"], ["c"], ["d"]], unreadable: [], noFixReview: null });
  });

  it("names a file no review can read, and still plans the others", () => {
    const files = [readable("a", 1), readable("golden", BUDGET + 1), LINK];
    const golden = { kind: "unreadable", path: "golden", why: `its own diff is ${BUDGET + 1} units` };
    expect(planOf(files)).toEqual({ kind: "split", slices: [["a"]], unreadable: [golden, LINK], noFixReview: null });
    expect(planOf(files, ["golden"])).toEqual({ kind: "split", slices: [], unreadable: [golden], noFixReview: null });
  });

  it("covers every owed file once, in reviews that each fit, for any sizes", () => {
    const units = fc.oneof(fc.integer({ min: 0, max: BUDGET }), fc.integer({ min: BUDGET + 1, max: 2 * BUDGET }), fc.integer({ min: 0, max: 50 }));
    fc.assert(fc.property(fc.array(fc.tuple(units, fc.boolean()), { minLength: 1, maxLength: 12 }), (rows) => {
      const files = rows.map(([size], index) => readable(`f${index}`, size));
      const owed = rows.flatMap(([, isOwed], index) => isOwed ? [`f${index}`] : []);
      const plan = planOf(files, owed);
      const total = (paths: readonly string[]): number => rows.reduce((sum, [size], index) => paths.includes(`f${index}`) ? sum + size : sum, 0);
      if (plan.kind !== "split") {
        expect(total(pathsOf(files))).toBeLessThanOrEqual(BUDGET);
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
  const all = (files: readonly string[] | null) => input({ kind: "all", files, dryRun: false });

  it("prints an input start accepts for each review", () => {
    expect(printedInputs(describePlan({ kind: "fix-review", since: [PUBLICATION] }))).toEqual([input({ kind: "fix", files: null, dryRun: false, since: [PUBLICATION] })]);
    const whole = describePlan({ kind: "full-review", changed: ["a"], alsoRead: [], noFixReview: null });
    expect(printedInputs(whole)).toEqual([all(null)]);
    expect(whole).not.toContain("Fix Review");
    const beside = describePlan({ kind: "full-review", changed: ["a"], alsoRead: ["caller"], noFixReview: null });
    expect(beside).toContain("the owed files it does not change, caller:");
    expect(printedInputs(beside)).toEqual([all(["a", "caller"])]);
    expect(printedInputs(describePlan({ kind: "split", slices: [["a", "b"], ["c"]], unreadable: [], noFixReview: null }))).toEqual([all(["a", "b"]), all(["c"])]);
  });

  it("says why no Fix Review will do, before the review in its place", () => {
    expect(describePlan({ kind: "full-review", changed: ["a"], alsoRead: [], noFixReview: "nobody read b" }))
      .toMatch(/^A Fix Review cannot start: nobody read b\.\nRun a full review of the branch: start /);
  });

  it("says why no review can read a file, and what is left to do about it", () => {
    const golden = { kind: "unreadable", path: "golden", why: "its own diff is 9 units" } as const;
    const alone = describePlan({ kind: "split", slices: [], unreadable: [golden], noFixReview: null });
    expect(alone).toContain("No review can read golden (its own diff is 9 units), so the branch cannot read as reviewed while it changes it this way.");
    expect(alone).toContain("the operator's decision");
    expect(alone).not.toContain("in a run of its own");
    // The small part beside them is asked for without a word of the change being too large.
    const both = describePlan({ kind: "split", slices: [["a"]], unreadable: [golden, LINK], noFixReview: null });
    expect(both).toContain("while it changes them this way");
    expect(both).toContain(`in a run of its own; one review reads at most ${BUDGET} units:`);
    expect(printedInputs(both)).toEqual([all(["a"])]);
  });
});
