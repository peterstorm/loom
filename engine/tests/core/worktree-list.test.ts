/** Reading `git worktree list --porcelain -z`. */
import { describe, expect, it } from "vitest";
import { parseWorktreeList } from "../../src/core/worktree-list";

const NUL = String.fromCharCode(0);
const listing = (...blocks: readonly (readonly string[])[]): string => blocks.map((records) => [...records, "", ""].join(NUL)).join("");

describe("parseWorktreeList", () => {
  it("names every worktree, with its lock reason when it is locked", () => {
    expect(parseWorktreeList(listing(
      ["worktree /repo", "HEAD abc", "branch refs/heads/main"],
      ["worktree /repo/with space", "HEAD abc", "detached", "locked loom attempt 1"],
      ["worktree /other", "HEAD abc", "detached", "locked"],
    ))).toEqual([
      { path: "/repo", lockReason: null },
      { path: "/repo/with space", lockReason: "loom attempt 1" },
      { path: "/other", lockReason: "" },
    ]);
  });

  it("is empty for an empty listing", () => {
    expect(parseWorktreeList("")).toEqual([]);
  });
});
