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
import { contextPacketPage } from "../../../../src/core/context-packet-projection";
import type { ContextPacket } from "../../../../src/core/context-packets";
import { CROSSING_IMPORTS_SECTION } from "../../../../src/core/crossing-imports";
import { frozenSourceFile } from "../../../../src/core/frozen-source-file";
import { REVIEWER_PROTOCOL_V6 } from "../../../../src/core/reviewer-contract";
import { classifyScope } from "../../../../src/core/scope-classification";
import type { StandaloneReviewKind } from "../../../../src/core/standalone-review-kinds";
import { deriveChangedPaths, type CanonicalChangedPaths } from "../../../../src/handlers/helpers/programs/changed-paths";
import { frozenScopeDiff, frozenScopeFile, frozenScopeFiles, standalonePackets, standaloneReadCoverageStart } from "../../../../src/handlers/helpers/programs/standalone-requests";
import { parseCanonicalRepositoryRoot } from "../../../../src/utils/workspace-digest";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, headOf, write } from "../../../fixtures/git-repository";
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

describe("the imports that leave a part of a change (ADR-0219)", () => {
  /** The packets of a review of `scope`; `holding` replaces the files the change is said to hold. */
  const packetsOf = (kind: StandaloneReviewKind, scope: readonly string[], holding: Partial<CanonicalChangedPaths> = {}) => {
    const changed = deriveChangedPaths();
    return standalonePackets("review-1", classifyScope(kind, scope, new Set(), 0), scope, { ...changed.authority, ...holding }, REVIEWER_PROTOCOL_V6,
      standaloneReadCoverageStart(kind, changed, scope), kind === "fix" ? { label: "fix-review-lens", text: "lens" } : undefined).packets;
  };
  const commit = (message: string) => {
    git(repository, ["add", "-A"]);
    git(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message]);
  };
  const labelsOf = (packet: ContextPacket) => packet.fixedContext.map(({ label }) => label);
  const crossingOf = (packet: ContextPacket) => packet.fixedContext.filter(({ label }) => label === CROSSING_IMPORTS_SECTION)
    .map(({ bytes }) => Buffer.from(bytes).toString("utf8")).join();
  /** A branch that changed in.ts, out.ts and user.ts, each committed. */
  const branch = () => {
    git(repository, ["branch", "-M", "main"]);
    git(repository, ["checkout", "-qb", "work"]);
    write(repository, "tsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }');
    write(repository, "in.ts", 'import { open } from "./out";\nexport const lease = open;\n');
    write(repository, "out.ts", "export const open = 1;\n");
    write(repository, "user.ts", 'import { lease } from "@/in";\n');
    commit("change");
  };

  it("are in every reviewer's packet, both attempts, and a page of the reader shows them whole", () => {
    branch();
    const packets = packetsOf("all", ["in.ts"]);
    const text = crossingOf(packets[0]);
    expect(text).toContain("- `out.ts`\n  - imported by `in.ts`: open\n- `user.ts`\n  - imports `in.ts`: lease\n");
    expect(packets.length).toBeGreaterThan(2);
    for (const packet of packets) {
      expect(crossingOf(packet)).toBe(text);
      expect(contextPacketPage(packet, { kind: "section", label: CROSSING_IMPORTS_SECTION, offset: 0, limit: 4096 }))
        .toEqual({ ok: true, value: { offset: 0, nextOffset: null, totalUnits: text.length, text } });
    }
  });

  it("are read from the frozen files and the packet's commit, never from the worktree outside the scope", () => {
    branch();
    write(repository, "in.ts", 'import { close } from "./out";\nexport const lease = close;\n');
    write(repository, "user.ts", 'import { later } from "./in";\n');
    write(repository, "new.ts", 'import { later } from "./in";\n');
    write(repository, "tsconfig.json", "{");
    const text = crossingOf(packetsOf("code", ["in.ts"])[0]);
    expect(text).toContain("- `out.ts`\n  - imported by `in.ts`: close\n- `user.ts`\n  - imports `in.ts`: lease\n");
    expect(text).toContain("the uncommitted changes to 3 files outside this scope.");
    expect(text).not.toContain("later");
  });

  it("count a file that is no text among those whose imports are not known", () => {
    branch();
    writeFileSync("user.ts", BINARY);
    commit("no text");
    expect(crossingOf(packetsOf("code", ["in.ts"])[0])).toContain("1 file Loom could not read in full, 1 file of kinds");
  });

  it("follow a committed symlink to a config, and say of a file in scope what a config that leads in a circle keeps unknown", () => {
    branch();
    write(repository, "config/base.json", '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }');
    rmSync("tsconfig.json");
    symlinkSync("config/base.json", "tsconfig.json");
    write(repository, "in.ts", 'import { open } from "@/out";\n');
    commit("a linked config");
    expect(crossingOf(packetsOf("code", ["in.ts"])[0])).toContain("- `out.ts`\n  - imported by `in.ts`: open\n- `user.ts`\n  - imports `in.ts`: lease\n");
    rmSync("tsconfig.json");
    symlinkSync("tsconfig.json", "tsconfig.json");
    commit("a config that is itself");
    expect(crossingOf(packetsOf("code", ["in.ts"])[0]))
      .toContain('- `in.ts`: "its import aliases are unknown: tsconfig.json cannot be read: it leads through more symlinks than can be followed"\n');
  });

  it("are in no packet of a review of the whole change, whose bytes stay what they were", () => {
    branch();
    const scope = ["in.ts", "out.ts", "tsconfig.json", "user.ts"];
    const whole = packetsOf("all", scope);
    expect(new Set(whole.flatMap(labelsOf))).toEqual(new Set([
      "standalone-review-authority", "standalone-frozen-source", "standalone-frozen-diff", "reviewer-payload-schema", "reviewer-impact-rubric",
    ]));
    const ofNoChange = packetsOf("all", scope, { committed: [] });
    expect(whole.map(({ digest }) => digest)).toEqual(ofNoChange.map(({ digest }) => digest));
  });

  it("add one section and leave every other as it is, what must be read included", () => {
    branch();
    const without = packetsOf("code", ["in.ts"], { committed: ["in.ts"] })[0];
    const packet = packetsOf("code", ["in.ts"])[0];
    expect(packet.fixedContext.filter(({ label }) => label !== CROSSING_IMPORTS_SECTION)).toEqual(without.fixedContext);
    expect(packet.fixedContext).toHaveLength(without.fixedContext.length + 1);
  });

  it.each(["fix", "plan-design"] as const)("are not in a %s review's packets, whatever its scope leaves out", (kind) => {
    branch();
    expect(packetsOf(kind, ["in.ts"]).flatMap(labelsOf)).not.toContain(CROSSING_IMPORTS_SECTION);
  });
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
    const packets = standalonePackets("review-1", classifyScope("code", scope, new Set(), 0), scope, deriveChangedPaths().authority, REVIEWER_PROTOCOL_V6, since());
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
