import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { join, relative } from "node:path";
import { parseRepositoryPath, respellOntoRoot } from "../../src/core/repository-path";

/**
 * `respellOntoRoot` (ADR-0116, "Comparing supplied paths"): a supplied path
 * whose leading components name the root through another spelling is compared
 * with the root in the root's own spelling. The filesystem is a fake here:
 * `namesRoot` answers for the prefixes the scenario declares to be the root.
 */

const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/);
const segments = (minLength: number) => fc.array(segment, { minLength, maxLength: 5 });

/** A root and a symlinked spelling of it in a disjoint tree (`/real/…` vs `/alias/…`), as macOS has `/private/var` and `/var`. */
const spelledRoot = fc.record({
  root: segments(1).map((parts) => join("/real", ...parts)),
  alias: segments(1).map((parts) => join("/alias", ...parts)),
});

/** Components below the root, as supplied. */
const tail = segments(0).map((parts) => parts.join("/"));

/** A fake filesystem in which exactly `spellings` resolve to the root, and which records what it was asked. */
function fakeFilesystem(spellings: readonly string[]) {
  const asked: string[] = [];
  return {
    asked,
    namesRoot: (prefix: string): boolean => {
      asked.push(prefix);
      return spellings.includes(prefix);
    },
  };
}

describe("respellOntoRoot", () => {
  it("re-spells the root's other spelling as the root, keeping every component below it", () => {
    fc.assert(fc.property(spelledRoot, tail, ({ root, alias }, below) => {
      const fs = fakeFilesystem([root, alias]);
      expect(respellOntoRoot(root, join(alias, below), fs.namesRoot)).toBe(join(root, below));
    }));
  });

  it("leaves a path already at or under the root as resolved, asking the filesystem nothing", () => {
    fc.assert(fc.property(spelledRoot, tail, fc.boolean(), ({ root, alias }, below, absolute) => {
      const fs = fakeFilesystem([root, alias]);
      const supplied = absolute ? join(root, below) : below === "" ? "." : below;
      expect(respellOntoRoot(root, supplied, fs.namesRoot)).toBe(join(root, below));
      expect(fs.asked).toEqual([]);
    }));
  });

  it("is idempotent", () => {
    fc.assert(fc.property(spelledRoot, tail, fc.boolean(), ({ root, alias }, below, aliased) => {
      const fs = fakeFilesystem([root, alias]);
      const once = respellOntoRoot(root, join(aliased ? alias : "/elsewhere", below), fs.namesRoot);
      expect(respellOntoRoot(root, once, fs.namesRoot)).toBe(once);
    }));
  });

  it("never moves a path no prefix of which names the root", () => {
    fc.assert(fc.property(spelledRoot, tail, ({ root, alias }, below) => {
      const fs = fakeFilesystem([root]);
      const supplied = join(alias, below);
      const respelled = respellOntoRoot(root, supplied, fs.namesRoot);
      expect(respelled).toBe(supplied);
      expect(parseRepositoryPath(root, respelled).ok).toBe(false);
    }));
  });

  it("collapses '..' before re-spelling, so a path that leaves the root's spelling stays outside the root", () => {
    fc.assert(fc.property(spelledRoot, segments(1), ({ root, alias }, beside) => {
      const fs = fakeFilesystem([root, alias]);
      const escaping = `${alias}/../${beside.join("/")}`;
      const respelled = respellOntoRoot(root, escaping, fs.namesRoot);
      expect(respelled).toBe(join(alias, "..", ...beside));
      expect(parseRepositoryPath(root, respelled).ok).toBe(false);
    }));
  });

  it("takes the shallowest spelling, so a symlink below the root that leads back to it stays a component", () => {
    fc.assert(fc.property(spelledRoot, segments(1), tail, ({ root, alias }, loop, below) => {
      // `<alias>/<loop…>` also resolves to the root: a symlink below it, not its spelling.
      const deeper = join(alias, ...loop);
      const fs = fakeFilesystem([root, alias, deeper]);
      const respelled = respellOntoRoot(root, join(deeper, below), fs.namesRoot);
      expect(respelled).toBe(join(root, ...loop, below));
      expect(relative(root, respelled).split("/").slice(0, loop.length)).toEqual(loop);
    }));
  });
});
