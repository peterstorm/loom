/**
 * Which failing test files lie outside a Task's file list (ADR-0178), and the
 * repository path a report means by one.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { outsideTests, reportedRepositoryPath, runnerDirectories } from "../../src/core/outside-tests";
import { mixedManifest, runnerWriting, SCRIPTS } from "../fixtures/second-toolchain";
import { distillTaskFixture, siblingTaskFixture } from "../fixtures/task-lifecycle";

const ROOT = "/repo";
const T1 = siblingTaskFixture({ id: "T1", status: "pending", file_list: ["src/pay.ts", "engine/tests/pay.test.ts"] });
const UNFINISHED = siblingTaskFixture({ id: "T2", status: "pending", file_list: ["tests/tax.test.ts"] });
const FINISHED = siblingTaskFixture({ id: "T3", status: "implemented", file_list: ["tests/fee.test.ts"] });
const TASKS = [T1, UNFINISHED, FINISHED];
const outside = (...reported: readonly string[]) => outsideTests(TASKS, T1, reported, ROOT);

describe("outsideTests", () => {
  it("names each file the Task does not list once, with the unfinished Tasks of its Wave that list it", () => {
    expect(outside("tests/tax.test.ts", "tests/fee.test.ts", "tests/scan.test.ts", "tests/scan.test.ts")).toEqual([
      { reported: "tests/tax.test.ts", unfinishedOwners: ["T2"] },
      { reported: "tests/fee.test.ts", unfinishedOwners: [] },
      { reported: "tests/scan.test.ts", unfinishedOwners: [] },
    ]);
  });

  it.each([
    ["by its repository path", "engine/tests/pay.test.ts"],
    ["by its absolute path", "/repo/engine/tests/pay.test.ts"],
    ["from the runner's directory", "tests/pay.test.ts"],
  ])("leaves out a listed file reported %s", (_label, reported) => {
    expect(outside(reported)).toEqual([]);
  });

  it("leaves out a file that could be either of two listed ones, and one that is not in the repository", () => {
    const either = siblingTaskFixture({ id: "T1", status: "pending", file_list: ["a/tests/pay.test.ts", "b/tests/pay.test.ts"] });
    expect(outsideTests([either], either, ["tests/pay.test.ts"], ROOT)).toEqual([]);
    expect(outside("/elsewhere/scan.test.ts")).toEqual([]);
  });

  it("says nothing for a Task without a file list, or for a Distill Task, whose list the engine derives", () => {
    const unlisted = siblingTaskFixture({ id: "T1", status: "pending", file_list: [] });
    expect(outsideTests([unlisted], unlisted, ["tests/scan.test.ts"], ROOT)).toEqual([]);
    const distill = distillTaskFixture({ id: "T1", wave: 1, scope: ["src/pay.ts"], status: "pending" });
    expect(outsideTests([distill], distill, ["tests/scan.test.ts"], ROOT)).toEqual([]);
  });

  it("never names a listed file, however the report spells it (property)", () => {
    const segment = fc.constantFrom("a", "b", "tests", "engine");
    const path = fc.array(segment, { minLength: 1, maxLength: 3 }).map((directories) => `${directories.join("/")}/x.test.ts`);
    fc.assert(fc.property(fc.uniqueArray(path, { minLength: 1, maxLength: 4 }), fc.nat(), fc.nat({ max: 2 }), (listed, pick, cut) => {
      const task = siblingTaskFixture({ id: "T1", status: "pending", file_list: listed });
      const file = listed[pick % listed.length] ?? "";
      const segments = file.split("/");
      const fromRunner = segments.slice(Math.min(cut, segments.length - 1)).join("/");
      expect(outsideTests([task], task, [file, `./${file}`, `${ROOT}/${file}`, fromRunner], ROOT)).toEqual([]);
    }));
  });
});

describe("reportedRepositoryPath", () => {
  const pathOf = (reported: string, ...present: readonly string[]) =>
    reportedRepositoryPath(reported, ["engine", "."], ROOT, (path) => present.includes(path));

  it("finds the one present file a report means, from the root or a runner's directory", () => {
    expect(pathOf("tests/a.test.ts", "tests/a.test.ts")).toBe("tests/a.test.ts");
    expect(pathOf("tests/a.test.ts", "engine/tests/a.test.ts")).toBe("engine/tests/a.test.ts");
    expect(pathOf("/repo/tests/a.test.ts", "tests/a.test.ts", "engine/tests/a.test.ts")).toBe("tests/a.test.ts");
  });

  it("answers null when no file, or more than one, fits", () => {
    expect(pathOf("com.acme.FooTest", "src/test/java/com/acme/FooTest.java")).toBeNull();
    expect(pathOf("tests/a.test.ts", "tests/a.test.ts", "engine/tests/a.test.ts")).toBeNull();
    expect(pathOf("/elsewhere/a.test.ts", "a.test.ts")).toBeNull();
  });
});

describe("runnerDirectories", () => {
  it("names the directory of every check and runner the manifest froze, and none without a manifest", () => {
    const manifest = mixedManifest({
      checks: [{ id: "project:web", scope: "wave", executable: "vitest", args: ["run"], cwd: "web", timeoutMs: 1_000, report: { kind: "not-required" } }],
      acceptanceRunner: runnerWriting("bun", "acceptance.xml", "api"),
      toolchains: [{ ...SCRIPTS, affectedRunner: runnerWriting("bun", "bun.xml", "scripts") }],
    });
    expect(runnerDirectories(manifest)).toEqual(["web", "api", ".", "scripts"]);
    expect(runnerDirectories(undefined)).toEqual([]);
  });
});
