/**
 * Every suite that drives a branch's reviews runs in the check that is enrolled
 * for repairs of them (`project:branch-review-repair`, ADR-0166). Its wrapper
 * names the suites one by one, so a suite split off another would else leave
 * that check without a word.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TESTS = dirname(dirname(fileURLToPath(import.meta.url)));
const engine = dirname(TESTS);
const suitesOver = (fixture: string): readonly string[] =>
  readdirSync(TESTS, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".test.ts"))
    .map((path) => join(TESTS, path))
    .filter((path) => new RegExp(`from "[./]+/fixtures/${fixture}"`, "u").test(readFileSync(path, "utf8")))
    .map((path) => relative(engine, path));

describe("the check enrolled for Branch Review repairs", () => {
  it("runs every suite over the reviewed branch", () => {
    const wrapper = readFileSync(join(TESTS, "branch-review-junit.ts"), "utf8");
    const suites = suitesOver("branch-reviews");
    expect(suites.length).toBeGreaterThan(1);
    expect(suites.filter((suite) => !wrapper.includes(`"${suite}"`))).toEqual([]);
  });
});
