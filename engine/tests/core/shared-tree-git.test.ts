/**
 * An implementation attempt runs no Git command that changes this project's
 * index, HEAD, refs or files (ADR-0221, loom#590).
 *
 * - `gitEffect` reads one invocation: it leaves the repository's shared state
 *   alone, writes it, or cannot be read as either. Every subcommand of Git's
 *   own is in one class; a name that is not Git's may be an alias, so it is
 *   unread, never harmless;
 * - `decideSharedTreeGit` judges a command line: a write is refused in this
 *   project's repository and where the repository cannot be told, and allowed
 *   in another one. A script file is judged only on what it certainly does;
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
  HARMLESS_GIT_SUBCOMMANDS,
  sharedTreeGitRefusal,
  type Repository,
  WRITING_GIT_SUBCOMMANDS,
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
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
  ...overrides,
});

/** The project is everything under PROJECT; a path the guard could not place would be relative, which is a defect. */
const repositoryAt = (directory: string): Repository => {
  if (!isAbsolute(directory)) throw new Error(`asked about a relative directory ${directory}`);
  return `${normalize(directory)}/`.startsWith(`${PROJECT}/`) ? "project" : "elsewhere";
};

const decide = (command: string, overrides: Partial<ProtectedPathContext> = {}) =>
  decideSharedTreeGit(command, context(overrides), repositoryAt);

/** What the decision says in one word. */
const verdict = (command: string, overrides: Partial<ProtectedPathContext> = {}): "allowed" | "project" | "unknown" =>
  decide(command, overrides)?.repository ?? "allowed";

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

describe("gitEffect: what one invocation does to the shared index, HEAD, refs and files", () => {
  it.each([
    "add src/a.ts", "stage .", "commit -m x", "stash", "stash push -m x", "stash pop", "stash drop", "stash clear",
    "checkout -- src/a.ts", "checkout -b topic", "switch main", "reset", "reset --hard HEAD", "clean -fd", "restore src/a.ts",
    "restore --staged src/a.ts", "merge topic", "merge --abort", "rebase main", "cherry-pick abc", "revert abc", "pull", "am x.mbox",
    "apply --index x.patch", "apply --cached x.patch", "apply --3way x.patch", "apply -3 x.patch", "apply -N x.patch",
    "rm src/a.ts", "rm --cached src/a.ts", "mv a b", "update-index --assume-unchanged a", "update-ref refs/heads/x abc", "read-tree HEAD",
    "symbolic-ref HEAD refs/heads/x", "symbolic-ref -- HEAD refs/heads/x", "checkout -h main", "symbolic-ref --delete X", "symbolic-ref -m why HEAD refs/heads/x",
    "branch -d x", "branch -D x", "branch -m a b", "branch -M a b", "branch -f x HEAD", "branch --delete x", "branch --mov a b", "branch --force x",
    "worktree add ../x", "worktree remove ../x", "worktree move a b",
    "checkout-index -a -f", "filter-branch --all", "fast-import", "bisect start", "sparse-checkout set src", "submodule update",
    "-C /x -c user.name=u commit -m x", "--no-pager add .", "--git-dir /x/.git --work-tree=/x add .",
  ])("writes: git %s", (command) => {
    expect(effect(command)).toBe("writes");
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
    expect(gitEffect(["ci", "-m", "x"])).toEqual({ kind: "unread", subcommand: "ci" });
    expect(gitEffect([null, "x"])).toEqual({ kind: "unread", subcommand: null });
    expect(gitEffect(["--no-pager", null])).toEqual({ kind: "unread", subcommand: null });
  });

  it("leaves everything alone when no subcommand is given: Git prints its usage", () => {
    expect(gitEffect([])).toEqual({ kind: "leaves" });
    expect(gitEffect(["-C", "/x"])).toEqual({ kind: "leaves" });
  });

  it("is unread when a word the shell completes may be the option that writes", () => {
    for (const subcommand of ["branch", "apply", "stash", "worktree", "symbolic-ref"]) {
      expect(gitEffect([subcommand, null]).kind, subcommand).not.toBe("leaves");
    }
    expect(gitEffect(["apply", "--", null]).kind).toBe("leaves");
    expect(gitEffect(["log", null]).kind).toBe("leaves");
  });

  it("puts no subcommand in two classes, and gives each one its class whatever words follow", () => {
    expect(HARMLESS_GIT_SUBCOMMANDS.filter((name) => WRITING_GIT_SUBCOMMANDS.includes(name))).toEqual([]);
    const argument = fc.oneof(fc.constantFrom("--", "-n", "-f", "--force", "x", "HEAD", "--all"), fc.constant(null));
    fc.assert(fc.property(fc.constantFrom(...HARMLESS_GIT_SUBCOMMANDS), fc.array(argument, { maxLength: 4 }), (name, args) => {
      expect(gitEffect([name, ...args]).kind).toBe("leaves");
    }));
    fc.assert(fc.property(fc.constantFrom(...WRITING_GIT_SUBCOMMANDS), fc.array(argument, { minLength: 2, maxLength: 4 }), (name, args) => {
      expect(gitEffect([name, ...args]).kind).toBe("writes");
    }));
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
    expect(decide("npm test && git add -A")).toEqual({ segment: "git add -A", subcommand: "add", effect: "writes", repository: "project" });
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

describe("decideSharedTreeGit: another repository", () => {
  it.each([
    "cd /work/fixture && git add . && git commit -m x",
    "git -C /work/fixture commit -m x",
    "git -C /work -C fixture commit -m x",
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
    expect(verdict(nested("git add ."))).toBe("unknown");
    expect(verdict(nested("git status"))).toBe("allowed");
  });

  it("refuses a write where the probe cannot say whose repository it is", () => {
    const unsure = (command: string) => decideSharedTreeGit(command, context(), (directory) => directory === OTHER ? "unknown" : repositoryAt(directory));
    expect(unsure(`git -C ${OTHER} add .`)?.repository).toBe("unknown");
    expect(unsure(`git --git-dir=${OTHER} --work-tree=/tmp add .`)?.repository).toBe("unknown");
    expect(unsure(`git --git-dir=${OTHER} add .`)?.repository).toBe("project");
    expect(unsure(`git -C ${OTHER} status`)).toBeNull();
  });

  it("refuses a write when the harness gave no directory, or the environment names a repository", () => {
    expect(verdict("git add .", { cwd: null })).toBe("unknown");
    expect(verdict(`git -C ${OTHER} add .`, { environment: parseInheritedEnvironment({ GIT_DIR: "/work/shop/.git" }) })).toBe("unknown");
    expect(verdict("git status", { cwd: null })).toBe("allowed");
  });

  it("refuses an unknown subcommand here, since an alias may write, and says it is unread", () => {
    expect(decide("git ci -m x")).toEqual({ segment: "git ci -m x", subcommand: "ci", effect: "unread", repository: "project" });
    expect(decide("git $CMD")).toMatchObject({ subcommand: null, effect: "unread" });
    expect(decide("echo add . | xargs git")).toMatchObject({ subcommand: null, effect: "unread" });
    expect(verdict(`git -C ${OTHER} ci -m x`)).toBe("allowed");
  });

  it("reads the words xargs adds as words it cannot see, after the ones the command writes", () => {
    expect(verdict("git branch --merged | xargs git branch -d")).toBe("project");
    expect(decide("git branch --merged | xargs git branch")).toMatchObject({ subcommand: "branch", effect: "unread" });
    expect(decide("echo x | xargs -n 1 git -C src")).toMatchObject({ subcommand: null, effect: "unread" });
    expect(verdict("git ls-files | xargs git log --oneline --")).toBe("allowed");
    expect(verdict("git ls-files | xargs grep -n x")).toBe("allowed");
  });

  it("allows asking where Git is", () => {
    expect(verdict("G=$(command -v git); echo $G; which git; type git")).toBe("allowed");
  });

  it("refuses a command it cannot parse when that names a Git write, and no other", () => {
    expect(verdict("git commit -m 'unclosed")).not.toBe("allowed");
    expect(verdict("echo $(git add .")).not.toBe("allowed");
    expect(verdict("echo $(git status")).toBe("allowed");
    expect(verdict("echo 'unclosed")).toBe("allowed");
  });

  it("searches such a line both as written and in its plain spelling, each whole", () => {
    const unparseable = gitInvocations("echo \\\n$(git status", context()).flatMap((found) => found.kind === "unparseable" ? [found] : []);
    expect(unparseable.map(({ segment, spellings }) => spellings.includes(segment))).toEqual([true, true]);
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
    expect(text).toContain("`git add` changes");
    expect(text).toContain("T3");
    expect(text).toContain("Leave your files in the tree as they are: the engine reads and records them there");
    expect(text).toContain("ADR-0221");
  });

  it("says how to name another repository when it could not tell which one the command means", () => {
    expect(refusal("(cd /work/fixture && git add .)")).toContain("git -C <absolute path>");
    // The `cd` form is offered only where the walk can place it: a loop or an `if` on the line makes every move uncertain.
    expect(refusal("(cd /work/fixture && git add .)")).toContain("or, on a line with no loop, `if` or subshell, `cd <absolute path> && git … && git …`");
    expect(refusal("(cd /work/fixture && git add .)")).toContain("cannot tell which repository");
    expect(refusal("git add .")).not.toContain("cannot tell which repository");
  });

  it("says that an unknown name may be an alias, and that a completed one cannot be read", () => {
    expect(refusal("git ci")).toContain("`git ci` is not one of Git's own commands, so it may be an alias that writes");
    expect(refusal("git $CMD")).toContain("the guard cannot read which Git command it runs");
    expect(refusal("git branch $NAME")).toContain("`git branch` changes the repository with some options, and the shell completes one of these words");
  });
});
