/** `useBranchReviews`: each test gets a ledger of its own, and what it made is gone before the next one (loom#425). */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { temp, useBranchReviews } from "./branch-reviews";

describe("useBranchReviews", () => {
  const before = process.env.LOOM_BRANCH_REVIEW_DIR;
  const seen: { ledger: string | undefined; made: string }[] = [];

  describe("in a suite that uses it", () => {
    useBranchReviews();
    it.each([1, 2])("gives test %i a ledger of its own, with nothing left of the one before", () => {
      for (const { made } of seen) expect(existsSync(made)).toBe(false);
      const ledger = process.env.LOOM_BRANCH_REVIEW_DIR;
      expect(ledger).toBeDefined();
      expect(seen.map((earlier) => earlier.ledger)).not.toContain(ledger);
      const made = temp("loom-branch-reviews-fixture-");
      expect(existsSync(made)).toBe(true);
      seen.push({ ledger, made });
    });
  });

  it("puts back the ledger setting it found once each test ends", () => {
    expect(seen).toHaveLength(2);
    expect(process.env.LOOM_BRANCH_REVIEW_DIR).toBe(before);
  });
});
