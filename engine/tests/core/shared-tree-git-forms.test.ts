/**
 * The forms the shared-tree Git rule allows, run by Git itself (ADR-0221,
 * loom#590): each one leaves the index, HEAD, the existing branches, tags and
 * notes, the stash, the reflogs, the configuration and the files of a scratch
 * repository as they were.
 *
 * The rule once held a list of subcommand names that were taken to read, and
 * two of them also write. So here every subcommand whose judgment lets some
 * form through, by its declared class, has forms that are run or a stated
 * reason not to run it. The last test shows that the comparison sees a write.
 *
 * The judgments were read from Git 2.56. An older Git lacks some subcommands
 * and refuses some forms: those are reported as skipped, never as passed.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { GIT_SUBCOMMAND_JUDGMENTS, gitEffect } from "../../src/core/shared-tree-git";

type Form = Readonly<{ command: string; stdin?: string; status?: number }>;

/** Forms the guard lets through, by subcommand. `OUT` is a directory outside the repository. */
const FORMS: Readonly<Record<string, readonly (string | Form)[]>> = {
  add: ["add -n .", "add --dry-run --all"],
  annotate: ["annotate a.txt"],
  apply: ["apply --check OUT/x.patch", "apply --stat OUT/x.patch"],
  archive: ["archive -o OUT/a.tar HEAD"],
  bisect: [{ command: "bisect help", status: 129 }],
  blame: ["blame a.txt"],
  branch: ["branch", "branch -a -v", "branch --show-current", "branch --merged main", "branch new-branch"],
  bugreport: ["bugreport -o OUT --no-suffix"],
  bundle: ["bundle create OUT/b.bundle main", "bundle verify OUT/b.bundle", "bundle list-heads OUT/b.bundle", "bundle unbundle OUT/b.bundle"],
  "cat-file": ["cat-file -p HEAD"],
  "check-attr": ["check-attr -a a.txt"],
  "check-ignore": [{ command: "check-ignore a.txt", status: 1 }],
  "check-mailmap": ["check-mailmap a<a@example.com>"],
  "check-ref-format": ["check-ref-format refs/heads/x"],
  cherry: ["cherry main side"],
  clean: ["clean -n", "clean -nd", "clean -dxn"],
  clone: ["clone -q . OUT/clone"],
  column: [{ command: "column --mode=column", stdin: "a\nb\n" }],
  "commit-graph": ["commit-graph write --reachable", "commit-graph verify"],
  "commit-tree": ["commit-tree HEAD^{tree} -p HEAD -m x"],
  config: ["config user.name", "config --get user.name", "config --null --get-regexp ^user", "config list", "config get user.name", "config -l", "config --local user.name", "config --type=path --get user.name", "config --type path --get user.name", "config --path --get user.name", "config --default x --get user.name", "config -f .git/config --list"],
  "count-objects": ["count-objects -v"],
  describe: ["describe --tags"],
  diagnose: ["diagnose -o OUT -s x"],
  diff: ["diff", "diff --cached", "diff --output=OUT/d.patch"],
  "diff-files": [{ command: "diff-files" }],
  "diff-index": ["diff-index HEAD"],
  "diff-tree": ["diff-tree HEAD"],
  difftool: ["difftool --tool-help"],
  "fast-export": ["fast-export --all"],
  fetch: ["fetch", "fetch -q --tags origin", "fetch --all --prune", "fetch origin main", "fetch origin main:", "fetch . side", "fetch origin +refs/heads/*:refs/remotes/origin/*"],
  "fetch-pack": ["fetch-pack OUT/../origin.git refs/heads/main"],
  "fmt-merge-msg": [{ command: "fmt-merge-msg", stdin: "" }],
  "for-each-ref": ["for-each-ref"],
  "format-patch": ["format-patch -1 -o OUT HEAD"],
  fsck: ["fsck", "fsck --lost-found"],
  "fsck-objects": ["fsck-objects"],
  "get-tar-commit-id": [{ command: "get-tar-commit-id", stdin: "x", status: 128 }],
  grep: ["grep -n one"],
  "hash-object": ["hash-object -w a.txt"],
  help: ["help -a"],
  hook: [{ command: "hook list pre-commit", status: 1 }],
  "index-pack": ["index-pack --index-version=2 -o OUT/p.idx OUT/p.pack"],
  init: ["init -q", "init -q -b other", "init -q --bare OUT/bare"],
  "init-db": ["init-db -q"],
  "interpret-trailers": [{ command: "interpret-trailers --parse", stdin: "x\n\nA: b\n" }],
  "last-modified": ["last-modified"],
  log: ["log --oneline -5", "log -g"],
  "ls-files": ["ls-files -s"],
  "ls-remote": ["ls-remote origin"],
  "ls-tree": ["ls-tree HEAD"],
  mailinfo: [{ command: "mailinfo OUT/msg OUT/patch", stdin: "From: a <a@example.com>\nSubject: x\n\ny\n" }],
  mailsplit: [{ command: "mailsplit -oOUT", stdin: "From a Mon Sep 17 00:00:00 2001\nFrom: a <a@example.com>\nSubject: x\n\ny\n" }],
  maintenance: ["maintenance is-needed"],
  "merge-base": ["merge-base main side"],
  "merge-file": ["merge-file -p OUT/one OUT/one OUT/one"],
  "merge-tree": ["merge-tree main side"],
  mktree: [{ command: "mktree", stdin: "" }],
  "multi-pack-index": ["multi-pack-index write", "multi-pack-index verify", "multi-pack-index expire", "multi-pack-index repack"],
  mv: ["mv -n a.txt z.txt"],
  "name-rev": ["name-rev HEAD"],
  notes: ["notes", "notes list", "notes show", "notes get-ref"],
  "pack-objects": [{ command: "pack-objects --all OUT/pack", stdin: "" }],
  "pack-refs": ["pack-refs --all"],
  "patch-id": [{ command: "patch-id", stdin: "" }],
  prune: ["prune -n"],
  "prune-packed": ["prune-packed"],
  push: ["push -q origin main", "push --tags origin", "push -n origin main"],
  "range-diff": ["range-diff main~1..main main~1..main"],
  reflog: ["reflog", "reflog show main", "reflog main", "reflog -n 5", "reflog --all", "reflog exists HEAD", "reflog list"],
  refs: ["refs list", "refs exists refs/heads/main", "refs verify", "refs optimize"],
  remote: ["remote", "remote -v", "remote show origin", "remote -v show", "remote get-url origin", "remote update", "remote prune origin"],
  repack: ["repack", "repack -a"],
  replace: ["replace", "replace -l", "replace --list v*", "replace --format=long -l", "replace --format long --list"],
  repo: ["repo info --all", "repo structure"],
  "request-pull": ["request-pull main~1 OUT/../origin.git main"],
  rerere: ["rerere diff", "rerere status", "rerere remaining"],
  "rev-list": ["rev-list HEAD"],
  "rev-parse": ["rev-parse HEAD"],
  rm: ["rm -n --cached a.txt"],
  shortlog: ["shortlog HEAD"],
  show: ["show HEAD"],
  "show-branch": ["show-branch main side"],
  "show-index": [{ command: "show-index", stdin: "", status: 128 }],
  "show-ref": ["show-ref"],
  "sparse-checkout": [{ command: "sparse-checkout list", status: 128 }],
  stage: ["stage -n ."],
  stash: ["stash list", "stash show -p", "stash create"],
  status: ["status", "status --short"],
  stripspace: [{ command: "stripspace", stdin: "x \n" }],
  submodule: ["submodule", "submodule status", "submodule --quiet status", "submodule summary"],
  "symbolic-ref": ["symbolic-ref HEAD", "symbolic-ref --short -q HEAD"],
  tag: ["tag", "tag -l v*", "tag new-tag", "tag -a other-tag -m x"],
  "unpack-objects": [{ command: "unpack-objects -n -q", stdin: "", status: 128 }],
  "update-index": ["update-index -q --refresh"],
  "update-server-info": ["update-server-info"],
  "url-parse": ["url-parse https://example.com/x.git"],
  var: ["var GIT_AUTHOR_IDENT"],
  "verify-commit": [{ command: "verify-commit HEAD", status: 1 }],
  "verify-pack": [{ command: "verify-pack OUT/p.pack" }],
  "verify-tag": [{ command: "verify-tag v1", status: 1 }],
  version: ["version"],
  worktree: ["worktree list --porcelain"],
  "write-tree": ["write-tree"],
};

/** Subcommands let through in some form that this test does not run, and why. */
const NOT_RUN: Readonly<Record<string, string>> = {
  backfill: "needs a partial clone",
  credential: "asks a helper of the operator's",
  "credential-cache": "starts a daemon",
  "credential-store": "writes the operator's credential file",
  daemon: "serves until it is stopped",
  "diff-pairs": "needs NUL-separated input of another command",
  "format-rev": "is experimental and may be absent",
  instaweb: "starts a web server",
  mktag: "needs a tag object that passes fsck",
  "pack-redundant": "refuses to run since its deprecation",
  "send-email": "sends mail",
  "unpack-file": "writes a new temporary file into the directory it runs in",
  whatchanged: "refuses to run since its deprecation",
};

let root: string;
let known: ReadonlySet<string>;
let isListedVersion: boolean;

const repo = (): string => join(root, "repo");

const environment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_EDITOR: "true",
  GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com",
});

function run(words: readonly string[], stdin = ""): Readonly<{ status: number | null; output: string; error: string }> {
  const { status, stdout, stderr } = spawnSync("git", words, { cwd: repo(), env: environment(), input: stdin, encoding: "utf8" });
  return { status, output: stdout, error: stderr };
}

function git(...words: readonly string[]): string {
  const { status, output, error } = run(words);
  if (status !== 0) throw new Error(`git ${words.join(" ")}: ${error}`);
  return output.trim();
}

/** Every file below `directory` with its bytes. A path `skip` names is not read, nor is anything below it. */
function filesBelow(directory: string, skip: (path: string) => boolean): readonly string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry): readonly string[] => {
      const path = join(directory, entry.name);
      if (skip(path)) return [];
      if (entry.isDirectory()) return filesBelow(path, skip);
      return entry.isFile() ? [`${path}\n${readFileSync(path, "latin1")}`] : [];
    })
    .sort();
}

/** Git starts its maintenance detached after a fetch or a commit, and that repacks while a test reads. Turned off, only the form under test runs. */
function turnOffMaintenance(config: string): void {
  for (const [key, value] of [["gc.auto", "0"], ["gc.autoDetach", "false"], ["maintenance.auto", "false"]] as const) git("config", "--file", config, key, value);
}

/** What the rule protects: a name to a value, so a write is reported by what it changed. New branches and tags add names. */
function protectedState(): ReadonlyMap<string, string> {
  const refs = git("for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((line) => !line.startsWith("refs/remotes/"));
  return new Map<string, string>([
    ...refs.map((line) => line.split(" ") as [string, string]),
    ["HEAD", readFileSync(join(repo(), ".git", "HEAD"), "utf8")],
    ["index", git("ls-files", "--stage", "-v")],
    ["configuration", readFileSync(join(repo(), ".git", "config"), "utf8")],
    ["reflogs", filesBelow(join(repo(), ".git", "logs"), (path) => /refs\/remotes|new-branch/.test(path)).join("\n")],
    ["files", filesBelow(repo(), (path) => path === join(repo(), ".git")).join("\n")],
  ]);
}

/** The protected names whose value `after` no longer has. */
const changed = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): readonly string[] =>
  [...before].filter(([name, value]) => after.get(name) !== value).map(([name]) => name);

const wordsOf = (command: string): readonly string[] => command.replaceAll("OUT", join(root, "out")).split(" ");

beforeAll(() => {
  root = canonicalTempDir("loom-git-forms-");
  mkdirSync(repo());
  mkdirSync(join(root, "out"));
  git("init", "-q", "-b", "main");
  turnOffMaintenance(join(repo(), ".git", "config"));
  git("config", "user.name", "a");
  git("config", "user.email", "a@example.com");
  writeFileSync(join(repo(), "a.txt"), "one\n");
  writeFileSync(join(repo(), "b.txt"), "one\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("tag", "v1");
  writeFileSync(join(repo(), "a.txt"), "one\ntwo\n");
  git("commit", "-q", "-a", "-m", "second");
  git("branch", "side", "HEAD~1");
  git("notes", "add", "-m", "note");
  git("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  turnOffMaintenance(join(root, "origin.git", "config"));
  git("remote", "add", "origin", join(root, "origin.git"));
  git("push", "-q", "-u", "origin", "main");
  writeFileSync(join(repo(), "b.txt"), "stashed\n");
  git("stash");
  // A staged file, a changed one and one Git does not know: each is a sibling's half-written work.
  writeFileSync(join(repo(), "staged.txt"), "staged\n");
  git("add", "staged.txt");
  writeFileSync(join(repo(), "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo(), "new.txt"), "new\n");
  writeFileSync(join(root, "out", "one"), "one\n");
  writeFileSync(join(root, "out", "x.patch"), "--- /dev/null\n+++ b/z.txt\n@@ -0,0 +1 @@\n+z\n");
  const packed = run(["pack-objects", "-q", join(root, "out", "q")], `${git("rev-parse", "HEAD")}\n`).output.trim();
  writeFileSync(join(root, "out", "p.pack"), readFileSync(join(root, "out", `q-${packed}.pack`)));
  known = new Set(git("--list-cmds=main").split("\n"));
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(git("version")) ?? []).slice(1).map(Number);
  isListedVersion = major > 2 || (major === 2 && minor >= 56);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the forms the shared-tree Git rule allows leave the shared state alone", () => {
  it("runs, or says why it does not, every subcommand that has a form the guard lets through", () => {
    for (const [name, { kind }] of GIT_SUBCOMMAND_JUDGMENTS) {
      const letsSomeFormThrough = kind === "leaves" || kind === "by-words";
      expect([name in FORMS, name in NOT_RUN].filter(Boolean), name).toHaveLength(letsSomeFormThrough ? 1 : 0);
    }
  });

  it.for(Object.entries(FORMS))("git %s", ([name, forms], { skip }) => {
    // From the version the judgments were read from on, each subcommand must be there and each form must run.
    if (!known.has(name) && !isListedVersion) skip(`this Git has no ${name}`);
    const refusedByThisGit: string[] = [];
    for (const form of forms) {
      const { command, stdin, status = 0 }: Form = typeof form === "string" ? { command: form } : form;
      const words = wordsOf(command);
      expect(gitEffect(words), command).toEqual({ kind: "leaves" });
      const before = protectedState();
      const ran = run(words, stdin);
      if (isListedVersion) expect({ status: ran.status, error: ran.status === status ? "" : ran.error }, command).toEqual({ status, error: "" });
      else if (ran.status !== status) refusedByThisGit.push(command);
      expect(changed(before, protectedState()), command).toEqual([]);
    }
    if (refusedByThisGit.length > 0) skip(`this Git does not run: ${refusedByThisGit.join("; ")}`);
  });

  it("sees the writes: each of these is refused, and does change the state", () => {
    const writes: readonly (readonly [string, string])[] = [
      ["stash -m list", "refs/stash"],
      ["add new.txt", "index"],
      ["fetch . main:side", "refs/heads/side"],
      ["push . +main~1:refs/heads/side", "refs/heads/side"],
      ["tag -f v1 main", "refs/tags/v1"],
      ["config user.name b", "configuration"],
      ["notes remove", "refs/notes/commits"],
      ["reflog expire --expire=now --all", "reflogs"],
      ["checkout -q -- .", "files"],
      ["symbolic-ref HEAD refs/heads/side", "HEAD"],
      ["config --type=bool user.name true", "configuration"],
      ["fetch -q --prune --prune-tags origin", "refs/tags/unpushed"],
    ];
    git("tag", "unpushed");
    writeFileSync(join(repo(), "a.txt"), "one\ntwo\nthree\n");
    for (const [command, name] of writes) {
      const words = wordsOf(command);
      expect(gitEffect(words).kind, command).toBe("writes");
      if (command.startsWith("checkout")) writeFileSync(join(repo(), "b.txt"), "changed\n");
      const before = protectedState();
      const { error } = run(words);
      expect(changed(before, protectedState()), `${command}: ${error}`).toContain(name);
    }
  });
});
