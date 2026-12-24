/**
 * Installing an attempt's declared files (ADR-0167): the main tree ends up
 * holding what the attempt left, a crash after any step is repaired by
 * deciding again, and a path someone else changed stops the whole installation.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decideAttemptInstallation, leftAsStarted, type DeclaredTree } from "../../src/core/attempt-installation";
import type { ScopeTreeEntry, ScopeTreeMode } from "../../src/core/scope-tree";

type Tree = ReadonlyMap<string, ScopeTreeEntry>;

const POOL = ["a", "a/b", "a/b/c", "d.ts", "e.ts", "f/g.ts"] as const;
/** A blob no generated tree holds: what a third party wrote. */
const FOREIGN = "f".repeat(40);

/** Whether another path of the tree needs `path` to be a directory. */
const holdsBelow = (paths: readonly string[], path: string): boolean => paths.some((other) => other.startsWith(`${path}/`));

/** A tree a filesystem can hold: no path is both a file and a directory. */
const treeArb: fc.Arbitrary<DeclaredTree> = fc.record({
  paths: fc.uniqueArray(fc.constantFrom(...POOL)),
  modes: fc.array(fc.constantFrom<ScopeTreeMode>("100644", "100755", "120000"), { minLength: POOL.length, maxLength: POOL.length }),
  shas: fc.array(fc.constantFrom("1".repeat(40), "2".repeat(40)), { minLength: POOL.length, maxLength: POOL.length }),
}).map(({ paths, modes, shas }) => paths
  .filter((path) => !holdsBelow(paths, path))
  .map((path) => ({ path, mode: modes[POOL.indexOf(path)] ?? "100644", sha: shas[POOL.indexOf(path)] ?? FOREIGN })));

const asMap = (tree: DeclaredTree): Tree => new Map(tree.map((entry) => [entry.path, entry] as const));

/**
 * The main tree after `paths` are made what the attempt left. As in the store,
 * a write takes the place of a file above it and of whatever lies below it.
 */
function perform(main: DeclaredTree, attempt: DeclaredTree, paths: readonly string[]): DeclaredTree {
  const files = new Map(asMap(main));
  for (const path of paths) {
    const entry = asMap(attempt).get(path);
    if (entry === undefined) {
      files.delete(path);
      continue;
    }
    for (const held of [...files.keys()]) if (held.startsWith(`${path}/`) || path.startsWith(`${held}/`)) files.delete(held);
    files.set(path, entry);
  }
  return [...files.values()];
}

const pathsOf = (trees: Parameters<typeof decideAttemptInstallation>[0]): readonly string[] => {
  const decision = decideAttemptInstallation(trees);
  if (decision.kind !== "install") throw new Error(`conflict on ${decision.paths.join(", ")}`);
  return decision.paths;
};

describe("leftAsStarted", () => {
  it("property: holds exactly when installing would change nothing in the tree the attempt started from", () => {
    fc.assert(fc.property(treeArb, treeArb, fc.boolean(), (base, other, same) => {
      const attempt = same ? [...base].reverse() : other;
      expect(leftAsStarted({ base, attempt })).toBe(pathsOf({ base, attempt, main: base }).length === 0);
    }));
  });
});

describe("decideAttemptInstallation", () => {
  it("property: over an untouched main tree, leaves exactly what the attempt left", () => {
    fc.assert(fc.property(treeArb, treeArb, (base, attempt) => {
      expect(asMap(perform(base, attempt, pathsOf({ base, attempt, main: base })))).toEqual(asMap(attempt));
    }));
  });

  it("property: after a crash with any of the paths done, in any order, deciding again finishes the installation", () => {
    const subset = fc.array(fc.nat(), { maxLength: POOL.length });
    fc.assert(fc.property(treeArb, treeArb, subset, (base, attempt, picks) => {
      const paths = pathsOf({ base, attempt, main: base });
      const done = paths.length === 0 ? [] : picks.map((pick) => paths[pick % paths.length] ?? "");
      const crashed = perform(base, attempt, done);
      const rest = pathsOf({ base, attempt, main: crashed });
      expect(rest.filter((path) => done.includes(path))).toEqual([]);
      expect(asMap(perform(crashed, attempt, rest))).toEqual(asMap(attempt));
    }));
  });

  it("property: installing what is installed asks for nothing", () => {
    fc.assert(fc.property(treeArb, treeArb, (base, attempt) => {
      expect(pathsOf({ base, attempt, main: attempt })).toEqual([]);
    }));
  });

  it("property: a main tree someone else changed is a conflict naming exactly those paths", () => {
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
    expect(pathsOf({ base, attempt, main: base })).toEqual(["run.sh"]);
  });
});
