/** Declared paths as one Git tree: the wire format, scope selection, file modes and failures. */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  describeScopeTreeFailure,
  parseScopeTree,
  restoredFilePermissions,
  scopeTreeEntriesUnder,
  scopeTreeIndexInfo,
  worktreeFileMode,
  type ScopeTreeEntry,
} from "../../src/core/scope-tree";

describe("the scope tree wire format", () => {
  const SHA = "a".repeat(40);
  const entries: readonly ScopeTreeEntry[] = [
    { mode: "100644", sha: SHA, path: "src/a.ts" },
    { mode: "100755", sha: SHA, path: "bin/run with space.sh" },
    { mode: "120000", sha: SHA, path: "src/dir/link" },
  ];
  const listingOf = (listed: readonly ScopeTreeEntry[]): string =>
    listed.map(({ mode, sha, path }) => `${mode} blob ${sha}\t${path}\0`).join("");

  it("stages one NUL-terminated record per entry", () => {
    const NUL = String.fromCharCode(0);
    expect(scopeTreeIndexInfo(entries)).toBe(
      [`100644 ${SHA}\tsrc/a.ts`, `100755 ${SHA}\tbin/run with space.sh`, `120000 ${SHA}\tsrc/dir/link`, ""].join(NUL),
    );
    expect(scopeTreeIndexInfo([])).toBe("");
  });

  it("reads an ls-tree listing back as the entries that were staged", () => {
    expect(parseScopeTree(listingOf(entries))).toEqual({ ok: true, value: entries });
    expect(parseScopeTree("")).toEqual({ ok: true, value: [] });
  });

  it("refuses a record that is no file, executable or symlink blob", () => {
    expect(parseScopeTree(`160000 commit ${SHA}\tvendor/sub\0`).ok).toBe(false);
    expect(parseScopeTree(`040000 tree ${SHA}\tsrc\0`).ok).toBe(false);
    expect(parseScopeTree(`100600 blob ${SHA}\tsrc/a.ts\0`).ok).toBe(false);
    expect(parseScopeTree("garbage\0").ok).toBe(false);
  });

  it("selects the entries at or below one scope path, never a sibling sharing its prefix", () => {
    const tree: readonly ScopeTreeEntry[] = [
      { mode: "100644", sha: SHA, path: "src/a.ts" },
      { mode: "100644", sha: SHA, path: "src/a.ts.bak" },
      { mode: "100644", sha: SHA, path: "src/dir/b.ts" },
      { mode: "100644", sha: SHA, path: "src/directory/c.ts" },
    ];
    expect(scopeTreeEntriesUnder(tree, "src/a.ts").map(({ path }) => path)).toEqual(["src/a.ts"]);
    expect(scopeTreeEntriesUnder(tree, "src/dir").map(({ path }) => path)).toEqual(["src/dir/b.ts"]);
    expect(scopeTreeEntriesUnder(tree, "src/missing.ts")).toEqual([]);
  });

  it("property: a staged tree parses back to itself", () => {
    const pathArb = fc.array(fc.stringMatching(/^[A-Za-z0-9 ._-]{1,8}$/), { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));
    const entryArb = fc.record({
      mode: fc.constantFrom("100644" as const, "100755" as const, "120000" as const),
      sha: fc.stringMatching(/^[0-9a-f]{40}$/),
      path: pathArb,
    });
    fc.assert(fc.property(fc.array(entryArb, { maxLength: 6 }), (listed) => {
      expect(parseScopeTree(listingOf(listed))).toEqual({ ok: true, value: listed });
    }));
  });
});

describe("file modes", () => {
  it("snapshots only the owner's executable bit", () => {
    expect(worktreeFileMode(0o644)).toBe("100644");
    expect(worktreeFileMode(0o755)).toBe("100755");
    expect(worktreeFileMode(0o700)).toBe("100755");
    expect(worktreeFileMode(0o654)).toBe("100644");
  });

  it("restores the executable bit wherever a read bit is, and clears every one otherwise", () => {
    expect(restoredFilePermissions(0o644, true)).toBe(0o755);
    expect(restoredFilePermissions(0o600, true)).toBe(0o700);
    expect(restoredFilePermissions(0o755, false)).toBe(0o644);
    expect(restoredFilePermissions(0o644, false)).toBe(0o644);
  });

  it("property: a restored mode snapshots as the mode it was restored to, and restoring twice changes nothing", () => {
    fc.assert(fc.property(fc.integer({ min: 0o400, max: 0o777 }).filter((mode) => (mode & 0o400) !== 0), fc.boolean(), (mode, executable) => {
      const restored = restoredFilePermissions(mode, executable);
      expect(worktreeFileMode(restored)).toBe(executable ? "100755" : "100644");
      expect(restoredFilePermissions(restored, executable)).toBe(restored);
    }));
  });
});

describe("describeScopeTreeFailure", () => {
  it("names each failure's own cause", () => {
    expect(describeScopeTreeFailure({ kind: "git-failed", command: "write-tree", detail: "exited 128: fatal" }))
      .toBe("git write-tree exited 128: fatal");
    expect(describeScopeTreeFailure({ kind: "staging-failed", detail: "ENOSPC" })).toBe("could not create a temporary directory: ENOSPC");
    expect(describeScopeTreeFailure({ kind: "scope-path-failed", path: "src/a.ts", detail: "EACCES" }))
      .toBe("src/a.ts: EACCES");
  });
});
