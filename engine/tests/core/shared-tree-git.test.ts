/**
 * An implementation attempt runs no Git command that changes this project's
 * index, HEAD, branches, stash or files (ADR-0221, loom#590).
 *
 * - `gitEffect` reads one invocation: it leaves the repository's shared state
 *   alone, writes it, or cannot be read as either. Every subcommand the guard
 *   knows has one judgment of its words; a name it does not know may be an
 *   alias, so it is unread, never harmless. That the reading forms do read is
 *   proved against Git itself in `shared-tree-git-forms.test.ts`;
 * - `decideSharedTreeGit` judges a command line: a write is refused in this
 *   project's repository and where the repository cannot be told, and allowed
 *   in another one. A script file is refused only for a certain write, in this
 *   project's repository or one that could not be observed;
 * - the commands are the ones the subagent authority guard's own line walk
 *   finds, so wrappers, `bash -c`, substitutions, scripts and `cd` are read
 *   once, there.
 */

import fc from "fast-check";
import { isAbsolute, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import {
  gitInvocations,
  LEXICAL_FILESYSTEM,
  parseInheritedEnvironment,
  type ProtectedPathContext,
} from "../../src/core/subagent-authority";
import {
  decideSharedTreeGit,
  gitEffect,
  sharedTreeGitRefusal,
  type Repository,
} from "../../src/core/shared-tree-git";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";

const PROJECT = "/work/shop";
const OTHER = "/work/fixture";

const context = (overrides: Partial<ProtectedPathContext> = {}): ProtectedPathContext => ({
  cwd: PROJECT,
  home: "/home/u",
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  typedScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
  ...overrides,
});

/** The project is everything under PROJECT; a path the guard could not place would be relative, which is a defect. */
const repositoryAt = (directory: string): Repository => {
  if (!isAbsolute(directory)) throw new Error(`asked about a relative directory ${directory}`);
  return { kind: `${normalize(directory)}/`.startsWith(`${PROJECT}/`) ? "project" : "elsewhere" };
};

const decide = (command: string, overrides: Partial<ProtectedPathContext> = {}) =>
  decideSharedTreeGit(command, context(overrides), repositoryAt);

/** What the decision says in one word. */
const verdict = (command: string, overrides: Partial<ProtectedPathContext> = {}): "allowed" | "project" | "unknown" | "unobserved" | "unread-line" => {
  const write = decide(command, overrides);
  return write === null ? "allowed" : write.repository?.kind ?? "unread-line";
};

const scripted = (files: Readonly<Record<string, string>>): Partial<ProtectedPathContext> => ({
  filesystem: {
    canonicalize: (path) => path,
    readScript: (path) => {
      const text = files[path];
      return text === undefined ? { kind: "unreadable", reason: "no such file" } : { kind: "text", text };
    },
  },
});

const words = (command: string): readonly string[] => command.split(" ");
const effect = (command: string) => gitEffect(words(command)).kind;

describe("gitEffect: what one invocation does to the shared index, HEAD, branches, stash and files", () => {
  it.each([
    "add src/a.ts", "stage .", "commit -m x", "stash", "stash push -m x", "stash pop", "stash drop", "stash clear",
    "checkout -- src/a.ts", "checkout -b topic", "switch main", "reset", "reset --hard HEAD", "clean -fd", "restore src/a.ts",
    "restore --staged src/a.ts", "merge topic", "merge --abort", "rebase main", "cherry-pick abc", "revert abc", "pull", "am x.mbox",
    "apply --index x.patch", "apply --cached x.patch", "apply --3way x.patch", "apply -3 x.patch", "apply -N x.patch",
    "rm src/a.ts", "rm --cached src/a.ts", "mv a b", "update-index --assume-unchanged a", "update-ref refs/heads/x abc", "read-tree HEAD",
    "symbolic-ref HEAD refs/heads/x", "symbolic-ref -- HEAD refs/heads/x", "checkout -h main", "symbolic-ref --delete X", "symbolic-ref -m why HEAD refs/heads/x",
    "branch -d x", "branch -D x", "branch -m a b", "branch -M a b", "branch -f x HEAD", "branch --delete x", "branch --mov a b", "branch --force x",
    "branch --delete-merged x", "branch -u origin/x", "branch --set-upstream-to=origin/x", "branch --unset-upstream", "branch --edit-description",
    "worktree add ../x", "worktree remove ../x", "worktree move a b", "worktree prune", "worktree unlock x",
    "checkout-index -a -f", "filter-branch --all", "fast-import", "bisect start", "sparse-checkout set src", "submodule update", "submodule --quiet update",
    "-C /x -c user.name=u commit -m x", "--no-pager add .", "--git-dir /x/.git --work-tree=/x add .",
  ])("writes: git %s", (command) => {
    expect(effect(command)).toBe("writes");
  });

  it.each([
    "refs update refs/heads/main abc", "refs delete refs/heads/x", "refs rename refs/heads/a refs/heads/b", "refs create refs/heads/x abc", "refs migrate --ref-format=reftable",
    "reflog drop --all", "reflog delete stash@{0}", "reflog expire --expire=now --all", "reflog write refs/heads/x a b why",
    "gc", "gc --prune=now", "prune", "prune --expire now", "repack -a -d", "repack -ad", "maintenance run", "maintenance start",
    "tag -d v1", "tag --delete v1", "tag -f v1", "tag -af v1 -m x", "notes add -m x", "notes remove", "notes --ref list add -m x",
    "config user.name me", "config --unset user.name", "config set core.bare true", "config --file --list core.bare true", "config edit", "config -e", "config --global core.bare true",
    "remote add o u", "remote remove o", "remote -v rename o p", "remote set-url o u", "remote set-head o -a",
    "init --separate-git-dir=/x", "init --template /x", "init-db --separate-git-dir /x", "daemon --enable=receive-pack", "rerere", "rerere clear",
    "stash -m list", "stash --message list", "stash -q list", "stash export --to-ref refs/x",
    "repack --drop-filtered", "init --shared", "tag --force v1", "apply --intent-to-add x.patch",
    "replace a b", "replace -d a", "replace --graft a b", "replace --convert-graft-file", "replace --edit a", "replace -f a b", "replace --format=short a b",
    "config --type=bool core.bare true", "config --type bool core.bare true", "config --bool core.bare true", "config --default x core.bare true",
    "config --type --get core.bare true", "config --file x core.bare true", "config -f x --unset core.bare", "config --types bool --get core.bare",
  ])("writes, though the same subcommand also has a form that reads: git %s", (command) => {
    expect(effect(command)).toBe("writes");
  });

  it.each([
    "fetch origin main:topic", "fetch origin +main:topic", "fetch . main:topic", "fetch . -- main:topic", "fetch -u origin main", "fetch --update-head-ok origin", "fetch -f origin",
    "fetch --force origin", "fetch --prune --prune-tags origin", "fetch --prune-tags", "fetch -p -P", "fetch -pP", "fetch --refmap=x origin main", "fetch --stdin origin", "fetch --depth 1 origin a:refs/heads/a", "fetch origin a:refs/remotes", "fetch --set-upstream origin main",
    "push . HEAD:main", "push .", "push -q . main", "push -q ../shop main", "push ../shop main", "push /work/shop main", "push file:///work/shop main", "push ~/shop main", "push x/y main",
    "push origin HEAD:main", "push origin :main", "push origin +main", "push -f", "push --force-with-lease origin", "push --delete origin x", "push --mirror", "push -u origin x",
    "push --repo=/work/shop", "push ext::sh main", "send-pack . main",
  ])("writes a branch or a remote by its refspec, its options or where it leads: git %s", (command) => {
    expect(effect(command)).toBe("writes");
  });

  it.each([
    "for-each-repo --config=x stash", "hook run pre-commit", "hook run --to-stdin=x pre-push", "difftool -x cmd", "difftool -yx cmd", "difftool --extcmd=cmd", "grep -Ocmd x",
    "grep --open-files-in-pager=cmd x", "ls-remote --upload-pack=cmd .", "ls-remote --exec=cmd .", "ls-remote -u cmd .", "fetch --upload-pack=cmd . main", "fetch --upload-pack cmd . main", "archive --remote=. --exec=cmd HEAD", "clone -u cmd a b", "clone --upload-pack cmd a b", "fetch-pack --exec=cmd . x",
  ])("is unread where it runs a command of its own that the guard does not read: git %s", (command) => {
    expect(effect(command)).toBe("unread");
  });

  it.each([
    "refs list", "refs exists refs/heads/x", "refs verify", "refs optimize", "reflog show main", "reflog main", "reflog -n 5", "reflog --all", "reflog exists HEAD", "reflog list",
    "prune -n", "repack", "repack -a", "maintenance is-needed", "tag", "tag -l v*", "tag -a v1 -m x", "tag -v v1", "notes", "notes list", "notes get-ref",
    "config --get user.name", "config --global --get user.name", "config --null --get-regexp ^remote", "config list", "config get user.name", "config -l", "config --local user.name",
    "config --type=bool --get core.bare", "config --type bool --get core.bare", "config --bool --get core.bare", "config --type=bool core.bare", "config --no-type --get core.bare",
    "config --default=x --get core.bare", "config --default x --get core.bare", "config -f x --get core.bare", "config --file=x --list", "config --blob HEAD:x -l",
    "replace", "replace -l", "replace --list x*", "replace --format=long -l", "replace --format long --list", "fetch --prune",
    "remote", "remote show origin", "remote -v show", "remote get-url origin", "remote update", "init -q -b main x", "init --bare x", "daemon", "rerere diff", "hook list pre-commit",
    "fetch", "fetch -q --tags origin", "fetch --all --prune", "fetch origin main", "fetch origin main:", "fetch https://x.org/y.git main", "fetch git@x.org:y.git main",
    "fetch --depth 1 https://x.org/y.git", "fetch origin +refs/heads/*:refs/remotes/origin/*", "fetch . main",
    "push", "push origin", "push -q origin main", "push --tags origin", "push git@x.org:y.git main", "push https://x.org/y.git main", "push ssh://x.org/y main",
    "grep -n -- x", "difftool -y", "ls-remote origin", "submodule --quiet status", "submodule --cached",
  ])("leaves, though the same subcommand also has a form that writes: git %s", (command) => {
    expect(effect(command)).toBe("leaves");
  });

  it.each([
    "status", "status --short", "diff --cached", "log --oneline -5", "show HEAD:src/a.ts", "ls-files", "rev-parse HEAD", "blame a", "grep -n x",
    "stash list", "stash show -p", "tag v1", "fetch origin", "config user.name", "remote -v", "init", "clone a b", "archive HEAD",
    "apply x.patch", "apply --check -p1 x.patch", "apply -C3 x.patch", "hash-object a", "cat-file -p HEAD", "merge-base a b", "merge-tree a b",
    "branch", "branch --show-current", "branch -a -v", "branch --merged main", "branch --format=x", "branch topic",
    "symbolic-ref HEAD", "symbolic-ref --short -q HEAD", "update-index -q --refresh", "worktree list --porcelain", "submodule status",
    "submodule", "bisect log", "sparse-checkout list", "reflog", "notes show", "help commit", "commit --help", "add -h",
    "clean -n", "clean -nd", "clean -dxn", "clean --dry-run -d", "add -n .", "add --dry-run --all", "rm -n a", "mv -n a b",
    "--version", "--help", "--help commit", "--exec-path", "-C /x status", "--no-pager -C /x log",
  ])("leaves: git %s", (command) => {
    expect(effect(command)).toBe("leaves");
  });

  it.each([
    ["clean -f -e -n", "`-e` takes the next word as its value, so this removes files"],
    ["clean -n --no-dry-run -f", "the last word wins"],
    ["clean -f -- -n", "a word after `--` is a path"],
    ["commit -n -m x", "`-n` is --no-verify to commit"],
    ["add -p", "interactive staging"],
  ])("a dry run is one only when Git reads it as one: git %s writes (%s)", (command) => {
    expect(effect(command)).toBe("writes");
  });

  it("is unread for a subcommand that is not Git's own, one the shell completes, and none at all", () => {
    expect(gitEffect(["ci", "-m", "x"])).toEqual({ kind: "unread", cause: "unknown-name", subcommand: "ci" });
    expect(gitEffect([null, "x"])).toEqual({ kind: "unread", cause: "no-name" });
    expect(gitEffect(["--no-pager", null])).toEqual({ kind: "unread", cause: "no-name" });
  });

  it("leaves everything alone when no subcommand is given: Git prints its usage", () => {
    expect(gitEffect([])).toEqual({ kind: "leaves" });
    expect(gitEffect(["-C", "/x"])).toEqual({ kind: "leaves" });
  });

  it.each([
    "send-email --sendmail-cmd=x a.patch", "send-email --to-cmd x a.patch", "send-email --cc-cmd=x a.patch", "send-email --header-cmd=x a.patch", "send-email --to-c x a.patch",
    "daemon --access-hook=x",
  ])("is unread when it is given a command to run: git %s", (command) => {
    expect(gitEffect(words(command))).toEqual({ kind: "unread", cause: "runs-command", subcommand: words(command)[0] });
  });

  it("does not take a whole option of send-email for the start of one that names a command", () => {
    for (const command of ["send-email --to=a@x.org --cc a@x.org a.patch", "send-email --to a@x.org --cc=a@x.org a.patch"]) expect(effect(command)).toBe("leaves");
  });

  it("is unread when a word the shell completes may be the option that writes", () => {
    for (const subcommand of ["branch", "apply", "stash", "worktree", "symbolic-ref", "tag", "config", "fetch", "push", "refs", "reflog", "remote", "notes", "replace", "hook"]) {
      expect(gitEffect([subcommand, null]), subcommand).toEqual({ kind: "unread", cause: "form", subcommand });
    }
    // The value of an option is a word too: unquoted, the shell may complete it into several.
    expect(gitEffect(["config", "--type", null, "core.bare"]).kind).toBe("unread");
    expect(gitEffect(["apply", "--", null]).kind).toBe("leaves");
    expect(gitEffect(["log", null]).kind).toBe("leaves");
    expect(gitEffect(["grep", null]).kind).toBe("leaves");
    expect(gitEffect(["config", "--type", null, "core.bare", "true"]).kind).toBe("writes");
    expect(gitEffect(["replace", "-d", null]).kind).toBe("writes");
    expect(gitEffect(["branch", "-d", null]).kind).toBe("writes");
    expect(gitEffect(["fetch", "-u", null]).kind).toBe("writes");
    expect(gitEffect(["config", "user.name", null]).kind).toBe("writes");
  });

  it("reads no dry run off a line with a word it cannot read: that is unread, and without a dry run it still writes", () => {
    for (const subcommand of ["add", "clean", "rm", "mv", "prune"]) {
      expect(gitEffect([subcommand, "-n", null]), subcommand).toEqual({ kind: "unread", cause: "form", subcommand });
      expect(gitEffect([subcommand, null]).kind, subcommand).toBe("writes");
      expect(gitEffect([subcommand, "-n", "--", null]).kind, subcommand).toBe("leaves");
    }
  });

  it("no words after it make a subcommand that always writes read as one that does not", () => {
    const argument = fc.oneof(fc.constantFrom("--", "-n", "--dry-run", "-f", "list", "show", "x", "HEAD", "--all"), fc.constant(null));
    fc.assert(fc.property(fc.constantFrom("commit", "reset", "merge", "switch", "checkout", "restore", "gc"), fc.array(argument, { minLength: 2, maxLength: 4 }), (name, args) => {
      expect(gitEffect([name, ...args]).kind).toBe("writes");
    }));
  });

  it("more words after a form that writes do not make it one that leaves", () => {
    const writing = fc.constantFrom<readonly string[]>(
      ["stash"], ["branch", "-d"], ["tag", "-f"], ["reflog", "expire"], ["refs", "update"], ["config", "a.b", "c"], ["fetch", "o", "a:b"], ["push", "."], ["notes", "add"], ["remote", "add"], ["gc"],
    );
    const more = fc.array(fc.constantFrom("x", "a.b", "refs/remotes/o/a", "-q", "--all", "--"), { maxLength: 3 });
    fc.assert(fc.property(writing, more, ([name = "", ...args], extra) => {
      expect(gitEffect([name, ...args, ...extra]).kind).toBe("writes");
    }));
  });

  it("does not take a name every object has for a subcommand it knows", () => {
    for (const name of ["constructor", "toString", "__proto__"]) expect(gitEffect([name])).toEqual({ kind: "unread", cause: "unknown-name", subcommand: name });
  });

  it("no global option hides the subcommand after it", () => {
    const globals = fc.constantFrom<readonly string[]>(
      ["-C", "/x"], ["-c", "a.b=c"], ["--git-dir", "/x"], ["--git-dir=/x"], ["--work-tree", "/x"], ["--namespace", "n"], ["--no-pager"], ["-P"],
      ["--bare"], ["--literal-pathspecs"], ["--config-env", "a.b=C"], ["--attr-source", "HEAD"],
    );
    fc.assert(fc.property(fc.array(globals, { maxLength: 4 }), fc.constantFrom("commit", "status"), (before, subcommand) => {
      expect(gitEffect([...before.flat(), subcommand]).kind).toBe(subcommand === "commit" ? "writes" : "leaves");
    }));
  });
});

describe("decideSharedTreeGit: the project's own repository", () => {
  it("names the command, the Git subcommand and the repository it judged", () => {
    expect(decide("npm test && git add -A"))
      .toEqual({ segment: "git add -A", effect: { kind: "writes", subcommand: "add" }, repository: { kind: "project" } });
  });

  it.each([
    "git add .",
    "git commit -m 'feat: x'",
    "git stash && npm test; git stash pop",
    "cd src && git checkout -- a.ts",
    "git -C /work/shop/src reset",
    "git -C src -C .. reset",
    "/usr/bin/git add .",
    "sudo git add .",
    "FOO=1 env BAR=2 timeout 5 git add .",
    "bash -c 'git add .'",
    "eval \"git add .\"",
    "echo $(git stash)",
    "bash <<'EOF'\ngit add .\nEOF",
    "ls | xargs git add",
    "find . -name '*.ts' -exec git add {} \\;",
    "if true; then git add .; fi",
    "(git add .)",
    "{ git add .; }",
    "'git' \"add\" .",
    "g\\it a''dd .",
    "G=git; $G add .",
    "git add . 2>/dev/null",
    "git commit -m \"$(cat <<'EOF'\nfeat: x\nEOF\n)\"",
    "git --git-dir=/work/shop/.git --work-tree=/work/fixture add .",
    "cd /work/fixture && git --work-tree /work/shop checkout .",
  ])("refuses %s", (command) => {
    expect(verdict(command)).not.toBe("allowed");
  });

  it.each([
    "git status && git diff && git log --oneline -3",
    "git show HEAD:src/a.ts > /tmp/a.ts",
    "git branch --show-current 2>/dev/null",
    "git symbolic-ref --short HEAD 2>/dev/null || true",
    "echo 'git add .'",
    "grep -rn 'git commit' docs",
    "gh pr comment 1 --body 'run git commit'",
    "cat > notes.md <<'EOF'\ngit add .\nEOF",
    "npm test",
    "git diff > /tmp/x.patch && git apply --check /tmp/x.patch",
    "mygit add .",
    "# git add .",
  ])("allows %s", (command) => {
    expect(verdict(command)).toBe("allowed");
  });
});

describe("decideSharedTreeGit: a quoted glob is the word it spells", () => {
  it.each([
    "git tag -l 'v*'", "git tag -l \"v*\"", "git tag -l v\\*", "git branch --list 'feat/*'", "git branch --list 'feat/'\\*", "git branch --list '[ab]?'",
    "git fetch origin 'refs/heads/*:refs/remotes/origin/*'", "bash -c \"git tag -l 'v*'\"",
  ])("allows %s", (command) => {
    expect(verdict(command)).toBe("allowed");
  });

  it("still judges what it spells", () => {
    expect(decide("git fetch origin 'refs/heads/*:refs/heads/*'")?.effect).toEqual({ kind: "writes", subcommand: "fetch" });
    expect(decide("git branch -D 'feat/*'")?.effect).toEqual({ kind: "writes", subcommand: "branch" });
  });

  it.each([
    ["git tag -l v*", "tag"], ["git branch --list feat/*", "branch"], ["git branch --list 'feat/'*", "branch"], ["git fetch origin refs/heads/*:refs/remotes/origin/*", "fetch"],
    ["V='v*'; git tag -l $V", "tag"], ["eval git tag -l 'v*'", "tag"], ["git tag -l \"$V*\"", "tag"],
    // The outer shell completes this word before the inner one reads its quotes.
    ["bash -c \"git branch '$X*'\"", "branch"],
  ])("cannot read a word the shell completes: %s", (command, subcommand) => {
    expect(decide(command)?.effect).toEqual({ kind: "unread", cause: "form", subcommand });
  });
});

describe("decideSharedTreeGit: another repository", () => {
  it.each([
    "cd /work/fixture && git add . && git commit -m x",
    "git -C /work/fixture commit -m x",
    "git -C /work -C fixture commit -m x",
    "git -c user.name=me -C /work/fixture commit -m x",
    "cd /work && git -C fixture commit -m x",
    "git -C ~/fixture add .",
    "git -C '/work/a fixture' add .",
    "env -C /work/fixture git status",
    "git --git-dir=/work/fixture/.git --work-tree=/work/fixture add .",
    "cd /work/fixture && git --git-dir .git add .",
    "cd /work/fixture && bash -c 'git add .'",
  ])("allows %s", (command) => {
    expect(verdict(command)).toBe("allowed");
  });

  it("runs a substitution where the moves before it lead, and not where one behind it does", () => {
    for (const line of [
      (after: string) => `echo $(git add .)${after}`, (after: string) => `echo "$(git add .)"${after}`, (after: string) => `echo \`git add .\`${after}`,
      (after: string) => `cat <(git add .)${after}`,
    ]) {
      expect(verdict(line("")), line("")).toBe("project");
      expect(verdict(`cd ${OTHER} && ${line("")}`), line("")).toBe("allowed");
      expect(verdict(`cd ${PROJECT} && ${line("")}`, { cwd: OTHER }), line("")).toBe("project");
      expect(verdict(line(` && cd ${OTHER}`)), line("")).toBe("project");
      expect(verdict(`cd ${OTHER}; ${line("")}`), line("")).toBe("unknown");
    }
    // One in a here-document is read wherever the line may be: its lines stand behind the whole line.
    expect(verdict("cat <<E\n$(git add .)\nE")).toBe("project");
    expect(verdict(`cd ${OTHER} && cat <<E\n$(git add .)\nE`)).toBe("unknown");
    expect(verdict(`cat <<E && cd ${OTHER}\n$(git add .)\nE`)).toBe("unknown");
  });

  it("allows every write in a repository the command names by an absolute path, wherever it starts", () => {
    fc.assert(fc.property(
      fc.constantFrom("add .", "commit -m x", "reset --hard", "stash", "checkout -b x", "merge y"),
      fc.constantFrom(PROJECT, `${PROJECT}/src`, OTHER, null),
      (write, cwd) => {
        expect(verdict(`git -C ${OTHER} ${write}`, { cwd })).toBe("allowed");
        expect(verdict(`git -C ${PROJECT} ${write}`, { cwd })).toBe("project");
      },
    ));
  });
});

describe("decideSharedTreeGit: a repository or a command that cannot be told", () => {
  it.each([
    ["cd \"$(mktemp -d)\" && git init && git commit -m x", "a directory made at runtime"],
    ["git -C \"$DIR\" commit -m x", "a directory in a variable the guard does not know"],
    ["S=/work/fixture && git -C \"$S\" add .", "a variable set on the line: the walk knows what it may hold, not what it must"],
    ["cd /work/fixture; git add .", "after `;` the shell may still be in the project: the `cd` may have failed"],
    ["(cd /work/fixture && git add .)", "compound syntax: the line may be in either"],
    ["git -c core.worktree=/work/shop -C /work/fixture checkout .", "configuration moves the worktree"],
    ["git --config-env=core.worktree=W -C /work/fixture checkout .", "configuration read from the environment"],
    ["cd /work/fixture && GIT_DIR=/work/shop/.git git add .", "the environment moves the repository"],
    ["export GIT_WORK_TREE=/work/shop; git -C /work/fixture checkout .", "an exported variable moves the worktree"],
    ["cd /work/fixture && git --git-dir='~/x' add .", "a tilde the shell does not expand"],
    ["git -c CORE.WORKTREE=/work/shop -C /work/fixture checkout .", "a configuration name has no case"],
    ["git -C /work/fixture -c \"$SETTING\" add .", "configuration the shell completes may move the worktree"],
    ["git -C ~other/repo add .", "another user's home, which the guard does not look up"],
  ])("refuses %s (%s)", (command) => {
    expect(verdict(command)).toBe("unknown");
  });

  it("takes the last `--git-dir` and `--work-tree`, as Git does", () => {
    const located = (first: string, last: string) => `git --git-dir=${first} --work-tree=${first} --git-dir=${last} --work-tree=${last} add .`;
    expect(verdict(located(OTHER, PROJECT))).toBe("project");
    expect(verdict(located(PROJECT, OTHER))).toBe("allowed");
  });

  it("refuses a write nested deeper than it reads, and allows a line that deep with none", () => {
    const nested = (command: string): string => Array.from({ length: 8 }).reduce<string>((inner) => `echo $(${inner})`, command);
    expect(decide(nested("git add ."))).toMatchObject({ effect: { kind: "unread-line", cause: "too-deep" }, repository: null });
    expect(verdict(nested("git status"))).toBe("allowed");
  });

  it("refuses a write where the probe could not observe the repository, and carries that probe's own reason", () => {
    const unobserved = (reason: string): Repository => ({ kind: "unobserved", reason });
    const unsure = (command: string, overrides: Partial<ProtectedPathContext> = {}) => decideSharedTreeGit(command, context(overrides), (directory) =>
      directory === OTHER ? unobserved("EACCES") : directory === "/work/other" ? unobserved("EIO") : repositoryAt(directory));
    expect(unsure(`git -C ${OTHER} add .`)?.repository).toEqual(unobserved("EACCES"));
    expect(unsure(`git --git-dir=${OTHER} --work-tree=/tmp add .`)?.repository).toEqual(unobserved("EACCES"));
    expect(unsure(`git --git-dir=/tmp --work-tree=${OTHER} add .`)?.repository).toEqual(unobserved("EACCES"));
    expect(unsure(`git --git-dir=${OTHER} add .`)?.repository).toEqual({ kind: "project" });
    // After `;` it may start in either directory: they disagree, and one was not observed.
    expect(unsure(`cd ${OTHER}; git add .`)?.repository).toEqual(unobserved("EACCES"));
    expect(unsure(`git -C ${OTHER} status`)).toBeNull();
    // Nothing of a directory asked about for an earlier command: that one was allowed.
    expect(unsure("git -C /tmp add . && git -C /work/other add .")?.repository).toEqual(unobserved("EIO"));
    const script = scripted({ [`${PROJECT}/save.sh`]: `git -C ${OTHER} add .\n`, [`${PROJECT}/look.sh`]: `git -C ${OTHER} ci\n` });
    expect(unsure("bash save.sh", script)?.repository).toEqual(unobserved("EACCES"));
    expect(unsure("bash look.sh", script)).toBeNull();
  });

  const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"] as const;
  it.each(LOCATION_VARIABLES)("cannot tell the repository once %s may be set, on the line or in the inherited environment", (name) => {
    const elsewhere = `git -C ${OTHER} add .`;
    expect(verdict(elsewhere)).toBe("allowed");
    expect(verdict(`${name}=x ${elsewhere}`)).toBe("unknown");
    expect(verdict(`export ${name}=x; ${elsewhere}`)).toBe("unknown");
    expect(verdict(elsewhere, { environment: parseInheritedEnvironment({ [name]: "x" }) })).toBe("unknown");
  });

  it("refuses a write when the harness gave no directory, or the environment names a repository", () => {
    expect(verdict("git add .", { cwd: null })).toBe("unknown");
    expect(verdict(`git -C ${OTHER} add .`, { environment: parseInheritedEnvironment({ GIT_DIR: "/work/shop/.git" }) })).toBe("unknown");
    expect(verdict("git status", { cwd: null })).toBe("allowed");
  });

  it("refuses an unknown subcommand here, since an alias may write, and says it is unread", () => {
    expect(decide("git ci -m x")).toEqual({ segment: "git ci -m x", effect: { kind: "unread", cause: "unknown-name", subcommand: "ci" }, repository: { kind: "project" } });
    expect(decide("git $CMD")?.effect).toEqual({ kind: "unread", cause: "no-name" });
    expect(decide("echo add . | xargs git")?.effect).toEqual({ kind: "unread", cause: "no-name" });
    expect(verdict(`git -C ${OTHER} ci -m x`)).toBe("allowed");
  });

  it("reads the words xargs adds as words it cannot see, after the ones the command writes", () => {
    expect(verdict("git branch --merged | xargs git branch -d")).toBe("project");
    expect(decide("git branch --merged | xargs git branch")?.effect).toEqual({ kind: "unread", cause: "form", subcommand: "branch" });
    expect(decide("echo x | xargs -n 1 git -C src")?.effect).toEqual({ kind: "unread", cause: "no-name" });
    expect(verdict("git ls-files | xargs git log --oneline --")).toBe("allowed");
    expect(verdict("git ls-files | xargs grep -n x")).toBe("allowed");
  });

  it.each([
    "--max-args 1", "--max-args=1", "--max-a 1", "--max-procs 2", "--max-chars 90", "--delimiter ,", "--arg-file x", "--process-slot-var S",
    "--max-lines=1", "--max-lines", "--replace", "--eof", "-r", "--no-run-if-empty", "-0 -n 1", "-0n 1", "-rI {}", "-iX", "-lP", "'-n' 1", "-i", "-l", "-e", "-n1 --", "-J %", "-R 1", "-S 90",
  ])("finds the command after the options of xargs %s", (options) => {
    expect(verdict(`ls | xargs ${options} git add`)).toBe("project");
    expect(verdict(`ls | xargs ${options} git log --`)).toBe("allowed");
  });

  it("reads the body of a function defined on the line, which runs wherever it is called", () => {
    for (const definition of ["f(){ git add .; }", "f () { git add .; }", "function f { git add .; }", "f() (git add .)", "if true; then f(){ git add .; }; fi"]) {
      expect(verdict(`${definition}; f`), definition).toBe("unknown");
    }
    expect(verdict(`f(){ git -C ${OTHER} add .; }; f`)).toBe("allowed");
    expect(verdict("f(){ git status; }; f")).toBe("allowed");
    // What `xargs` runs is a program of the function's first command, as `bash -c 'git add'` is.
    expect(verdict("f(){ xargs git add; }; ls | f")).toBe("project");
    expect(decide("f(){ git add .; }; f")?.segment).toBe("git add .");
    expect(verdict("bash f.sh", scripted({ [`${PROJECT}/f.sh`]: "f(){ git add .; }\n" }))).toBe("allowed");
  });

  it("reads the action of a trap, and a program in a function's body", () => {
    for (const line of ["trap 'git add .' EXIT", "trap -- \"git 'stash'\" INT; npm test", "f(){ bash -c 'git add .'; }; f", "f(){ trap 'git add .' EXIT; }; f"]) {
      expect(verdict(line), line).toBe("project");
    }
    for (const line of ["trap 'git status' EXIT", `trap 'git -C ${OTHER} add .' EXIT`, `trap 'cd ${OTHER} && git add .' EXIT`, "trap - EXIT"]) {
      expect(verdict(line), line).toBe("allowed");
    }
  });

  it.each(["$(which git)", "\"$(command -v git)\"", "`which git`", "$(type -p git)", "sudo $(which git)", "$(which -a git)", "$(which /usr/bin/git)", "G=$(which git); $G"])("reads %s as Git, the program it looks up", (head) => {
    expect(decide(`${head} add .`)).toMatchObject({ effect: { kind: "writes", subcommand: "add" }, repository: { kind: "project" } });
    expect(verdict(`${head} status`)).toBe("allowed");
    expect(verdict(`${head} -C ${OTHER} add .`)).toBe("allowed");
  });

  it("finds no command in an `xargs` that is given only options", () => {
    for (const command of ["ls | xargs", "ls | xargs -0", "ls | xargs -0 -n 1", "ls | xargs -n"]) expect(verdict(command), command).toBe("allowed");
  });

  it("says which program an invocation runs: Git, or a name it cannot read", () => {
    const programs = (command: string) => gitInvocations(command, context()).map((found) => found.kind === "read" ? found.program : found.kind);
    expect(programs("git status")).toEqual(["git"]);
    expect(programs("$(which git) status")).toEqual(["git"]);
    expect(programs("for G in a b c d e f g h i j k l m n o p q git; do $G status; done")).toEqual(["unread"]);
  });

  it("takes no other substitution for Git", () => {
    for (const head of ["$(which node)", "$(which git-lfs)", "$(git config core.editor)", "$(command cat git)", "x$(which git)"]) expect(verdict(`${head} add .`), head).toBe("allowed");
    expect(verdict("echo $(which git) add .")).toBe("allowed");
    // In a script the program such a word names is its runtime's to know.
    expect(verdict("bash up.sh", scripted({ [`${PROJECT}/up.sh`]: "$(which git) add .\n" }))).toBe("allowed");
  });

  it("cannot tell whether a name with more values than it spells out runs Git: typed, that is refused unless Git would leave everything alone", () => {
    const many = (line: string) => `for G in ${Array.from({ length: 20 }, (_, index) => `tool${index}`).join(" ")} git; do ${line}; done`;
    expect(decide(many("$G add ."))?.effect).toEqual({ kind: "unread", cause: "command-name" });
    expect(decide(many("$G build"))?.effect).toEqual({ kind: "unread", cause: "command-name" });
    for (const line of ["$G --version", "command -v $G", "echo $G", `$G -C ${OTHER} add .`]) expect(verdict(many(line)), line).toBe("allowed");
    expect(verdict("bash many.sh", scripted({ [`${PROJECT}/many.sh`]: `${many("$G add .")}\n` }))).toBe("allowed");
    expect(decide("for G in node git; do $G add .; done")?.effect).toEqual({ kind: "writes", subcommand: "add" });
  });

  it("judges a program the line itself writes as typed, whichever way the shell is fed it", () => {
    for (const command of ["echo 'git ci -m x' | bash", "bash <<< 'git ci -m x'", "bash <<'EOF'\ngit ci -m x\nEOF"]) {
      expect(decide(command)?.effect, command).toEqual({ kind: "unread", cause: "unknown-name", subcommand: "ci" });
      expect(verdict(command), command).toBe("project");
    }
    for (const command of ["bash <<< 'git -C \"$D\" commit -m x'", "echo 'git -C \"$D\" commit -m x' | bash"]) expect(verdict(command), command).toBe("unknown");
    // The same text in a file is a script's.
    expect(verdict("bash < save.sh", scripted({ [`${PROJECT}/save.sh`]: "git ci -m x\ngit -C \"$D\" commit -m x\n" }))).toBe("allowed");
  });

  it("allows asking where Git is", () => {
    expect(verdict("G=$(command -v git); echo $G; which git; type git")).toBe("allowed");
  });

  it("refuses a command it cannot parse when that names a Git write, and no other", () => {
    expect(verdict("git commit -m 'unclosed")).not.toBe("allowed");
    expect(decide("echo $(git add .")).toEqual({ segment: "echo $(git add .", effect: { kind: "unread-line", cause: "unparseable" }, repository: null });
    expect(verdict("echo $(git refs delete refs/heads/x")).not.toBe("allowed");
    expect(verdict("echo $(git status")).toBe("allowed");
    expect(verdict("echo $(git grep x")).toBe("allowed");
    expect(verdict("echo 'unclosed")).toBe("allowed");
  });

  it("searches such a line both as written and in its plain spelling, each whole", () => {
    const unparseable = gitInvocations("echo \\\n$(git status", context()).flatMap((found) => found.kind === "unread-line" ? [found] : []);
    expect(unparseable.map((found) => "spellings" in found && found.spellings.includes(found.segment))).toEqual([true, true]);
  });
});

describe("decideSharedTreeGit: a script file is judged on what it certainly does", () => {
  const run = (text: string, command = "bash build.sh") => verdict(command, scripted({ [`${PROJECT}/build.sh`]: text }));

  it("refuses a script that writes this project's repository", () => {
    expect(run("git add -A\ngit commit -m x\n")).toBe("project");
    expect(run("#!/bin/bash\ncd src && git stash\n", "./build.sh")).toBe("project");
  });

  it("allows a script whose repository or command it cannot tell: a test harness makes its own", () => {
    expect(run("T=$(mktemp -d)\ncd \"$T\"\ngit init\ngit add .\ngit commit -m x\n")).toBe("allowed");
    expect(run("git -C \"$1\" commit -m x\n")).toBe("allowed");
    expect(run("git \"$@\"\n")).toBe("allowed");
    expect(run("git lfs pull\n")).toBe("allowed");
    expect(run("echo $(git add\n")).toBe("allowed");
  });

  it("finds no Git invocation in a script's other commands", () => {
    expect(gitInvocations("bash build.sh", context(scripted({ [`${PROJECT}/build.sh`]: "npm add x\n\"$TOOL\" add .\n" })))).toEqual([]);
  });

  it("allows a script it cannot read", () => {
    expect(verdict("bash missing.sh", scripted({}))).toBe("allowed");
  });
});

describe("sharedTreeGitRefusal: what the Agent is told", () => {
  const refusal = (command: string): string => {
    const write = decide(command);
    if (write === null) throw new Error(`${command} is allowed`);
    return sharedTreeGitRefusal("T3", write);
  };

  it("names the Task, the command and its effect, and says what to do instead", () => {
    const text = refusal("git add -A && git commit -m x");
    expect(text).toMatch(/^BLOCKED: `git add -A` /);
    expect(text).toContain("`git add`, as written here, changes the index");
    expect(text).toContain("T3");
    expect(text).toContain("Leave your files in the tree as they are: the engine reads and records them there");
    expect(text).toContain("ADR-0221");
  });

  it("names the plain command for the two that also have one, and for no other", () => {
    const advice = "the engine reads the result from the files on disk, and nothing needs it staged";
    expect(refusal("git mv src/a.ts src/b.ts")).toContain(`To move a file, use plain \`mv\`: ${advice}.`);
    // Said as a condition: `git rm --cached` keeps the file, and plain `rm` would not.
    for (const command of ["git rm src/a.ts", "git rm --cached src/a.ts"]) {
      expect(refusal(command)).toContain(`To delete a file, use plain \`rm\`: ${advice}.`);
    }
    expect(refusal("git add src/a.ts")).not.toContain("use plain");
  });

  it("says how to name another repository when it could not tell which one the command means", () => {
    expect(refusal("(cd /work/fixture && git add .)")).toContain("git -C <absolute path>");
    // The `cd` form is offered only where the walk can place it: a loop or an `if` on the line makes every move uncertain.
    expect(refusal("(cd /work/fixture && git add .)")).toContain("or, on a line with no loop, `if` or subshell, `cd <absolute path> && git … && git …`");
    expect(refusal("(cd /work/fixture && git add .)")).toContain("cannot tell which repository");
    expect(refusal("git add .")).not.toContain("cannot tell which repository");
  });

  it("says of a line it cannot read why, and to split or simplify it, not how to name a repository", () => {
    const deep = Array.from({ length: 8 }).reduce<string>((inner) => `echo $(${inner})`, "git add .");
    for (const [command, cause] of [["echo $(git add .", "the guard cannot parse this line"], [deep, "this line nests commands more deeply than the guard reads"]] as const) {
      const text = refusal(command);
      expect(text).toContain(`${cause}, and it names a Git command that may change the repository. Split the line into simple commands, or simplify it.`);
      expect(text).not.toContain("which repository");
      expect(text).not.toContain("git -C <absolute path>");
    }
  });

  it("gives the reason instead when the repository could not be observed: naming it another way would not help", () => {
    const write = decideSharedTreeGit("git add .", context(), () => ({ kind: "unobserved", reason: "the root is gone" }));
    if (write === null) throw new Error("allowed");
    const text = sharedTreeGitRefusal("T3", write);
    expect(text).toContain("cannot tell which repository it runs in, and it may be this project's: the root is gone.");
    expect(text).not.toContain("git -C <absolute path>");
  });

  it("says that an unknown name may be an alias, and that a completed one cannot be read", () => {
    expect(refusal("git ci")).toContain("`git ci` is not one of the Git commands Loom knows, so it may be an alias that writes");
    expect(refusal("git $CMD")).toContain("the guard cannot read which Git command it runs");
    expect(refusal("for G in a b c d e f g h i j k l m n o p q git; do $G add .; done")).toContain("the guard cannot read which program it runs, and it may be Git");
  });

  it("says why a form of a known subcommand cannot be read: a word the shell completes, or a command of its own", () => {
    expect(refusal("git branch $NAME")).toContain("`git branch` may change the repository, and the guard cannot read this form: the shell completes one of its words at runtime");
    for (const [command, name] of [["git hook run pre-commit", "hook"], ["git grep -Ocmd x", "grep"], ["git for-each-repo --config=x stash", "for-each-repo"]] as const) {
      expect(refusal(command)).toContain(`\`git ${name}\`, as written here, runs a command of its own, which the guard does not read`);
    }
  });
});
