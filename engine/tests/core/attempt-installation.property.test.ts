/**
 * Installing an attempt's declared files (ADR-0167): the main tree ends up
 * holding what the attempt left, a crash after any step is repaired by
 * deciding again, and a path someone else changed stops the whole installation.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decideAttemptInstallation, type DeclaredTree, type InstallStep } from "../../src/core/attempt-installation";
import type { DistillSnapshotEntry, DistillSnapshotMode } from "../../src/core/distill-snapshot";

type Tree = ReadonlyMap<string, DistillSnapshotEntry>;

const POOL = ["a", "a/b", "a/b/c", "d.ts", "e.ts", "f/g.ts"] as const;
/** A blob no generated tree holds: what a third party wrote. */
const FOREIGN = "f".repeat(40);

/** Whether another path of the tree needs `path` to be a directory. */
const holdsBelow = (paths: readonly string[], path: string): boolean => paths.some((other) => other.startsWith(`${path}/`));

/** A tree a filesystem can hold: no path is both a file and a directory. */
const treeArb: fc.Arbitrary<DeclaredTree> = fc.record({
  paths: fc.uniqueArray(fc.constantFrom(...POOL)),
  modes: fc.array(fc.constantFrom<DistillSnapshotMode>("100644", "100755", "120000"), { minLength: POOL.length, maxLength: POOL.length }),
  shas: fc.array(fc.constantFrom("1".repeat(40), "2".repeat(40)), { minLength: POOL.length, maxLength: POOL.length }),
}).map(({ paths, modes, shas }) => paths
  .filter((path) => !holdsBelow(paths, path))
  .map((path) => ({ path, mode: modes[POOL.indexOf(path)] ?? "100644", sha: shas[POOL.indexOf(path)] ?? FOREIGN })));

const asMap = (tree: DeclaredTree): Tree => new Map(tree.map((entry) => [entry.path, entry] as const));

/** The main tree after `steps`, refusing a write a filesystem would refuse. */
function perform(main: DeclaredTree, steps: readonly InstallStep[]): DeclaredTree {
  const files = new Map(asMap(main));
  for (const step of steps) {
    if (step.kind === "remove") {
      if (!files.delete(step.path)) throw new Error(`${step.path} is not there to remove`);
      continue;
    }
    const { path } = step.entry;
    const clash = [...files.keys()].find((held) => held.startsWith(`${path}/`) || path.startsWith(`${held}/`));
    if (clash !== undefined) throw new Error(`${path} cannot be written while ${clash} is there`);
    files.set(path, step.entry);
  }
  return [...files.values()];
}

const stepsOf = (trees: Parameters<typeof decideAttemptInstallation>[0]): readonly InstallStep[] => {
  const decision = decideAttemptInstallation(trees);
  if (decision.kind !== "install") throw new Error(`conflict on ${decision.paths.join(", ")}`);
  return decision.steps;
};

describe("decideAttemptInstallation", () => {
  it("property: over an untouched main tree, leaves exactly what the attempt left", () => {
    fc.assert(fc.property(treeArb, treeArb, (base, attempt) => {
      expect(asMap(perform(base, stepsOf({ base, attempt, main: base })))).toEqual(asMap(attempt));
    }));
  });

  it("property: after a crash following any step, deciding again asks for exactly the rest", () => {
    fc.assert(fc.property(treeArb, treeArb, fc.nat(), (base, attempt, seed) => {
      const steps = stepsOf({ base, attempt, main: base });
      const done = seed % (steps.length + 1);
      const crashed = perform(base, steps.slice(0, done));
      expect(stepsOf({ base, attempt, main: crashed })).toEqual(steps.slice(done));
    }));
  });

  it("property: installing what is installed asks for nothing", () => {
    fc.assert(fc.property(treeArb, treeArb, (base, attempt) => {
      expect(stepsOf({ base, attempt, main: attempt })).toEqual([]);
    }));
  });

  it("property: a main tree someone else changed is a conflict naming exactly those paths, and holds no step", () => {
    fc.assert(fc.property(treeArb, treeArb, fc.uniqueArray(fc.nat(), { minLength: 1 }), (base, attempt, picks) => {
      fc.pre(base.length > 0);
      const changed = [...new Set(picks.map((pick) => base[pick % base.length]?.path ?? ""))].sort();
      const main = base.map((entry) => changed.includes(entry.path) ? { ...entry, sha: FOREIGN } : entry);
      expect(decideAttemptInstallation({ base, attempt, main })).toEqual({ kind: "conflict", paths: changed });
    }));
  });

  it.each([
    ["a file someone added where the attempt left none", [], [], [{ path: "new.ts", mode: "100644", sha: FOREIGN }], ["new.ts"]],
    ["a file someone deleted that the attempt changed",
      [{ path: "d.ts", mode: "100644", sha: "1" }], [{ path: "d.ts", mode: "100644", sha: "2" }], [], ["d.ts"]],
    ["the executable bit alone",
      [{ path: "d.ts", mode: "100644", sha: "1" }], [{ path: "d.ts", mode: "100644", sha: "2" }], [{ path: "d.ts", mode: "100755", sha: "1" }], ["d.ts"]],
  ] as const)("conflicts on %s", (_label, base, attempt, main, paths) => {
    expect(decideAttemptInstallation({ base, attempt, main })).toEqual({ kind: "conflict", paths });
  });

  it("installs a change of the executable bit alone", () => {
    const base: DeclaredTree = [{ path: "run.sh", mode: "100644", sha: "1" }];
    const attempt: DeclaredTree = [{ path: "run.sh", mode: "100755", sha: "1" }];
    expect(stepsOf({ base, attempt, main: base })).toEqual([{ kind: "write", entry: attempt[0] }]);
  });
});
