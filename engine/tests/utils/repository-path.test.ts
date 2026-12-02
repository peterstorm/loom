import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectRepositoryPath, partitionWriteEvidence, respellOntoResolvedBase } from "../../src/utils/repository-path";
import { resolveBaseDirectory } from "../../src/utils/no-follow-fs";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = canonicalTempDir(prefix);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("partitionWriteEvidence", () => {
  it("separates an absolute scratchpad write from repository writes", () => {
    const root = tempDir("loom-partition-root-");
    const scratch = tempDir("loom-partition-scratch-");
    const evidence = partitionWriteEvidence(root, [
      join(root, "src", "a.ts"),
      "src/b.ts",
      join(scratch, "tsconfig.json"),
      join(scratch, "not-yet", "created.ts"),
    ]);
    expect(evidence.repository).toEqual([join(root, "src", "a.ts"), "src/b.ts"]);
    expect(evidence.external).toEqual([join(scratch, "tsconfig.json"), join(scratch, "not-yet", "created.ts")]);
  });

  it("keeps relative escapes as repository evidence so the strict parser rejects them", () => {
    const root = tempDir("loom-partition-relative-");
    expect(partitionWriteEvidence(root, ["../escape.ts"])).toEqual({ repository: ["../escape.ts"], external: [] });
  });

  it("keeps an absolute path through a symlinked alias of the repository as repository evidence", () => {
    const root = tempDir("loom-partition-aliased-");
    const aliasParent = tempDir("loom-partition-alias-");
    mkdirSync(join(root, "src"));
    symlinkSync(root, join(aliasParent, "repo"));
    const aliased = join(aliasParent, "repo", "src", "new.ts");
    expect(partitionWriteEvidence(root, [aliased])).toEqual({ repository: [aliased], external: [] });
  });
});

/**
 * `respellOntoResolvedBase` (ADR-0116, "Comparing supplied paths") against a
 * real filesystem: a symlink naming the base is a spelling of it; a symlink
 * below the base, or one naming only part of it, is not.
 */
describe("respellOntoResolvedBase", () => {
  function aliasedBase() {
    const base = resolveBaseDirectory(tempDir("loom-respell-base-"));
    const aliasParent = tempDir("loom-respell-alias-");
    mkdirSync(join(base, "src"));
    const alias = join(aliasParent, "repo");
    symlinkSync(base, alias);
    return { base, alias, aliasParent };
  }

  it("re-spells a path named through a symlink to the base, existing or not", () => {
    const { base, alias } = aliasedBase();
    expect(respellOntoResolvedBase(base, join(alias, "src", "new.ts"))).toBe(join(base, "src", "new.ts"));
    expect(respellOntoResolvedBase(base, join(alias, "not-yet", "created.ts"))).toBe(join(base, "not-yet", "created.ts"));
  });

  it("keeps a symlink below the base as a component, for the no-follow walk to refuse", () => {
    const { base, alias } = aliasedBase();
    const outside = tempDir("loom-respell-outside-");
    symlinkSync(outside, join(base, "linked"));
    const respelled = respellOntoResolvedBase(base, join(alias, "linked", "secret.ts"));
    expect(respelled).toBe(join(base, "linked", "secret.ts"));
    expect(() => inspectRepositoryPath(base, respelled, "artifact")).toThrow("must not traverse a symlink");
  });

  it("does not take a symlink to a directory below the base for the base", () => {
    const { base, aliasParent } = aliasedBase();
    const partial = join(aliasParent, "src-only");
    symlinkSync(join(base, "src"), partial);
    expect(respellOntoResolvedBase(base, join(partial, "a.ts"))).toBe(join(partial, "a.ts"));
  });

  it("leaves a path outside the base, and one leaving its spelling through '..', outside it", () => {
    const { base, alias, aliasParent } = aliasedBase();
    expect(respellOntoResolvedBase(base, join(aliasParent, "other.ts"))).toBe(join(aliasParent, "other.ts"));
    expect(respellOntoResolvedBase(base, `${alias}/../other.ts`)).toBe(join(aliasParent, "other.ts"));
  });
});
