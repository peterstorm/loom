/**
 * The scope a standalone review freezes from a worktree at its start: every
 * scoped file as the exact bytes it held, a deleted one as absent, and the
 * diff each reviewer must read taken from those same bytes against the
 * baseline's.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { frozenSourceFile } from "../../../../src/core/frozen-source-file";
import { REVIEWER_PROTOCOL_V6 } from "../../../../src/core/reviewer-contract";
import { classifyScope } from "../../../../src/core/scope-classification";
import { deriveChangedPaths } from "../../../../src/handlers/helpers/programs/changed-paths";
import { frozenScopeDiff, frozenScopeFile, frozenScopeFiles, standalonePackets, standaloneReadCoverageStart } from "../../../../src/handlers/helpers/programs/standalone-requests";
import { parseCanonicalRepositoryRoot } from "../../../../src/utils/workspace-digest";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, headOf } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";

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

/** A review of what changed since HEAD; `whole` names the scoped files that did not. */
const since = (...whole: readonly string[]) => ({ obligation: "baseline-diff", baselineRevision: headOf(repository), whole }) as const;

describe("the frozen scope of a standalone review", () => {
  it("holds each file's exact worktree bytes, and a file that does not exist as absent", () => {
    rmSync("gone.ts");
    expect(frozenScopeFiles(["gone.ts", "image.bin", "marked.ts"])).toEqual([
      frozenSourceFile("gone.ts", null), frozenSourceFile("image.bin", BINARY), frozenSourceFile("marked.ts", Buffer.from("\ufeffone\n")),
    ]);
  });

  it("freezes nothing when a path cannot be read as a file, rather than calling it absent", () => {
    mkdirSync("directory");
    symlinkSync("same.ts", "link.ts");
    symlinkSync(".", "around");
    execFileSync("mkfifo", ["pipe"]);
    expect(() => frozenScopeFiles(["same.ts", "directory"])).toThrow("no review can read directory: it is a directory");
    expect(() => frozenScopeFiles(["directory"], since())).toThrow("no review can read directory: it is a directory");
    expect(() => frozenScopeFiles(["directory"], { obligation: "whole-document" })).toThrow("it is a directory");
    expect(() => frozenScopeFiles(["link.ts"], since())).toThrow("no review can read link.ts: it is a symlink");
    expect(() => frozenScopeFiles(["pipe"], since())).toThrow("no review can read pipe: it is not a regular file");
    expect(() => frozenScopeFiles(["around/same.ts"], since())).toThrow("no review can read around/same.ts: ");
  });

  it("holds a changed file as absent once a directory has its place, or its directory's place went to a file", () => {
    rmSync("gone.ts");
    mkdirSync("gone.ts");
    writeFileSync("gone.ts/inner.ts", "two\n");
    expect(frozenScopeFiles(["gone.ts", "same.ts/inner.ts"], since())).toEqual([frozenSourceFile("gone.ts", null), frozenSourceFile("same.ts/inner.ts", null)]);
    const scope = ["gone.ts", "same.ts"];
    const packets = standalonePackets("review-1", classifyScope("code", scope, new Set(), 0), scope, headOf(repository), REVIEWER_PROTOCOL_V6, since());
    expect(packets.scopeSafety).toEqual([{ path: "gone.ts", status: "absent" }, { path: "same.ts", status: "safe" }]);
    expect(packets.frozenDiff?.files.map(({ path, kind }) => [path, kind])).toEqual([["gone.ts", "text-diff"], ["same.ts", "no-diff"]]);
  });

  it("refuses a submodule that took a file's place", () => {
    rmSync("gone.ts");
    mkdirSync("gone.ts");
    git(repository, ["update-index", "--cacheinfo", `160000,${"a".repeat(40)},gone.ts`]);
    expect(() => frozenScopeFiles(["gone.ts"], since())).toThrow("no review can read gone.ts: it is a submodule");
    process.chdir(previousCwd);
    expect(frozenScopeFile("gone.ts", since(), value(parseCanonicalRepositoryRoot(repository)))).toEqual({ ok: false, error: "it is a submodule" });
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
