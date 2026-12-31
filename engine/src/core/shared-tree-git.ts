/**
 * An implementation attempt runs no Git command that changes this project's
 * index, HEAD, branches, stash or files (ADR-0221, loom#590).
 *
 * Attempts share one repository: `git add` stages a sibling's half-written
 * file, `git stash` takes it away, `git commit` moves the HEAD every sibling
 * is judged against. None of them is ever needed, because the engine reads an
 * attempt's work from the files on disk, never from a commit. An attempt in a
 * worktree of its own (ADR-0167) is held the same way: the stash and the
 * branches are still shared, and a commit there is not what gets installed.
 *
 * Two questions, asked of every Git invocation the subagent authority guard's
 * line walk finds (`gitInvocations`; there is one shell reader):
 *
 * - **What does it do?** (`gitEffect`) It leaves that state alone, writes it,
 *   or is unread. `JUDGMENTS` holds every subcommand the guard knows, each
 *   with the one judgment that says whether it always leaves, always writes,
 *   runs a command of its own, or is read by its words. A name it does not
 *   hold is unread, and refused as a write is: Git runs an alias or an
 *   external program for it, and either may write. A command that edits the
 *   files it is given as an Edit does (`apply` without an index option,
 *   `merge-file`) leaves that state alone.
 * - **Whose repository is it?** By the directory it runs in, moved by `-C`,
 *   `--git-dir` and `--work-tree`. Another repository (a test fixture) is not
 *   this rule's concern.
 *
 * A typed command is refused unless the guard can tell that it leaves this
 * project alone: a wrong refusal costs a retry, a wrong allowance a sibling's
 * work. So is one that is too much to read (ADR-0199). A script FILE is refused only for a certain write, here or where the
 * guard failed to observe the repository, since a test harness makes its
 * repositories at runtime and has no other spelling. One the guard cannot read
 * is allowed for the same reason.
 *
 * This is fast feedback, not containment: Git started inside a program (a test
 * runner, interpreter code) is not on the command line. The attempt's own
 * worktree is the wall.
 *
 * Pure: the caller says which directories are the project's.
 */

import { match } from "ts-pattern";
import { bundles, namesLongOption, splitAtEndOfOptions } from "./option-words";
import { GIT_COMMAND_OPTIONS, type CommandOptionSubcommand } from "./read-only-git";
import { UNSPELLED_ADVICE } from "./shell-line-lexer";
import { TOO_MUCH_ADVICE } from "./shell-match-views";
import { gitInvocations, type GitInvocation, type ProtectedPathContext } from "./subagent-authority";

/** One word of an invocation: its one spelling, or null when the shell completes it. */
type GitWord = string | null;

/**
 * What an invocation does to its repository's index, HEAD, branches, stash and
 * files, and to the records they rest on: an existing tag or note, a reflog, a
 * worktree's record, the configuration, an object nothing refers to any more.
 * `unread` when the guard cannot say, with the cause:
 *
 * - `command-name`: which program the command is, Git or another;
 * - `no-name`: no word spells the subcommand;
 * - `unknown-name`: the subcommand is none the guard knows;
 * - `form`: the shell completes a word that decides what it does;
 * - `runs-command`: it runs a command of its own.
 */
export type GitEffect =
  | Readonly<{ kind: "leaves" }>
  | Readonly<{ kind: "writes"; subcommand: string }>
  | Readonly<{ kind: "unread"; cause: "command-name" | "no-name" }>
  | Readonly<{ kind: "unread"; cause: "unknown-name" | UnreadForm; subcommand: string }>;

/** Why the words after a subcommand the guard knows do not say what it does. */
type UnreadForm = "form" | "runs-command";

const LEAVES: GitEffect = Object.freeze({ kind: "leaves" });

// ── What one subcommand's words do ───────────────────────────────────────────

/** What the words after a subcommand say it does. */
type Verdict = "leaves" | "writes" | UnreadForm;

/** How the words after a subcommand decide what it does. */
type ArgumentJudgment = (args: readonly GitWord[]) => Verdict;

/**
 * How one subcommand is judged. Its class is data, so what may write and what
 * the forms test must run are read from it, never probed for with sample words.
 */
type SubcommandJudgment =
  /** Every form reads, or writes only something new or named: objects, a file, a new repository, another host. */
  | Readonly<{ kind: "leaves" }>
  /** Judged as writing whatever its words: a form that only reads, such as `commit --dry-run`, is refused with the rest. */
  | Readonly<{ kind: "writes" }>
  /** Every form runs a command of its own, which this guard does not read. */
  | Readonly<{ kind: "runs-command" }>
  /** Its words say which. */
  | Readonly<{ kind: "by-words"; judge: ArgumentJudgment }>;

const leaves: SubcommandJudgment = Object.freeze({ kind: "leaves" });
const writes: SubcommandJudgment = Object.freeze({ kind: "writes" });
const runsCommand: SubcommandJudgment = Object.freeze({ kind: "runs-command" });
const byWords = (judge: ArgumentJudgment): SubcommandJudgment => Object.freeze({ kind: "by-words", judge });

const isStatic = (word: GitWord): word is string => word !== null;

/** The words that may be options: those before a `--`. */
function beforeEndOfOptions(args: readonly GitWord[]): readonly GitWord[] {
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
}

/** Is one of these options named, in any spelling Git accepts? */
const names = (options: readonly GitWord[], long: readonly string[], short: readonly string[]): boolean =>
  options.some((word) => word !== null && (namesLongOption(word, long) || bundles(word, short)));

/** Writes when one of the options that write is named; unread when the shell completes a word that may be one. */
const writingOptions = (long: readonly string[], short: readonly string[]): ArgumentJudgment =>
  (args) => {
    const options = beforeEndOfOptions(args);
    if (names(options, long, short)) return "writes";
    return options.every(isStatic) ? "leaves" : "form";
  };

const writesWithOption = (long: readonly string[], short: readonly string[]): SubcommandJudgment => byWords(writingOptions(long, short));

/** The words from the first that is none of `leading`, options that take no value. */
function afterLeading(args: readonly GitWord[], leading: readonly string[]): readonly GitWord[] {
  const start = args.findIndex((word) => word === null || !leading.includes(word));
  return start === -1 ? [] : args.slice(start);
}

/**
 * Leaves only with one of these operations as the first word after `leading`;
 * without any word, `bare`. Another option there may take the next word as its
 * value (`stash -m list`), so it names no operation.
 */
const leavesWithOperation = (operations: readonly string[], bare: "leaves" | "writes", leading: readonly string[] = []): SubcommandJudgment =>
  byWords((args) => {
    const [operation] = afterLeading(args, leading);
    if (operation === null) return "form";
    if (operation === undefined) return bare;
    return operations.includes(operation) ? "leaves" : "writes";
  });

/** An option word that takes no value and cannot turn a dry run off. */
const VALUELESS_OPTION = /^-[AdfknqruvxX]+$|^--(?:all|dry-run|force|quiet|update|verbose|cached)$/;

/** Writes unless it is a dry run: every option word is one that takes no value, so none swallows the `-n`. */
const writesUnlessDryRun: SubcommandJudgment = byWords((args) => {
  const words = beforeEndOfOptions(args);
  const options = words.filter(isStatic).filter((word) => word.startsWith("-"));
  const isDry = options.some((word) => word === "--dry-run" || bundles(word, ["n"])) && options.every((word) => VALUELESS_OPTION.test(word));
  if (!isDry) return "writes";
  return words.every(isStatic) ? "leaves" : "form";
});

const appliesToIndex = writingOptions(["index", "cached", "3way", "intent-to-add"], ["N"]);
/** `apply` edits files as an Edit does, but for the options that also change the index. */
const judgeApply: ArgumentJudgment = (args) => beforeEndOfOptions(args).includes("-3") ? "writes" : appliesToIndex(args);

/** `symbolic-ref` reads the one ref it is given; with a second operand, `-d` or `-m` it writes. */
const judgeSymbolicRef: ArgumentJudgment = (args) => {
  if (!args.every(isStatic)) return "form";
  const { options, operands } = splitAtEndOfOptions(args);
  const flags = options.filter((word) => word.startsWith("-"));
  const reads = flags.every((word) => ["-q", "--quiet", "--short", "--recurse", "--no-recurse"].includes(word));
  return reads && options.length - flags.length + operands.length <= 1 ? "leaves" : "writes";
};

/** `update-index --refresh` renews cached file times, as `git status` does; anything else changes entries. */
const judgeUpdateIndex: ArgumentJudgment = (args) =>
  args.every((word) => word === "-q" || word === "--refresh") ? "leaves" : "writes";

/** `reflog` shows one unless its first word is an operation that changes one. */
const judgeReflog: ArgumentJudgment = ([operation]) => {
  if (operation === null) return "form";
  return operation !== undefined && ["delete", "drop", "expire", "write"].includes(operation) ? "writes" : "leaves";
};

/** `hook run` runs a program; `hook list` names them. */
const judgeHook: ArgumentJudgment = ([operation]) => {
  if (operation === null) return "form";
  return operation === "list" ? "leaves" : "runs-command";
};

/** `replace` lists the replacements without an operand or with `-l`; any other form makes or deletes one. */
const judgeReplace: ArgumentJudgment = (args) => {
  const options = beforeEndOfOptions(args);
  if (names(options, ["delete", "edit", "graft", "convert-graft-file", "force"], ["d", "e", "g", "f"])) return "writes";
  if (!args.every(isStatic)) return "form";
  const isListing = names(options, ["list"], ["l"]) || args.every((word) => word.startsWith("-"));
  return isListing ? "leaves" : "writes";
};

/** Where `config` reads, and how it prints or types a value: none of it says whether it writes. */
const CONFIG_FLAGS: readonly string[] = [
  "--global", "--system", "--local", "--worktree", "--show-origin", "--show-scope", "--null", "-z", "--name-only", "--includes", "--no-includes",
  "--bool", "--int", "--bool-or-int", "--bool-or-str", "--path", "--expiry-date", "--no-type",
];
/** The same, for options that have a value: the next word, or one after `=`. */
const CONFIG_VALUE_OPTIONS: readonly string[] = ["--type", "--default", "--file", "-f", "--blob"];
const CONFIG_VALUE_GIVEN = /^--(?:type|default|file|blob)=/;
const CONFIG_READS: readonly string[] = [
  "list", "get", "--list", "-l", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool",
];

/** `config` reads with a word that says so, and when it is given one dotted name and no value. */
const judgeConfig: ArgumentJudgment = (args) => {
  const [first, ...rest] = args;
  if (first === null) return "form";
  if (first === undefined || CONFIG_READS.includes(first)) return "leaves";
  if (CONFIG_FLAGS.includes(first) || CONFIG_VALUE_GIVEN.test(first)) return judgeConfig(rest);
  if (CONFIG_VALUE_OPTIONS.includes(first)) {
    const [value, ...after] = rest;
    const verdict = judgeConfig(after);
    // A value the shell completes may become several words, and one of them an operation.
    return value === null && verdict === "leaves" ? "form" : verdict;
  }
  return rest.length === 0 && first.includes(".") ? "leaves" : "writes";
};

/** The repository `fetch` and `push` name, and the refspecs after it. A value of an option may stand before either. */
function repositoryAndRefspecs(args: readonly string[]): Readonly<{ repository: string | undefined; refspecs: readonly string[] }> {
  const { options, operands } = splitAtEndOfOptions(args);
  const [repository, ...refspecs] = [...options.filter((word) => !word.startsWith("-")), ...operands];
  return { repository, refspecs };
}

/** Does this refspec store what it fetches in a ref that is not a copy of a remote's? A URL is none. */
function storesInLocalRef(refspec: string): boolean {
  const colon = refspec.indexOf(":");
  const destination = colon === -1 || refspec.includes("://") ? "" : refspec.slice(colon + 1);
  return destination !== "" && !destination.startsWith("refs/remotes/");
}

/** `fetch` renews its copies of a remote's branches; a refspec or an option can make it write this repository's own. */
const judgeFetch: ArgumentJudgment = (args) => {
  // `--prune` deletes only such copies. It is an option by its whole name, not short for `--prune-tags`, which deletes tags.
  const options = beforeEndOfOptions(args).filter((word) => word !== "--prune");
  if (names(options, ["force", "update-head-ok", "refmap", "stdin", "set-upstream", "prune-tags"], ["f", "u", "P"])) return "writes";
  if (!args.every(isStatic)) return "form";
  return repositoryAndRefspecs(args).refspecs.some(storesInLocalRef) ? "writes" : "leaves";
};

/** The options of `push` that take no value and neither delete, force nor configure anything. */
const PLAIN_PUSH_OPTIONS: readonly string[] = [
  "-q", "--quiet", "-v", "--verbose", "--progress", "--no-progress", "--porcelain", "--tags", "--follow-tags", "--atomic", "--no-verify", "--thin", "-n", "--dry-run",
];
/** A remote by its name, a URL of another host, or `host:path`. Anything else (`file://`, a helper's `ext::`, a path) may lead to this repository. */
const REMOTE_REPOSITORY = /^\w[\w.-]*$|^(?:https?|ssh|git):\/\/|^[^/:]+:(?!:|\/\/)/;

/** `push` changes another repository, unless where it leads may be this one; a refspec that names or forces a ref there counts as a write. */
const judgePush: ArgumentJudgment = (args) => {
  if (!args.every(isStatic)) return "form";
  const { repository, refspecs } = repositoryAndRefspecs(args);
  const isPlain = splitAtEndOfOptions(args).options.every((word) => !word.startsWith("-") || PLAIN_PUSH_OPTIONS.includes(word))
    && (repository === undefined || REMOTE_REPOSITORY.test(repository))
    && !refspecs.some((refspec) => /^\+|:/.test(refspec));
  return isPlain ? "leaves" : "writes";
};

const judgeInit = writesWithOption(["separate-git-dir", "template", "shared"], []);

/**
 * Every subcommand of Git the guard knows, each with the one judgment of its
 * words, so none has two classes (a second entry does not compile). From
 * `git --list-cmds=main` and the manual pages of git 2.56, form by form; a
 * subcommand Git adds later is unread until it is put here.
 */
const JUDGMENTS = {
  // Every form leaves the state alone, unless an option makes it run a command (`GIT_COMMAND_OPTIONS`). `merge-file`
  // writes its result into the first file it is given, as an Edit of that file does.
  "annotate": leaves, "archive": leaves, "backfill": leaves, "blame": leaves, "bugreport": leaves, "bundle": leaves, "cat-file": leaves, "check-attr": leaves,
  "check-ignore": leaves, "check-mailmap": leaves, "check-ref-format": leaves, "cherry": leaves, "clone": leaves, "column": leaves, "commit-graph": leaves,
  "commit-tree": leaves, "count-objects": leaves, "credential": leaves, "credential-cache": leaves, "credential-store": leaves, "describe": leaves,
  "diagnose": leaves, "diff": leaves, "diff-files": leaves, "diff-index": leaves, "diff-pairs": leaves, "diff-tree": leaves, "difftool": leaves,
  "fast-export": leaves, "fetch-pack": leaves,
  "fmt-merge-msg": leaves, "for-each-ref": leaves, "format-patch": leaves, "format-rev": leaves, "fsck": leaves, "fsck-objects": leaves,
  "get-tar-commit-id": leaves, "grep": leaves, "hash-object": leaves, "help": leaves, "index-pack": leaves, "instaweb": leaves, "interpret-trailers": leaves,
  "last-modified": leaves, "log": leaves, "ls-files": leaves, "ls-remote": leaves, "ls-tree": leaves, "mailinfo": leaves, "mailsplit": leaves, "merge-base": leaves,
  "merge-file": leaves, "merge-tree": leaves, "mktag": leaves, "mktree": leaves, "multi-pack-index": leaves, "name-rev": leaves,
  "pack-objects": leaves, "pack-redundant": leaves, "pack-refs": leaves, "patch-id": leaves, "prune-packed": leaves, "range-diff": leaves,
  "repo": leaves, "request-pull": leaves, "rev-list": leaves, "rev-parse": leaves, "send-email": leaves, "shortlog": leaves, "show": leaves,
  "show-branch": leaves, "show-index": leaves, "show-ref": leaves, "status": leaves, "stripspace": leaves, "unpack-file": leaves,
  "unpack-objects": leaves, "update-server-info": leaves, "url-parse": leaves, "var": leaves, "verify-commit": leaves, "verify-pack": leaves,
  "verify-tag": leaves, "version": leaves, "whatchanged": leaves, "write-tree": leaves,

  // Judged as writing whatever its words.
  "am": writes, "checkout": writes, "checkout-index": writes, "cherry-pick": writes, "citool": writes, "commit": writes, "fast-import": writes,
  "filter-branch": writes, "gc": writes, "gui": writes, "history": writes, "merge": writes, "merge-index": writes, "merge-octopus": writes,
  "merge-one-file": writes, "merge-ours": writes, "merge-recursive": writes, "merge-resolve": writes, "merge-subtree": writes, "mergetool": writes,
  "pull": writes, "quiltimport": writes, "read-tree": writes, "rebase": writes, "replay": writes, "reset": writes, "restore": writes,
  "revert": writes, "send-pack": writes, "subtree": writes, "svn": writes, "switch": writes, "update-ref": writes,

  // A dry run leaves it alone.
  "add": writesUnlessDryRun, "clean": writesUnlessDryRun, "mv": writesUnlessDryRun, "prune": writesUnlessDryRun, "rm": writesUnlessDryRun,
  "stage": writesUnlessDryRun,

  // An option makes it write.
  "apply": byWords(judgeApply),
  "branch": writesWithOption(
    ["delete", "delete-merged", "move", "force", "set-upstream-to", "unset-upstream", "edit-description"], ["d", "D", "m", "M", "f", "C", "u"],
  ),
  "daemon": writesWithOption(["enable"], []),
  "init": judgeInit,
  "init-db": judgeInit,
  "repack": writesWithOption(["drop-filtered"], ["d"]),
  "tag": writesWithOption(["delete", "force"], ["d", "f"]),

  // Its operation says which.
  "bisect": leavesWithOperation(["log", "view", "visualize", "terms", "help"], "leaves"),
  "maintenance": leavesWithOperation(["is-needed"], "leaves"),
  "notes": leavesWithOperation(["list", "show", "get-ref"], "leaves"),
  "reflog": byWords(judgeReflog),
  "refs": leavesWithOperation(["list", "exists", "verify", "optimize"], "leaves"),
  "remote": leavesWithOperation(["show", "get-url", "update", "prune"], "leaves", ["-v", "--verbose"]),
  "rerere": leavesWithOperation(["diff", "status", "remaining"], "writes"),
  "sparse-checkout": leavesWithOperation(["list", "check-rules"], "leaves"),
  "stash": leavesWithOperation(["list", "show", "create"], "writes"),
  "submodule": leavesWithOperation(["status", "summary"], "leaves", ["-q", "--quiet", "--cached"]),
  "worktree": leavesWithOperation(["list"], "leaves"),

  // Its other words say which.
  "config": byWords(judgeConfig),
  "fetch": byWords(judgeFetch),
  "hook": byWords(judgeHook),
  "push": byWords(judgePush),
  "replace": byWords(judgeReplace),
  "symbolic-ref": byWords(judgeSymbolicRef),
  "update-index": byWords(judgeUpdateIndex),

  "for-each-repo": runsCommand,
} as const satisfies Readonly<Record<string, SubcommandJudgment> & Record<CommandOptionSubcommand, SubcommandJudgment>>;

/** The same, looked up by a name a command line spells. */
export const GIT_SUBCOMMAND_JUDGMENTS: ReadonlyMap<string, SubcommandJudgment> = new Map(Object.entries(JUDGMENTS));

/** Whole options of `send-email` that take an address, not short for `--to-cmd` and `--cc-cmd`. */
const ADDRESS_OPTION = /^--(?:to|cc)(?:=|$)/;

/** What the words after `subcommand` say it does. One that leaves may still be given a command to run. */
function verdictOf(subcommand: string, judgment: SubcommandJudgment, args: readonly GitWord[]): Verdict {
  const verdict = judgment.kind === "by-words" ? judgment.judge(args) : judgment.kind;
  const runs = GIT_COMMAND_OPTIONS.get(subcommand);
  const options = beforeEndOfOptions(args).filter((word) => word === null || !ADDRESS_OPTION.test(word));
  const isGivenCommand = runs !== undefined && names(options, runs.long, runs.short);
  return verdict === "leaves" && isGivenCommand ? "runs-command" : verdict;
}

// ── What one invocation does ─────────────────────────────────────────────────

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
  if (request.kind === "completed-by-shell") return { kind: "unread", cause: "no-name" };
  const { name, args } = request;
  // `git <subcommand> --help` alone prints a manual page, `-h` its usage.
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return LEAVES;
  const judgment = GIT_SUBCOMMAND_JUDGMENTS.get(name);
  if (judgment === undefined) return { kind: "unread", cause: "unknown-name", subcommand: name };
  const verdict = verdictOf(name, judgment, args);
  if (verdict === "leaves") return LEAVES;
  return verdict === "writes" ? { kind: "writes", subcommand: name } : { kind: "unread", cause: verdict, subcommand: name };
}

/** What `git <words>` does to its repository (`GitEffect`). */
export const gitEffect = (words: readonly GitWord[]): GitEffect => effectOf(readGit(words).request);

// ── Whose repository it is ───────────────────────────────────────────────────

/**
 * Whose repository a directory is in: this project's (its main tree, any tree
 * that shares its Git directory, or one that keeps its own inside it, as a
 * submodule does), none of its (`elsewhere`, another one or none at all), or
 * `unobserved`, with why, when it could not be read.
 */
export type Repository =
  | Readonly<{ kind: "project" }>
  | Readonly<{ kind: "elsewhere" }>
  | Readonly<{ kind: "unobserved"; reason: string }>;

/**
 * Whose repository a directory is in. The directory is absolute and as the
 * command spells it, so it may hold `..` or a symlink.
 */
export type RepositoryProbe = (directory: string) => Repository;

/** Whose repository an invocation works on; `unknown` when its words do not say, so no directory was asked about. */
type WorkedRepository = Repository | Readonly<{ kind: "unknown" }>;

const UNKNOWN: WorkedRepository = Object.freeze({ kind: "unknown" });

/** `path` as Git reads it from `base`; null when it is relative and `base` is unknown. */
function under(base: string | null, path: string): string | null {
  if (path.startsWith("/")) return path;
  return base === null ? null : `${base}/${path}`;
}

/** Configuration can move the worktree (`core.worktree`), and `--config-env` holds a value the guard does not see. */
const movesWorktree = ({ name, value }: GlobalOption): boolean =>
  name === "--config-env" || (name === "-c" && (value === null || /^core\.worktree(?:=|$)/i.test(value)));

/** The directories Git works on when it starts in `from`: where it finds the repository, and the tree it writes. None when a word hides one. */
function workedDirectories(globals: readonly GlobalOption[], from: string | null): readonly string[] {
  if (globals.some(movesWorktree)) return [];
  let base = from;
  for (const { value } of globals.filter(({ name }) => name === "-C")) {
    if (value === null) return [];
    base = under(base, value);
  }
  const located = (option: string): string | null => {
    const given = globals.findLast(({ name }) => name === option);
    if (given === undefined) return base;
    // The shell expands no tilde inside `--git-dir=~/x`, and Git expands none.
    return given.value === null || given.value.startsWith("~") ? null : under(base, given.value);
  };
  const directories = [located("--git-dir"), located("--work-tree")];
  return directories.every((directory) => directory !== null) ? directories : [];
}

const isUnobserved = ({ kind }: WorkedRepository): boolean => kind === "unobserved";

/** Whose repository the invocation works on when it starts in `from`. It reads one directory's repository and writes the other's files: either one is enough. */
function repositoryFrom(globals: readonly GlobalOption[], from: string | null, repositoryAt: RepositoryProbe): WorkedRepository {
  const worked = workedDirectories(globals, from).map(repositoryAt);
  return worked.find(({ kind }) => kind === "project") ?? worked.find(isUnobserved) ?? worked[0] ?? UNKNOWN;
}

/** Whose repository the invocation works on: what every directory it may start in agrees on. */
function repositoryOf(globals: readonly GlobalOption[], { start }: Extract<GitInvocation, { kind: "read" }>, repositoryAt: RepositoryProbe): WorkedRepository {
  if (start.kind === "relocated") return UNKNOWN;
  if (start.kind === "unknown") return repositoryFrom(globals, null, repositoryAt);
  const [first, ...others] = start.directories;
  const answer = repositoryFrom(globals, first, repositoryAt);
  const answers = others.map((directory) => repositoryFrom(globals, directory, repositoryAt));
  if (answers.every(({ kind }) => kind === answer.kind)) return answer;
  return [answer, ...answers].find(isUnobserved) ?? UNKNOWN;
}

// ── The decision ─────────────────────────────────────────────────────────────

/**
 * A Git command an implementation attempt may not run: its segment, what it
 * does or that it cannot be read, and whose repository it does it in: this
 * project's, or one the guard cannot tell or could not observe. A line the
 * guard could not cut into commands names one somewhere, so no repository was
 * asked about.
 */
export type SharedTreeGitWrite =
  | Readonly<{
      segment: string;
      effect: Exclude<GitEffect, { kind: "leaves" }>;
      repository: Exclude<WorkedRepository, { kind: "elsewhere" }>;
    }>
  | Readonly<{ segment: string; effect: UnreadLine; repository: null }>;

/** Why the guard could not cut a line into commands. */
type UnreadLine = Readonly<{ kind: "unread-line"; cause: Extract<GitInvocation, { kind: "unread-line" }>["cause"] }>;

/** The subcommands of which some form may write. */
const MAY_WRITE: readonly string[] = [...GIT_SUBCOMMAND_JUDGMENTS].filter(([, { kind }]) => kind !== "leaves").map(([name]) => name);
const WRITING_NAME = new RegExp(`\\b(?:${MAY_WRITE.join("|")})\\b`);

/** Does text the guard cannot cut into commands name one of them behind the first `git` in it? In one pattern, each `git`
 *  after that would have the rest of the text searched again. */
function namesGitWrite(text: string): boolean {
  const first = /\bgit\b/.exec(text);
  return first !== null && WRITING_NAME.test(text.slice(first.index + first[0].length));
}

function judgeInvocation(invocation: GitInvocation, repositoryAt: RepositoryProbe): SharedTreeGitWrite | null {
  if (invocation.kind === "unread-line") {
    const { segment, cause } = invocation;
    const mayWrite = !("spellings" in invocation) || invocation.spellings.some(namesGitWrite);
    return mayWrite ? { segment, effect: { kind: "unread-line", cause }, repository: null } : null;
  }
  const { globals, request } = readGit(invocation.words);
  const read = effectOf(request);
  if (read.kind === "leaves") return null;
  const effect: Exclude<GitEffect, { kind: "leaves" }> = invocation.program === "unread" ? { kind: "unread", cause: "command-name" } : read;
  const repository = repositoryOf(globals, invocation, repositoryAt);
  if (repository.kind === "elsewhere") return null;
  // What a script's own words leave open is its runtime's; a repository the guard failed to observe is not.
  if (invocation.origin === "script" && (effect.kind !== "writes" || repository.kind === "unknown")) return null;
  return { segment: invocation.segment, effect, repository };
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

/**
 * The subcommands a plain command does the same to a file as, and when to use
 * it. The purpose is a condition: `git rm --cached` keeps the file that `rm`
 * would delete.
 */
const PLAIN_COMMAND_PURPOSES: ReadonlyMap<string, string> = new Map([
  ["mv", "To move a file"],
  ["rm", "To delete a file"],
]);

/** The plain command to use instead of `git <subcommand>`, as a sentence to append; empty where there is none. */
const plainCommandText = (subcommand: string): string => {
  const purpose = PLAIN_COMMAND_PURPOSES.get(subcommand);
  return purpose === undefined
    ? ""
    : ` ${purpose}, use plain \`${subcommand}\`: the engine reads the result from the files on disk, and nothing needs it staged.`;
};

const NAMES_GIT_TEXT = "and it names a Git command that may change the repository. Split the line into simple commands, or simplify it.";
const UNREAD_LINE_TEXT: Readonly<Record<UnreadLine["cause"], string>> = Object.freeze({
  "unparseable": `the guard cannot parse this line, ${NAMES_GIT_TEXT}`,
  "too-deep": `this line nests commands more deeply than the guard reads, ${NAMES_GIT_TEXT}`,
  "unread-program": "this command gives a shell a text the guard cannot read, which may be a Git command that changes the repository. Write the commands out on the line.",
  "unspelled-words": `the guard cannot tell every word of this command, so it may run a Git command that changes the repository. ${UNSPELLED_ADVICE}`,
  "too-much": `this command can expand in more ways than the guard reads, so it may run a Git command that changes the repository. ${TOO_MUCH_ADVICE}`,
});

/** Why the command is refused, by what the guard read of it. */
const effectText = (effect: SharedTreeGitWrite["effect"]): string =>
  match(effect)
    .with({ kind: "unread-line" }, ({ cause }) => UNREAD_LINE_TEXT[cause])
    .with({ kind: "writes" }, ({ subcommand }) =>
      `\`git ${subcommand}\`, as written here, changes the index, HEAD, a branch, the stash, the files or a shared record of a Git repository.` +
      plainCommandText(subcommand))
    .with({ cause: "command-name" }, () => "the guard cannot read which program it runs, and it may be Git. Write the program's name out.")
    .with({ cause: "no-name" }, () => "the guard cannot read which Git command it runs, or with which options, so it may change the repository.")
    .with({ cause: "unknown-name" }, ({ subcommand }) =>
      `\`git ${subcommand}\` is not one of the Git commands Loom knows, so it may be an alias that writes. Write the Git command it stands for.`)
    .with({ cause: "form" }, ({ subcommand }) =>
      `\`git ${subcommand}\` may change the repository, and the guard cannot read this form: the shell completes one of its words at runtime. Write every word out.`)
    .with({ cause: "runs-command" }, ({ subcommand }) =>
      `\`git ${subcommand}\`, as written here, runs a command of its own, which the guard does not read, so it may change the repository. Run that command by itself.`)
    .exhaustive();

/** Whose repository it is, as far as the guard can tell. */
const repositoryText = (repository: NonNullable<SharedTreeGitWrite["repository"]>): string =>
  match(repository)
    .with({ kind: "project" }, () => "It runs in this project's repository, which other Agents work in too.")
    .with({ kind: "unobserved" }, ({ reason }) => `The guard cannot tell which repository it runs in, and it may be this project's: ${reason}.`)
    .with({ kind: "unknown" }, () =>
      "The guard cannot tell which repository it runs in, and it may be this project's. " +
      "For a repository of your own (a test fixture), name it in each command, written out and not in a variable: `git -C <absolute path> …`, " +
      "or, on a line with no loop, `if` or subshell, `cd <absolute path> && git … && git …`.")
    .exhaustive();

/** The refusal of a Git command that would, or may, change this project's repository, and what to do instead. */
export const sharedTreeGitRefusal = (taskId: string, { segment, effect, repository }: SharedTreeGitWrite): string => [
  `BLOCKED: \`${segment}\` is not for an implementation attempt to run (${taskId}, ADR-0221): ${effectText(effect)}`,
  ...(repository === null ? [] : [repositoryText(repository)]),
  "Leave your files in the tree as they are: the engine reads and records them there, and nothing you do needs a commit, a stash or a staged file. " +
    "To undo a change, edit the file back; to delete or move one of your files, use `rm` or `mv`; to see an earlier version, use `git show <revision>:<path>`. " +
    "Reading with Git (`git status`, `git diff`, `git log`) is fine.",
].join("\n");
