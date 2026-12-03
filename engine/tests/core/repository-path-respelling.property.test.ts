import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { basename, join, relative } from "node:path";
import { failure, success, type DomainResult } from "../../src/core/orchestration-contract/identity";
import { parseRepositoryPath, respellOntoRoot } from "../../src/core/repository-path";

/**
 * `respellOntoRoot` (ADR-0116, "Comparing supplied paths"): a supplied path
 * whose leading components name the root through another spelling is compared
 * with the root in the root's own spelling. The filesystem is a fake here:
 * `namesRoot` answers for the prefixes the scenario declares to be the root,
 * and fails for the prefixes it declares unprobeable.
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

type ProbeFailure = Readonly<{ prefix: string }>;

/** A fake filesystem in which exactly `spellings` resolve to the root, every
 *  prefix in `unprobeable` fails to answer, and which records what it was asked. */
function fakeFilesystem(spellings: readonly string[], unprobeable: readonly string[] = []) {
  const asked: string[] = [];
  return {
    asked,
    namesRoot: (prefix: string): DomainResult<boolean, ProbeFailure> => {
      asked.push(prefix);
      return unprobeable.includes(prefix) ? failure({ prefix }) : success(spellings.includes(prefix));
    },
  };
}

/** The re-spelled path, for a scenario whose probe always answers. */
function respelled(root: string, path: string, namesRoot: (prefix: string) => DomainResult<boolean, ProbeFailure>): string {
  const spelled = respellOntoRoot(root, path, namesRoot);
  if (!spelled.ok) throw new Error(`unexpected probe failure at ${spelled.error.prefix}`);
  return spelled.value;
}

describe("respellOntoRoot", () => {
  it("re-spells the root's other spelling as the root, keeping every component below it", () => {
    fc.assert(fc.property(spelledRoot, tail, ({ root, alias }, below) => {
      const fs = fakeFilesystem([root, alias]);
      expect(respelled(root, join(alias, below), fs.namesRoot)).toBe(join(root, below));
    }));
  });

  it("answers the re-spelled path, in the root's spelling, unbranded", () => {
    fc.assert(fc.property(spelledRoot, tail, ({ root, alias }, below) => {
      const spelled = respellOntoRoot(root, join(alias, below), fakeFilesystem([root, alias]).namesRoot);
      expect(spelled).toEqual({ ok: true, value: join(root, below) });
    }));
  });

  it("leaves a path already at or under the root as resolved, asking the filesystem nothing", () => {
    fc.assert(fc.property(spelledRoot, tail, fc.boolean(), ({ root, alias }, below, absolute) => {
      const fs = fakeFilesystem([root, alias]);
      const supplied = absolute ? join(root, below) : below === "" ? "." : below;
      expect(respelled(root, supplied, fs.namesRoot)).toBe(join(root, below));
      expect(fs.asked).toEqual([]);
    }));
  });

  it("is idempotent", () => {
    fc.assert(fc.property(spelledRoot, tail, fc.boolean(), ({ root, alias }, below, aliased) => {
      const fs = fakeFilesystem([root, alias]);
      const once = respelled(root, join(aliased ? alias : "/elsewhere", below), fs.namesRoot);
      expect(respelled(root, once, fs.namesRoot)).toBe(once);
    }));
  });

  it("never moves a path no prefix of which names the root", () => {
    fc.assert(fc.property(spelledRoot, tail, ({ root, alias }, below) => {
      const fs = fakeFilesystem([root]);
      const supplied = join(alias, below);
      const spelled = respelled(root, supplied, fs.namesRoot);
      expect(spelled).toBe(supplied);
      expect(parseRepositoryPath(root, spelled).ok).toBe(false);
    }));
  });

  it("collapses '..' before re-spelling, so a path that leaves the root's spelling stays outside the root", () => {
    // `beside` names a sibling of the alias: a first component equal to the
    // alias's own name would walk straight back into it, which is inside the root.
    const leavingAlias = fc
      .tuple(spelledRoot, segments(1))
      .filter(([{ alias }, beside]) => beside[0] !== basename(alias));
    fc.assert(fc.property(leavingAlias, ([{ root, alias }, beside]) => {
      const fs = fakeFilesystem([root, alias]);
      const escaping = `${alias}/../${beside.join("/")}`;
      const spelled = respelled(root, escaping, fs.namesRoot);
      expect(spelled).toBe(join(alias, "..", ...beside));
      expect(parseRepositoryPath(root, spelled).ok).toBe(false);
    }));
  });

  it("takes the shallowest spelling, so a symlink below the root that leads back to it stays a component", () => {
    fc.assert(fc.property(spelledRoot, segments(1), tail, ({ root, alias }, loop, below) => {
      // `<alias>/<loop…>` also resolves to the root: a symlink below it, not its spelling.
      const deeper = join(alias, ...loop);
      const fs = fakeFilesystem([root, alias, deeper]);
      const spelled = respelled(root, join(deeper, below), fs.namesRoot);
      expect(spelled).toBe(join(root, ...loop, below));
      expect(relative(root, spelled).split("/").slice(0, loop.length)).toEqual(loop);
    }));
  });

  it("returns the first unprobeable prefix's failure as given, asking nothing deeper", () => {
    fc.assert(fc.property(spelledRoot, segments(1), ({ root, alias }, below) => {
      // The alias's parent cannot be probed: whether the alias names the root
      // is then unknown, so nothing is assumed about the path.
      const blocked = join(alias, "..");
      const fs = fakeFilesystem([root, alias], [blocked]);
      expect(respellOntoRoot(root, join(alias, ...below), fs.namesRoot)).toEqual({ ok: false, error: { prefix: blocked } });
      expect(fs.asked.at(-1)).toBe(blocked);
    }));
  });
});
