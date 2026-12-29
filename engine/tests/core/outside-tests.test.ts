/**
 * Which failing test files lie outside a Task's file list (ADR-0178), decided
 * on the repository path each report name means.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { outsideTests, runnerDirectories } from "../../src/core/outside-tests";
import type { Task } from "../../src/types";
import { mixedManifest, runnerWriting, SCRIPTS } from "../fixtures/second-toolchain";
import { distillTaskFixture, siblingTaskFixture } from "../fixtures/task-lifecycle";

const ROOT = "/repo";
const T1 = siblingTaskFixture({ id: "T1", status: "pending", file_list: ["src/pay.ts", "engine/tests/pay.test.ts", "calibration/kernel.test.ts"] });
const UNFINISHED = siblingTaskFixture({ id: "T2", status: "pending", file_list: ["engine/tests/tax.test.ts"] });
const FINISHED = siblingTaskFixture({ id: "T3", status: "implemented", file_list: ["engine/tests/fee.test.ts"] });
const LATER = siblingTaskFixture({ id: "T5", status: "pending", wave: 2, file_list: ["engine/tests/scan.test.ts"] });
const TASKS = [T1, UNFINISHED, FINISHED, LATER];

type Tree = Readonly<{ tasks?: readonly Task[]; task?: Task; directories?: readonly string[]; present?: readonly string[] }>;

/** The outside tests of `task` in a repository that holds `present`, over runners launched in `directories`. */
const outsideIn = ({ tasks = TASKS, task = T1, directories = ["engine"], present = [] }: Tree, ...reported: readonly string[]) =>
  outsideTests({ tasks: [...tasks] }, task, reported, { repositoryRoot: ROOT, directories, mayExist: (path) => present.includes(path) });

const ENGINE_TESTS = ["pay", "tax", "fee", "scan"].map((name) => `engine/tests/${name}.test.ts`);

describe("outsideTests", () => {
  it("names each file by its repository path, with the unfinished Tasks of its Wave that list it", () => {
    expect(outsideIn({ present: ENGINE_TESTS }, "tests/tax.test.ts", "tests/fee.test.ts", "tests/scan.test.ts")).toEqual([
      { kind: "placed", path: "engine/tests/tax.test.ts", names: ["tests/tax.test.ts"], unfinishedOwners: ["T2"] },
      { kind: "placed", path: "engine/tests/fee.test.ts", names: ["tests/fee.test.ts"], unfinishedOwners: [] },
      { kind: "placed", path: "engine/tests/scan.test.ts", names: ["tests/scan.test.ts"], unfinishedOwners: [] },
    ]);
  });

  it("names a file once, however many ways the report spells it", () => {
    const names = ["tests/tax.test.ts", "engine/tests/tax.test.ts", "/repo/engine/tests/tax.test.ts", "../engine/tests/tax.test.ts"] as const;
    expect(outsideIn({ present: ENGINE_TESTS }, ...names, names[0])).toEqual([
      { kind: "placed", path: "engine/tests/tax.test.ts", names, unfinishedOwners: ["T2"] },
    ]);
  });

  it.each([
    ["by its repository path", "engine/tests/pay.test.ts"],
    ["by its absolute path", "/repo/engine/tests/pay.test.ts"],
    ["from the runner's directory", "tests/pay.test.ts"],
    ["from the runner's directory, beside it", "../calibration/kernel.test.ts"],
    ["from the runner's directory, by way of its parent", "../engine/tests/pay.test.ts"],
  ])("leaves out a listed file reported %s, whether or not it is there and the directory is known", (_label, reported) => {
    const present = [...ENGINE_TESTS, "calibration/kernel.test.ts"];
    expect(outsideIn({ present }, reported)).toEqual([]);
    expect(outsideIn({}, reported)).toEqual([]);
    expect(outsideIn({ present, directories: [] }, reported)).toEqual([]);
  });

  it("leaves out a name that could mean a listed file as well as another, and one that is not in the repository", () => {
    expect(outsideIn({ present: ["tests/pay.test.ts", "engine/tests/pay.test.ts"] }, "tests/pay.test.ts")).toEqual([]);
    const listsExact = siblingTaskFixture({ id: "T6", file_list: ["tests/pay.test.ts"] });
    expect(outsideIn({ tasks: [listsExact, T1], directories: [], present: ["tests/pay.test.ts"] }, "tests/pay.test.ts")).toEqual([]);
    expect(outsideIn({}, "/elsewhere/scan.test.ts")).toEqual([]);
  });

  it("reads an absolute path as that file alone", () => {
    expect(outsideIn({ present: ["tests/pay.test.ts", "engine/tests/pay.test.ts"] }, "/repo/tests/pay.test.ts")).toEqual([
      { kind: "placed", path: "tests/pay.test.ts", names: ["/repo/tests/pay.test.ts"], unfinishedOwners: [] },
    ]);
  });

  it("places a JVM class at the one file a Task lists for it", () => {
    const java = siblingTaskFixture({ id: "T2", status: "failed", file_list: ["api/src/test/java/com/acme/FooTest.java"] });
    expect(outsideIn({ tasks: [T1, java], present: java.file_list }, "com.acme.FooTest")).toEqual([
      { kind: "placed", path: "api/src/test/java/com/acme/FooTest.java", names: ["com.acme.FooTest"], unfinishedOwners: ["T2"] },
    ]);
  });

  it("says a name could not be placed when it fits no present file or several, and who may own it", () => {
    expect(outsideIn({}, "tests/gone.test.ts", "com.acme.BarTest", "../../above.test.ts")).toEqual([
      { kind: "unplaced", names: ["tests/gone.test.ts"], unfinishedOwners: [] },
      { kind: "unplaced", names: ["com.acme.BarTest"], unfinishedOwners: [] },
      { kind: "unplaced", names: ["../../above.test.ts"], unfinishedOwners: [] },
    ]);
    expect(outsideIn({ present: ["tests/scan.test.ts", "engine/tests/scan.test.ts"] }, "tests/scan.test.ts")).toEqual([
      { kind: "unplaced", names: ["tests/scan.test.ts"], unfinishedOwners: [] },
    ]);
    const a = siblingTaskFixture({ id: "T2", status: "pending", file_list: ["a/tests/x.test.ts"] });
    const b = siblingTaskFixture({ id: "T4", status: "failed", file_list: ["b/tests/x.test.ts"] });
    expect(outsideIn({ tasks: [T1, a, b], present: ["a/tests/x.test.ts", "b/tests/x.test.ts"] }, "tests/x.test.ts")).toEqual([
      { kind: "unplaced", names: ["tests/x.test.ts"], unfinishedOwners: ["T2", "T4"] },
    ]);
  });

  it("takes the path from the runner's directory before one that only fits by name", () => {
    const named = siblingTaskFixture({ id: "T2", status: "pending", file_list: ["pkg/tests/scan.test.ts"] });
    expect(outsideIn({ tasks: [T1, named], present: ["engine/tests/scan.test.ts", "pkg/tests/scan.test.ts"] }, "tests/scan.test.ts")).toEqual([
      { kind: "placed", path: "engine/tests/scan.test.ts", names: ["tests/scan.test.ts"], unfinishedOwners: [] },
    ]);
  });

  it("names no Distill Task as an owner: it lists its Wave's files and owns none", () => {
    const distill = distillTaskFixture({ id: "T9", wave: 1, scope: ["engine/tests/scan.test.ts"], status: "pending" });
    expect(outsideIn({ tasks: [T1, distill], present: ENGINE_TESTS }, "tests/scan.test.ts")).toMatchObject([{ kind: "placed", unfinishedOwners: [] }]);
  });

  it("says nothing for a Task without a file list, or for a Distill Task, whose list the engine derives", () => {
    const unlisted = siblingTaskFixture({ id: "T1", status: "pending", file_list: [] });
    expect(outsideIn({ tasks: [unlisted], task: unlisted, present: ENGINE_TESTS }, "tests/scan.test.ts")).toEqual([]);
    const distill = distillTaskFixture({ id: "T1", wave: 1, scope: ["src/pay.ts"], status: "pending" });
    expect(outsideIn({ tasks: [distill], task: distill, present: ENGINE_TESTS }, "tests/scan.test.ts")).toEqual([]);
  });

  describe("over any repository and any runner directory", () => {
    const directory = fc.array(fc.constantFrom("a", "b", "tests", "engine"), { maxLength: 3 }).map((segments) => segments.join("/"));
    const file = directory.map((parent) => (parent === "" ? "x.test.ts" : `${parent}/x.test.ts`));

    /** `path` as a runner launched in `from` writes it: relative, with a `../` for each directory it must leave. */
    const fromDirectory = (from: string, path: string): string => {
      const base = from === "" ? [] : from.split("/");
      const target = path.split("/");
      const differs = base.findIndex((segment, index) => segment !== target[index]);
      const shared = differs === -1 ? base.length : differs;
      return [...base.slice(shared).map(() => ".."), ...target.slice(shared)].join("/");
    };
    const spellings = (from: string, path: string): readonly string[] => [path, `./${path}`, `${ROOT}/${path}`, fromDirectory(from, path)];

    it("never names a listed file, however the report spells it, whatever is present and whether the directory is known (property)", () => {
      fc.assert(fc.property(
        fc.uniqueArray(file, { minLength: 1, maxLength: 4 }), fc.array(file), directory, fc.boolean(), fc.nat(),
        (listed, present, from, known, pick) => {
          const task = siblingTaskFixture({ id: "T1", status: "pending", file_list: listed });
          const names = spellings(from, listed[pick % listed.length] ?? "");
          expect(outsideIn({ tasks: [task], task, directories: known ? [from] : [], present }, ...names)).toEqual([]);
        },
      ));
    });

    it("loses no name of a file nobody lists, and places it only where a file is, each path once (property)", () => {
      fc.assert(fc.property(fc.uniqueArray(file, { minLength: 1 }), directory, fc.nat(), (present, from, pick) => {
        const failing = present[pick % present.length] ?? "";
        const names = spellings(from, failing);
        const found = outsideIn({ directories: [from], present }, ...names);
        expect(new Set(found.flatMap(({ names: said }) => said))).toEqual(new Set(names));
        const placed = found.flatMap((test) => (test.kind === "placed" ? [test.path] : []));
        expect(placed).toContain(failing);
        expect(new Set(placed).size).toBe(placed.length);
        for (const path of placed) expect(present).toContain(path);
      }));
    });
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
