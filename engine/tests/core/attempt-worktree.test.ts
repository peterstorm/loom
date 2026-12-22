/** What Git records about an attempt's worktree, and when it needs dependencies of its own. */
import { describe, expect, it } from "vitest";
import { attemptLockReason, attemptOfWorktree, mayInstallPackages } from "../../src/core/attempt-worktree";

describe("attemptOfWorktree", () => {
  it("reads back the attempt its lock names", () => {
    expect(attemptOfWorktree({ path: "/w", lockReason: attemptLockReason("abc") })).toBe("abc");
  });

  it.each([null, "", "claude agent abc"])("claims no worktree locked as %j", (lockReason) => {
    expect(attemptOfWorktree({ path: "/w", lockReason })).toBeNull();
  });
});

describe("mayInstallPackages", () => {
  it.each([
    [["package.json"], true],
    [["src/a.ts", "packages/lib/package.json"], true],
    [["bun.lock"], true],
    [["src/package.json.ts", "docs/bun.lock.md"], false],
    [[], false],
  ])("%j: %s", (declared, expected) => {
    expect(mayInstallPackages(declared)).toBe(expected);
  });
});
