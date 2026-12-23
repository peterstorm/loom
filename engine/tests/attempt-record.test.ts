/**
 * Loom's record of whose worktree it is (ADR-0167), against real repositories:
 * it is Git's directory for the worktree that carries it, so neither Git's lock
 * nor the worktree's own files have a say.
 */
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { linkedWorktreeAt, linkedWorktrees, orAbsent, recordAttempt, recordedAttempt, recordedAttempts, type LinkedWorktree } from "../src/attempt-record";
import { attemptGraphAt, type AttemptName } from "../src/core/attempt-name";
import { CanonicalTaskGraphPath } from "../src/core/implementation-sidecar-scope";
import { attemptDigest } from "./fixtures/attempt-code-root";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";
import { committedRepository, git, MAIN_TREE_LAYOUTS, repositoryLaidOut } from "./fixtures/git-repository";

const repository = (): string => committedRepository(realpathSync(canonicalTempDir("loom-attempt-record-")), { "src/a.ts": "a\n" });
const linked = (root: string, name: string): string => {
  const path = join(root, ".trees", name);
  git(root, ["worktree", "add", "--quiet", "--detach", path]);
  return path;
};
const attempt = (digit: string): AttemptName => ({
  graph: attemptGraphAt(CanonicalTaskGraphPath("/repo/.claude/state/active_task_graph.json")),
  authorityDigest: attemptDigest(digit),
});
const admin = (root: string, worktree: string): string => join(root, ".git", "worktrees", basename(worktree));
const described = (root: string, worktree: string): LinkedWorktree => ({ root: worktree, admin: admin(root, worktree), shared: join(root, ".git") });

describe("orAbsent", () => {
  const thrown = (code: string) => () => { throw Object.assign(new Error(code), { code }); };

  it.each(["ENOENT", "ENOTDIR"])("answers null for %s", (code) => { expect(orAbsent(thrown(code))).toBeNull(); });

  it("answers what was read, and throws every other fault", () => {
    expect(orAbsent(() => "text")).toBe("text");
    expect(() => orAbsent(thrown("EACCES"))).toThrow("EACCES");
    expect(() => orAbsent(() => { throw null; })).toThrow();
  });
});

describe("a linked worktree", () => {
  it("is found from its root and from any directory in it, there or not", () => {
    const root = repository();
    const tree = linked(root, "one");
    for (const directory of [tree, join(tree, "src"), join(tree, "not", "made", "yet"), join(tree, "src", "a.ts", "under-a-file")]) {
      expect(linkedWorktreeAt(directory)).toMatchObject(described(root, tree));
    }
  });

  it("is none in a main tree, outside Git, and behind a .git file that names nothing", () => {
    const root = repository();
    expect(linkedWorktreeAt(root)).toBeNull();
    expect(linkedWorktreeAt(join(root, "src"))).toBeNull();
    expect(linkedWorktreeAt("/")).toBeNull();
    const broken = join(root, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), "not a pointer\n");
    expect([linkedWorktreeAt(broken), recordedAttempts(broken).size]).toEqual([null, 0]);
  });

  it("is listed for every linked worktree, passing over an entry Git left without a root", () => {
    const root = repository();
    expect(linkedWorktrees(join(root, ".git"))).toEqual([]);
    const [one, two] = [linked(root, "one"), linked(root, "two")];
    mkdirSync(join(root, ".git", "worktrees", "half-made"));
    expect([...linkedWorktrees(join(root, ".git"))].sort((left, right) => left.root.localeCompare(right.root)))
      .toEqual([described(root, one), described(root, two)]);
  });
});

describe("the record", () => {
  it("names each worktree's attempt, read from the main tree and from any linked one", () => {
    const root = repository();
    const [one, two, other] = [linked(root, "one"), linked(root, "two"), linked(root, "other")];
    recordAttempt(one, attempt("1"));
    recordAttempt(join(two, "src"), attempt("2"));
    const recorded = new Map([[one, attempt("1")], [two, attempt("2")]]);
    for (const from of [root, one, other]) expect(recordedAttempts(from)).toEqual(recorded);
    expect(recordedAttempt(admin(root, one))).toEqual(attempt("1"));
    expect(recordedAttempt(admin(root, other))).toBeNull();
  });

  it.each(MAIN_TREE_LAYOUTS)("is read from the main tree wherever its Git directory is: %s", (layout) => {
    const root = repositoryLaidOut(layout, canonicalTempDir("loom-attempt-layout-"), { "src/a.ts": "a\n" });
    const tree = linked(root, "one");
    recordAttempt(tree, attempt("1"));
    for (const from of [root, join(root, "src"), tree]) expect(recordedAttempts(from)).toEqual(new Map([[tree, attempt("1")]]));
    expect(() => recordAttempt(root, attempt("2"))).toThrow(`${root} is not a linked worktree`);
  });

  it("survives unlocking and the loss of the worktree's files, and goes away with the worktree", () => {
    const root = repository();
    const tree = linked(root, "one");
    recordAttempt(tree, attempt("1"));
    git(root, ["worktree", "lock", tree]);
    git(root, ["worktree", "unlock", tree]);
    rmSync(tree, { recursive: true });
    expect(recordedAttempts(root)).toEqual(new Map([[tree, attempt("1")]]));
    git(root, ["worktree", "prune"]);
    expect([recordedAttempts(root).size, existsSync(admin(root, tree))]).toEqual([0, false]);
  });

  it("is replaced by a later one, and names nobody when it does not read as one", () => {
    const root = repository();
    const tree = linked(root, "one");
    recordAttempt(tree, attempt("1"));
    recordAttempt(tree, attempt("2"));
    expect(recordedAttempt(admin(root, tree))).toEqual(attempt("2"));
    writeFileSync(join(admin(root, tree), "loom-attempt"), "someone's note\n");
    expect(recordedAttempt(admin(root, tree))).toBeNull();
  });

  it("is not written for a main tree, and throws when it is there and cannot be read", () => {
    const root = repository();
    expect(() => recordAttempt(root, attempt("1"))).toThrow(`${root} is not a linked worktree`);
    const tree = linked(root, "one");
    recordAttempt(tree, attempt("1"));
    chmodSync(join(admin(root, tree), "loom-attempt"), 0o000);
    expect(() => recordedAttempts(root)).toThrow("EACCES");
  });
});
