/** Which reviews to start for what a branch owes (loom#492): every one has to fit the budget its start checks. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { describePlan, fullReviewOf, planFixReview, planFullReview, type BranchFiles, type FileSize, type FixReviewOwed } from "../../src/core/branch-review-plan";
import type { ChangeImports } from "../../src/core/change-imports";
import { sha256Hex } from "../../src/core/digest";
import { CUT_STEP_LIMIT } from "../../src/core/review-parts";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS as BUDGET } from "../../src/core/standalone-read-coverage";
import { parseStandaloneStartInput } from "../../src/handlers/helpers/programs/registration";

const PUBLICATION = { locator: "/runs/r1", runId: "r1", resultDigest: sha256Hex("r1") };

const readable = (path: string, units: number): FileSize => ({ kind: "readable", path, units });
const sizes = (of: Readonly<Record<string, number>>): readonly FileSize[] => Object.entries(of).map(([path, units]) => readable(path, units));
const LINK = { kind: "unreadable", path: "link", why: "it is a symlink" } as const;
const pathsOf = (files: readonly FileSize[]): readonly string[] => files.map(({ path }) => path);
const NO_IMPORTS: ChangeImports = { between: [], unknown: [] };
/** A branch whose files have these sizes, and these imports among them. */
const holding = (files: readonly FileSize[], imports = NO_IMPORTS): BranchFiles => ({ measure: () => files, importsAmong: () => imports });
/** A full review of changed files these sizes name, every one owed but for `owed`. */
const planOf = (files: readonly FileSize[], owed = pathsOf(files)) => planFullReview(fullReviewOf(pathsOf(files), owed), holding(files));
const fixOf = (files: readonly FileSize[]): FixReviewOwed => ({ kind: "fix-review", since: [PUBLICATION], repair: "made", otherwise: fullReviewOf(pathsOf(files), pathsOf(files)) });

/** The start inputs an answer prints, each as `start` reads it. */
const printedInputs = (text: string) => text.split("\n").flatMap((line) => {
  const at = line.indexOf('{"kind"');
  return at < 0 ? [] : [parseStandaloneStartInput(JSON.parse(line.slice(at)))];
});

describe("planFixReview", () => {
  const FIX = { kind: "fix-review", since: [PUBLICATION] };
  const unasked = (): never => { throw new Error("nothing but the Fix Review is asked for"); };
  const unmeasured: BranchFiles = { measure: unasked, importsAmong: unasked };

  it("keeps a Fix Review that can start, exactly at the budget too, and one of a repair still to be made", () => {
    const files = sizes({ a: BUDGET - 1, b: 1 });
    expect(planFixReview(fixOf(files), { kind: "prepared", files }, unmeasured)).toEqual(FIX);
    expect(planFixReview(fixOf(files), { kind: "nothing-yet" }, unmeasured)).toEqual(FIX);
  });

  it("asks for a full review in its place when its start would refuse it, saying why", () => {
    const small = sizes({ a: 5, b: 5 });
    const instead = (noFixReview: string) => ({ kind: "full-review", changed: ["a", "b"], alsoRead: [], noFixReview });
    expect(planFixReview(fixOf(small), { kind: "refused", reason: "nobody read b" }, holding(small))).toEqual(instead("nobody read b"));
    expect(planFixReview(fixOf(small), { kind: "prepared", files: sizes({ a: BUDGET, b: 1 }) }, holding(small)))
      .toEqual(instead(`it would read more than the ${BUDGET} units one review can`));
    expect(planFixReview(fixOf(small), { kind: "prepared", files: [LINK] }, holding(small))).toEqual(instead("no review can read link (it is a symlink)"));
  });

  it("splits that full review too when it is too large", () => {
    const files = sizes({ a: BUDGET, b: 1 });
    expect(planFixReview(fixOf(files), { kind: "refused", reason: "nobody read b" }, holding(files)))
      .toEqual({ kind: "split", parts: [["a"], ["b"]], ended: "settled", unknownImports: [], unreadable: [], noFixReview: "nobody read b" });
  });
});

describe("planFullReview", () => {
  it("measures the changed files and the owed ones beside them, and reads no imports of what one review holds", () => {
    const measured: unknown[] = [];
    const plan = planFullReview(fullReviewOf(["a"], ["a", "caller"]), {
      measure: (scope) => { measured.push(scope); return sizes({ a: 1, caller: 1 }); },
      importsAmong: () => { throw new Error("nothing is split"); },
    });
    expect(plan).toEqual({ kind: "full-review", changed: ["a"], alsoRead: ["caller"], noFixReview: null });
    expect(measured).toEqual([["a", "caller"]]);
  });

  it("splits a change one review cannot read into the owed files alone, in order", () => {
    const files = sizes({ a: BUDGET - 10, b: 10, c: 1, d: BUDGET, read: 5 });
    expect(planOf(files, ["a", "b", "c", "d"]))
      .toEqual({ kind: "split", parts: [["a", "b"], ["c"], ["d"]], ended: "settled", unknownImports: [], unreadable: [], noFixReview: null });
  });

  it("keeps that the cut stopped at its limit", () => {
    // Each pair needs a move of its own: a z file is too large to trade for an a file.
    const pairs = Array.from({ length: CUT_STEP_LIMIT + 1 }, (_, index) => ({ from: `z${index}`, to: `a${index}` }));
    const files = [...pairs.map(({ to }) => readable(to, 1)), readable("filler", BUDGET - pairs.length), ...pairs.map(({ from }) => readable(from, 1_000))];
    expect(planFullReview(fullReviewOf(pathsOf(files), pathsOf(files)), holding(files, { between: pairs, unknown: [] }))).toMatchObject({ kind: "split", ended: "step-limit" });
  });

  it("cuts that change along the imports of the owed files some review can read, and keeps what is unknown of them", () => {
    const files = [...sizes({ a: BUDGET - 10, b: 10, c: BUDGET - 10, read: 5 }), LINK];
    const asked: unknown[] = [];
    const unknown = [{ kind: "no-reader", path: "a" }] as const;
    const plan = planFullReview(fullReviewOf(pathsOf(files), ["a", "b", "c", "link"]), {
      measure: () => files,
      importsAmong: (paths) => { asked.push(paths); return { between: [{ from: "c", to: "b", names: [] }], unknown }; },
    });
    expect(plan).toEqual({ kind: "split", parts: [["a"], ["b", "c"]], ended: "settled", unknownImports: unknown, unreadable: [LINK], noFixReview: null });
    expect(asked).toEqual([["a", "b", "c"]]);
  });

  it("names a file no review can read, and still plans the others", () => {
    const files = [readable("a", 1), readable("golden", BUDGET + 1), LINK];
    const golden = { kind: "unreadable", path: "golden", why: `its own diff is ${BUDGET + 1} units` };
    expect(planOf(files)).toEqual({ kind: "split", parts: [["a"]], ended: "settled", unknownImports: [], unreadable: [golden, LINK], noFixReview: null });
    expect(planOf(files, ["golden"])).toEqual({ kind: "split", parts: [], ended: "settled", unknownImports: [], unreadable: [golden], noFixReview: null });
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
      for (const part of plan.parts) expect(total(part)).toBeLessThanOrEqual(BUDGET);
      for (const { path } of plan.unreadable) expect(total([path])).toBeGreaterThan(BUDGET);
      expect([...plan.parts.flat(), ...plan.unreadable.map(({ path }) => path)].sort()).toEqual([...owed].sort());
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
    expect(printedInputs(describePlan({ kind: "split", parts: [["a", "b"], ["c"]], ended: "settled", unknownImports: [], unreadable: [], noFixReview: null }))).toEqual([all(["a", "b"]), all(["c"])]);
  });

  const TWO_PARTS = { kind: "split", parts: [["a.ts", "b.md"], ["c.md", "d.ts"]], ended: "settled", unknownImports: [], unreadable: [], noFixReview: null } as const;

  it("says that parts are cut along imports, and of how many files those may not all be known", () => {
    expect(describePlan(TWO_PARTS)).toContain("Files that import each other share a part where the budget allows. Loom could place every import it found in the 4 files.\n");
    const none = { kind: "no-reader", path: "b.md" } as const;
    const unread = { kind: "not-read", path: "d.ts", why: "it does not parse: 1:7 Expression expected." } as const;
    const some = describePlan({ ...TWO_PARTS, unknownImports: [none, { ...none, path: "c.md" }, unread] });
    expect(some).toContain("Of 3 of the 4 files Loom may not know every import: 2 of a kind it reads no imports of, and d.ts (it does not parse: 1:7 Expression expected.).\n");
    expect(printedInputs(some)).toEqual([all(["a.ts", "b.md"]), all(["c.md", "d.ts"])]);
    expect(describePlan({ ...TWO_PARTS, unknownImports: [none] })).toContain("Of 1 of the 4 files Loom may not know every import: 1 of a kind it reads no imports of.\n");
    expect(describePlan({ ...TWO_PARTS, unknownImports: [unread] })).toContain("Of 1 of the 4 files Loom may not know every import: d.ts (it does not parse:");
  });

  it("does not say that files share a part where the budget allows when the cut stopped at its limit", () => {
    const stopped = describePlan({ ...TWO_PARTS, ended: "step-limit" });
    expect(stopped).toContain(`The cut stopped after ${CUT_STEP_LIMIT} steps, so files that import each other may be apart although one part could hold them. Loom could place`);
    expect(stopped).not.toContain("where the budget allows");
    expect(printedInputs(stopped)).toEqual(printedInputs(describePlan(TWO_PARTS)));
  });

  it("says why no Fix Review will do, before the review in its place", () => {
    expect(describePlan({ kind: "full-review", changed: ["a"], alsoRead: [], noFixReview: "nobody read b" }))
      .toMatch(/^A Fix Review cannot start: nobody read b\.\nRun a full review of the branch: start /);
  });

  it("says why no review can read a file, and what is left to do about it", () => {
    const golden = { kind: "unreadable", path: "golden", why: "its own diff is 9 units" } as const;
    const alone = describePlan({ kind: "split", parts: [], ended: "settled", unknownImports: [], unreadable: [golden], noFixReview: null });
    expect(alone).toContain("No review can read golden (its own diff is 9 units), so the branch cannot read as reviewed while it changes it this way.");
    expect(alone).toContain("the operator's decision");
    expect(alone).not.toContain("in a run of its own");
    // The small part beside them is asked for without a word of the change being too large, or of a cut that was not made.
    const both = describePlan({ kind: "split", parts: [["a"]], ended: "settled", unknownImports: [{ kind: "no-reader", path: "a" }], unreadable: [golden, LINK], noFixReview: null });
    expect(both).not.toContain("import");
    expect(both).toContain("while it changes them this way");
    expect(both).toContain(`in a run of its own; one review reads at most ${BUDGET} units:`);
    expect(printedInputs(both)).toEqual([all(["a"])]);
  });
});
