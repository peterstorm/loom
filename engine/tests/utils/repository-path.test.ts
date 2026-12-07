import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { expectBrandMintedOnlyBy } from "../fixtures/brand-minting";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  anchorMarkerPathOnBase,
  canonicalRepositoryPaths,
  describeMarkerAnchorRefusal,
  describePrefixProbeFailure,
  inspectRepositoryPath,
  parseRepositoryPathsOnBase,
  partitionWriteEvidence,
  respellOntoResolvedBase,
  transcriptWriteTargets,
  writePathRefusalFault,
} from "../../src/utils/repository-path";
import type { SameSpellingPath } from "../../src/core/repository-path";
import type { ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";

const dirs: string[] = [];
function tempDir(prefix: string): ResolvedBaseDirectory {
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
    expect(evidence).toEqual({
      ok: true,
      value: {
        repository: [join(root, "src", "a.ts"), "src/b.ts"],
        external: [join(scratch, "tsconfig.json"), join(scratch, "not-yet", "created.ts")],
      },
    });
  });

  it("keeps relative escapes as repository evidence so the strict parser rejects them", () => {
    const root = tempDir("loom-partition-relative-");
    expect(partitionWriteEvidence(root, ["../escape.ts"]))
      .toEqual({ ok: true, value: { repository: ["../escape.ts"], external: [] } });
  });

  it("keeps an absolute path through a symlinked alias of the repository as repository evidence", () => {
    const root = tempDir("loom-partition-aliased-");
    const aliasParent = tempDir("loom-partition-alias-");
    mkdirSync(join(root, "src"));
    symlinkSync(root, join(aliasParent, "repo"));
    const aliased = join(aliasParent, "repo", "src", "new.ts");
    expect(partitionWriteEvidence(root, [aliased])).toEqual({ ok: true, value: { repository: [aliased], external: [] } });
  });

  it("refuses an external path no resolution can reach (a symlink loop) as unsafe, by name", () => {
    const root = tempDir("loom-partition-loop-root-");
    const loop = symlinkLoop(tempDir("loom-partition-loop-"));
    expect(partitionWriteEvidence(root, [join(loop, "a.ts")], "files"))
      .toEqual({ ok: false, error: { kind: "unsafe", errors: [expect.stringMatching(/^files\[0\]: cannot locate .*: ELOOP/u)] } });
  });

  it("refuses an external path below a directory the engine cannot search as unprobeable, never throwing", () => {
    if (process.getuid?.() === 0) return; // root searches any directory
    const root = tempDir("loom-partition-sealed-root-");
    const sealed = join(tempDir("loom-partition-sealed-"), "sealed");
    mkdirSync(join(sealed, "inner"), { recursive: true });
    chmodSync(sealed, 0o000);
    try {
      expect(partitionWriteEvidence(root, [join(sealed, "inner", "a.ts")], "files"))
        .toEqual({ ok: false, error: { kind: "unprobeable", errors: [expect.stringMatching(/^files\[0\]: cannot locate .*: EACCES/u)] } });
    } finally {
      chmodSync(sealed, 0o700);
    }
  });
});

/** Whose fault a refused write path is (ADR-0130), decided once for both harnesses. */
describe("writePathRefusalFault", () => {
  it("is the agent's unsafe-write-path for an unsafe refusal", () => {
    expect(writePathRefusalFault({ kind: "unsafe", errors: ["files[0]: ../outside.ts"] }, "detail"))
      .toMatchObject({ party: "agent", kind: "unsafe-write-path", detail: "detail" });
  });

  it("is the environment's write-path-unprobeable for an unprobeable refusal", () => {
    expect(writePathRefusalFault({ kind: "unprobeable", errors: ["files[0]: EACCES"] }, "detail"))
      .toMatchObject({ party: "environment", kind: "write-path-unprobeable", detail: "detail" });
  });
});

describe("transcriptWriteTargets", () => {
  it("reads repository writes as canonical relative paths and sets external writes aside", () => {
    const root = tempDir("loom-targets-root-");
    const scratch = tempDir("loom-targets-scratch-");
    expect(transcriptWriteTargets(root, [join(root, "src", "b.ts"), "src/a.ts", join(scratch, "notes.md")], "files", "T1"))
      .toEqual({ ok: true, value: ["src/a.ts", "src/b.ts"] });
  });

  it("names the agent's fault for a path it spelled outside the repository", () => {
    const root = tempDir("loom-targets-unsafe-");
    expect(transcriptWriteTargets(root, ["../outside.ts"], "files", "T1")).toMatchObject({
      ok: false,
      error: { party: "agent", kind: "unsafe-write-path", detail: expect.stringMatching(/^modified-file evidence for T1: files\[0\]/u) },
    });
  });

  it("names the environment's fault for a path the filesystem would not let it locate", () => {
    if (process.getuid?.() === 0) return; // root searches any directory
    const root = tempDir("loom-targets-sealed-root-");
    const sealed = join(tempDir("loom-targets-sealed-"), "sealed");
    mkdirSync(join(sealed, "inner"), { recursive: true });
    chmodSync(sealed, 0o000);
    try {
      expect(transcriptWriteTargets(root, [join(sealed, "inner", "a.ts")], "files", "T1")).toMatchObject({
        ok: false,
        error: { party: "environment", kind: "write-path-unprobeable", detail: expect.stringContaining("EACCES") },
      });
    } finally {
      chmodSync(sealed, 0o700);
    }
  });
});

/** A resolved base, and a symlink naming it from a sibling temp tree. */
function aliasedBase() {
  const base = tempDir("loom-respell-base-");
  const aliasParent = tempDir("loom-respell-alias-");
  mkdirSync(join(base, "src"));
  const alias = join(aliasParent, "repo");
  symlinkSync(base, alias);
  return { base, alias, aliasParent };
}

/** A directory symlink that resolves to itself: resolving any path through it fails with ELOOP. */
function symlinkLoop(parent: string): string {
  const loop = join(parent, "loop");
  symlinkSync(loop, loop);
  return loop;
}

/** The re-spelled path, for a scenario whose every prefix can be probed. */
function respelled(base: ResolvedBaseDirectory, supplied: string): string {
  const spelled = respellOntoResolvedBase(base, supplied);
  if (!spelled.ok) throw new Error(describePrefixProbeFailure(spelled.error));
  return spelled.value.path;
}

/**
 * `respellOntoResolvedBase` (ADR-0116, "Comparing supplied paths") against a
 * real filesystem: a symlink naming the base is a spelling of it; a symlink
 * below the base, or one naming only part of it, is not.
 */
describe("respellOntoResolvedBase", () => {
  it("re-spells a path named through a symlink to the base, existing or not", () => {
    const { base, alias } = aliasedBase();
    expect(respelled(base, join(alias, "src", "new.ts"))).toBe(join(base, "src", "new.ts"));
    expect(respelled(base, join(alias, "not-yet", "created.ts"))).toBe(join(base, "not-yet", "created.ts"));
    expect(respellOntoResolvedBase(base, join(alias, "src", "new.ts"))).toEqual({
      ok: true,
      value: { root: base, path: join(base, "src", "new.ts") },
    });
  });

  it("keeps a symlink below the base as a component, for the no-follow walk to refuse", () => {
    const { base, alias } = aliasedBase();
    const outside = tempDir("loom-respell-outside-");
    symlinkSync(outside, join(base, "linked"));
    const spelled = respelled(base, join(alias, "linked", "secret.ts"));
    expect(spelled).toBe(join(base, "linked", "secret.ts"));
    expect(() => inspectRepositoryPath(base, spelled, "artifact")).toThrow("must not traverse a symlink");
  });

  it("does not take a symlink to a directory below the base for the base", () => {
    const { base, aliasParent } = aliasedBase();
    const partial = join(aliasParent, "src-only");
    symlinkSync(join(base, "src"), partial);
    expect(respelled(base, join(partial, "a.ts"))).toBe(join(partial, "a.ts"));
  });

  it("leaves a path outside the base, and one leaving its spelling through '..', outside it", () => {
    const { base, alias, aliasParent } = aliasedBase();
    expect(respelled(base, join(aliasParent, "other.ts"))).toBe(join(aliasParent, "other.ts"));
    expect(respelled(base, `${alias}/../other.ts`)).toBe(join(aliasParent, "other.ts"));
  });

  it("answers an absent prefix and one below a file as naming nothing, not as a probe failure", () => {
    const { base, aliasParent } = aliasedBase();
    writeFileSync(join(aliasParent, "file"), "not a directory\n");
    expect(respelled(base, join(aliasParent, "absent", "a.ts"))).toBe(join(aliasParent, "absent", "a.ts"));
    expect(respelled(base, join(aliasParent, "file", "a.ts"))).toBe(join(aliasParent, "file", "a.ts"));
  });

  // Only ENOENT and ENOTDIR mean "names nothing"; any other cause fails the
  // re-spelling, and says whether the prefix can still reach anything.
  it("fails, naming the prefix and its errno, when a prefix cannot be resolved (a symlink loop)", () => {
    const { base, aliasParent } = aliasedBase();
    const loop = symlinkLoop(aliasParent);
    const spelled = respellOntoResolvedBase(base, join(loop, "a.ts"));
    expect(spelled).toMatchObject({ ok: false, error: { kind: "prefix-unprobeable", prefix: loop, reaches: "nothing" } });
    if (!spelled.ok) expect(describePrefixProbeFailure(spelled.error)).toMatch(/^cannot tell whether .+ names the resolved base: ELOOP/);
  });

  it("fails, naming EACCES, when a prefix sits below a directory it cannot search", () => {
    if (process.getuid?.() === 0) return; // root searches any directory
    const { base, aliasParent } = aliasedBase();
    const sealed = join(aliasParent, "sealed");
    mkdirSync(join(sealed, "inner"), { recursive: true });
    chmodSync(sealed, 0o000);
    try {
      expect(respellOntoResolvedBase(base, join(sealed, "inner", "a.ts")))
        .toMatchObject({
          ok: false,
          error: { kind: "prefix-unprobeable", prefix: join(sealed, "inner"), reaches: "unknown", reason: expect.stringMatching(/^EACCES/) },
        });
    } finally {
      chmodSync(sealed, 0o700);
    }
  });
});

/**
 * `canonicalRepositoryPaths` is the one entry point for repository paths
 * compared with a resolved base (ADR-0116): every absolute path is re-spelled
 * onto the base before the lexical parse, and a probe failure is named.
 */
describe("canonicalRepositoryPaths", () => {
  it("names a file spelled through a symlink to the base as that file", () => {
    const { base, alias } = aliasedBase();
    expect(canonicalRepositoryPaths(base, [join(alias, "src", "a.ts"), join(base, "src", "b.ts"), "src/c.ts"], "files"))
      .toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("parses a relative path as given, so a '..' that leaves the base stays outside it, even through an alias", () => {
    const { base, aliasParent } = aliasedBase();
    const relativeToAlias = join("..", relative(dirname(base), aliasParent), "repo", "src", "a.ts");
    expect(() => canonicalRepositoryPaths(base, [relativeToAlias], "files")).toThrow(/files\[0\] must identify a file inside the repository/);
  });

  it("keeps the lexical parser's verdicts for malformed spellings", () => {
    const { base, alias } = aliasedBase();
    expect(() => canonicalRepositoryPaths(base, [`${join(alias, "src", "a.ts")} `], "files")).toThrow(/surrounding whitespace/);
    expect(() => canonicalRepositoryPaths(base, [""], "files")).toThrow(/files\[0\] must be non-empty/);
  });

  it("refuses a path no prefix of which names the base", () => {
    const { base, aliasParent } = aliasedBase();
    expect(() => canonicalRepositoryPaths(base, [join(aliasParent, "other.ts")], "files"))
      .toThrow(/files\[0\] must identify a file inside the repository/);
  });

  it("refuses an unprobeable path by naming the probe failure, not containment", () => {
    const { base, aliasParent } = aliasedBase();
    const loop = symlinkLoop(aliasParent);
    expect(() => canonicalRepositoryPaths(base, ["src/a.ts", join(loop, "a.ts")], "files"))
      .toThrow(new RegExp(`^files\\[1\\]: cannot tell whether ${loop} names the resolved base: ELOOP`));
  });
});

/**
 * `parseRepositoryPathsOnBase` says which kind each refusal is (ADR-0130):
 * a path the agent named outside the repository, malformed or unresolvable
 * is `unsafe` (the agent's fault); a prefix the filesystem would not let the
 * engine inspect is `unprobeable` (the environment's).
 */
describe("parseRepositoryPathsOnBase", () => {
  it("parses paths on the base into canonical relative paths", () => {
    const { base, alias } = aliasedBase();
    expect(parseRepositoryPathsOnBase(base, ["src/b.ts", join(alias, "src", "a.ts"), "src/b.ts"], "files"))
      .toEqual({ ok: true, value: ["src/a.ts", "src/b.ts"] });
  });

  it.each([
    ["a '..' that leaves the repository", "../outside.ts"],
    ["an absolute path outside the repository", "/etc/passwd"],
    ["a malformed spelling", "src/a.ts "],
  ])("refuses %s as unsafe", (_label, path) => {
    const { base } = aliasedBase();
    expect(parseRepositoryPathsOnBase(base, [path], "files"))
      .toMatchObject({ ok: false, error: { kind: "unsafe", errors: [expect.stringMatching(/^files\[0\]/u)] } });
  });

  it("refuses a prefix no resolution can reach (a symlink loop) as unsafe", () => {
    const { base, aliasParent } = aliasedBase();
    const loop = symlinkLoop(aliasParent);
    expect(parseRepositoryPathsOnBase(base, [join(loop, "a.ts")], "files"))
      .toMatchObject({ ok: false, error: { kind: "unsafe", errors: [expect.stringMatching(/ELOOP/u)] } });
  });

  it("refuses a prefix below a directory the engine cannot search as unprobeable, even beside an unsafe path", () => {
    if (process.getuid?.() === 0) return; // root searches any directory
    const { base, aliasParent } = aliasedBase();
    const loop = symlinkLoop(aliasParent);
    const sealed = join(aliasParent, "sealed");
    mkdirSync(join(sealed, "inner"), { recursive: true });
    chmodSync(sealed, 0o000);
    try {
      expect(parseRepositoryPathsOnBase(base, [join(loop, "a.ts"), join(sealed, "inner", "a.ts")], "files"))
        .toMatchObject({ ok: false, error: { kind: "unprobeable", errors: [expect.stringMatching(/ELOOP/u), expect.stringMatching(/EACCES/u)] } });
    } finally {
      chmodSync(sealed, 0o700);
    }
  });
});

/**
 * `anchorMarkerPathOnBase` composes the three steps every marker read needs:
 * re-spell onto the base, apply the pure anchoring rule, and refuse an anchored
 * path reached through a symlink below the base. The rule here anchors a
 * marker's `<dir>/marker.json` on `<dir>`, when `<dir>` is `anchors/<name>`.
 */
describe("anchorMarkerPathOnBase", () => {
  const anchorsDirectory = (spelled: SameSpellingPath): string | null => {
    const directory = dirname(spelled.path);
    return relative(spelled.root, dirname(directory)) === "anchors" && basename(spelled.path) === "marker.json" ? directory : null;
  };
  const anchored = (base: ResolvedBaseDirectory) => {
    const directory = join(base, "anchors", "a");
    mkdirSync(directory, { recursive: true });
    return directory;
  };

  it("anchors a marker named through a symlink to the base, returning the base's spelling", () => {
    const { base, alias } = aliasedBase();
    const directory = anchored(base);
    expect(anchorMarkerPathOnBase(base, join(alias, "anchors", "a", "marker.json"), "marker", anchorsDirectory))
      .toEqual({ ok: true, value: directory });
    expect(anchorMarkerPathOnBase(base, join(directory, "marker.json"), "marker", anchorsDirectory))
      .toEqual({ ok: true, value: directory });
  });

  it("hands the rule the marker and the base in one spelling", () => {
    const { base, alias } = aliasedBase();
    anchored(base);
    const seen: SameSpellingPath[] = [];
    anchorMarkerPathOnBase(base, join(alias, "anchors", "a", "marker.json"), "marker", (spelled) => {
      seen.push(spelled);
      return null;
    });
    expect(seen).toEqual([{ root: base, path: join(base, "anchors", "a", "marker.json") }]);
  });

  it("refuses a marker the rule does not anchor", () => {
    const { base, aliasParent } = aliasedBase();
    expect(anchorMarkerPathOnBase(base, join(aliasParent, "anchors", "a", "marker.json"), "marker", anchorsDirectory))
      .toEqual({ ok: false, error: { kind: "unanchored" } });
  });

  it("refuses an anchored path reached through a symlink below the base, naming it", () => {
    const { base, alias } = aliasedBase();
    const outside = tempDir("loom-anchor-outside-");
    mkdirSync(join(outside, "a"));
    symlinkSync(outside, join(base, "anchors"));
    const refused = anchorMarkerPathOnBase(base, join(alias, "anchors", "a", "marker.json"), "marker", anchorsDirectory);
    expect(refused).toMatchObject({ ok: false, error: { kind: "indirect", reason: expect.stringContaining("marker must not traverse a symlink") } });
  });

  it("refuses a marker whose prefix cannot be probed, naming the probe failure", () => {
    const { base, aliasParent } = aliasedBase();
    const loop = symlinkLoop(aliasParent);
    const refused = anchorMarkerPathOnBase(base, join(loop, "anchors", "a", "marker.json"), "marker", anchorsDirectory);
    expect(refused).toMatchObject({ ok: false, error: { kind: "prefix-unprobeable", prefix: loop } });
    if (!refused.ok) expect(describeMarkerAnchorRefusal(refused.error, "refused")).toMatch(/^refused: .*ELOOP/);
  });

  it("describes a refusal fully: the refused context, then its cause when it has one", () => {
    expect(describeMarkerAnchorRefusal({ kind: "unanchored" }, "outside the run")).toBe("outside the run");
    expect(describeMarkerAnchorRefusal({ kind: "indirect", reason: "r" }, "outside the run")).toBe("outside the run: r");
    expect(describeMarkerAnchorRefusal(
      { kind: "prefix-unprobeable", prefix: "/p", reaches: "nothing", reason: "ELOOP: x" },
      "outside the run",
    )).toBe("outside the run: cannot tell whether /p names the resolved base: ELOOP: x");
  });
});

/**
 * `SameSpellingPath` is minted only where its fact is true: by
 * `respellOntoResolvedBase`, from a `ResolvedBaseDirectory` and the physical
 * probe. The pure rule (`respellOntoRoot`) is unbranded, so a cast anywhere
 * else in production is the one way to forge it.
 */
describe("SameSpellingPath minting", () => {
  it("is cast to in no production module but its minter", () => {
    expectBrandMintedOnlyBy("SameSpellingPath", "src/utils/repository-path.ts");
  });
});
