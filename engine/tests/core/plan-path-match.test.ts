/** Whether a list of plan paths names a file, whichever way either is spelled. */
import { describe, expect, it } from "vitest";
import { listsFile } from "../../src/core/plan-path-match";

describe("listsFile", () => {
  it.each<[string, readonly string[] | undefined, string, boolean]>([
    ["the same path among others", ["src/b.ts", "src/a.ts"], "src/a.ts", true],
    ["a listed path with a leading ./", ["./src/a.ts"], "src/a.ts", true],
    ["a named path with backslashes", ["src/a.ts"], "src\\a.ts", true],
    ["a deeper path that ends the same", ["engine/src/a.ts"], "src/a.ts", false],
    ["an empty list", [], "src/a.ts", false],
    ["no list", undefined, "src/a.ts", false],
  ])("judges %s", (_label, paths, file, listed) => {
    expect(listsFile(paths, file)).toBe(listed);
  });
});
