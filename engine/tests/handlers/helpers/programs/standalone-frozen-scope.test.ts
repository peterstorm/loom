/**
 * The scope a standalone review freezes from a worktree at its start: every
 * scoped file as the exact bytes it held, a deleted one as absent, and the
 * diff each reviewer must read taken from those same bytes against the
 * baseline's.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { frozenSourceFile } from "../../../../src/core/frozen-source-file";
import { deriveChangedPaths } from "../../../../src/handlers/helpers/programs/changed-paths";
import { frozenScopeDiff, frozenScopeFiles, standaloneReadCoverageStart } from "../../../../src/handlers/helpers/programs/standalone-requests";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { committedRepository, gitResult } from "../../../fixtures/git-repository";

const BINARY = Uint8Array.from([0xff, 0xfe, 0x00]);
const previousCwd = process.cwd();
let repository = "";
beforeEach(() => {
  repository = canonicalTempDir("loom-frozen-scope-");
  writeFileSync(join(repository, "image.bin"), BINARY);
  committedRepository(repository, { "same.ts": "one\n", "marked.ts": "\ufeffone\n", "changed.ts": "one\n", "gone.ts": "one\n" });
  process.chdir(repository);
});
afterEach(() => {
  process.chdir(previousCwd);
  rmSync(repository, { recursive: true, force: true });
});

describe("the frozen scope of a standalone review", () => {
  it("holds each file's exact worktree bytes, and a file that does not exist as absent", () => {
    rmSync("gone.ts");
    expect(frozenScopeFiles(["gone.ts", "image.bin", "marked.ts"])).toEqual([
      frozenSourceFile("gone.ts", null), frozenSourceFile("image.bin", BINARY), frozenSourceFile("marked.ts", Buffer.from("\ufeffone\n")),
    ]);
  });

  it("freezes nothing when a path cannot be read as a file, rather than calling it absent", () => {
    mkdirSync("directory");
    expect(() => frozenScopeFiles(["same.ts", "directory"])).toThrow();
  });

  it("obliges a change against its baseline with the untouched files whole, and a plan design review's documents whole", () => {
    writeFileSync("changed.ts", "two\n");
    const changed = deriveChangedPaths();
    const scope = ["changed.ts", "same.ts"];
    const head = changed.authority.head_revision;
    const start = standaloneReadCoverageStart("code", changed, scope);
    expect(start).toEqual({ obligation: "baseline-diff", baselineRevision: head, whole: ["same.ts"] });
    expect(frozenScopeDiff(frozenScopeFiles(scope), start, head).files).toEqual([
      expect.objectContaining({ path: "changed.ts", text: expect.stringMatching(/^-one\n\+two$/m) }),
      expect.objectContaining({ path: "same.ts", kind: "text-diff", text: expect.stringMatching(/^\+one$/m) }),
    ]);
    expect(standaloneReadCoverageStart("plan-design", changed, scope)).toEqual({ obligation: "whole-document" });
  });

  it("obliges the change from the baseline's bytes, text or binary, and nothing for a file it left alone", () => {
    writeFileSync("changed.ts", "two\n");
    writeFileSync("image.bin", "now text\n");
    rmSync("gone.ts");
    const head = gitResult(repository, ["rev-parse", "HEAD"]).stdout.trim();
    const diff = frozenScopeDiff(frozenScopeFiles(["changed.ts", "gone.ts", "image.bin", "marked.ts", "same.ts"]),
      { obligation: "baseline-diff", baselineRevision: head, whole: [] }, head);
    expect(diff.files).toEqual([
      expect.objectContaining({ path: "changed.ts", kind: "text-diff", text: expect.stringMatching(/^-one\n\+two$/m) }),
      expect.objectContaining({ path: "gone.ts", kind: "text-diff", text: expect.stringMatching(/^-one$/m) }),
      { path: "image.bin", kind: "no-diff", reason: "binary" },
      { path: "marked.ts", kind: "no-diff", reason: "unchanged" },
      { path: "same.ts", kind: "no-diff", reason: "unchanged" },
    ]);
  });
});
