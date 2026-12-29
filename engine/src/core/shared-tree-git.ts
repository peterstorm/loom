/**
 * An implementation attempt runs no Git command that changes this project's
 * index, HEAD, refs or files (ADR-0221, loom#590).
 *
 * Attempts share one repository: `git add` stages a sibling's half-written
 * file, `git stash` takes it away, `git commit` moves the HEAD every sibling
 * is judged against. None of them is ever needed, because the engine reads an
 * attempt's work from the files on disk, never from a commit. An attempt in a
 * worktree of its own (ADR-0167) is held the same way: the stash and the refs
 * are still shared, and a commit there is not what gets installed.
 *
 * Two questions, asked of every Git invocation the subagent authority guard's
 * line walk finds (`gitInvocations`; there is one shell reader):
 *
 * - **What does it do?** (`gitEffect`) It leaves that state alone, writes it,
 *   or is unread. The writers are a closed list, so a harmless read is never
 *   refused for being unlisted. A name that is not one of Git's own is unread:
 *   Git runs an alias or an external program for it, and either may write.
 * - **Whose repository is it?** By the directory it runs in, moved by `-C`,
 *   `--git-dir` and `--work-tree`. Another repository (a test fixture) is not
 *   this rule's concern.
 *
 * A typed command is refused unless the guard can tell that it leaves this
 * project alone: a wrong refusal costs a retry, a wrong allowance a sibling's
 * work. A script FILE is refused only for what it certainly does here, since a
 * test harness makes its repositories at runtime and has no other spelling.
 *
 * This is fast feedback, not containment: Git started inside a program (a test
 * runner, interpreter code) is not on the command line. The attempt's own
 * worktree is the wall.
 *
 * Pure: the caller says which directories are the project's.
 */

import { match } from "ts-pattern";
import { bundles, namesLongOption, splitAtEndOfOptions } from "./option-words";
import { gitInvocations, type GitInvocation, type ProtectedPathContext } from "./subagent-authority";

/** One word of an invocation: its one spelling, or null when the shell completes it. */
type GitWord = string | null;

/**
 * What an invocation does to its repository's index, HEAD, refs and files.
 * `unread` when the guard cannot say; its subcommand is null when no word
 * spells one.
 */
export type GitEffect =
  | Readonly<{ kind: "leaves" }>
  | Readonly<{ kind: "writes"; subcommand: string }>
  | Readonly<{ kind: "unread"; subcommand: string | null }>;

const LEAVES: GitEffect = Object.freeze({ kind: "leaves" });

/**
 * Git's own subcommands that change no index, HEAD, branch or file of the
 * tree: readers, and writers of something else (objects, a tag, a remote's
 * refs, configuration, a new repository). From `git --list-cmds=main` of git
 * 2.56; a subcommand Git adds later is unread until it is listed.
 */
export const HARMLESS_GIT_SUBCOMMANDS: readonly string[] = [
  "annotate", "archive", "backfill", "blame", "bugreport", "bundle", "cat-file", "check-attr", "check-ignore", "check-mailmap",
  "check-ref-format", "cherry", "clone", "column", "commit-graph", "commit-tree", "config", "count-objects", "credential",
  "credential-cache", "credential-store", "daemon", "describe", "diagnose", "diff", "diff-files", "diff-index", "diff-pairs", "diff-tree",
  "difftool", "fast-export", "fetch", "fetch-pack", "fmt-merge-msg", "for-each-ref", "for-each-repo", "format-patch", "format-rev", "fsck",
  "fsck-objects", "gc", "get-tar-commit-id", "grep", "hash-object", "help", "hook", "index-pack", "init", "init-db", "instaweb",
  "interpret-trailers", "last-modified", "log", "ls-files", "ls-remote", "ls-tree", "mailinfo", "mailsplit", "maintenance", "merge-base",
  "merge-file", "merge-tree", "mktag", "mktree", "multi-pack-index", "name-rev", "notes", "pack-objects", "pack-redundant", "pack-refs",
  "patch-id", "prune", "prune-packed", "push", "range-diff", "reflog", "refs", "remote", "repack", "repo", "request-pull", "rerere",
  "rev-list", "rev-parse", "send-email", "send-pack", "shortlog", "show", "show-branch", "show-index", "show-ref", "status", "stripspace",
  "tag", "unpack-file", "unpack-objects", "update-server-info", "url-parse", "var", "verify-commit", "verify-pack", "verify-tag", "version",
  "whatchanged", "write-tree",
];

/** Git's own subcommands that change the index, HEAD, a branch or files of the tree, whatever their arguments. */
export const WRITING_GIT_SUBCOMMANDS: readonly string[] = [
  "am", "checkout", "checkout-index", "cherry-pick", "citool", "commit", "fast-import", "filter-branch", "gui", "history", "merge",
  "merge-index", "merge-octopus", "merge-one-file", "merge-ours", "merge-recursive", "merge-resolve", "merge-subtree", "mergetool", "pull",
  "quiltimport", "read-tree", "rebase", "replay", "reset", "restore", "revert", "subtree", "svn", "switch", "update-ref",
];

/** How the words after a subcommand decide its effect. */
type ArgumentJudgment = (args: readonly GitWord[]) => GitEffect["kind"];

const isStatic = (word: GitWord): word is string => word !== null;

/** The words that may be options, each with its one spelling, or null when the shell completes one of them. */
function optionWords(args: readonly GitWord[]): readonly string[] | null {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  return options.every(isStatic) ? options : null;
}

/** Writes when one of the options that write is named, in any spelling Git accepts. */
const writesWithOption = (long: readonly string[], short: readonly string[], isWriter: (word: string) => boolean = () => false): ArgumentJudgment =>
  (args) => {
    const options = optionWords(args);
    if (options === null) return "unread";
    return options.some((word) => namesLongOption(word, long) || bundles(word, short) || isWriter(word)) ? "writes" : "leaves";
  };

/** Leaves only with one of these operations as its first word that is no option; without one, `bare`. */
const leavesWithOperation = (operations: readonly string[], bare: "leaves" | "writes"): ArgumentJudgment =>
  (args) => {
    const operation = args.find((word) => word === null || !word.startsWith("-"));
    if (operation === null) return "unread";
    if (operation === undefined) return bare;
    return operations.includes(operation) ? "leaves" : "writes";
  };

/** A bundle of options that take no value, one of them `-n` (`-nd`). */
const DRY_RUN_BUNDLE = /^-[AdfkqruvxX]*n[AdfknqruvxX]*$/;
/** An option word that takes no value and cannot turn a dry run off. */
const VALUELESS_OPTION = /^-[AdfknqruvxX]+$|^--(?:all|dry-run|force|quiet|update|verbose|cached)$/;

/** Writes unless it is a dry run: every option word is one that takes no value, so none swallows the `-n`. */
const writesUnlessDryRun: ArgumentJudgment = (args) => {
  const options = (optionWords(args) ?? []).filter((word) => word.startsWith("-"));
  const isDry = options.some((word) => word === "--dry-run" || DRY_RUN_BUNDLE.test(word)) && options.every((word) => VALUELESS_OPTION.test(word));
  return isDry ? "leaves" : "writes";
};

/** `symbolic-ref` reads the one ref it is given; with a second operand, `-d` or `-m` it writes. */
const judgeSymbolicRef: ArgumentJudgment = (args) => {
  if (!args.every(isStatic)) return "unread";
  const { options, operands } = splitAtEndOfOptions(args);
  const flags = options.filter((word) => word.startsWith("-"));
  const reads = flags.every((word) => ["-q", "--quiet", "--short", "--recurse", "--no-recurse"].includes(word));
  return reads && options.length - flags.length + operands.length <= 1 ? "leaves" : "writes";
};

/** `update-index --refresh` renews cached file times, as `git status` does; anything else changes entries. */
const judgeUpdateIndex: ArgumentJudgment = (args) =>
  args.every((word) => word === "-q" || word === "--refresh") ? "leaves" : "writes";

/** The subcommands whose arguments decide, each with how. */
const JUDGED_GIT_SUBCOMMANDS: ReadonlyMap<string, ArgumentJudgment> = new Map([
  ["add", writesUnlessDryRun],
  ["stage", writesUnlessDryRun],
  ["clean", writesUnlessDryRun],
  ["rm", writesUnlessDryRun],
  ["mv", writesUnlessDryRun],
  // Without one of these, `apply` edits files as an Edit does.
  ["apply", writesWithOption(["index", "cached", "3way", "intent-to-add"], ["N"], (word) => word === "-3")],
  ["branch", writesWithOption(["delete", "move", "force"], ["d", "D", "m", "M", "f", "C"])],
  ["stash", leavesWithOperation(["list", "show", "create"], "writes")],
  ["worktree", leavesWithOperation(["list", "lock", "unlock", "prune", "repair"], "leaves")],
  ["submodule", leavesWithOperation(["status", "summary"], "leaves")],
  ["bisect", leavesWithOperation(["log", "view", "visualize", "terms", "help"], "leaves")],
  ["sparse-checkout", leavesWithOperation(["list", "check-rules"], "leaves")],
  ["symbolic-ref", judgeSymbolicRef],
  ["update-index", judgeUpdateIndex],
]);

const HARMLESS: ReadonlySet<string> = new Set(HARMLESS_GIT_SUBCOMMANDS);
const WRITING: ReadonlySet<string> = new Set(WRITING_GIT_SUBCOMMANDS);

/** Global options whose value is the next word. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source",
]);
/** Global options that print something and run no subcommand. */
const PRINTING_OPTIONS: ReadonlySet<string> = new Set([
  "--version", "-v", "--help", "-h", "--exec-path", "--html-path", "--man-path", "--info-path",
]);

/** One global option before the subcommand, with its value. */
type GlobalOption = Readonly<{ name: string; value: GitWord }>;

/** What an invocation asks Git to do: run a subcommand with its words, one the shell completes, or only print (its version, its usage). */
type GitRequest =
  | Readonly<{ kind: "subcommand"; name: string; args: readonly GitWord[] }>
  | Readonly<{ kind: "completed-by-shell" }>
  | Readonly<{ kind: "prints" }>;

/** An invocation's words, split at its subcommand. */
type ReadGit = Readonly<{ globals: readonly GlobalOption[]; request: GitRequest }>;

function readGit(words: readonly GitWord[]): ReadGit {
  const globals: GlobalOption[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index] as GitWord;
    if (word === null) return { globals, request: { kind: "completed-by-shell" } };
    if (PRINTING_OPTIONS.has(word)) break;
    if (!word.startsWith("-")) return { globals, request: { kind: "subcommand", name: word, args: words.slice(index + 1) } };
    if (VALUE_OPTIONS.has(word)) globals.push({ name: word, value: words[++index] ?? null });
    else {
      const equals = word.indexOf("=");
      if (equals !== -1) globals.push({ name: word.slice(0, equals), value: word.slice(equals + 1) });
    }
  }
  return { globals, request: { kind: "prints" } };
}

function effectOf(request: GitRequest): GitEffect {
  if (request.kind === "prints") return LEAVES;
  if (request.kind === "completed-by-shell") return { kind: "unread", subcommand: null };
  const { name, args } = request;
  // `git <subcommand> --help` alone prints a manual page, `-h` its usage.
  if (HARMLESS.has(name) || (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) return LEAVES;
  const kind = WRITING.has(name) ? "writes" : JUDGED_GIT_SUBCOMMANDS.get(name)?.(args) ?? "unread";
  return kind === "leaves" ? LEAVES : { kind, subcommand: name };
}

/** What `git <words>` does to its repository's index, HEAD, refs and files. */
export const gitEffect = (words: readonly GitWord[]): GitEffect => effectOf(readGit(words).request);

/**
 * Whose repository it is: this project's (its main tree, or any tree that
 * shares its Git directory), none of its (`elsewhere`, another one or none at
 * all), or `unknown` when it may be this project's.
 */
export type Repository = "project" | "elsewhere" | "unknown";

/**
 * Whose repository a directory is in. The directory is absolute and as the
 * command spells it, so it may hold `..` or a symlink.
 */
export type RepositoryProbe = (directory: string) => Repository;

/** `path` as Git reads it from `base`; null when it is relative and `base` is unknown. */
const under = (base: string | null, path: string): string | null =>
  path.startsWith("/") ? path : base === null ? null : `${base}/${path}`;

/** Configuration can move the worktree (`core.worktree`), and `--config-env` holds a value the guard does not see. */
const movesWorktree = ({ name, value }: GlobalOption): boolean =>
  name === "--config-env" || (name === "-c" && (value === null || /^core\.worktree(?:=|$)/i.test(value)));

/** The directories Git works on when it starts in `from`: where it finds the repository, and the tree it writes. Null when a word hides one. */
function workedDirectories(globals: readonly GlobalOption[], from: string | null): readonly string[] | null {
  if (globals.some(movesWorktree)) return null;
  let base = from;
  for (const { value } of globals.filter(({ name }) => name === "-C")) {
    if (value === null) return null;
    base = under(base, value);
  }
  const located = (option: string): string | null => {
    const given = globals.findLast(({ name }) => name === option);
    if (given === undefined) return base;
    // The shell expands no tilde inside `--git-dir=~/x`, and Git expands none.
    return given.value === null || given.value.startsWith("~") ? null : under(base, given.value);
  };
  const directories = [located("--git-dir"), located("--work-tree")];
  return directories.every((directory) => directory !== null) ? directories : null;
}

/** Whose repository the invocation works on, over every directory it may start in. */
function repositoryOf(globals: readonly GlobalOption[], invocation: Extract<GitInvocation, { kind: "read" }>, repositoryAt: RepositoryProbe): Repository {
  if (invocation.relocated) return "unknown";
  const starts: readonly (string | null)[] = invocation.directoryUnknown ? [null] : invocation.directories;
  const answers = starts.map((start): Repository => {
    const worked = workedDirectories(globals, start)?.map(repositoryAt) ?? ["unknown"];
    // It reads one directory's repository and writes the other's files: either one is enough.
    return worked.find((repository) => repository === "project") ?? worked.find((repository) => repository === "unknown") ?? "elsewhere";
  });
  const [first = "unknown"] = answers;
  return answers.every((answer) => answer === first) ? first : "unknown";
}

/**
 * A Git command an implementation attempt may not run: its segment, the
 * subcommand (null when no word spells one), whether it `writes` or cannot be
 * read, and whether it does so in this project's repository or in one the
 * guard cannot tell.
 */
export type SharedTreeGitWrite = Readonly<{
  segment: string;
  subcommand: string | null;
  effect: "writes" | "unread";
  repository: Exclude<Repository, "elsewhere">;
}>;

/** A word that is a Git subcommand which writes, or may, anywhere in text the guard cannot cut into commands. */
const NAMES_GIT_WRITE = new RegExp(`\\bgit\\b[\\s\\S]*\\b(?:${[...WRITING, ...JUDGED_GIT_SUBCOMMANDS.keys()].join("|")})\\b`);

function judgeInvocation(invocation: GitInvocation, repositoryAt: RepositoryProbe): SharedTreeGitWrite | null {
  if (invocation.kind === "unparseable") {
    return invocation.spellings.some((spelling) => NAMES_GIT_WRITE.test(spelling))
      ? { segment: invocation.segment, subcommand: null, effect: "unread", repository: "unknown" }
      : null;
  }
  const { globals, request } = readGit(invocation.words);
  const effect = effectOf(request);
  if (effect.kind === "leaves") return null;
  const repository = repositoryOf(globals, invocation, repositoryAt);
  if (repository === "elsewhere") return null;
  const isCertain = effect.kind === "writes" && repository === "project";
  if (invocation.origin === "script" && !isCertain) return null;
  return { segment: invocation.segment, subcommand: effect.subcommand, effect: effect.kind, repository };
}

/**
 * The first Git command of `command` that an implementation attempt may not
 * run, or null when it runs none: judged over the invocations the subagent
 * authority guard's line walk finds in `context`. `repositoryAt` is asked only
 * for one that may write.
 */
export function decideSharedTreeGit(command: string, context: ProtectedPathContext, repositoryAt: RepositoryProbe): SharedTreeGitWrite | null {
  for (const invocation of gitInvocations(command, context)) {
    const write = judgeInvocation(invocation, repositoryAt);
    if (write !== null) return write;
  }
  return null;
}

/** Why the command is refused, by what the guard read of it. */
const effectText = ({ effect, subcommand }: SharedTreeGitWrite): string =>
  match({ effect, subcommand })
    .with({ effect: "writes" }, ({ subcommand: name }) => `\`git ${name}\` changes the index, HEAD, a branch or the files of a Git repository.`)
    .with({ effect: "unread", subcommand: null }, () => "the guard cannot read which Git command it runs, or with which options, so it may change the repository.")
    .with({ effect: "unread" }, ({ subcommand: name }) =>
      JUDGED_GIT_SUBCOMMANDS.has(name ?? "")
        ? `\`git ${name}\` changes the repository with some options, and the shell completes one of these words at runtime. Write them out.`
        : `\`git ${name}\` is not one of Git's own commands, so it may be an alias that writes. Write the Git command it stands for.`)
    .exhaustive();

/** Whose repository it is, as far as the guard can tell. */
const repositoryText = ({ repository }: SharedTreeGitWrite): string =>
  repository === "project"
    ? "It runs in this project's repository, which other Agents work in too."
    : "The guard cannot tell which repository it runs in, and it may be this project's. " +
      "For a repository of your own (a test fixture), name it in each command, written out and not in a variable: `git -C <absolute path> …`, " +
      "or, on a line with no loop, `if` or subshell, `cd <absolute path> && git … && git …`.";

/** The refusal of a Git command that would, or may, change this project's repository, and what to do instead. */
export const sharedTreeGitRefusal = (taskId: string, write: SharedTreeGitWrite): string => [
  `BLOCKED: \`${write.segment}\` is not for an implementation attempt to run (${taskId}, ADR-0221): ${effectText(write)}`,
  repositoryText(write),
  "Leave your files in the tree as they are: the engine reads and records them there, and nothing you do needs a commit, a stash or a staged file. " +
    "To undo a change, edit the file back; to delete or move one of your files, use `rm` or `mv`; to see an earlier version, use `git show <revision>:<path>`. " +
    "Reading with Git (`git status`, `git diff`, `git log`) is fine.",
].join("\n");
