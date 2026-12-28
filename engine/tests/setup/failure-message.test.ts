/** A failed comparison names what it was given: the Change Gate keeps the first line of a failure's message and none of the diff below it. */
import { describe, expect, it } from "vitest";

/** The first line of the message a failed comparison throws. */
const firstLineOfFailure = (compare: () => void): string => {
  try {
    compare();
  } catch (thrown) {
    return (thrown as Error).message.split("\n")[0]!;
  }
  throw new Error("the comparison passed");
};

describe("the message of a failed comparison", () => {
  it("names the whole reason of a refused spawn, on its first line", () => {
    const reason = "Cannot record Loom subagent lifecycle evidence; refusing spawn: git worktree add failed\nfatal: could not lock config file";
    const message = firstLineOfFailure(() => expect([{ block: true, reason }]).toEqual([undefined]));
    expect(message).toContain("refusing spawn: git worktree add failed\\nfatal: could not lock config file");
  });

  it("does not print a value of any size", () => {
    const message = firstLineOfFailure(() => expect([{ text: "x".repeat(100_000) }]).toEqual([undefined]));
    expect(message.length).toBeLessThan(5_000);
  });
});
