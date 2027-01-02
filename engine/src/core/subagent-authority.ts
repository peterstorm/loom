/**
 * Subagent authority (ADR-0067 D6, amended): which Bash commands a SUBAGENT may
 * not run because they mutate audit or orchestration authority. The harness
 * adapters (Claude Code `guard-subagent-authority`, Pi's `tool_call` twin) call
 * this only for calls the harness itself attributes to a subagent; parent
 * calls never reach it.
 *
 * This is DEFENCE IN DEPTH. A ballot's authority rests on the data path — the
 * capture attestation the capturing harness writes into the protected store
 * and `verify --from` / adjudication re-check — not on this fence. The fence
 * keeps the obvious doors shut. It refuses a command that breaks one of these
 * rules, and one it cannot read well enough to tell:
 *
 *  1. AUTHORITY HELPER OPERATIONS. `helper security-audit <op>` and
 *     `helper orchestration <op>` are refused unless the operation is a
 *     read-only projection. The split is DERIVED from each helper's operation
 *     table (`security-audit-operations.ts`, `orchestration-operations.ts`): an
 *     operation whose `subagent` trait is `read-only` writes nothing and is
 *     allowed; every `parent-only` operation writes run state and is refused. An
 *     operation that is not statically one known name is refused too. So is a
 *     whole helper only the operator's session runs (`PARENT_ONLY_HELPERS`):
 *     `revise-contract` changes what every Task is measured against (ADR-0215).
 *  2. HARNESS ENTRYPOINTS. A Loom CLI hook route (`subagent-stop`,
 *     `post-tool-use`, … — the harness's job, never an agent's) and a nested
 *     harness (`claude`, `pi`, `npx|bunx|pnpm dlx` of either) are refused.
 *     So is every `helper report-problem` this walk finds (ADR-0178): the
 *     shell admits the bare one before it asks here, and any other form would
 *     print a receipt that nothing records.
 *  3. AUTHORITY PATH WRITES. A write onto a registered audit run's authority
 *     entries (`audit-run-authority.ts`), onto the run directory itself or an
 *     ancestor of it (`rm -rf <run>`, `cp x <run>/`, `tar -C <parent>`), or into
 *     a protected Loom directory (the subagent dir that holds the run registry
 *     and the capture attestation store, the machine definitions).
 *     `agents/<owner>/{scratch,artifacts}/**` stay writable. A pipe-chain that
 *     REFERENCES an authority path may contain only read-only segments, and no
 *     segment anywhere may REDIRECT output onto one. A segment that runs one of
 *     the Loom package's read-only scripts (`read-context-packet.ts`, …) by its
 *     plain path is a read-only segment, whatever paths it names, and so is
 *     a `git` invocation that writes nothing outside the repository's own
 *     `.git` (`read-only-git.ts`: `git -C <checkout> fetch`). On a typed
 *     line that may rebind a command name (`commandNamesRebound`: `hash`,
 *     `alias`, `enable`, a function, `source`, `trap`, `mapfile`, an `eval`
 *     that may do one, `PATH`, a loader variable) no segment is read-only by
 *     its head. A bare
 *     assignment of an inert name (`inertNamesOf`: `T=$CLAUDE_JOB_DIR/tmp`,
 *     whose every read the guard splices) names a path without writing above
 *     it, and a `for NAME in WORDS` header binds NAME to each word the same
 *     way (loom#282); every other assignment is judged as a write over what
 *     it names.
 *
 * Normalisations (every form reaches the same three rules): a head's quotes and
 * backslash escapes are dropped (`"loom"`, `\loom`, `l\oom`); wrappers are unwrapped (`env`,
 * `sudo`, `time`, `command`, `builtin`, `nice`, `nohup`, `timeout`, `stdbuf`,
 * `setsid`, …), `coproc` and `!` are syntax; `bash -c`, `eval`, `xargs`,
 * `find -exec`, `env -S`, a trap's action (core/shell-nested-programs),
 * substitutions and the heredoc bodies a shell reads run as programs of their
 * own, a trap and a function's body wherever the line has moved by then; the
 * first command of that body is found behind the definition (`f() { loom`); a
 * shell FED a program — through a pipe, a here-string (`<<<`), an input
 * redirect, a script file argument, `source`/`.`, or an executed `./x.sh` —
 * has that program judged (a script file is read at decision time through the
 * filesystem port, bounded and regular-file-only; an
 * unreadable one refuses only a line that concerns authority; a script FILE is
 * judged on the paths it names literally); an interpreter's literal code
 * (every inline program its option grammar takes, core/shell-inline-program:
 * `python -c`, `python3 -Sc`, `node -pe`, `perl -lne … -e …`, `php -R`,
 * an awk program; code fed through a pipe, a here-string or an input
 * redirect; and a here-document the interpreter reads as its program,
 * `python3 - <<'EOF'`) is judged as code, never as shell lines or path
 * arguments (#378, #315): refused when it invokes a writing helper operation
 * or a hook route, or loads an engine authority module, and judged on the
 * paths its tokens name (`codeTouches`).
 *
 * The shell globs a whole word, never text inside one (`PieceExpansion`,
 * core/shell-path-pieces): a
 * word's whole view, its fused redirect target, a part its unquoted
 * metacharacters cut off and a `NAME=` value (globbed where the name is later
 * read unquoted) are patterns, which may reach above an authority root. A
 * `--flag=` value, a fused short option, a piece a quoted argument separates
 * and a token of code are embedded text: a program may still expand it
 * (`watch "rm -rf …"`), so a pattern there names what it matches at or inside
 * a root, but reaches above one only through a substitution's output. The
 * argument of a call known to expand patterns (`glob.glob("/t*")`, `globSync`,
 * `Dir[…]`: core/code-pattern-expanders) is a pattern like a whole word, and
 * reaches as one. A quoted whole word is judged as a pattern: its views are
 * quote-collapsed, and a program may expand it itself (`find -path`).
 *
 * Paths are judged against the canonical run directories the registry holds
 * (each in every spelling: as registered and its realpath), and each literal
 * path also in its canonical spelling (the realpath of its deepest existing
 * ancestor), so a symlinked alias of a run reaches it. Relative words resolve
 * against every directory the SEGMENT may run in (`lineDirectories`): each
 * segment's move, as the one move resolver both Bash guards share reads it
 * (core/shell-directory-moves, ADR-0120: `cd`/`pushd`/`popd` in any spelling,
 * an `eval`'d or timed move, and a launcher's directory, `env -C`/`sudo -D`,
 * where only the launched command runs), is followed through its separators — after
 * `&&` only where the move succeeded, after `||` only where it failed, after
 * `;` either way, a move in a pipeline or behind `&` staying in its subshell,
 * a bare relative target searched along `CDPATH` — and a line with compound
 * syntax, or a move the guard cannot place, falls back to every directory the
 * line may reach — as does a line that may turn on lastpipe or physical `cd`;
 * a line that may set `CDPATH` or `HOME` makes the moves they steer unknown.
 * `~` resolves against home; a variable the line binds to a spliceable value
 * (`lineVariables`), a variable the shell inherits from the observed
 * environment (`parseInheritedEnvironment`), and `$PWD` (every directory the
 * segment may run in) are judged with their values in place as well as as
 * written — a value's own references in turn — (past 16 spellings, or an
 * unquoted read on a line that may set `IFS`, such a word fails closed). An
 * inherited variable no line on the way rebinds holds exactly its observed
 * value, so a `cd` through it is placed and a git or read-only script word
 * that reads it has that one spelling. Globs and brace/quote/parameter views go
 * through the shared match views. When the registry is UNREADABLE every path
 * whose segments name an authority entry is treated as authority (fail
 * closed); the same suffix rule covers words the shell completes at runtime on
 * a typed line.
 *
 * One decision reads its command within one budget (`ReadingBudget`,
 * core/shell-match-views, ADR-0199). What the walk spells out, matches, places,
 * parses, resolves or reads from a script is charged before it is done, and a
 * command that costs more is refused for that (`too-much-to-read`): what was not
 * read may be anything.
 *
 * A command of which some words are not known (a brace expansion too large to
 * write out, or one that bash versions expand differently) is refused whole
 * (`unspelled-words`, ADR-0179).
 *
 * Known gaps (most pinned as allowed in tests/core/subagent-authority.test.ts):
 * a command or helper NAME the shell constructs from pieces, none of which the
 * guard refuses by itself (a command held in a variable), a variable whose
 * value the guard cannot see — set to a substitution's output (`T=$(cat f)`), by a shell profile, or to a
 * value that does not splice — holding an authority path, a `cd` through such
 * a variable (its target is unknown, and an unknown directory is judged by
 * authority entry names alone), physical `cd` through a symlink after an
 * earlier `cd` on the line, interpreter code built at runtime (base64, string
 * concatenation) or holding a path the shell completes at runtime (`perl -e
 * "chdir '$D'; unlink 'ledger.json'"`: an inline program's word is code, never
 * a path argument, ADR-0150), a script whose text is runtime-built and then
 * run, a symlink to a run created on the same line with a runtime-built
 * target, an interpreter's own script FILE (only literal code is scanned), and an embedded pattern (`PieceExpansion`) that matches
 * only an ANCESTOR of an authority root and that a program hands to a shell
 * (`watch "rm -rf /tm*"`) or expands in a way core/code-pattern-expanders does
 * not read, a pattern built at runtime among them (one that names a root or what
 * is inside one is refused). State an earlier Bash call left behind (`HOME`, `CDPATH`,
 * `IFS`, a `hash`, an alias or a function) reaches a later call only through
 * the shell state Claude Code carries between calls, which this guard refuses
 * every subagent write into (the hook passes it among `protectedDirectories`),
 * or a profile, which is the user's own. None of
 * them can produce an attested capture: the attestation store is protected and
 * written only by the capturing harness process.
 *
 * Pure: strings in, a decision out; the filesystem is a port.
 */

import { isAbsolute, normalize } from "node:path";
import { match, P } from "ts-pattern";
import { append } from "./append";
import { SECURITY_AUDIT_AUTHORITY_ENTRIES } from "./audit-run-authority";
import { expandedPatterns } from "./code-pattern-expanders";
import { BUN_IN_ROOT, ROOT_START, scriptOf } from "./bun-root-start";
import { READ_ONLY_SCRIPTS } from "./loom-cli-command";
import { isRecord } from "./plain-record";
import { substitutionViews } from "./shell-substitution";
import type { SegmentOp } from "./shell-command";
import { plainReading, UNSPELLED_ADVICE } from "./shell-line-lexer";
import {
  analyzeCommandHead,
  ASSIGNMENT_WORD,
  calledCommand,
  commandAsSplit,
  commandNamesRebound,
  commandWords,
  evaluatedWords,
  hasReadOnlyHead,
  isReadOnlySubcommandInvocation,
  headBase,
  loopHeader,
  isSetByShell,
  mayBindUnseenName,
  mayRebind,
  pipeChains,
  redirectsInWord,
  segmentWords,
  SHELL_STATE_NAMES,
  unquote,
  viewedPipeChains,
  withoutQuotes,
  withoutReservedWords,
  type SplitCommand,
} from "./shell-command-head";
import {
  changesDirectoryOnly,
  fromWorkingDirectory,
  landingOf,
  mayRebindWorkingDirectory,
  placedMove,
  STAYS,
  WORKING_DIRECTORY_VARIABLE,
  writtenMove,
  type DirectoryMove,
  type MoveBindings,
  type SegmentMove,
  type WrittenMove,
} from "./shell-directory-moves";
import {
  MAX_SUBSTITUTION_DEPTH,
  heredocsForFunctions,
  splitHeredocs,
  type HeredocBody,
  type HeredocCode,
} from "./shell-heredoc";
import { inlinePrograms, scriptWords, segmentCommand, type InterpreterReading, type SegmentCommand } from "./shell-inline-program";
import { argumentCommands, quotedCommands } from "./shell-argument-commands";
import { lineTexts, placeNested, type HandedText, type SegmentTexts } from "./shell-nested-programs";
import { LOOSE_TEXT_ADVICE, looseTexts } from "./shell-loose-texts";
import { redirectOperands } from "./shell-redirects";
import { codeTokens, wordPieces, type PathPiece, type WordOrigin } from "./shell-path-pieces";
import {
  collapseVariants,
  hasRuntimePart,
  foldedPaths,
  holdsGlob,
  commandShown,
  holdsStandInTag,
  isSpent,
  isWildcardStandIn,
  leadingDotPolicyOf,
  literalSpelling,
  PARSED_COST,
  readingBudget,
  segmentGlobMatches,
  spellingWithin,
  spend,
  TOO_MUCH_ADVICE,
  wordViews,
  type LeadingDotPolicy,
  type ReadingBudget,
} from "./shell-match-views";
import {
  displayFields,
  literalFields,
  literalText,
  tagMeaning,
  wordParts,
  type DisplayFields,
  type DisplayText,
  type LiteralFields,
  type LiteralText,
} from "./shell-word-parts";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";

// ── Inputs and decision ──────────────────────────────────────────────────────

/** What the registry said about audit runs: their canonical directories, or
 *  that it could not be read (the guard then fails closed on authority-shaped
 *  paths everywhere). */
export type RegisteredRuns =
  | Readonly<{ kind: "known"; directories: readonly string[] }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

export type SubagentAuthorityContext = Readonly<{
  /** The calling agent's working directory (absolute), or null when the
   *  harness did not say — relative paths are then judged by the suffix rule. */
  cwd: string | null;
  /** The home directory `~` expands to, or null when unknown. */
  home: string | null;
  runs: RegisteredRuns;
  /** Absolute directories no subagent may write into at all (the subagent dir,
   *  the machine definitions, the shell state Claude Code carries between Bash
   *  calls), each in every spelling the shell might use. */
  protectedDirectories: readonly string[];
  /** Each authority helper's operations, split by the trait its table declares. */
  helperOperations: AuthorityHelperOperations;
  /** The Loom CLI's harness-hook routes: a subagent never invokes a hook
   *  entrypoint — the harness does — so a command naming one is refused. */
  hookRoutes: HarnessHookRoutes;
  /** The running Loom package's read-only scripts (`scripts/read-context-packet.ts`,
   *  …), by absolute path in every spelling: a segment that runs one plainly
   *  reads, whatever paths it names (`loomCommands().readOnlyScripts`). */
  readOnlyScripts: readonly string[];
  /** The running Loom package's scripts that bun is started in `/` for and that
   *  do not work there, by absolute path in every spelling
   *  (`loomCommands().typedScripts`). */
  typedScripts: readonly string[];
  /** The directories a bare relative `cd` target is searched in (`CDPATH`,
   *  parsed by `parseCdSearchPath`); empty when the variable is unset. */
  cdSearchPath: readonly string[];
  /** The environment the agent's shell inherits. The hook observes its own
   *  process environment, which the harness gives the agent's shell too; a
   *  caller must never pass any other. A word reading one of its variables is
   *  judged with the observed value in place as well as as written. */
  environment: InheritedEnvironment;
  /** What the guard may observe of the filesystem at decision time. */
  filesystem: SubagentFilesystemView;
}>;

declare const INHERITED_ENVIRONMENT: unique symbol;

/**
 * The variables a subagent's shell inherits whose observed values the guard
 * splices: each name a shell identifier the shell does not set itself, each
 * value literal path text that reads the same wherever an unquoted reference
 * expands it (no whitespace, glob, quote, `$` or `~`). Minted only by
 * `parseInheritedEnvironment`.
 */
export type InheritedEnvironment = ReadonlyMap<string, string> & { readonly [INHERITED_ENVIRONMENT]: true };

const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LITERAL_PATH_TEXT = /^[A-Za-z0-9_.\/:@%+,=-]*$/;

/** The environment a subagent's shell inherits, as the variables the guard can splice. */
export function parseInheritedEnvironment(environment: Readonly<Record<string, string | undefined>>): InheritedEnvironment {
  const inherited = new Map<string, string>();
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined || !SHELL_IDENTIFIER.test(name) || isSetByShell(name)) continue;
    if (LITERAL_PATH_TEXT.test(value)) inherited.set(name, value);
  }
  // The one mint of the brand.
  const parsed: ReadonlyMap<string, string> = inherited;
  return parsed as InheritedEnvironment;
}

/**
 * `CDPATH` as the directories a bare relative `cd` target is searched in, in
 * order. An empty entry is the current directory, as bash reads it; an unset or
 * empty variable searches nothing (the target resolves against the current
 * directory alone).
 */
export const parseCdSearchPath = (value: string | undefined): readonly string[] =>
  value === undefined || value === "" ? [] : value.split(":").map((entry) => (entry === "" ? "." : entry));

/** One script the guard read at decision time, or why it could not. */
export type ScriptRead =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * The filesystem port of the decision (the shell implements it; tests use
 * `LEXICAL_FILESYSTEM` or their own fake):
 * - `canonicalize` maps an absolute path to its canonical spelling — the
 *   realpath of its deepest existing ancestor plus the rest — so a symlinked
 *   alias of a run directory (`/tmp` ↔ `/private/tmp`, a planted link) is
 *   judged as the run it reaches;
 * - `readScript` reads a script a command would execute, or the manifest of the
 *   package a CLI is in (bounded, no-follow).
 */
export type SubagentFilesystemView = Readonly<{
  canonicalize: (absolutePath: string) => string;
  readScript: (absolutePath: string) => ScriptRead;
}>;

/** The view with no filesystem behind it: paths are judged lexically and no
 *  script can be read (an unreadable script refuses only an authority-relevant line). */
export const LEXICAL_FILESYSTEM: SubagentFilesystemView = Object.freeze({
  canonicalize: (absolutePath: string) => absolutePath,
  readScript: () => ({ kind: "unreadable" as const, reason: "no filesystem view" }),
});

/**
 * The context as the guard judges in it: every text it holds is outside text,
 * read by one walk (`literalFields`, loom#314, ADR-0125) when the line is read
 * (`readAuthorityLine`). That is the working directory, home, the run and
 * protected directories, the read-only scripts, the search path, and whatever
 * the filesystem answers (a canonical path, a script's text, a reason). None
 * can then spell a word tag. Every judgment takes this type and none takes the
 * observed context, so a field added to the context is read with the rest, and
 * a judgment cannot be handed a context that was not read.
 *
 * A canonical path is only ever compared literally with the roots and the
 * read-only scripts (`literalTouches`, `runsReadOnlyScript`), which are read
 * the same way, so a directory whose real name holds a reserved code unit
 * still equals its configured root. A glob, the only path a stand-in tag
 * matters in, is never canonicalized; a known-word tag in the unresolved rest
 * of a path reads as U+FFFD there, which names no root that does not hold it.
 */
type LiteralContext = LiteralFields<SubagentAuthorityContext>;

/** The filesystem port as the guard reads it: what it answers is read text. */
type LiteralFilesystem = LiteralContext["filesystem"];

/** The helpers whose write operations are subagent-forbidden. */
const AUTHORITY_HELPERS = ["security-audit", "orchestration"] as const;
export type AuthorityHelper = (typeof AUTHORITY_HELPERS)[number];

/** The helpers without operations that no subagent may run in any form. */
const PARENT_ONLY_HELPERS = ["revise-contract"] as const;
type ParentOnlyHelper = (typeof PARENT_ONLY_HELPERS)[number];

/**
 * One helper's operation names, split by its table's `subagent` trait:
 * `readOnly` holds the `read-only` projections (they write nothing),
 * `known` every operation the dispatcher accepts. The split is derived from
 * the tables by the shell (`handlers/pre-tool-use/subagent-authority-operations`)
 * — core may not import the handler tables, and must not keep a copy of them.
 */
export type HelperOperationSplit = Readonly<{ known: ReadonlySet<string>; readOnly: ReadonlySet<string> }>;
export type AuthorityHelperOperations = Readonly<Record<AuthorityHelper, HelperOperationSplit>>;

/** The routes of each hook type (`subagent-stop` → `dispatch`, …), derived from the CLI's routing table by the shell. */
export type HarnessHookRoutes = ReadonlyMap<string, ReadonlySet<string>>;

/** The refusal of a command as the guard judged it: each text is guard text, a tag still its
 *  reserved code unit. Never leaves the guard; `SubagentAuthorityRefusal` does. */
type CommandRefusal =
  | Readonly<{ rule: "authority-helper-operation"; segment: string; helper: AuthorityHelper | "unresolved"; operation: string | null }>
  | Readonly<{ rule: "parent-only-helper"; segment: string; helper: ParentOnlyHelper }>
  | Readonly<{ rule: "authority-path-write"; segment: string; path: string }>
  | Readonly<{ rule: "unparseable-authority-command"; segment: string }>
  /** Reading the command spends the whole budget of its decision (ADR-0199): `segment` is how the command begins. */
  | Readonly<{ rule: "too-much-to-read"; segment: string }>
  /** Some words of the command are not known (`PlainReading`), so it may be any command. */
  | Readonly<{ rule: "unspelled-words"; segment: string; reason: string }>
  /** `reader` is given a text that the line does not tell (`HandedText`), so it may be any command. `anyone` where the text is
   *  a part of the command that was not read, whoever may run it (core/shell-loose-texts). */
  | Readonly<{ rule: "unread-program"; segment: string; reader: "shell" | "interpreter" | "anyone"; source: string; reason: string }>
  | Readonly<{ rule: "composed-problem-report"; segment: string }>
  /** `route` is the hook type the command names, or null when only the running shell knows what it hands the CLI. */
  | Readonly<{ rule: "harness-hook-entrypoint"; segment: string; route: string | null }>
  | Readonly<{ rule: "nested-harness"; segment: string; harness: string }>
  | Readonly<{ rule: "interpreter-authority-code"; segment: string; reason: string }>
  | Readonly<{ rule: "unreadable-script"; segment: string; path: string; reason: string }>;

/** The refusal of a text (`segment`, from `source`) that no reading of the line opened: the rule `asCommand` refuses it as a
 *  command, for the `cause` where that rule names one, and a program on the line may run it (core/shell-loose-texts). */
type LooseTextRefusal = Readonly<{ rule: "unopened-text"; segment: string; source: string; asCommand: CommandRefusal["rule"]; cause: string | null }>;

/** The path a refusal names, and its reason, as far as its rule has them. */
const causeOf = (refusal: CommandRefusal): string | null =>
  [..."path" in refusal ? [refusal.path] : [], ..."reason" in refusal ? [refusal.reason] : []].join(": ") || null;

type JudgedRefusal = CommandRefusal | LooseTextRefusal;

/**
 * A refusal as the subagent is shown it: the judged refusal through one
 * display walk (`displayFields`, ADR-0125), so every text field of every rule
 * is `DisplayText`, each tag shown as its glyph. A field added to a rule is
 * shown with the rest, and no field is guard text a judgment could take back.
 */
export type SubagentAuthorityRefusal = DisplayFields<JudgedRefusal>;

export type SubagentAuthorityDecision =
  | Readonly<{ kind: "allow" }>
  | Readonly<{ kind: "refuse"; refusal: SubagentAuthorityRefusal }>;

const ALLOW: SubagentAuthorityDecision = Object.freeze({ kind: "allow" });

// ── Helper operations, derived from the operation tables ─────────────────────

type OperationVerdict = "read-only" | "writes" | "unknown";

/** One operation name against one helper's split: read-only projections are
 *  allowed; every other known operation writes. */
const verdictOf = (split: HelperOperationSplit, operation: string): OperationVerdict => {
  if (split.readOnly.has(operation)) return "read-only";
  return split.known.has(operation) ? "writes" : "unknown";
};

/** Does this word name `literal`, as far as static analysis can tell? A word
 *  with a runtime part may become anything, so it may name it. */
function wordMayBe(word: string, literal: string, budget: ReadingBudget): boolean {
  if (hasRuntimePart(word)) return true;
  return wordViews(word, budget)?.includes(literal) ?? true;
}

/**
 * How a text is read — the file's central distinction, as one type:
 * - `typed`: the command line the agent wrote. Every over-approximation
 *   applies: a word the shell completes at runtime may name anything.
 * - `script`: the text of a script FILE the line runs — a whole program full
 *   of runtime-completed words (`"$@"`, `"$cmd"`), judged on what it names
 *   literally.
 */
type ScopeMode = "typed" | "script";

/** How the words of a command are read: in which mode, and what may still be spent on their views. */
type WordReading = Readonly<{ mode: ScopeMode; budget: ReadingBudget }>;

/** `reading` as a script FILE's words are read: by what they name literally. */
const asScript = <Reading extends WordReading>(reading: Reading): Reading => ({ ...reading, mode: "script" });

/** Does `word` name `literal` as it is read: on a typed line whenever it MAY
 *  (`wordMayBe`); in a script only when it literally does — no runtime part,
 *  and one of its spellings is the literal. */
const namesLiteral = (word: string, literal: string, { mode, budget }: WordReading): boolean =>
  mode === "typed" ? wordMayBe(word, literal, budget) : !hasRuntimePart(word) && (wordViews(word, budget)?.includes(literal) ?? false);

/** The governed helper a word may name: one, any (runtime-built), or none. */
function helperNamed(word: string, budget: ReadingBudget): AuthorityHelper | "unresolved" | null {
  if (hasRuntimePart(word)) return "unresolved";
  const views = wordViews(word, budget);
  if (views === null) return "unresolved";
  return AUTHORITY_HELPERS.find((helper) => views.includes(helper)) ?? null;
}

/** The operation verdict across every view of the operation word: read-only
 *  only when EVERY spelling is a read-only operation of the helper (or, for an
 *  unresolved helper, of every helper). */
function operationVerdict(
  operations: AuthorityHelperOperations,
  helper: AuthorityHelper | "unresolved",
  word: string | undefined,
  budget: ReadingBudget,
): OperationVerdict {
  if (word === undefined || hasRuntimePart(word)) return "unknown";
  const views = wordViews(word, budget);
  if (views === null || views.length === 0) return "unknown";
  const helpers = helper === "unresolved" ? AUTHORITY_HELPERS : [helper];
  const verdicts = views.flatMap((view) => helpers.map((h) => verdictOf(operations[h], view)));
  if (verdicts.includes("writes")) return "writes";
  if (verdicts.includes("unknown")) return "unknown";
  return "read-only";
}

const JS_RUNTIMES: ReadonlySet<string> = new Set(["bun", "bunx", "node", "npx", "tsx", "deno", "pnpm", "yarn"]);
const CLI_ENTRY = /^cli\.(?:ts|js|mjs)$/;

/** The words after the CLI entry point of a Loom CLI invocation, or null when
 *  the command is not one. */
function loomCliArguments(head: string, args: readonly string[], mode: ScopeMode): readonly string[] | null {
  if (head === "loom" || CLI_ENTRY.test(headBase(head))) return args;
  // `$(which loom) helper …`: judge the arguments — on a typed line. In a
  // script FILE a runtime head (`"$@"`, `"$cmd"`) is ordinary plumbing.
  if (hasRuntimePart(head)) return mode === "script" ? null : args;
  if (!JS_RUNTIMES.has(head)) return null;
  const entry = args.findIndex((arg) => namesCliEntry(arg) || (mode === "typed" && hasRuntimePart(arg)));
  return entry === -1 ? null : args.slice(entry + 1);
}

/** Is the word a path to the CLI's entry point? */
const namesCliEntry = (word: string): boolean => CLI_ENTRY.test(headBase(withoutQuotes(word)));

/** A simple command that hands its own words to another, as a function that runs its arguments does (`within_limit bun
 *  …/cli.ts helper …`), read as the Loom CLI invocation those words are. Null when none of them names the CLI. */
function carriedInvocation(args: readonly string[]): Readonly<{ head: string; args: readonly string[] }> | null {
  const at = args.findIndex((arg) => unquote(arg) === "loom" || namesCliEntry(arg));
  return at === -1 ? null : { head: unquote(args[at]), args: args.slice(at + 1) };
}

type HelperInvocation = Readonly<{
  helper: AuthorityHelper | "unresolved";
  operation: string | null;
  verdict: OperationVerdict;
  /** The raw words after the operation: its flags, as the shell wrote them. */
  rest: readonly string[];
}>;

/** One `helper <name> …` a simple command may give the Loom CLI: the raw word naming the helper, and where in `words`, the
 *  raw words of the CLI, those after it start. Any word may name a helper, so a call holds no copy of the words. */
type HelperCall = Readonly<{ name: string; words: readonly string[]; after: number }>;

/** Every `helper <name> …` a simple command may give the Loom CLI, in order; none when it runs another program. */
function helperCalls(head: string, args: readonly string[], reading: WordReading): readonly HelperCall[] {
  const words = loomCliArguments(head, args, reading.mode) ?? [];
  return words.slice(0, -1).flatMap((word, index) =>
    namesLiteral(word, "helper", reading) ? [{ name: words[index + 1], words, after: index + 2 }] : []);
}

/** The governed helper invocation a simple command makes, or null. */
function helperInvocation(
  operations: AuthorityHelperOperations,
  head: string,
  args: readonly string[],
  reading: WordReading,
): HelperInvocation | null {
  for (const { name, words, after } of helperCalls(head, args, reading)) {
    const helper = helperNamed(name, reading.budget);
    if (helper === null || (reading.mode === "script" && helper === "unresolved")) continue;
    const [operation, ...rest] = words.slice(after);
    return { helper, operation: operation ?? null, verdict: operationVerdict(operations, helper, operation, reading.budget), rest };
  }
  return null;
}

/** The parent-only helper a simple command may run, or null: one it names
 *  anywhere, or, on a typed line, one the shell may build at runtime where the
 *  helper's name goes. Later runtime words are a named helper's arguments. */
function parentOnlyHelperOf(head: string, args: readonly string[], reading: WordReading): ParentOnlyHelper | null {
  const calls = helperCalls(head, args, reading);
  return PARENT_ONLY_HELPERS.find((helper) => calls.some(({ name }, index) => namesLiteral(name, helper, index === 0 ? reading : asScript(reading)))) ?? null;
}

/** The helper that prints a Problem Report's receipt (ADR-0178). */
const PROBLEM_REPORT_HELPER = "report-problem";

/** Does a simple command run `helper report-problem`? A name the shell builds
 *  at runtime is judged as a governed helper's instead (`helperNamed`). */
const runsProblemReport = (head: string, args: readonly string[], reading: WordReading): boolean =>
  helperCalls(head, args, reading).some(({ name }) => namesLiteral(name, PROBLEM_REPORT_HELPER, asScript(reading)));

// ── Paths ────────────────────────────────────────────────────────────────────

/** One authority root: a run directory (only its authority entries) or a
 *  protected directory (everything beneath it). */
type AuthorityRoot = Readonly<{ path: string; entries: readonly string[] | "all" }>;

type PathScope = Readonly<{
  roots: readonly AuthorityRoot[];
  /** Registry unreadable: every authority-shaped path counts. */
  unknownRuns: boolean;
  /** Every directory the judged segment may run in; `unresolved` when a `cd`
   *  target on its line is runtime-built (relative words then take the suffix
   *  rule). */
  cwds: readonly string[];
  cwdUnresolved: boolean;
  /** What can be read of the directories nobody can place: the end of each path a move of the line gives (`$X/engine`),
   *  `.` where it gives none (`popd`). */
  unplacedEnds: readonly string[];
  /** Home, as the context was read (`LiteralContext`), or null when unknown or rebound. */
  home: LiteralText | null;
  /** `CDPATH`, as the context was read. */
  cdSearchPath: readonly LiteralText[];
  /** What the judged line, and the lines it is nested in, do to the shell (`withLineShell`). */
  shell: LineShell;
  policy: LeadingDotPolicy;
  /** What is left of the decision's reading (ADR-0199). Every scope of one decision holds the same budget. */
  budget: ReadingBudget;
  /** What the decision judged so far, and where. Every scope of one decision holds the same record. */
  judgedTexts: JudgedTexts;
  /** The filesystem port's canonical spelling of an absolute path, read as outside text and asked for once in a decision. */
  canonicalize: (absolutePath: string) => LiteralText;
  /**
   * `typed`: every over-approximation applies (a word the shell completes at
   * runtime, a relative word after an unresolvable `cd`, or a glob counts as
   * authority when its segments may name an authority entry). `script`: a
   * whole program full of runtime-completed words and `case` patterns,
   * judged on the paths it names literally (and still on every helper, hook,
   * harness and interpreter rule). An unreadable registry keeps the suffix
   * rule in both modes.
   */
  mode: ScopeMode;
}>;

/** What the work on one directory costs, as so many characters spelled out (`ReadingBudget`): keeping it as a place the
 *  shell may be, placing a path in it, resolving each level of a path in the filesystem, and reading a file there. */
const STATE_COST = 4;
const PLACE_COST = 16;
const RESOLVED_LEVEL_COST = 64;
const SCRIPT_COST = 256;

/** One scope's shell state, in a stable text: a binding or flag a spelling adds changes what the same text decides. */
const sortedBindings = (bindings: ReadonlyMap<string, readonly string[]>): readonly (readonly [string, readonly string[]])[] =>
  [...bindings].map(([name, values]) => [name, [...values].sort()] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
const sortedNames = (names: ReadonlySet<string>): readonly string[] => [...names].sort();
const shellStateKey = (shell: LineShell): string => JSON.stringify({
  variables: sortedBindings(shell.variables),
  writtenValues: sortedBindings(shell.writtenValues),
  pinned: sortedNames(shell.pinned),
  workingDirectoryRebound: shell.workingDirectoryRebound,
  inertNames: sortedNames(shell.inertNames),
  searchPathRebound: shell.searchPathRebound,
  splittingRebound: shell.splittingRebound,
  separatorsUnreliable: shell.separatorsUnreliable,
  commandsRebound: shell.commandsRebound,
  gitRelocated: shell.gitRelocated,
});

/** What a text was judged with: the directories, home, mode, whether relative paths were left unplaced, the unplaced ends
 *  and the shell state. A text known only in some of these settings is not known in another: a relative `~`, `cd`, or a
 *  variable the line binds resolves differently when one differs. */
type JudgedPlace = Readonly<Pick<PathScope, "cwds" | "home" | "mode" | "cwdUnresolved"> & {
  unplacedEnds: readonly string[];
  shellState: string;
}>;

/** The texts one decision judged as a line (`judgeLine`), each with the place it was judged in: a relative path in it
 *  names another file in another directory, so a text is known only where it was judged. */
type JudgedTexts = Readonly<{
  note: (text: string, place: PathScope) => void;
  /** Was `text` judged in every one of `place.cwds` under the same home, mode, placement, unplaced ends and shell state? */
  covers: (text: string, place: PathScope) => boolean;
}>;

const recordedPlace = (place: PathScope, shellState: string): JudgedPlace => ({
  cwds: [...place.cwds],
  home: place.home,
  mode: place.mode,
  cwdUnresolved: place.cwdUnresolved,
  unplacedEnds: [...place.unplacedEnds].sort(),
  shellState,
});

const samePlace = (left: JudgedPlace, right: JudgedPlace): boolean =>
  left.home === right.home && left.mode === right.mode && left.cwdUnresolved === right.cwdUnresolved &&
  left.shellState === right.shellState && left.cwds.length === right.cwds.length &&
  left.cwds.every((directory, index) => directory === right.cwds[index]) &&
  left.unplacedEnds.length === right.unplacedEnds.length &&
  left.unplacedEnds.every((end, index) => end === right.unplacedEnds[index]);

/** The record of one decision, empty. Comparing the directories is paid from `budget`. */
function judgedTexts(budget: ReadingBudget): JudgedTexts {
  const places = new Map<string, JudgedPlace[]>();
  const keys = new WeakMap<LineShell, string>();
  const placeOf = (place: PathScope): JudgedPlace => {
    let shellState = keys.get(place.shell);
    if (shellState === undefined) {
      shellState = shellStateKey(place.shell);
      keys.set(place.shell, shellState);
    }
    return recordedPlace(place, shellState);
  };
  return {
    note: (text, place) => {
      const known = places.get(text);
      // Recording a place copies its directories and shell state, and checks the places already recorded for the text:
      // both grow with the state and are charged before either is done.
      const cost = STATE_COST * (2 + place.cwds.length + place.unplacedEnds.length + place.shell.variables.size +
        place.shell.writtenValues.size + place.shell.pinned.size + place.shell.inertNames.size + (known?.length ?? 0));
      if (!spend(budget, cost)) return;
      const recorded = placeOf(place);
      if (known === undefined) places.set(text, [recorded]);
      else if (!known.some((judged) => samePlace(judged, recorded))) known.push(recorded);
    },
    covers: (text, place) => {
      const known = places.get(text);
      if (known === undefined) return false;
      const here = placeOf(place);
      for (const judged of known) {
        if (!spend(budget, judged.cwds.length * STATE_COST)) return false;
      }
      // A typed judgment is stricter than a script one. Within typed mode an unresolved placement is stricter; within
      // script mode a resolved placement is stricter. A stricter judgment covers a weaker one at the same shell state.
      const compatible = (judged: JudgedPlace): boolean => {
        if (judged.home !== here.home || judged.shellState !== here.shellState ||
          judged.unplacedEnds.length !== here.unplacedEnds.length ||
          judged.unplacedEnds.some((end, index) => end !== here.unplacedEnds[index])) return false;
        if (judged.mode === "typed") {
          return here.mode === "script" || judged.cwdUnresolved || !here.cwdUnresolved;
        }
        return here.mode === "script" &&
          (judged.cwdUnresolved === here.cwdUnresolved || (here.cwdUnresolved && !judged.cwdUnresolved));
      };
      return here.cwds.length === 0
        ? known.some(compatible)
        : here.cwds.every((directory) => known.some((judged) => compatible(judged) && judged.cwds.includes(directory)));
    },
  };
}

/** How many characters a search for one name passes for the cost of one spelled out. */
const SEARCHED_PER_CHARACTER = 8;

const segmentsOf = (path: string): readonly string[] => path.split("/").filter((s) => s !== "" && s !== ".");

const trimSlash = (path: string): string => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);

/** Absolute normalized path under `base` (absolute). Never consults the
 *  process cwd. */
const absoluteUnder = (base: string, path: string): string =>
  trimSlash(normalize(isAbsolute(path) ? path : `${base}/${path}`));

/** Does an authority entry name appear among a path's segments? The rule for
 *  paths whose root the guard cannot place. A segment made only of wildcard
 *  stand-ins (`*`, `?`, substitution outputs) names nothing: counting it would
 *  refuse every command that takes `$(…)` as an argument. */
const namesSomething = (segment: string): boolean =>
  [...segment].some((character) => !isWildcardStandIn(character));

const authorityShaped = (path: string, { policy, budget }: PathScope): boolean =>
  segmentsOf(path).some((segment) =>
    namesSomething(segment) &&
    SECURITY_AUDIT_AUTHORITY_ENTRIES.some((entry) =>
      holdsGlob(segment) ? segmentGlobMatches(segment, entry, policy, budget) : segment === entry));

/** Literal absolute path vs one root: at/above the root (it reaches it), or
 *  inside one of its authority entries. `reach: false` skips the above-root
 *  case (an assignment names a path; it does not write above it). */
function literalTouches(path: string, root: AuthorityRoot, reach: boolean): boolean {
  if (path === root.path) return true;
  if (reach && (path === "/" || root.path.startsWith(`${path}/`))) return true;
  if (!path.startsWith(`${root.path}/`)) return false;
  if (root.entries === "all") return true;
  const first = path.slice(root.path.length + 1).split("/")[0];
  return root.entries.includes(first);
}

/** Glob absolute path vs one root, segment by segment (a glob never crosses
 *  `/`): a glob no deeper than the root may name it or an ancestor; a deeper
 *  one must match the root and then an authority entry. */
function globTouches(path: string, root: AuthorityRoot, reach: boolean, { policy, budget }: PathScope): boolean {
  const glob = segmentsOf(path);
  const target = segmentsOf(root.path);
  const prefix = Math.min(glob.length, target.length);
  for (let k = 0; k < prefix; k++) if (!segmentGlobMatches(glob[k], target[k], policy, budget)) return false;
  if (glob.length < target.length) return reach;
  if (glob.length === target.length) return true;
  if (root.entries === "all") return true;
  const next = glob[target.length];
  return root.entries.some((entry) => segmentGlobMatches(next, entry, policy, budget));
}

/** The authority path one candidate word piece may reach, or null: a
 *  `globbed` piece through every directory its pattern may match, an
 *  `embedded` one only at or inside a root (`PieceExpansion`). A piece the
 *  budget does not hold may reach one. */
function candidateTouches(piece: PathPiece, scope: PathScope, runtime: boolean, reach: boolean): string | null {
  if (piece.text === "") return null;
  let path = piece.text;
  if (path === "~" || path.startsWith("~/")) {
    if (scope.home === null) return authorityShaped(path, scope) ? piece.text : null;
    path = `${scope.home}${path.slice(1)}`;
  } else if (path.startsWith("~")) {
    return authorityShaped(path, scope) ? piece.text : null;
  }
  const relative = !isAbsolute(path);
  const placeable = !runtime && !(relative && (scope.cwdUnresolved || scope.cwds.length === 0));
  if ((scope.mode === "typed" && !placeable) || scope.unknownRuns) {
    if (authorityShaped(path, scope)) return piece.text;
  }
  const glob = holdsGlob(path);
  if (scope.mode === "script" && (glob || !placeable)) return null;
  // A script names `/` and system ancestors for its own reasons (a sandbox's
  // `mount -o remount,ro /`): in a script only a path AT or INSIDE an
  // authority root counts, never one that merely contains it. An embedded
  // pattern reaches above a root only through a stand-in (`PieceExpansion`).
  const reachesThroughPattern = piece.expansion === "globbed" || holdsStandInTag(path);
  const reaches = reach && scope.mode === "typed" && (!glob || reachesThroughPattern);
  for (const base of relative ? scope.cwds : ["/"]) {
    if (!spend(scope.budget, PLACE_COST + scope.roots.length)) return piece.text;
    // A pattern's path is folded in every way it may fold: a command may print `..` for one of its segments.
    const folded = glob ? foldedPaths(isAbsolute(path) ? path : `${base}/${path}`, scope.budget) : null;
    if (glob && folded === null) return piece.text;
    // A literal path is judged in its spelling AND its canonical spelling, so
    // a symlinked alias of a run (an ancestor link, `/tmp` ↔ `/private/tmp`)
    // reaches the run it names. A glob is never resolved: it names no file.
    const absolute = absoluteUnder(base, path);
    const spellings = folded?.map((one) => trimSlash(normalize(one))) ?? [...new Set([absolute, scope.canonicalize(absolute)])];
    for (const spelling of spellings) {
      for (const root of scope.roots) {
        const touches = glob ? globTouches(spelling, root, reaches, scope) : literalTouches(spelling, root, reaches);
        if (touches) return piece.text;
      }
    }
  }
  return null;
}

/** Does the word expand a parameter outside quotes, where the shell splits
 *  its value on `IFS`? */
function expandsUnquoted(word: string): boolean {
  let quote: string | null = null;
  for (let index = 0; index < word.length; index++) {
    const char = word[index];
    if (char === "\\" && quote !== "'") index++;
    else if (quote === null && (char === '"' || char === "'")) quote = char;
    else if (char === quote) quote = null;
    else if (char === "$" && quote === null) return true;
  }
  return false;
}

/** The authority path a raw word may reach (any view, any piece, as written
 *  or with a bound variable's value in place of its expansion), or null, by
 *  the word's role (`WordRole`) and where it comes from (`WordOrigin`), which
 *  every caller names: a token of code is never a globbed word, a pattern its
 *  own call expands is one. */
function wordTouches(word: string, scope: PathScope, role: WordRole, origin: WordOrigin): string | null {
  const bound = boundSpellings(word, scope);
  // More spellings than the guard builds, or a bound value the line's `IFS`
  // may split anywhere (`IFS=:; T=x:/tmp; rm -rf $T`; a quoted read is never
  // split): a typed word fails closed; a script FILE, judged on what it names
  // literally, is judged on the word as written.
  const untrusted = bound === null || (scope.shell.splittingRebound && bound.length > 1 && expandsUnquoted(word));
  if (untrusted && scope.mode === "typed") return word;
  for (const spelled of untrusted ? [word] : bound) {
    const runtime = hasRuntimePart(spelled);
    const pieces = wordPieces(spelled, origin, scope.budget);
    if (pieces === null) return spelled; // unbounded expansion, or more than the budget holds: fail closed
    for (const piece of pieces) {
      if (role === "binds" && holdsGlob(piece.text)) continue;
      const touched = candidateTouches(piece, scope, runtime, role === "reaches");
      if (touched !== null) return touched;
    }
  }
  return null;
}

/** Every value each variable a line binds may hold, by name (`spliceable`). */
type BoundVariables = ReadonlyMap<string, readonly string[]>;

/**
 * What a line does to the shell state the guard resolves its words and moves
 * with, read from the whole line text — nested bodies included — so a binding
 * reaches every segment that may see it (`withLineShell`).
 */
type LineShell = Readonly<{
  /** The values the inherited environment holds and the line, or a line it is
   *  nested in, binds (`lineVariables`). */
  variables: BoundVariables;
  /** The same, with each value the guard does not splice as it is written (`"${X:-/y}/engine"`): its end can be read. */
  writtenValues: BoundVariables;
  /** The inherited variables no line on the way here may rebind: each holds
   *  its one observed value wherever the line reads it. */
  pinned: ReadonlySet<string>;
  /** `PWD` may be set on the line: it no longer names where a segment runs. */
  workingDirectoryRebound: boolean;
  /** The names whose bare assignments on THIS line write nothing above their value (`inertNamesOf`). */
  inertNames: ReadonlySet<string>;
  /** `CDPATH` may be set on the line: every searched `cd` target is unknown. */
  searchPathRebound: boolean;
  /** `IFS` may be set for the rest of the line (`splittingRebound`): a bound value may split anywhere. */
  splittingRebound: boolean;
  /** lastpipe or physical `cd` may be on: where a segment runs no longer follows from the separators. */
  separatorsUnreliable: boolean;
  /** A command name may run another program (`commandNamesRebound`): no head or script is trusted by its name. */
  commandsRebound: boolean;
  /** A variable that moves the repository Git works on may be set (`GIT_LOCATION_VARIABLES`): a directory no longer names it. */
  gitRelocated: boolean;
}>;

/** The variables that choose the repository, the worktree or the index Git works on, directly or as configuration. */
const GIT_LOCATION_VARIABLES: readonly string[] = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
];

/** A line that changes nothing. Whether Git is relocated is not its to say: the inherited environment may do that (`gitRelocated`). */
const NO_SHELL: Omit<LineShell, "gitRelocated"> = Object.freeze({
  variables: new Map(),
  writtenValues: new Map(),
  pinned: new Set<string>(),
  workingDirectoryRebound: false,
  inertNames: new Set<string>(),
  searchPathRebound: false,
  splittingRebound: false,
  separatorsUnreliable: false,
  commandsRebound: false,
});

/** Literal path characters and plain `$NAME`/`${NAME}` references: literal
 *  text that reads the same wherever it is spliced in place of a plain
 *  reference. */
const SPLICEABLE_TEXT = /^(?:[A-Za-z0-9_./~:@%+,=-]|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})*$/;

/** Does every part of a value splice faithfully? Literal text when it is
 *  {@link SPLICEABLE_TEXT}; a tag as the codec says it splices
 *  (`TagMeaning.splices`): a substitution's opaque output always — it stands
 *  for what the substitution prints, any text, so `T=$(cmd); rm -rf $T` is
 *  judged as `rm -rf $(cmd)` is (loom#282); a known word's tag never, since the
 *  guard did not read its value from the text. */
const splicesFaithfully = (value: string): boolean =>
  wordParts(value).every((part) => (part.kind === "literal" ? SPLICEABLE_TEXT.test(part.text) : tagMeaning(part).splices));

/** An assignment value as the text the guard splices for a plain reference to
 *  it — unwrapped from one pair of double quotes (or of single quotes holding
 *  no `$`) — or null when it does not splice faithfully (word splitting, a
 *  glob, a substitution, an ANSI-C string, any other expansion). */
function spliceable(value: string): string | null {
  const inner = /^"[^"]*"$/.test(value) || /^'[^'$]*'$/.test(value) ? value.slice(1, -1) : value;
  return splicesFaithfully(inner) ? inner : null;
}

/** A word's spellings beyond 16 are not built: the word is then judged as
 *  touching authority (`wordTouches`). */
const MAX_BOUND_SPELLINGS = 16;

/** What one segment's words may read: every value each variable may hold
 *  there, and the one value a variable holds wherever the segment reads it. */
type SegmentBindings = Readonly<{
  valuesOf: (name: string) => readonly string[] | undefined;
  pinnedValue: (name: string) => string | undefined;
}>;

/** The one observed value of an inherited variable no line on the way here may rebind. */
const inheritedValue = (shell: LineShell) => (name: string): string | undefined => {
  const values = shell.pinned.has(name) ? shell.variables.get(name) : undefined;
  return values?.length === 1 ? values[0] : undefined;
};

/** The variables one segment reads: the line's, and `PWD` as every directory
 *  the segment may run in — pinned when that is exactly one and the line
 *  cannot set `PWD`. */
function segmentBindings(scope: PathScope): SegmentBindings {
  const { shell } = scope;
  const cwds = scope.cwdUnresolved ? [] : scope.cwds;
  const inherited = inheritedValue(shell);
  if (cwds.length === 0) return { valuesOf: (name) => shell.variables.get(name), pinnedValue: inherited };
  const workingDirectories = [...new Set([...(shell.variables.get(WORKING_DIRECTORY_VARIABLE) ?? []), ...cwds])];
  const pinnedDirectory = cwds.length === 1 && !shell.workingDirectoryRebound ? cwds[0] : undefined;
  return {
    valuesOf: (name) => (name === WORKING_DIRECTORY_VARIABLE ? workingDirectories : shell.variables.get(name)),
    pinnedValue: (name) => (name === WORKING_DIRECTORY_VARIABLE ? pinnedDirectory : inherited(name)),
  };
}

/** The names a text reads plainly (`$NAME`, `${NAME}`). */
const referencedNames = (text: string): readonly string[] =>
  [...new Set([...text.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g)].map((found) => found[1] ?? found[2]))];

/** A spelling built so far, and the names already spliced into it (each is
 *  spliced at most once along one way, so a value that reads its own name ends). */
type Spelled = Readonly<{ text: string; spliced: ReadonlySet<string> }>;

/** `text` with `value` for each plain read of `name`, which is paid for before it is written: a long value read often is
 *  longer than the line that holds both by their product. Null past the budget. */
function splicedInto(text: string, name: string, value: string, budget: ReadingBudget): string | null {
  const reference = new RegExp(plainReference(name), "g");
  const reads = text.match(reference)?.length ?? 0;
  return spend(budget, reads * value.length) ? text.replace(reference, () => value) : null;
}

/** `text` with each plain read of a pinned variable replaced by its one
 *  value, and the values' own reads in turn. Null past the budget. */
function withPinnedValues(text: string, spliced: ReadonlySet<string>, pinnedValue: SegmentBindings["pinnedValue"], budget: ReadingBudget): Spelled | null {
  let settled = text;
  const done = new Set(spliced);
  for (;;) {
    const next = referencedNames(settled).flatMap((name) => {
      const value = done.has(name) ? undefined : pinnedValue(name);
      return value === undefined ? [] : [{ name, value }];
    })[0];
    if (next === undefined) return { text: settled, spliced: done };
    const written = splicedInto(settled, next.name, next.value, budget);
    if (written === null) return null;
    settled = written;
    done.add(next.name);
  }
}

/** The spellings of a word, and those of them in which no bound variable is left to put a value in place of. */
type BoundSpellings = Readonly<{ all: readonly string[]; settled: readonly string[] }>;

/**
 * `word` as written, with each pinned value in place, and with every
 * combination of the values each other bound variable may hold spliced in
 * place of its plain reads — a spliced value's own reads in turn; null past
 * `MAX_BOUND_SPELLINGS`, and past the budget.
 */
function spelledWithValues(word: string, scope: PathScope): BoundSpellings | null {
  if (!word.includes("$")) return { all: [word], settled: [word] };
  // The segment's bindings hold each directory it may run in, and each name the word reads is searched for in it.
  const searched = (text: string): number => text.length + Math.ceil(text.length * referencedNames(text).length / SEARCHED_PER_CHARACTER);
  if (!spend(scope.budget, scope.cwds.length * STATE_COST + searched(word))) return null;
  const { valuesOf, pinnedValue } = segmentBindings(scope);
  const first = withPinnedValues(word, new Set(), pinnedValue, scope.budget);
  if (first === null) return null;
  const spellings = new Set([word, first.text]);
  const settled = new Set<string>();
  /** The variables a spelling still reads, with the values each may hold. */
  const readsOf = ({ text, spliced }: Spelled) => referencedNames(text).flatMap((name) => {
    const values = spliced.has(name) || pinnedValue(name) !== undefined ? undefined : valuesOf(name);
    return values === undefined ? [] : [{ name, values }];
  });
  if (readsOf(first).length === 0) settled.add(first.text);
  let frontier: readonly Spelled[] = [first];
  while (frontier.length > 0) {
    const next: Spelled[] = [];
    for (const spelling of frontier) {
      const { text, spliced } = spelling;
      for (const { name, values } of readsOf(spelling)) {
        for (const value of values) {
          if (!spend(scope.budget, searched(text))) return null;
          const written = splicedInto(text, name, value, scope.budget);
          const spelled = written === null ? null : withPinnedValues(written, new Set([...spliced, name]), pinnedValue, scope.budget);
          if (spelled === null) return null;
          if (readsOf(spelled).length === 0) settled.add(spelled.text);
          if (spellings.has(spelled.text)) continue;
          spellings.add(spelled.text);
          if (spellings.size > MAX_BOUND_SPELLINGS) return null;
          next.push(spelled);
        }
      }
    }
    frontier = next;
  }
  return { all: [...spellings], settled: [...settled] };
}

/** Every spelling of a word, itself among them (`spelledWithValues`). */
const boundSpellings = (word: string, scope: PathScope): readonly string[] | null => spelledWithValues(word, scope)?.all ?? null;

/**
 * The paths a word may be, without their quotes, to be judged by their ENDS.
 * A value stands in place of the variable that holds it, one the guard cannot
 * splice as it is written, so `$r` itself is no path where the line says what
 * `r` holds. A word with more spellings than are built is judged as written.
 * What closes an expansion at the end is left out: `${X:-$Y/engine}` ends in
 * `/engine`.
 */
function pathsByEnd(word: string, scope: PathScope): readonly string[] {
  const { shell } = scope;
  const settled = spelledWithValues(word, { ...scope, shell: { ...shell, variables: shell.writtenValues } })?.settled ?? [word];
  return settled.map(withoutQuotes).map((path) => (path.includes("${") ? path.replace(/\}+$/, "") : path));
}

/** The pattern of a plain read of `name`: `$name` or `${name}`. */
const plainReference = (name: string): string => `\\$(?:\\{${name}\\}|${name}(?![A-Za-z0-9_]))`;

/** One `NAME=value` word of a simple command, and how the shell takes it:
 *  `bare` (the whole command is assignments: they bind for the rest of the
 *  line — a `for NAME in WORDS` header binds NAME to each word alike),
 *  `prefix` (an environment prefix: it binds for its command alone) or
 *  `declaration` (an argument of `export`, `declare`, …: it binds and may
 *  export). */
type Assignment = Readonly<{ name: string; value: string; form: "bare" | "prefix" | "declaration" }>;

/** Builtins whose `NAME=value` arguments are assignments, like a leading one. */
const DECLARATION_HEADS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"]);

/** The leading `NAME=value` words of a simple command. */
function leadingAssignments(words: readonly string[]): number {
  let leading = 0;
  while (leading < words.length && ASSIGNMENT_WORD.test(words[leading])) leading++;
  return leading;
}

/** A scalar or subscripted assignment word, `+=` included, and the head of an array assignment. */
const SCALAR_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/;
const ARRAY_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=\(/;

/** Every assignment one simple command makes. */
function assignmentsOf(words: readonly string[]): readonly Assignment[] {
  const parse = (word: string, form: Assignment["form"]): Assignment | null => {
    const match = SCALAR_ASSIGNMENT.exec(word);
    return match === null ? null : { name: match[1] as string, value: word.slice(word.indexOf("=") + 1), form };
  };
  const leading: Assignment[] = [];
  let at = 0;
  while (at < words.length) {
    const word = words[at] as string;
    const array = ARRAY_ASSIGNMENT.exec(word);
    if (array !== null) {
      let end = at;
      while (end < words.length && !(words[end] as string).endsWith(")")) end++;
      if (end >= words.length) end = words.length - 1;
      const value = words.slice(at, end + 1).join(" ").slice(word.indexOf("=") + 1);
      leading.push({ name: array[1] as string, value, form: "bare" });
      at = end + 1;
      continue;
    }
    const assignment = parse(word, "bare");
    if (assignment === null) break;
    leading.push(assignment);
    at++;
  }
  let commandAt = at;
  while (commandAt < words.length) {
    const redirect = redirectsInWord(words[commandAt] as string);
    if (redirect === null || redirect.before !== "") break;
    commandAt += redirect.redirects.at(-1)?.inline === "" ? 2 : 1;
  }
  if (commandAt === words.length && leading.length > 0) return leading;
  if (leading.length === 0) {
    const loop = loopHeader(words);
    if (loop !== null) {
      // `for r` with no `in` word takes its values from `"$@"`: it is not the empty list `for r in` is.
      return words.length === 2
        ? [{ name: loop.name, value: "$@", form: "bare" }]
        : loop.values.map((value) => ({ name: loop.name, value, form: "bare" }));
    }
  }
  const prefix = leading.map((one): Assignment => ({ ...one, form: "prefix" }));
  if (commandAt >= words.length || !DECLARATION_HEADS.has(unquote(words[commandAt] as string))) return prefix;
  const declarations = words.slice(commandAt + 1).flatMap((word) => {
    const assignment = parse(word, "declaration");
    return assignment === null ? [] : [assignment];
  });
  return [...prefix, ...declarations];
}

/** A segment's words as assignments read them, behind reserved words, function definitions and leading redirects. */
function assignmentWords(segment: string): readonly string[] {
  const words = segmentWords(calledCommand(segment));
  let at = 0;
  while (at < words.length) {
    const parsed = redirectsInWord(words[at]);
    if (parsed === null || parsed.before !== "") break;
    at += parsed.redirects.at(-1)?.inline === "" ? 2 : 1;
  }
  return words.slice(at);
}

const assignmentsAt = (sites: readonly SegmentSite[]): readonly Assignment[] =>
  sites.flatMap(({ segment }) => assignmentsOf(assignmentWords(segment)));

/**
 * The values a line binds — bare and declaration assignments whose value
 * splices (`spliceable`) — with every value each name takes anywhere on the
 * line (a loop may run a later binding first). A word that expands one is
 * judged with the value in its place as well as as written, so binding an
 * ancestor and writing beneath it (`T=/tmp; rm -rf $T/claude-subagents`) is
 * the write it spells. An environment prefix binds nothing for the rest of the
 * line. `writtenValues` holds the values that do not splice too, and for a name
 * the line may bind to a value it does not write (`reboundNames`) the name's
 * own plain read: what it holds then is known only at runtime. A name still
 * pinned on this line (`stillPinned`) was searched for already.
 */
function lineVariables(text: string, sites: readonly SegmentSite[], inherited: LineShell, budget: ReadingBudget): Pick<LineShell, "variables" | "writtenValues"> {
  const bound = assignmentsAt(sites).filter(({ form }) => form !== "prefix")
    .map(({ name, value }) => ({ name, value, spliced: spliceable(value) }));
  const written = withBindings(inherited.writtenValues, bound.map(({ name, value, spliced }) => ({ name, value: spliced ?? value })), budget);
  const rebound = reboundNames(text, [...written.keys()].filter((name) => !inherited.pinned.has(name)), budget);
  return {
    variables: withBindings(inherited.variables, bound.flatMap(({ name, spliced }) => (spliced === null ? [] : [{ name, value: spliced }])), budget),
    writtenValues: withBindings(written, rebound.map((name) => ({ name, value: `$${name}` })), budget),
  };
}

/** Those of `names` that `text` may bind to a value it does not write: any mention but a plain read, an assignment or a
 *  `for` header may (`read r`, `r+=x`), and a builtin given its name at runtime may bind each. So may a text past the budget. */
const reboundNames = (text: string, names: readonly string[], budget: ReadingBudget): readonly string[] =>
  mayBindUnseenName(text) || !spend(budget, Math.ceil(names.length * text.length / SEARCHED_PER_CHARACTER))
    ? names
    : names.filter((name) => text.includes(name) && !readsOnlyPlainly(text, name));

/** `inherited` with each of the values a line binds behind those its name may hold already. */
function withBindings(inherited: BoundVariables, bindings: readonly Readonly<{ name: string; value: string }>[], budget: ReadingBudget): BoundVariables {
  // The programs of a line are lines that bind nothing for the most part: a copy for each would cost their product.
  if (bindings.length === 0 || !spend(budget, inherited.size)) return inherited;
  const own = new Map<string, Set<string>>();
  for (const { name, value } of bindings) own.set(name, (own.get(name) ?? new Set(inherited.get(name))).add(value));
  return new Map([...inherited, ...[...own].map(([name, values]): readonly [string, readonly string[]] => [name, [...values]])]);
}

/** Line text that may read a variable where the guard does not see it read:
 *  `source`/`.` (a file run in this shell), `set -a`/`allexport` (every
 *  assignment exported), a nameref, an indirect expansion. */
const UNSEEN_VARIABLE_READS = /(?:^|[;&|(`\n]|\$\()\s*(?:source|\.)\s|\bset\s+[-+][A-Za-z]*a|allexport|\b(?:declare|typeset|local)\s+-[A-Za-z]*n|\$\{!/;

/** The names that the values of a text's assignments read plainly. They are looked for behind the first assignment of each
 *  run without blanks: to look on from every assignment would cost the square of the run. */
const namesReadByAssignments = (text: string): ReadonlySet<string> =>
  new Set(text.split(/\s+/).flatMap((run) => {
    const assigned = /(?:^|[;&|(`])[A-Za-z_][A-Za-z0-9_]*=/.exec(run);
    return assigned === null ? [] : referencedNames(run.slice(assigned.index + assigned[0].length));
  }));

/**
 * Does `text` read `name` only as a plain `$name`/`${name}`? Its own
 * assignments and `for name` headers bind it; they are not reads. Any other
 * mention (`${name%x}`, `export name`, `U=name` for an indirection,
 * interpreter code naming it) may read it unseen. The guard splices the bound
 * value into a plain read, except in another assignment's value
 * (`namesReadByAssignments`) and in a move's operand (`moveOperandNames`).
 */
function readsOnlyPlainly(text: string, name: string): boolean {
  const plain = plainReference(name);
  const rest = text.replace(new RegExp(plain, "g"), "")
    .replace(new RegExp(`(?<=^|[\\s;&|(\`])${name}=`, "g"), "")
    .replace(new RegExp(`(?<=^|[\\s;&|(\`])for\\s+${name}(?=\\s|;|$)`, "g"), "for");
  return !new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(rest);
}

/**
 * The names a move reads in its operand — the whole segment's names when the
 * move names no operand (`time cd "$T"`, `eval "cd $T"`) — on the line, in
 * each body nested in it and each program it executes, now or later, or null when the line
 * nests too deep to read, or some of its words are not known. A move's operand is not spliced: where it lands is
 * built from its bound spellings, which stop at MAX_BOUND_SPELLINGS, so a
 * name it reads is never inert. Every move the resolver finds counts, however
 * it is spelled (`\cd $T`, `builtin cd $T`, `env -C $T`). Each site's move was
 * read once, when the line was parsed (`SegmentSite.move`).
 */
function moveOperandNames(line: ParsedLine): ReadonlySet<string> | null {
  if (line.kind === "blank") return new Set();
  if (line.kind !== "parsed") return null;
  const names = new Set<string>();
  const nested: ParsedLine[] = [...line.nested, ...line.later.flatMap((one) => (one.kind === "literal" ? [line.fed(one.text)] : []))];
  for (const site of line.chains.flat()) {
    append(nested, site.bodies);
    append(nested, site.executed.programs);
    if (site.move.kind === "stays") continue;
    for (const name of referencedNames(site.move.operand ?? site.segment)) names.add(name);
  }
  for (const body of nested) {
    const inner = moveOperandNames(body);
    if (inner === null) return null;
    for (const name of inner) names.add(name);
  }
  return names;
}

/**
 * The names whose bare assignments on this line write nothing above the path
 * they name — `T=$CLAUDE_JOB_DIR/tmp` binds a path, it does not write `/tmp`.
 * A name is inert when the shell does not read it itself, it is assigned only
 * by bare assignments whose values splice, and the line reads it only where the
 * guard splices that value (`readsOnlyPlainly`, but for `moveOperandNames` and
 * `namesReadByAssignments`): every write through it is then judged with the
 * value in place. Every other assignment reaches, so binding `/tmp` is
 * judged as a write over what `/tmp` holds — the only way the guard can judge
 * a variable it cannot follow. Each name is searched for in the whole line, so
 * none is inert past the `budget`.
 */
function inertNamesOf(line: ParsedText, budget: ReadingBudget): ReadonlySet<string> {
  const { text } = line;
  if (UNSEEN_VARIABLE_READS.test(text)) return NO_SHELL.inertNames;
  const moveNames = moveOperandNames(line);
  if (moveNames === null) return NO_SHELL.inertNames;
  const assignments = assignmentsAt(line.chains.flat());
  const isPlain = ({ form, value }: Assignment): boolean => form === "bare" && spliceable(value) !== null;
  const reaching = new Set(assignments.filter((assignment) => !isPlain(assignment)).map(({ name }) => name));
  const candidates = new Set(assignments.map(({ name }) => name).filter((name) => !reaching.has(name)));
  if (!spend(budget, Math.ceil(candidates.size * text.length / SEARCHED_PER_CHARACTER))) return NO_SHELL.inertNames;
  const readByAssignments = namesReadByAssignments(text);
  return new Set([...candidates].filter((name) =>
    !SHELL_STATE_NAMES.has(name) && !moveNames.has(name) && !readByAssignments.has(name) && readsOnlyPlainly(text, name)));
}

/** The variable whose characters split an unquoted expansion's value into words. */
const SPLITTING_VARIABLE = "IFS";

/**
 * Does the line set `IFS` for the segments after it — a bare or declaration
 * assignment, a `read`/`printf -v` target, any mention but a plain read? An
 * environment prefix (`IFS=, read -r a b`) splits only its own command's
 * input, after its words are expanded, so it is not one. Each value it takes is
 * searched for in the whole line, so past the budget the line does.
 */
function splittingRebound(text: string, sites: readonly SegmentSite[], budget: ReadingBudget): boolean {
  const assignments = assignmentsAt(sites).filter((assignment) => assignment.name === SPLITTING_VARIABLE);
  if (assignments.some((assignment) => assignment.form !== "prefix")) return true;
  const values = [...new Set(assignments.map(({ value }) => value))];
  if (!spend(budget, Math.ceil(values.length * text.length / SEARCHED_PER_CHARACTER))) return true;
  const withoutPrefixes = values.reduce((rest, value) => rest.split(`${SPLITTING_VARIABLE}=${value}`).join(""), text);
  return mayRebind(withoutPrefixes, SPLITTING_VARIABLE);
}

/** Bash's lastpipe option runs a pipeline's last command in this shell; physical `cd`
 *  resolves `..` after symlinks. Either breaks the separator walk. */
const SEPARATORS_UNRELIABLE = /\blastpipe\b|\bset\s+[-+][A-Za-z]*P|\bphysical\b/;

/** The pinned names the line `command` leaves pinned: none when it may bind a
 *  name it does not spell, else every name it never mentions but by a plain read. */
const stillPinned = (command: string, pinned: ReadonlySet<string>): ReadonlySet<string> =>
  mayBindUnseenName(command)
    ? NO_SHELL.pinned
    : new Set([...pinned].filter((name) => !command.includes(name) || !mayRebind(command, name)));

/** `scope` with what the parsed line does to the shell. Where that is more than the budget holds, every judgment in the
 *  scope is refused for its size. */
function withLineShell(line: ParsedText, scope: PathScope): PathScope {
  const { shell, budget } = scope;
  const { text: command } = line;
  if (!spend(budget, command.length + Math.ceil(command.length * shell.pinned.size / SEARCHED_PER_CHARACTER))) return scope;
  const sites = line.chains.flat();
  const pinned = stillPinned(command, shell.pinned);
  return {
    ...scope,
    home: mayRebind(command, "HOME") ? null : scope.home,
    shell: {
      ...lineVariables(command, sites, { ...shell, pinned }, budget),
      pinned,
      workingDirectoryRebound: shell.workingDirectoryRebound || mayRebindWorkingDirectory(command),
      inertNames: inertNamesOf(line, budget),
      searchPathRebound: shell.searchPathRebound || mayRebind(command, CD_SEARCH_VARIABLE),
      splittingRebound: shell.splittingRebound || splittingRebound(command, sites, budget),
      separatorsUnreliable: shell.separatorsUnreliable || SEPARATORS_UNRELIABLE.test(command),
      commandsRebound: shell.commandsRebound || commandNamesRebound(command, budget),
      gitRelocated: shell.gitRelocated || GIT_LOCATION_VARIABLES.some((name) => mayRebind(command, name)),
    },
  };
}

/** A run directory or protected directory written verbatim inside a longer
 *  word or across whitespace (`"/runs/my run/ledger.json"`). */
function textNamesRoot(text: string, scope: PathScope): string | null {
  for (const root of scope.roots) {
    let at = text.indexOf(root.path);
    while (at !== -1) {
      const after = text.slice(at + root.path.length);
      if (after === "" || /^[\s'"]/.test(after)) return root.path;
      if (after.startsWith("/")) {
        const entry = after.slice(1).split(/[/\s'"]/)[0] ?? "";
        if (root.entries === "all" || root.entries.includes(entry)) return `${root.path}/${entry}`;
      }
      at = text.indexOf(root.path, at + 1);
    }
  }
  return null;
}

/**
 * What one word of a simple command does with the path it spells:
 *
 * - `reaches` — it may write the path or above it: an argument, a
 *   declaration's `NAME=value`, an assignment the line may read unseen;
 * - `names` — it names the path for its command and writes nothing above it:
 *   an environment prefix (`TMPDIR=/tmp npm test`), a loop header's keywords;
 * - `binds` — it binds an inert name (`inertNamesOf`) to its value: a bare
 *   assignment or a loop word. The value is judged where the name is read,
 *   so here a literal path inside a root still counts, and a glob or a
 *   substitution's output, which name no file of their own, do not.
 */
type WordRole = "reaches" | "names" | "binds";

function wordRoles(words: readonly string[], inertNames: ReadonlySet<string>): readonly WordRole[] {
  const loop = loopHeader(words);
  if (loop !== null) {
    const valueRole: WordRole = inertNames.has(loop.name) ? "binds" : "reaches";
    return words.map((_, index) => (index < words.length - loop.values.length ? "names" : valueRole));
  }
  const leading = leadingAssignments(words);
  const bare = leading === words.length;
  return words.map((word, index): WordRole => {
    if (index >= leading) return "reaches";
    if (!bare) return "names";
    return inertNames.has(word.slice(0, word.indexOf("="))) ? "binds" : "reaches";
  });
}

/** The authority path a segment's words may reach, or null. `judged` names
 *  the words already judged as programs of their own (`bash -c '…'`, `perl
 *  -ne '…'`), which are not this segment's path arguments; `elsewhere` the
 *  positions of words that are paths the command does not work in
 *  (`typedStarts`). */
function segmentTouches(
  segment: string,
  scope: PathScope,
  judged: ReadonlySet<string> = new Set(),
  elsewhere: ReadonlySet<number> = new Set(),
): string | null {
  const words = segmentWords(segment).filter((word, index) => !elsewhere.has(index) && !judged.has(unquote(word)));
  const roles = wordRoles(words, scope.shell.inertNames);
  for (const [index, word] of words.entries()) {
    const touched = wordTouches(word, scope, roles[index] ?? "reaches", "globbed-word");
    if (touched !== null) return touched;
  }
  const text = words.join(" ");
  return textNamesRoot(collapseVariants(text, scope.budget)?.join("\n") ?? text, scope);
}

/** The authority path a program's code may reach, or null: each of its tokens
 *  (`codeTokens`) judged as an embedded written path (`PieceExpansion`: the
 *  shell globs no code, but the program may), each pattern an expanding call
 *  takes (`expandedPatterns`) judged as the globbed word it is to that call,
 *  and a root written verbatim anywhere in it. A script FILE is judged on what
 *  it names literally, so its calls expand nothing here. */
function codeTouches(code: string, scope: PathScope): string | null {
  for (const token of codeTokens(code)) {
    const touched = wordTouches(token, scope, "reaches", "code");
    if (touched !== null) return touched;
  }
  for (const { word, leadingDot } of scope.mode === "typed" ? expandedPatterns(code) : []) {
    // The call decides whether its wildcards match a leading dot, not the shell's options.
    const touched = wordTouches(word, { ...scope, policy: leadingDot }, "reaches", "globbed-word");
    if (touched !== null) return touched;
  }
  return textNamesRoot(code, scope);
}

/** Operators that write the file their operand names (`>&` only when the
 *  operand is not an fd). */
const OUTPUT_OPERATORS: ReadonlySet<string> = new Set(["&>>", "&>", ">>", ">|", "<>", ">&", ">"]);

/** Output-redirect target words of one segment (`>`, `>>`, `>|`, `&>`, `<>`,
 *  `n>`, `>&file`), fused or separate. Whatever is fused before the operator —
 *  an fd number, `{name}`, or a word of its own (`echo hi>f` is `echo hi`
 *  writing `f`) — the operand is written. fd duplications write no file. */
const redirectTargets = (segment: string): readonly string[] =>
  redirectOperands(segment).flatMap(({ operator, operand }) =>
    OUTPUT_OPERATORS.has(operator) && operand !== undefined &&
    !(operator === ">&" && /^(?:[0-9]+|-)$/.test(operand)) // fd dup
      ? [operand]
      : []);

// ── The judgment ─────────────────────────────────────────────────────────────

/** The variable bash searches a bare relative `cd` target in. */
export const CD_SEARCH_VARIABLE = "CDPATH";

/**
 * What this guard knows about a move operand's values in `scope`
 * (core/shell-directory-moves): the home `~` resolves against, each pinned
 * inherited variable's one value, and whether `$PWD` still names where the
 * shell is.
 */
const authorityMoveBindings = (scope: PathScope): MoveBindings => ({
  home: scope.home,
  spell: (word) => pinnedStaticSpelling(word, inheritedValue(scope.shell), scope.budget),
  workingDirectoryKnown: !scope.shell.workingDirectoryRebound,
});

/** A target the walk can place, and whether it is bare and relative
 *  (`engine`), so the search path may resolve it elsewhere. */
type Reached = Readonly<{ target: string; searched: boolean }>;

/** Is a `cd` target bare and relative (`engine`), so the search path may resolve it? */
const searchedTarget = (target: string): boolean => !isAbsolute(target) && !/^\.\.?(?:\/|$)/.test(target);

/** Every target an unplaced move's operand may spell with the values the line
 *  and the environment bind (`boundSpellings`), each view of each spelling
 *  (`landingOf`). */
function landingsOf(operand: string | null, scope: PathScope): readonly string[] {
  if (operand === null) return [];
  return [...new Set((boundSpellings(operand, scope) ?? [])
    .filter((spelled) => !hasRuntimePart(spelled))
    .flatMap((spelled) => wordViews(spelled, scope.budget) ?? [])
    .flatMap((view) => {
      const target = landingOf(view, scope.home);
      return target === null ? [] : [target];
    }))];
}

/**
 * Can the walk not place where this move leads? An `unknown` move and a
 * launcher directory with no target cannot be placed; nor can a placed bare
 * relative target on a line that may set `CDPATH`, because the search path may
 * resolve it anywhere. The walk then sends what follows everywhere.
 */
const unplaced = (move: DirectoryMove, scope: PathScope): boolean =>
  match(move)
    .with({ kind: "stays" }, () => false)
    .with({ kind: "unknown" }, () => true)
    .with({ kind: "launches" }, ({ target }) => target === null)
    .with({ kind: "moves" }, ({ target }) => scope.shell.searchPathRebound && searchedTarget(target))
    .exhaustive();

/** The targets a move reaches: its placed target, or each landing its operand
 *  may name (`landingsOf`) — every one a directory the line may reach, never
 *  the only ones. A launcher's directory is never searched. `pushd -n` reaches
 *  its target too: a later `popd` may land there. */
const reachedBy = (move: DirectoryMove, scope: PathScope): readonly Reached[] =>
  match(move)
    .returnType<readonly Reached[]>()
    .with({ kind: "stays" }, () => [])
    .with({ kind: "moves" }, ({ target }) => [{ target, searched: searchedTarget(target) }])
    .with({ kind: "unknown" }, ({ operand }) =>
      landingsOf(operand, scope).map((target) => ({ target, searched: searchedTarget(target) })))
    .with({ kind: "launches", target: P.string }, ({ target }) => [{ target, searched: false }])
    .with({ kind: "launches", target: null }, ({ operand }) =>
      landingsOf(operand, scope).map((target) => ({ target, searched: false })))
    .exhaustive();

/** What can be read of the directory an unplaced move leads to (`PathScope.unplacedEnds`); none where its operand names
 *  only directories the walk places (`landingsOf`). */
function unplacedEndsOf(move: DirectoryMove, scope: PathScope): readonly string[] {
  if (move.kind === "stays" || !unplaced(move, scope)) return [];
  if (move.operand === null) return ["."];
  return pathsByEnd(move.operand, scope).flatMap((path) => {
    const landing = landingOf(path, scope.home);
    if (landing === null) return [path];
    return scope.shell.searchPathRebound && searchedTarget(landing) ? [landing] : [];
  });
}

/** A move of the shell itself, or of its directory stack: in a subshell
 *  (a pipeline, `&`) it moves nothing the line sees. A launcher's directory
 *  never moves the shell. */
const movesShell = (move: DirectoryMove): boolean => move.kind === "moves" || move.kind === "unknown";

/** Every directory a placed target from `from` may land in: a bare relative
 *  target under each search-path entry, then under `from` itself (bash falls
 *  back to it when no entry holds the target). */
const destinationsOf = (from: string, { target, searched }: Reached, cdSearchPath: readonly string[]): readonly string[] =>
  searched
    ? [...cdSearchPath.map((entry) => absoluteUnder(absoluteUnder(from, entry), target)), absoluteUnder(from, target)]
    : [absoluteUnder(from, target)];

/** Words that make a segment compound syntax: a group, a subshell, a loop, a
 *  conditional, a negation or a function body. */
const COMPOUND_WORDS: ReadonlySet<string> = new Set([
  "(", ")", "{", "}", "!", "if", "then", "else", "elif", "fi", "case", "esac",
  "for", "select", "while", "until", "do", "done", "function", "coproc",
]);

/** Grouping words, compound wherever they stand in a segment. */
const GROUPING_WORDS: ReadonlySet<string> = new Set(["(", ")", "{", "}"]);

/** Does the segment carry compound syntax? Inside it a `cd` may be undone
 *  (`(cd x)`), repeated (a loop) or have its status inverted (`! cd x`), so
 *  where a later segment runs no longer follows from the separators. */
function holdsCompoundSyntax(segment: string): boolean {
  const words = commandWords(segment);
  const head = words.find((word) => !ASSIGNMENT_WORD.test(word));
  return words.some((word) => GROUPING_WORDS.has(word)) || (head !== undefined && COMPOUND_WORDS.has(unquote(head)));
}

/** A directory the shell may be in once a segment has run (or been skipped),
 *  and whether the last segment that ran succeeded. */
type DirectoryState = Readonly<{ dir: string; succeeded: boolean }>;

const uniqueStates = (states: readonly DirectoryState[]): readonly DirectoryState[] =>
  [...new Map(states.map((state) => [`${state.succeeded}:${state.dir}`, state])).values()];

/** One segment of a parsed line and the move it makes, placed with what the
 *  line binds: paired once, so no reader can take one segment's move for
 *  another's. */
type PlacedSite = Readonly<{ site: SegmentSite; move: DirectoryMove }>;

/** A placed segment and the directories it may run in. */
type DirectedSite = PlacedSite & Readonly<{ directories: readonly string[] }>;

/** Where a parsed line's segments run: every directory the line may reach
 *  (`everywhere`), and each segment, in its pipe-chain, with the directories
 *  it may run in. */
type LineDirectories = ReachableDirectories & Readonly<{ chains: readonly (readonly DirectedSite[])[] }>;

/** Every directory a line may reach, and what is known of those it may reach that nobody can place (`PathScope`). */
type ReachableDirectories = Readonly<{ everywhere: readonly string[] }> & Pick<PathScope, "cwdUnresolved" | "unplacedEnds">;

/** How many characters these directories are written with: what it costs to spell each of them once more. */
function writtenLength(directories: Iterable<string>): number {
  let length = 0;
  for (const directory of directories) length += directory.length;
  return length;
}

/** Every directory a line's moves may reach, in any order — the starting set
 *  plus each destination resolved against every directory known so far — and
 *  whether a move the guard cannot place leaves the working directory unknown,
 *  with the readable end of where it leads, a later relative target behind it.
 *  Each move may double them, and make each longer, so each is paid for before
 *  it is made; what is left out past the budget is refused for its size. */
function reachableDirectories(placed: readonly PlacedSite[], scope: PathScope): ReachableDirectories {
  const known = new Set(scope.cwds);
  const ends = new Set(scope.unplacedEnds);
  let cwdUnresolved = scope.cwdUnresolved;
  let written = writtenLength(known);
  const add = (directory: string): void => {
    if (!known.has(directory)) written += directory.length;
    known.add(directory);
  };
  for (const { move } of placed) {
    if (unplaced(move, scope)) cwdUnresolved = true;
    for (const reached of reachedBy(move, scope)) {
      const cost = (written + known.size * (PLACE_COST + reached.target.length)) * (scope.cdSearchPath.length + 1)
        + writtenLength(ends) + ends.size * (PLACE_COST + reached.target.length);
      if (!spend(scope.budget, cost)) return { everywhere: scope.cwds, cwdUnresolved: true, unplacedEnds: scope.unplacedEnds };
      for (const base of [...known]) for (const destination of destinationsOf(base, reached, scope.cdSearchPath)) add(destination);
      if (isAbsolute(reached.target)) add(absoluteUnder("/", reached.target));
      else for (const end of [...ends]) ends.add(normalize(`${end}/${reached.target}`));
    }
    for (const end of unplacedEndsOf(move, scope)) ends.add(end);
  }
  return { everywhere: [...known], cwdUnresolved, unplacedEnds: [...ends] };
}

/** What it costs to walk `states` over one segment, of which `landing` go each to `places` directories: a state is told from
 *  the others by its text, and each landing is a text of its own. */
function walkedCost(states: readonly DirectoryState[], landing: number, places: number): number {
  const written = writtenLength(states.map(({ dir }) => dir));
  return states.length * STATE_COST + landing * places * PLACE_COST + written * (landing === 0 ? 1 : places + 1);
}

/**
 * Where each segment of a line runs, from each segment's placed move (in line
 * order). `everywhere` is the starting set plus every destination a move
 * reaches, resolved against every directory known so far — sound for any
 * line. A line without compound syntax is then walked in order over
 * (directory, last status) states: a segment after `&&` runs only where the
 * one before succeeded, after `||` only where it failed, after `;`, `&` or `|`
 * everywhere the line may be; a `cd` that succeeds moves the state, one that
 * fails leaves it. So `cd X && tsc -p .` checks `.` in X alone, while `cd X;
 * rm -rf .` and `cd X || rm -rf .` still check the starting directory. A `cd`
 * in a pipeline or behind `&` runs in a subshell and moves nothing; a move the
 * guard cannot place (`unplaced`) sends the next segment everywhere. `pushd -n`
 * moves no state. A launcher's directory (`env -C X cmd`) moves no state either:
 * the segment itself runs both where the shell is (its redirects) and in X (the
 * launched command), or everywhere when X cannot be placed. A line that may
 * turn on lastpipe or physical `cd` is not walked (`LineShell`).
 */
function lineDirectories(chains: readonly (readonly PlacedSite[])[], scope: PathScope): LineDirectories {
  const placed = chains.flat();
  const reachable = reachableDirectories(placed, scope);
  const { everywhere } = reachable;
  if (scope.shell.separatorsUnreliable || placed.some(({ site }) => holdsCompoundSyntax(site.segment))) {
    return { ...reachable, chains: chains.map((chain) => chain.map((entry) => ({ ...entry, directories: everywhere }))) };
  }

  const everywhereCost = everywhere.length * STATE_COST + writtenLength(everywhere);
  let states: readonly DirectoryState[] = scope.cwds.map((dir) => ({ dir, succeeded: true }));
  // Segments are walked in line order: each chain in turn, each of its segments in turn.
  const directed = chains.map((chain) => chain.map((entry): DirectedSite => {
    const { site } = entry;
    // Only `&&` and `||` choose by status; after `;`, `&` or `|` it runs wherever the line may be.
    const runsAfter = (state: DirectoryState): boolean =>
      site.opBefore === "&&" ? state.succeeded : site.opBefore === "||" ? !state.succeeded : true;
    const runs = states.filter(runsAfter);
    const skipped = states.filter((state) => !runsAfter(state));
    const subshell = site.opBefore === "|" || site.opAfter === "|" || site.opAfter === "&";
    const move = subshell && movesShell(entry.move) ? STAYS : entry.move;
    // A move the guard cannot place lands everywhere, wherever the segment runs.
    const landsAnywhere = movesShell(move) && unplaced(move, scope);
    const landing = landsAnywhere || move.kind === "stays" ? 0 : runs.length;
    const cost = walkedCost(states, landing, scope.cdSearchPath.length + 1) + (landsAnywhere ? everywhereCost : 0);
    if (!spend(scope.budget, cost)) return { ...entry, directories: everywhere };
    const failedIn = (dir: string): DirectoryState => ({ dir, succeeded: false });
    const landsIn = (dir: string): DirectoryState => ({ dir, succeeded: true });
    const ranFrom = ({ dir }: DirectoryState): readonly DirectoryState[] => {
      const landed = match(move)
        .returnType<readonly string[]>()
        .with({ kind: "stays" }, { kind: "launches" }, { kind: "unknown" }, { kind: "moves", via: "stack" }, () => [dir])
        .with({ kind: "moves" }, ({ target }) => destinationsOf(dir, { target, searched: searchedTarget(target) }, scope.cdSearchPath))
        .exhaustive();
      return [...landed.map(landsIn), failedIn(dir)];
    };
    const ran = landsAnywhere && runs.length > 0
      ? [...everywhere.map(landsIn), ...runs.map(({ dir }) => failedIn(dir))]
      : runs.flatMap(ranFrom);
    states = uniqueStates([...skipped, ...ran]);
    const shellDirectories = runs.map((state) => state.dir);
    const launchedDirectories = match(move)
      .returnType<readonly string[]>()
      .with({ kind: "launches", target: P.string }, ({ target }) =>
        shellDirectories.flatMap((dir) => destinationsOf(dir, { target, searched: false }, scope.cdSearchPath)))
      .with({ kind: "launches", target: null }, () => everywhere)
      .with({ kind: "stays" }, { kind: "moves" }, { kind: "unknown" }, () => [])
      .exhaustive();
    const directories = [...new Set([...shellDirectories, ...launchedDirectories])];
    return { ...entry, directories: directories.length === 0 ? everywhere : directories };
  }));
  return { ...reachable, chains: directed };
}

/** A placed segment and the scope it is judged in: its own directories. */
type ScopedSite = PlacedSite & Readonly<{ scope: PathScope }>;

/** A parsed line read in the scope it is judged in: `everywhere`, the scope
 *  widened by every directory a move on the line may lead to, and each of its
 *  own segments, in its pipe-chain, with the move it makes (its written move,
 *  placed with what the line binds: `placedMove`) and its own scope
 *  (`lineDirectories`). The ONE directory rule both judgments apply — the
 *  refusal walk and the verify-invocation collector read a fed script (`cd /b
 *  && bash run.sh`) in the same places. Each segment carries its move and its
 *  scope, so neither can be missing or another segment's. */
type ScopedLine = Readonly<{
  line: ParsedText;
  everywhere: PathScope;
  chains: readonly (readonly ScopedSite[])[];
}>;

function scopedLine(line: ParsedText, inherited: PathScope): ScopedLine {
  const scope = withLineShell(line, inherited);
  const bindings = authorityMoveBindings(scope);
  const placed = line.chains.map((chain) => chain.map((site): PlacedSite => ({ site, move: placedMove(site.move, bindings) })));
  const directed = lineDirectories(placed, scope);
  const everywhere: PathScope = { ...scope, cwds: directed.everywhere, cwdUnresolved: directed.cwdUnresolved, unplacedEnds: directed.unplacedEnds };
  return {
    line,
    everywhere,
    chains: directed.chains.map((chain) =>
      chain.map(({ site, move, directories }) => ({ site, move, scope: { ...everywhere, cwds: directories } }))),
  };
}

type Judged = CommandRefusal | null;

const refuseUnparseable = (segment: string): CommandRefusal =>
  ({ rule: "unparseable-authority-command", segment });

const refuseTooMuch = (command: string): CommandRefusal => ({ rule: "too-much-to-read", segment: commandShown(command) });

/** Shell text a segment executes as a program of its own — `bash -c '…'`,
 *  `eval …`, `xargs <command…>`, `find … -exec <command…> ;` — and the
 *  argument words that text is made of. Those words are judged as the
 *  program, not as the segment's paths; any other argument
 *  (`bash -c '…' _ <path>`) stays a path argument. */
type ExecutedPrograms = Readonly<{ programs: readonly string[]; words: ReadonlySet<string> }>;

function executedPrograms(head: string, args: readonly string[], reading: InterpreterReading | null): ExecutedPrograms {
  if (reading?.family === "shell") {
    const programs = inlinePrograms(reading).map(({ text }) => text);
    return { programs, words: new Set(programs) };
  }
  const commands = head === "eval" ? [evaluatedWords(args)] : argumentCommands(head, args);
  return { programs: commands.map((words) => words.join(" ")), words: new Set(commands.flat()) };
}

// ── Programs a segment is FED (scripts, pipes, here-strings, interpreters) ───

/** What one segment is fed as a program: shell text (judged as lines), code
 *  of another interpreter (scanned), a script the guard could not read, or a
 *  text the guard cannot tell. A typed line that gives one to a shell may run
 *  anything (`unread`); one for another interpreter, or for the shell of a
 *  script, counts as such a script does (`untold`). */
type FedProgram =
  | Readonly<{ kind: "shell"; text: string; source: string; from: "file" | "literal" }>
  | Readonly<{ kind: "code"; text: string; source: string; from: "file" | "literal" }>
  | Readonly<{ kind: "unread"; source: string; reason: string }>
  | Readonly<{ kind: "untold"; reader: "shell" | "interpreter"; source: string; reason: string }>
  | Readonly<{ kind: "unreadable"; path: string; reason: string }>;

/** Code of another interpreter a segment runs: fed to it, or a here-document it reads. */
type InterpreterCode = Extract<FedProgram, { kind: "code" }>;
/** A script that a segment runs and nobody could read. */
type UnreadableScript = Extract<FedProgram, { kind: "unreadable" }>;

/**
 * A program a segment's own words hand an interpreter other than a shell
 * (`perl -lne '…'`, `python3 -Sc '…'`, an awk program: `readInterpreter`),
 * and the argument word that holds it, as the head judgment cuts it. The
 * program is judged as code (`judgeCode`); its word is no path argument of
 * the segment (`judgeSegment`), as a shell's `-c` program is not.
 */
type InlineCode = Readonly<{ code: InterpreterCode; word: string }>;

/** The inline programs a segment's command hands a non-shell interpreter. */
function inlineCodeOf({ head, reading }: SegmentCommand): readonly InlineCode[] {
  if (reading === null || reading.family === "shell") return [];
  return inlinePrograms(reading).map(({ text, word }) => ({
    code: { kind: "code", text, source: `${head}'s inline program`, from: "literal" },
    word,
  }));
}

/** Where the shell will look for a script word: in these places only, or perhaps in one nobody can tell, with why not and
 *  those that are known. */
type ScriptLocations =
  | Readonly<{ kind: "only"; known: NonEmpty<string> }>
  | Readonly<{ kind: "maybe-elsewhere"; known: readonly string[]; why: string }>;

const NOWHERE_KNOWN: ScriptLocations = Object.freeze({ kind: "maybe-elsewhere", known: [], why: "the path is completed by the shell at runtime" });
const onlyAt = (path: string): ScriptLocations => ({ kind: "only", known: [absoluteUnder("/", path)] });

/** The locations of a script word: `~` against home, and for a relative word each directory the line is known to run in.
 *  A move nobody can place adds a place, and takes none away: the script may stand before it. */
function scriptLocations(word: string, scope: PathScope): ScriptLocations {
  if (hasRuntimePart(word) || word === "") return NOWHERE_KNOWN;
  if (word === "~" || word.startsWith("~/")) return scope.home === null ? NOWHERE_KNOWN : onlyAt(`${scope.home}${word.slice(1)}`);
  if (word.startsWith("~")) return NOWHERE_KNOWN;
  if (isAbsolute(word)) return onlyAt(word);
  const places = scope.cwds.map((cwd) => absoluteUnder(cwd, word));
  const known = scope.cwdUnresolved || scope.unplacedEnds.length > 0 ? null : nonEmpty(places);
  return known === null
    ? { kind: "maybe-elsewhere", known: places, why: "the directory it is looked for in is not known" }
    : { kind: "only", known };
}

/** How many of the places where a script could not be read a refusal names. */
const SHOWN_PLACES = 3;

/** Why a script that may stand somewhere nobody can tell (`why`) is unread, with what was found in each place it was looked for. */
function unreadElsewhere(why: string, failed: readonly UnreadableScript[]): string {
  const rest = failed.length - SHOWN_PLACES;
  return [
    why,
    ...failed.slice(0, SHOWN_PLACES).map(({ path, reason }) => `${path}: ${reason}`),
    ...(rest > 0 ? [`and ${rest} more place${rest === 1 ? "" : "s"}`] : []),
  ].join("; ");
}

/** Read the script a word names, through the port, in every location it may be. None is read past the budget: the
 *  command is then refused for its size. */
function readScriptWord(word: string, scope: PathScope, filesystem: LiteralFilesystem, kind: "shell" | "code"): readonly FedProgram[] {
  const locations = scriptLocations(word, scope);
  if (!spend(scope.budget, locations.known.length * SCRIPT_COST)) return [];
  const found = locations.known.map((location): FedProgram => {
    const read = filesystem.readScript(location);
    return read.kind === "text" ? { kind, text: read.text, source: location, from: "file" } : { kind: "unreadable", path: location, reason: read.reason };
  });
  if (locations.kind === "only") return found;
  const failed = found.filter((one) => one.kind === "unreadable");
  return [...found.filter((one) => one.kind !== "unreadable"), { kind: "unreadable", path: word, reason: unreadElsewhere(locations.why, failed) }];
}

/** A path executed as a command (`./x.sh`, `/opt/hook.sh`): its content is a
 *  shell program when its shebang, read as the command it is (or, without one,
 *  its `.sh`/`.bash` extension), names a shell. A binary, another interpreter's script (only
 *  literal code is scanned), the Loom CLI itself (judged by its arguments) or
 *  a file the guard cannot read is not judged here — the head's name is. */
function executedFilePrograms(literalHead: string, scope: PathScope, filesystem: LiteralFilesystem): readonly FedProgram[] {
  if (!literalHead.includes("/") || CLI_ENTRY.test(headBase(literalHead)) || headBase(literalHead) === "loom") return [];
  return readScriptWord(literalHead, scope, filesystem, "shell").flatMap((read): readonly FedProgram[] => {
    if (read.kind !== "shell") return [];
    const shebang = /^#![ \t]*(\S.*)/.exec(read.text);
    const shell = shebang === null ? /\.(?:sh|bash)$/.test(literalHead) : segmentCommand(shebang[1]).reading?.family === "shell";
    return shell ? [read] : [];
  });
}

/** The texts a line hands to a program that reads them (core/shell-nested-programs), each file read where `scope` finds it. */
const handedPrograms = (texts: readonly HandedText[], scope: PathScope, filesystem: LiteralFilesystem, kind: "shell" | "code"): readonly FedProgram[] =>
  texts.flatMap((one) =>
    match(one)
      .returnType<readonly FedProgram[]>()
      .with({ kind: "file" }, ({ word }) => readScriptWord(word, scope, filesystem, kind))
      .with({ kind: "literal" }, ({ text, source }) => [{ kind, text, source, from: "literal" }])
      .with({ kind: "unread" }, ({ source, reason }) =>
        [kind === "shell" && scope.mode === "typed"
          ? { kind: "unread", source, reason }
          : { kind: "untold", reader: kind === "shell" ? "shell" : "interpreter", source, reason }])
      .exhaustive());

/**
 * Every program a segment is FED, beyond its own words: a shell's script file
 * (`bash x.sh`, `source x`, `. x`, an executed `./x.sh`), what a shell or an
 * interpreter that reads its program from stdin receives (`SegmentSite.stdin`),
 * a file or an untold text that a substitution prints for one of its programs
 * (`SegmentSite.printed`), and an interpreter's inline code
 * (`SegmentSite.inlineCode`).
 */
function fedPrograms({ command, inlineCode, printed, stdin }: SegmentSite, scope: PathScope, filesystem: LiteralFilesystem): readonly FedProgram[] {
  const { literalHead, head, args, reading } = command;
  const fed: FedProgram[] = [...executedFilePrograms(literalHead, scope, filesystem)];
  if (head === "source" || head === ".") {
    const word = args[0];
    if (word !== undefined) append(fed, readScriptWord(word, scope, filesystem, "shell"));
  }
  if (reading?.family === "shell") append(fed, scriptWords(reading).flatMap((word) => readScriptWord(word, scope, filesystem, "shell")));
  append(fed, inlineCode.map(({ code }) => code));
  append(fed, handedPrograms(printed, scope, filesystem, "shell"));
  if (stdin !== null) append(fed, handedPrograms(stdin.texts, scope, filesystem, stdin.reader === "shell" ? "shell" : "code"));
  return fed;
}

/** Engine modules whose import would let code write audit or orchestration
 *  authority without the CLI. */
const ENGINE_AUTHORITY_MODULE =
  /handlers\/helpers\/(?:security-audit|orchestration|programs|revise-contract)|handlers\/subagent-stop|handlers\/post-tool-use|handler-routes|orchestration\/(?:capture-attestation-store|security-audit-run-registry|run-directory-handle|harness-capture-runtime|session-run-bindings)/;

/** The words interpreter code spells, whatever quotes, commas or brackets separate them. */
const codeWords = (code: string): readonly string[] => code.split(/[^A-Za-z0-9_./@:-]+/).filter((token) => token !== "");

/** Why interpreter code may write authority, or null: a literal `helper
 *  security-audit|orchestration <op>` invocation of a write (or unknown)
 *  operation, one of a parent-only helper, a CLI entry point followed by a hook
 *  route, or an import of an engine authority module. */
function codeAuthorityReason(code: string, context: LiteralContext): string | null {
  const tokens = codeWords(code);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const helper = AUTHORITY_HELPERS.find((name) => name === tokens[index + 1]);
    if (token === "helper" && helper !== undefined) {
      const operation = tokens[index + 2];
      if (operation === undefined || verdictOf(context.helperOperations[helper], operation) !== "read-only") {
        return `the code invokes \`helper ${helper}${operation === undefined ? "" : ` ${operation}`}\``;
      }
    }
    const parentOnly = PARENT_ONLY_HELPERS.find((name) => name === tokens[index + 1]);
    if (token === "helper" && parentOnly !== undefined) return `the code invokes \`helper ${parentOnly}\``;
    if (CLI_ENTRY.test(headBase(token)) && context.hookRoutes.has(tokens[index + 1] ?? "")) {
      return `the code invokes the Loom hook entrypoint \`${tokens[index + 1]}\``;
    }
  }
  const module = ENGINE_AUTHORITY_MODULE.exec(code);
  return module === null ? null : `the code loads the engine authority module ${module[0]}`;
}

/** Literal text that may concern audit or orchestration authority: what an
 *  unreadable script on the same line could be doing. */
const AUTHORITY_TEXT = /security-audit|orchestration|\bhelper\b|cli\.(?:ts|js|mjs)\b|hooks\/scripts|subagent-stop|pre-tool-use|post-tool-use|LOOM_/;

function lineMayConcernAuthority(line: string, scope: PathScope): boolean {
  if (AUTHORITY_TEXT.test(line) || !spend(scope.budget, line.length * PARSED_COST)) return true;
  return pipeChains(line).flat().some((segment) => segmentTouches(segment, scope) !== null);
}

/** Harness CLIs a subagent may not launch: a nested harness session is a
 *  parent of its own, outside every subagent fence. */
const HARNESS_HEADS: ReadonlySet<string> = new Set(["claude", "pi"]);
const HARNESS_PACKAGES = /^(?:@anthropic-ai\/claude-code|@earendil-works\/pi-coding-agent)(?:@.*)?$/;
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["npx", "bunx", "pnpx"]);

/** The nested harness a command launches, or null. */
function nestedHarness(head: string, args: readonly string[]): string | null {
  if (HARNESS_HEADS.has(head)) return head;
  const target = packageRunnerTarget(head, args);
  if (target === null) return null;
  return HARNESS_HEADS.has(headBase(target)) || HARNESS_PACKAGES.test(target) ? target : null;
}

/** The package a package runner launches (`npx X`, `pnpm dlx X`, `bun x X`), or null. */
function packageRunnerTarget(head: string, args: readonly string[]): string | null {
  if (PACKAGE_RUNNERS.has(head)) return args.find((arg) => !arg.startsWith("-")) ?? null;
  const subcommandRunner = (head === "pnpm" || head === "yarn" || head === "bun") && ["dlx", "x", "exec"].includes(args[0] ?? "");
  return subcommandRunner ? args.slice(1).find((arg) => !arg.startsWith("-")) ?? null : null;
}

/** Where a simple command names the CLI it starts, by a word `isEntry` knows with its place: its head, or a word after the
 *  runtime that runs it, whatever command carries both. -1 when it starts none, or names it only at runtime. */
function cliEntryAt({ head, written, args }: SplitCommand, isEntry: (word: string, at: number) => boolean): number {
  if (head === "loom" || isEntry(written, 0)) return 0;
  const words = [head, ...args];
  const runtime = words.findIndex((word) => JS_RUNTIMES.has(headBase(unquote(word))));
  if (runtime === -1) return -1;
  return words.findIndex((word, index) => index > runtime && isEntry(word, index));
}

/** The option by which a runtime or package runner takes the directory it runs in, and what it is fused to. */
const RUNNER_DIRECTORY = /^(?:--(?:cwd|dir|prefix)|-C)(?:=([^]*))?$/;

/** A directory a command tells a runner to run in, as the paths it may be (`pathsByEnd`), and the place of the first word
 *  that gives it. */
type RunnerDirectory = Readonly<{ paths: readonly string[]; at: number }>;

/** More directories than this for the runners of one command are not looked at: any entry after them may be Loom's. */
const MAX_RUNNER_DIRECTORIES = 16;

/** The directories a command gives its runners, each once, and no more than one past `MAX_RUNNER_DIRECTORIES`. */
function runnerDirectories(words: readonly string[], scope: PathScope): readonly RunnerDirectory[] {
  const first = new Map<string, number>();
  for (const [index, word] of words.entries()) {
    if (first.size > MAX_RUNNER_DIRECTORIES) break;
    const option = RUNNER_DIRECTORY.exec(withoutQuotes(word));
    if (option === null) continue;
    const [directory, at] = option[1] === undefined ? [words[index + 1], index + 1] : [option[1], index];
    if (directory !== undefined && !first.has(directory)) first.set(directory, at);
  }
  return [...first].map(([directory, at]) => ({ paths: pathsByEnd(directory, scope), at }));
}

/** Where a Loom package keeps its CLI: the end of the path, after any root, one known only at runtime too. */
const LOOM_CLI_PATH = /(?<![\w.-])engine\/src\/cli\.ts$/;
/** The name in the manifest of the package that CLI is in (`engine/package.json`). */
const LOOM_ENGINE_PACKAGE = "loom-hooks";

/** The name a package manifest gives, or null when the text gives none. */
function packageNameIn(manifest: string): string | null {
  try {
    const parsed: unknown = JSON.parse(manifest);
    return isRecord(parsed) && typeof parsed["name"] === "string" ? parsed["name"] : null;
  } catch {
    // unread-failure: a manifest that is no JSON names no package, and its reader then takes the path for Loom's
    return null;
  }
}

/** May the package with this manifest be Loom's engine? One that cannot be read, or gives no name, may. */
function mayBeLoomEngine(manifest: ScriptRead): boolean {
  const name = manifest.kind === "text" ? packageNameIn(manifest.text) : null;
  return name === null || name === LOOM_ENGINE_PACKAGE;
}

/** Is the file at this absolute path a Loom package's CLI? By where it is, or its link leads, unless the package there
 *  gives another name. Nothing is looked at past the budget: the command is then refused for its size. */
function isLoomCliAt(place: string, scope: PathScope, filesystem: LiteralFilesystem): boolean {
  const cli = spend(scope.budget, PLACE_COST + place.length) ?[scope.canonicalize(place), place].find((path) => LOOM_CLI_PATH.test(path)) : undefined;
  return cli !== undefined && spend(scope.budget, SCRIPT_COST) && mayBeLoomEngine(filesystem.readScript(absoluteUnder(cli, "../../package.json")));
}

/**
 * May the word be a path to a LOOM package's CLI, and not another project's
 * file of that name? A path the line gives in full is looked up in each
 * directory the line, or a runner before it, may run it in (`isLoomCliAt`).
 * One completed at runtime is judged by its readable end, and so is one under a
 * directory completed at runtime: `$ROOT/engine/src/cli.ts` may be Loom's, as
 * `src/cli.ts` may after `cd "$ROOT/engine"`; `$DIR/cli.js` is not taken for
 * it, nor `src/cli.ts` after `cd "$DIR"`.
 */
function mayNameLoomCli(word: string, runners: readonly RunnerDirectory[], scope: PathScope, filesystem: LiteralFilesystem): boolean {
  const named = pathsByEnd(word, scope).filter(namesCliEntry).map(fromWorkingDirectory);
  if (named.length === 0) return false;
  if (runners.length > MAX_RUNNER_DIRECTORIES) return true;
  const directories = runners.flatMap((runner) => runner.paths);
  const paths = named.flatMap((path) =>
    isAbsolute(path) || path.startsWith("~") ? [path] : [path, ...directories.map((directory) => `${directory}/${path}`)]);
  const ends = writtenLength(scope.unplacedEnds);
  const mayBeLooms = (path: string): boolean => {
    const endsAsLoom = [path, ...scope.unplacedEnds.map((end) => `${end}/${path}`)].some((one) => LOOM_CLI_PATH.test(normalize(one)));
    const { kind, known } = scriptLocations(path, scope);
    return (endsAsLoom && kind === "maybe-elsewhere") || known.some((place) => isLoomCliAt(place, scope, filesystem));
  };
  return paths.some((path) => spend(scope.budget, ends + (scope.unplacedEnds.length + 1) * (PLACE_COST + path.length)) && mayBeLooms(path));
}

/**
 * The hook entrypoint a simple command invokes, or null. The ROUTE is what is
 * judged, never the command that carries it: a function of
 * `hooks/scripts/guard-verdict.sh`, a function that runs its arguments and the
 * CLI all take the same words. So a hook type followed by one of its routes
 * counts anywhere in the command. After a CLI's entry point the type alone
 * counts. After LOOM's own (`mayNameLoomCli`) so does a first word that only
 * the running command knows, in a script as on a typed line: that script would
 * invoke whatever its caller says. Another project's CLI may be given such a
 * word; a hook type, or words that may spell a `helper` operation, are refused
 * there as well, because what they say is known.
 */
function hookEntrypointOf({ hookRoutes, filesystem }: LiteralContext, segment: string, scope: PathScope): Readonly<{ route: string | null }> | null {
  const command = commandAsSplit(calledCommand(segment));
  if (command === null) return null;
  /** Every text the word may be, as far as the line says; literal text is only itself, and costs nothing to read. */
  const spellingsOf = (word: string): readonly string[] => LITERAL_PATH_TEXT.test(word)
    ? [word]
    : (boundSpellings(word, scope) ?? []).filter((text) => !hasRuntimePart(text)).flatMap((text) => wordViews(text, scope.budget) ?? []);
  const words: NonEmpty<string> = [command.head, ...command.args];
  const spellings = words.map(spellingsOf);
  for (const [index, named] of spellings.entries()) {
    const type = named.find((spelling) => hookRoutes.has(spelling));
    // One word may be both: `{subagent-stop,dispatch}`.
    const following = [...named, ...(spellings[index + 1] ?? [])];
    if (type !== undefined && following.some((spelling) => hookRoutes.get(type)?.has(spelling))) return { route: type };
  }

  const entry = cliEntryAt(command, (word) => pathsByEnd(word, scope).some(namesCliEntry));
  const runners = entry === -1 ? [] : runnerDirectories(words, scope);
  const loom = entry === -1 ? -1 : cliEntryAt(command, (word, index) => mayNameLoomCli(word, runners.filter(({ at }) => at < index), scope, filesystem));
  const given = loom === -1 ? undefined : words[loom + 1];
  const first = entry === -1 ? loomCliArguments(command.head, command.args, scope.mode)?.[0] : words[entry + 1];
  const type = [first, given].flatMap((word) => (word === undefined ? [] : spellingsOf(word))).find((spelling) => hookRoutes.has(spelling));
  if (type !== undefined) return { route: type };
  if (loom === -1) return null;
  const { pinnedValue } = segmentBindings(scope);
  // `xargs` adds words from its input, after the others or in place of any of them, so there only `helper` itself is known.
  const known = words.slice(0, loom).includes("xargs")
    ? pinnedStaticSpelling(given, pinnedValue, scope.budget) === "helper"
    : given === undefined || pinnedStaticSpellings(given, pinnedValue, scope.budget) !== null;
  return known ? null : { route: null };
}

/** Every static text a word may be, each pinned variable it reads in place: more than one where its braces make more. Null
 *  when it has a runtime part or a glob, and past the budget. */
function pinnedStaticSpellings(word: string, pinnedValue: SegmentBindings["pinnedValue"], budget: ReadingBudget): readonly string[] | null {
  const written = withPinnedValues(word, new Set(), pinnedValue, budget);
  if (written === null || hasRuntimePart(written.text)) return null;
  const views = wordViews(written.text, budget);
  return views === null || views.some(holdsGlob) ? null : views;
}

// ── The line walk both authority judgments fold ────────────────────────────

/** One simple command of a parsed line, with what the shell will make of it. */
type SegmentSite = Readonly<{
  segment: string;
  /** The segment with each known heredoc word (`substitutionOutput`: a quoted
   *  `cat` heredoc standing as a whole double-quoted word) as the known-word
   *  tag, a static operand, instead of the opaque output — read by the read-only classifiers
   *  alone (loom#282: `gh issue comment --body "$(cat <<'EOF' … EOF)"`).
   *  It is the segment's own span of the line's known view, cut with it
   *  (`viewedPipeChains`), never a segment of a second cut. Every path
   *  judgment keeps the opaque `segment`. */
  known: string;
  /** The separators around the segment (`PlacedSegment`): whether it runs
   *  after the one before, and whether it runs in a subshell. */
  opBefore: SegmentOp | null;
  opAfter: SegmentOp | null;
  /** The segment's own substitutions, each parsed one level deeper: they run
   *  where the segment does. */
  bodies: readonly ParsedLine[];
  /** What the segment's program is given when it is read from stdin. */
  stdin: SegmentTexts["stdin"];
  /** The files, and the texts nobody can tell, that a substitution prints for one of the segment's programs. */
  printed: SegmentTexts["printed"];
  command: SegmentCommand;
  /** The programs the command's own words hand an interpreter, judged as code. */
  inlineCode: readonly InlineCode[];
  /** The directory move the segment's words write (`writtenMove`), read once
   *  here: inertness reads its operand, and the walk and admission read where
   *  it leads once the line's bindings place it (`scopedLine`). */
  move: WrittenMove;
  /** The programs the segment executes as shell text of their own, each
   *  parsed one level deeper, and the argument words they are made of. */
  executed: Readonly<{ programs: readonly ParsedLine[]; words: ReadonlySet<string> }>;
  /** The programs the line's substitutions look up (`lookedUpPrograms`): one of them may be what a completed word of the
   *  segment names. */
  lookedUp: readonly string[];
}>;

/** The builtins and programs that print where another program is. */
const LOOKUP_HEADS: ReadonlySet<string> = new Set(["which", "type"]);

/** The programs a substitution's body asks the path of: `which git`, `type -P git`, `command -v git`. */
const lookedUpPrograms = (body: string): readonly string[] =>
  pipeChains(body).flat().flatMap((segment) => {
    const { head, args } = analyzeCommandHead(segment, "as-bash-splits") ?? { head: "", args: [] };
    const isLookup = LOOKUP_HEADS.has(head) || (head === "command" && args[0] === "-v");
    return isLookup ? args.map((word) => headBase(unquote(word))) : [];
  });

/**
 * One command line as both authority judgments read it — the refusal walk
 * (`judgeLine`) and the verify-invocation collector — and as the inertness
 * check reads it (`moveOperandNames`). The traversal is decided HERE, once:
 * which heredoc and substitution bodies execute as lines of their own, how the
 * line splits into pipe-chains once each substitution is replaced by its
 * opaque (runtime) output, the command each segment runs behind its wrappers,
 * the move its words write, and the programs it executes. The judgments differ
 * only in what they conclude from it, so a grammar fix lands in all or in none.
 *
 * Every nested body and executed program is parsed here, one level deeper.
 * A program a segment is FED (a script, a pipe, a here-string) is known only
 * once the segment's scope is (where a script path resolves), so it is parsed
 * when a reader asks for it (`fed`). Every parse of one command's tree goes
 * through one parser (`lineParser`), which parses each (text, depth) once: a
 * fed program the refusal walk and the verify collector both read, or one fed
 * at two places, is one parse, and each reader folds the same tree with its
 * own scope.
 */
type ParsedLine =
  | Readonly<{ kind: "blank"; text: string }>
  /** Nested past MAX_SUBSTITUTION_DEPTH: nobody's legitimate command. A text the decision's budget does not hold is left
   *  unread the same way, and the command then refused for its size. */
  | Readonly<{ kind: "too-deep"; text: string }>
  /** Some words of it are not known (`PlainReading`), so it may be any command. */
  | Readonly<{ kind: "unspelled"; text: string; reason: string }>
  | Readonly<{
      kind: "parsed";
      /** The line as this parse reads it: as written, or in its plain spelling. */
      text: string;
      /** The same line in its plain spelling (ADR-0179), when that is another text and this parse is of the line as
       *  written. Every judgment reads both. */
      plain: ParsedText | null;
      /** Every spelling to search for a protected name when bash may not parse the line; none when it does. */
      unreadable: readonly string[];
      /** Heredoc bodies a shell executes, the substitutions in every other
       *  heredoc body the shell expands, then the substitutions that stand in
       *  no segment. A quoted data body drops out. */
      nested: readonly ParsedLine[];
      /** Shell texts that no one segment runs (`LineTexts.later`). The line may
       *  have moved by the time one runs, so they are read after its own
       *  segments, in every directory it may reach. */
      later: readonly HandedText[];
      /** Heredoc bodies another interpreter reads as its program
       *  (`python3 - <<'EOF'`): code, judged as code, never as shell lines. */
      code: readonly HeredocCode[];
      /** An unclosed span: the line cannot be parsed in full. */
      unparseable: boolean;
      /** The line with heredoc bodies stripped but substitutions NOT
       *  flattened — an unclosed substitution truncates the flattened view. */
      unflattened: string;
      chains: readonly (readonly SegmentSite[])[];
      /** A program a segment of this line is fed at judgment, parsed one level
       *  deeper through the command's one parser: the same text is one parse
       *  for every reader. */
      fed: (program: string) => ParsedLine;
    }>;

/** A line that parsed. */
type ParsedText = Extract<ParsedLine, { kind: "parsed" }>;

const isHeredocCode = (body: HeredocBody): body is HeredocCode => body.kind === "code";

/** Parses one line of a command's tree at its nesting depth: a text cut from
 *  the command line (a body, an executed or fed program) is guard text too. */
type LineParser = (text: string, depth: number) => ParsedLine;

const NO_SPELLINGS: readonly string[] = Object.freeze([]);

/**
 * The parser for one command's tree: the command line, read as outside text
 * (`LiteralText`), at depth 0, and each (text, depth) under it parsed once
 * (`parseLine`), every later ask for it getting that same parse. `parseLine`
 * asks nothing but the text, so sharing a parse changes only the work, which each
 * text pays for once. The memo and the decision's `budget` are what is mutable
 * here; the memo lives exactly as long as the command's tree.
 */
function lineParser(budget: ReadingBudget): LineParser {
  const parsed = new Map<string, ParsedLine>();
  const parse: LineParser = (text, depth) => {
    const key = `${depth}:${text}`;
    const known = parsed.get(key);
    if (known !== undefined) return known;
    const line = parseLine(text, depth, parse, budget);
    parsed.set(key, line);
    return line;
  };
  return parse;
}

/** One line at `depth` as written, with its plain spelling beside it. */
function parseLine(text: string, depth: number, parse: LineParser, budget: ReadingBudget): ParsedLine {
  if (text.trim() === "") return { kind: "blank", text };
  if (depth > MAX_SUBSTITUTION_DEPTH || !spend(budget, text.length * PARSED_COST)) return { kind: "too-deep", text };
  const plain = plainReading(text);
  if (plain.kind === "unspelled") return { kind: "unspelled", text, reason: plain.reason };
  const isPlain = plain.text === text;
  if (!isPlain && !spend(budget, plain.text.length * PARSED_COST)) return { kind: "too-deep", text };
  return {
    ...parseSpelling(text, depth, parse, budget),
    plain: isPlain ? null : parseSpelling(plain.text, depth, parse, budget),
    unreadable: plain.kind === "unreadable" ? plain.spellings : NO_SPELLINGS,
  };
}

/** One spelling of a line at `depth`, each line nested in it parsed through `parse`. */
function parseSpelling(text: string, depth: number, parse: LineParser, budget: ReadingBudget): ParsedText {
  const heredocs = splitHeredocs(text);
  // One walk, one cut (loom#286 item 3): the line is cut on its opaque view
  // only, and each segment's known view is the same span of the same walk's
  // known view — a substitution's output never cuts a line.
  const views = substitutionViews(heredocs.stripped);
  const deeper = (program: string): ParsedLine => parse(program, depth + 1);
  const lookedUp = views.bodies.flatMap(lookedUpPrograms);
  const placed = placeNested(viewedPipeChains(views), views.opaque, views, heredocs.documents);
  const texts = lineTexts(placed.chains, budget);
  return {
    kind: "parsed",
    text,
    plain: null,
    unreadable: NO_SPELLINGS,
    nested: [
      ...heredocs.bodies.flatMap((body) => (body.kind === "shell" ? [body.text] : body.substitutions)),
      ...placed.unplaced,
      ...heredocsForFunctions(heredocs.stripped, views.bodies),
    ].map(deeper),
    later: texts.later,
    code: heredocs.bodies.filter(isHeredocCode),
    unparseable: heredocs.unparseable || views.unclosed,
    unflattened: heredocs.stripped,
    chains: placed.chains.map((chain, at) => chain.map(({ text: segment, known, opBefore, opAfter, bodies }, index): SegmentSite => {
      // The first command of a function's body stands behind the definition, and is judged where that stands.
      const command = segmentCommand(calledCommand(segment));
      const { programs: handed, printed, stdin } = texts.chains[at][index];
      const executed = executedPrograms(command.head, command.args, command.reading);
      const programs = new Set([...executed.programs, ...handed]);
      return {
        segment, known, opBefore, opAfter, bodies: bodies.map(deeper), stdin, printed, command, inlineCode: inlineCodeOf(command),
        move: writtenMove(segment), executed: { programs: [...programs].map(deeper), words: executed.words },
        lookedUp,
      };
    })),
    fed: deeper,
  };
}

type SegmentFacts = Readonly<{
  segment: string;
  readOnly: boolean;
  touches: string | null;
  redirectTouch: string | null;
}>;

/** A segment is refused on its own (an authority helper operation, or a
 *  program it executes), or yields the facts its pipe-chain is judged on. */
type SegmentJudgment =
  | Readonly<{ kind: "refused"; refusal: CommandRefusal }>
  | Readonly<{ kind: "judged"; facts: SegmentFacts }>;

const judgeLine = (line: ParsedLine, context: LiteralContext, scope: PathScope): Judged =>
  match(line)
    .returnType<Judged>()
    .with({ kind: "blank" }, () => null)
    .with({ kind: "too-deep" }, ({ text }) => refuseUnparseable(text))
    .with({ kind: "unspelled" }, ({ text, reason }) => ({ rule: "unspelled-words", segment: commandShown(text), reason }))
    .with({ kind: "parsed" }, (parsed) => {
      const judged = judgeReadings(scopedLine(parsed, scope), context, scope);
      // A refused text is not marked as judged, so a later call cannot skip it as already known.
      if (judged === null) scope.judgedTexts.note(parsed.text, scope);
      return judged;
    })
    .exhaustive();

/** A line as written, then in its plain spelling, each in the scope the line runs in, then by the names a line bash may
 *  not parse holds anywhere: the first refusal. */
function judgeReadings(written: ScopedLine, context: LiteralContext, scope: PathScope): Judged {
  const { line, everywhere } = written;
  const judged = judgeScopedLine(written, context) ?? (line.plain === null ? null : judgeLine(line.plain, context, scope));
  if (judged !== null) return judged;
  return line.unreadable.some((spelling) => namesAuthority(spelling, everywhere)) ? refuseUnparseable(line.text) : null;
}

/** Does text no reader follows name a protected path, or a helper whose operations change authority? */
const namesAuthority = (text: string, everywhere: PathScope): boolean =>
  segmentTouches(text, everywhere) !== null || /security-audit|orchestration/.test(text);

/** Every body nested in a line, in the scope it runs in: a segment's own substitutions where the segment runs, the rest
 *  wherever the line may be. */
const nestedBodies = ({ line, everywhere, chains }: ScopedLine): readonly Readonly<{ body: ParsedLine; scope: PathScope }>[] => [
  ...line.nested.map((body) => ({ body, scope: everywhere })),
  ...chains.flat().flatMap(({ site, scope }) => site.bodies.map((body) => ({ body, scope }))),
];

/** The first refusal of a line in one spelling: of what is nested in it, then of its segments. In a script file's own text one
 *  refusal of a segment outranks an earlier one: that it is a hook entrypoint says what the script is, and that a script or a
 *  program it runs could not be read says only what was not seen. The latter is held while the segments after it are judged,
 *  and never dropped. */
function judgeScopedLine({ line, everywhere, chains }: ScopedLine, context: LiteralContext): Judged {
  let unreadable: Judged = null;
  const refusing = (found: CommandRefusal): CommandRefusal => found.rule === "harness-hook-entrypoint" ? found : unreadable ?? found;
  // What the line does to the shell reaches its nested bodies too (`T=/tmp; echo $(rm -rf $T/x)`).
  for (const { body, scope } of nestedBodies({ line, everywhere, chains })) {
    const judged = judgeLine(body, context, scope);
    if (judged !== null) return judged;
  }
  for (const body of line.code) {
    const judged = judgeCode(heredocProgram(body), body.reader, context, everywhere);
    if (judged !== null) return judged;
  }

  if (line.unparseable) {
    // Judged on the UNFLATTENED text: an unclosed substitution truncates the
    // flattened view at its opener, hiding everything after it — and with it
    // the separators each segment's own directories follow from.
    const named = pipeChains(line.unflattened).flat().find((segment) =>
      namesAuthority(segment, everywhere));
    if (named !== undefined) return refuseUnparseable(named);
  }

  for (const chain of chains) {
    const facts: SegmentFacts[] = [];
    for (const { site, move, scope } of chain) {
      const fed = judgeFedPrograms(line, fedPrograms(site, scope, context.filesystem), site.segment, context, scope);
      if ((fed?.rule === "unreadable-script" || fed?.rule === "unread-program") && scope.mode === "script") {
        unreadable ??= fed;
        continue;
      }
      if (fed !== null) return refusing(fed);
      const judged = judgeSegment(site, move, context, scope);
      if (judged.kind === "refused") return refusing(judged.refusal);
      facts.push(judged.facts);
    }
    if (unreadable !== null) continue;
    for (const fact of facts) {
      if (fact.redirectTouch !== null) return { rule: "authority-path-write", segment: fact.segment, path: fact.redirectTouch };
    }
    const touched = facts.find((fact) => fact.touches !== null)?.touches ?? null;
    if (touched === null) continue;
    const writer = facts.find((fact) => !fact.readOnly);
    if (writer !== undefined) {
      return { rule: "authority-path-write", segment: writer.segment, path: touched };
    }
  }
  const later = judgeFedPrograms(line, handedPrograms(line.later, everywhere, context.filesystem, "shell"), line.text, context, everywhere);
  return later === null ? unreadable : refusing(later);
}

/** The scope loose texts are judged in: typed mode (a loose text is not a script FILE, so the script exception does not
 *  apply), with the line's own unknown placement kept so a relative script word is never reported as only in the directories
 *  the guard happens to know. */
const looseScopeOf = (everywhere: PathScope): PathScope => ({ ...everywhere, mode: "typed", cwdUnresolved: false });

/** Judge every text that no reading of the typed line opened and that a program on it may run (core/shell-loose-texts), by
 *  what it names literally, in every directory the line is known to reach: nobody knows that it runs, so what it leaves to
 *  its runtime is not held against it, nor a move that nobody can place (`eval "$x"`). One that was judged in only some of
 *  those directories is judged again: the line may hold another copy of it, which runs elsewhere. What was not read is
 *  refused, as where a shell is known to get it. */
function judgeLooseTexts({ line, everywhere }: ScopedLine, parse: LineParser, context: LiteralContext): JudgedRefusal | null {
  const scope = looseScopeOf(everywhere);
  const wasJudged = (text: string): boolean => scope.judgedTexts.covers(text, scope);
  for (const one of looseTexts(line.text, scope.budget, wasJudged)) {
    if (one.kind === "unread") return { rule: "unread-program", segment: commandShown(line.text), reader: "anyone", source: one.source, reason: one.reason };
    const judged = judgeLine(parse(one.text, 1), context, scope);
    if (judged !== null) return { rule: "unopened-text", segment: commandShown(one.text), source: one.source, asCommand: judged.rule, cause: causeOf(judged) };
  }
  return null;
}

/** Judge every program `segment` of a line is fed: shell text as lines of
 *  their own, interpreter code by its literal authority content, an
 *  unreadable script and an untold text by whether the LINE may concern
 *  authority at all, and an unread text as one that does. */
function judgeFedPrograms(line: ParsedText, programs: readonly FedProgram[], segment: string, context: LiteralContext, scope: PathScope): Judged {
  // Asked once, however many places a script is looked for in.
  let concerns: boolean | null = null;
  const mayConcernAuthority = (): boolean => concerns ??= lineMayConcernAuthority(line.text, scope);
  for (const program of programs) {
    const judged = match(program)
      .returnType<Judged>()
      .with({ kind: "shell" }, ({ text, from }) =>
        judgeLine(line.fed(text), context, from === "file" ? asScript(scope) : scope))
      .with({ kind: "code" }, (code) => judgeCode(code, segment, context, scope))
      .with({ kind: "unreadable" }, ({ path, reason }) =>
        mayConcernAuthority() ? { rule: "unreadable-script", segment, path, reason } : null)
      .with({ kind: "untold" }, ({ reader, source, reason }) =>
        mayConcernAuthority() ? { rule: "unread-program", segment, reader, source, reason } : null)
      .with({ kind: "unread" }, ({ source, reason }) => ({ rule: "unread-program", segment, reader: "shell", source, reason }))
      .exhaustive();
    if (judged !== null) return judged;
  }
  return null;
}

/** A here-document another interpreter reads, as the code it runs: each live
 *  substitution its output (`program`), as `python3 -c "$(cmd)"` is read. */
const heredocProgram = ({ program, interpreter }: HeredocCode): InterpreterCode =>
  ({ kind: "code", text: program, source: `the here-document ${interpreter} reads`, from: "literal" });

/** Does interpreter code run `helper report-problem`: the CLI entry point, then
 *  both words, as a command line or an argument list spells them? Code that
 *  only mentions the helper names no entry point before it. */
function codeRunsProblemReport(code: string): boolean {
  const tokens = codeWords(code);
  return tokens.some((token, index) =>
    CLI_ENTRY.test(headBase(token)) && tokens[index + 1] === "helper" && tokens[index + 2] === PROBLEM_REPORT_HELPER);
}

/** Judge interpreter code `segment` runs: by its literal authority content
 *  (`codeAuthorityReason`), by whether it runs a Problem Report, then by the
 *  paths it names (`codeTouches`) — a script FILE's, as a script names them.
 *  Code is never read-only: an interpreter may write whatever path its code
 *  names. */
function judgeCode({ text, source, from }: InterpreterCode, segment: string, context: LiteralContext, scope: PathScope): Judged {
  const reason = codeAuthorityReason(text, context);
  if (reason !== null) return { rule: "interpreter-authority-code", segment, reason: `${source}: ${reason}` };
  if (codeRunsProblemReport(text)) return { rule: "composed-problem-report", segment };
  const path = codeTouches(text, from === "file" ? asScript(scope) : scope);
  return path === null ? null : { rule: "authority-path-write", segment, path };
}

/** The refusal of the helper a Loom CLI invocation runs, or null: a writing or unknown operation of a governed one, a
 *  parent-only one, or a Problem Report that is not the whole command. */
function refusedHelper(operations: AuthorityHelperOperations, head: string, args: readonly string[], segment: string, reading: WordReading): Judged {
  const invocation = helperInvocation(operations, head, args, reading);
  if (invocation !== null && invocation.verdict !== "read-only") {
    return { rule: "authority-helper-operation", segment, helper: invocation.helper, operation: invocation.operation };
  }
  const parentOnly = parentOnlyHelperOf(head, args, reading);
  if (parentOnly !== null) return { rule: "parent-only-helper", segment, helper: parentOnly };
  return runsProblemReport(head, args, reading) ? { rule: "composed-problem-report", segment } : null;
}

function judgeSegment(
  { segment, known, command: { head, args }, executed, inlineCode }: SegmentSite,
  move: DirectoryMove,
  context: LiteralContext,
  scope: PathScope,
): SegmentJudgment {
  for (const program of executed.programs) {
    const judged = judgeLine(program, context, scope);
    if (judged !== null) return { kind: "refused", refusal: judged };
  }

  const harness = nestedHarness(head, args);
  if (harness !== null) return { kind: "refused", refusal: { rule: "nested-harness", segment, harness } };

  // A typed line that may rebind a command name (`hash -p /bin/rm cat`, an
  // alias, a function, `PATH`, a loader variable) may run anything under a
  // read-only head's name.
  const headsTrusted = !(scope.mode === "typed" && scope.shell.commandsRebound);
  const { pinnedValue } = segmentBindings(scope);
  // Judged as the command after any reserved word (`do bun <reader> …`, `then cat …`).
  const command = withoutReservedWords(known);
  const onlyReads = headsTrusted && (hasReadOnlyHead(command, spellingWithin(scope.budget)) || changesDirectoryOnly(move) ||
    runsReadOnlyScript(command, scope, pinnedValue, context.readOnlyScripts) ||
    isReadOnlySubcommandInvocation(command, (word) => pinnedStaticSpelling(word, pinnedValue, scope.budget)));

  // A command that only reads runs none of the words it is given: they are a mention.
  const hook = onlyReads ? null : hookEntrypointOf(context, segment, scope);
  if (hook !== null) return { kind: "refused", refusal: { rule: "harness-hook-entrypoint", segment, route: hook.route } };

  const refused = refusedHelper(context.helperOperations, head, args, segment, scope);
  if (refused !== null) return { kind: "refused", refusal: refused };
  // The words another command carries name what they spell: a runtime word among them is that command's own.
  const carried = onlyReads ? null : carriedInvocation(args);
  const refusedCarried = carried === null ? null : refusedHelper(context.helperOperations, carried.head, carried.args, segment, asScript(scope));
  if (refusedCarried !== null) return { kind: "refused", refusal: refusedCarried };

  const redirectTouch = redirectTargets(segment)
    .map((target) => wordTouches(target, scope, "reaches", "globbed-word"))
    .find((touched) => touched !== null) ?? null;
  const elsewhere = headsTrusted ? typedStarts(segment, scope, pinnedValue, context.typedScripts) : new Set<number>();
  const readOnly = onlyReads || (headsTrusted && helperInvocation(context.helperOperations, head, args, scope) !== null);
  return {
    kind: "judged",
    // A program the segment executes or hands an interpreter is judged as
    // that program, never as one of the segment's paths.
    facts: { segment, readOnly, touches: segmentTouches(segment, scope, new Set([...executed.words, ...inlineCode.map(({ word }) => word)]), elsewhere), redirectTouch },
  };
}

/** A word's one static spelling, each pinned variable it reads in place — no
 *  other runtime part, no glob, exactly one view — or null, past the budget too. */
function pinnedStaticSpelling(word: string | undefined, pinnedValue: SegmentBindings["pinnedValue"], budget: ReadingBudget): string | null {
  const spellings = word === undefined ? null : pinnedStaticSpellings(word, pinnedValue, budget);
  return spellings?.length === 1 ? spellings[0] : null;
}

/**
 * Does the segment run one of the Loom package's read-only scripts, written
 * plainly: `bun <script>`, `bun run <script>`, either with bun started in `/`
 * (`scriptOf`), or the script executed by its path (a word holding a `/`: a
 * bare name is looked up on `PATH`), as the segment's FIRST word — no environment prefix, no wrapper, on a line that
 * rebinds no command name — and a script word with one static spelling that
 * names a listed script in every directory the segment may run in (in its
 * spelling or its canonical one)? Such a segment reads: the paths it names are
 * what it reads, and only its redirects are judged as writes.
 */
function runsReadOnlyScript(
  segment: string,
  scope: PathScope,
  pinnedValue: SegmentBindings["pinnedValue"],
  scripts: readonly string[],
): boolean {
  if (scope.shell.commandsRebound) return false;
  const words = segmentWords(segment);
  const spelled = (word: string | undefined): string | null => pinnedStaticSpelling(word, pinnedValue, scope.budget);
  const first = spelled(words[0]);
  if (first === null) return false;
  const script = first === "bun" ? scriptOf(words.slice(1, 4).map(spelled)) : first;
  if (script === null || (first === script && !script.includes("/"))) return false;
  return isListedScript(script, scope, scripts);
}

/** Is `script`, in every directory the segment may run in, one of `scripts`, in its spelling or its canonical one? */
function isListedScript(script: string, scope: PathScope, scripts: readonly string[]): boolean {
  const locations = scriptLocations(script, scope);
  return locations.kind === "only" &&
    locations.known.every((location) => scripts.includes(location) || scripts.includes(scope.canonicalize(location)));
}

/**
 * The positions of the options that start bun in `/` for one of the package's
 * own `scripts` that do not work there, behind any wrapper. For any other script
 * the option stays a path the command reaches: every relative word of that one is
 * looked up from `/`. So another bun on the same line keeps its own, and a script
 * word that reads a variable of the line is not taken for one of `scripts`: the
 * line may give the variable another value.
 */
function typedStarts(
  segment: string,
  scope: PathScope,
  pinnedValue: SegmentBindings["pinnedValue"],
  scripts: readonly string[],
): ReadonlySet<number> {
  const words = segmentWords(segment);
  const spelled = (word: string): string | null => pinnedStaticSpelling(word, pinnedValue, scope.budget);
  const isListed = (script: string | null): boolean => script !== null && isListedScript(script, scope, scripts);
  const startsListed = ([head = "", option = "", ...rest]: readonly string[]): boolean =>
    unquote(head) === "bun" && unquote(option) === ROOT_START && isListed(scriptOf([ROOT_START, ...rest.map(spelled)]));
  return new Set([...words.keys()].filter((index) => startsListed(words.slice(index, index + 4))).map((index) => index + 1));
}

/**
 * The decision for one Bash command a subagent asked to run. `allow` is the
 * guard's no-opinion answer; every refusal names its rule and the segment.
 */
export const decideSubagentAuthority = (command: string, context: SubagentAuthorityContext): SubagentAuthorityDecision =>
  readAuthorityLine(command, context).decision();

/** What a protected-path judgment reads of the authority context: all of it but the paths it protects and the audit runs, which it supplies. */
export type ProtectedPathContext = Omit<SubagentAuthorityContext, "protectedDirectories" | "runs">;

/**
 * A command that may write a protected path, as the subagent is shown it: the
 * offending segment, and the path the guard judged when its rule names one. One
 * that is too much to read (ADR-0199) may do so too, and names no path.
 */
export type ProtectedPathWrite =
  | Readonly<{ kind: "may-write"; segment: DisplayText; path: DisplayText | null }>
  | Readonly<{ kind: "too-much"; segment: DisplayText }>;

const NO_AUDIT_RUNS: RegisteredRuns = Object.freeze({ kind: "known", directories: Object.freeze([]) });

/**
 * Whether `command` may write, move, delete or restore one of `paths`, or a
 * directory above one (ADR-0127): this guard's own path judgment with `paths`
 * (absolute, each in every spelling the shell might use) as the only
 * protected paths and no audit run. Null when the command leaves them alone.
 *
 * It fails closed: any other refusal the guard reaches in that context (an
 * unparseable command naming a path, a script it cannot read, interpreter
 * code, a nested harness) is a command it cannot read as leaving the paths
 * alone, so it counts too, naming the path only where its rule names one.
 * Callers depend on this answer, never on the guard's rule names.
 */
export function decideProtectedPathWrite(command: string, context: ProtectedPathContext, paths: NonEmpty<string>): ProtectedPathWrite | null {
  const decision = decideSubagentAuthority(command, { ...context, protectedDirectories: paths, runs: NO_AUDIT_RUNS });
  if (decision.kind === "allow") return null;
  const mayWrite = (segment: DisplayText, path: DisplayText | null): ProtectedPathWrite => Object.freeze({ kind: "may-write", segment, path });
  return match(decision.refusal)
    .returnType<ProtectedPathWrite>()
    .with({ rule: P.union("authority-path-write", "unreadable-script") }, ({ segment, path }) => mayWrite(segment, path))
    .with({ rule: "too-much-to-read" }, ({ segment }) => Object.freeze({ kind: "too-much", segment }))
    .with(
      { rule: P.union("authority-helper-operation", "parent-only-helper", "unparseable-authority-command", "composed-problem-report", "harness-hook-entrypoint", "nested-harness", "interpreter-authority-code", "unspelled-words", "unread-program", "unopened-text") },
      ({ segment }) => mayWrite(segment, null),
    )
    .exhaustive();
}

/** The path scope a command is judged in: protected directories (everything
 *  beneath them), registered runs (their authority entries), and the inherited
 *  environment, every variable of it pinned until a line rebinds it. What the
 *  filesystem says of a path it says once: the memo is this decision's own. */
function pathScope(command: LiteralText, context: LiteralContext, budget: ReadingBudget): PathScope {
  const resolved = new Map<string, LiteralText>();
  const canonicalize = (path: string): LiteralText => {
    const known = resolved.get(path);
    if (known !== undefined) return known;
    // One more path is resolved than the budget holds: whoever places the next one stops.
    spend(budget, path.split("/").length * RESOLVED_LEVEL_COST);
    const canonical = context.filesystem.canonicalize(path);
    resolved.set(path, canonical);
    return canonical;
  };
  const roots: AuthorityRoot[] = [
    ...context.protectedDirectories.map((path) => ({ path: trimSlash(normalize(path)), entries: "all" as const })),
    ...(context.runs.kind === "known"
      ? context.runs.directories.map((path) => ({ path: trimSlash(normalize(path)), entries: SECURITY_AUDIT_AUTHORITY_ENTRIES }))
      : []),
  ];
  const inherited: BoundVariables = new Map([...context.environment].map(([name, value]) => [name, [value]]));
  return {
    roots,
    unknownRuns: context.runs.kind === "unreadable",
    cwds: context.cwd === null ? [] : [trimSlash(normalize(context.cwd))],
    cwdUnresolved: context.cwd === null,
    unplacedEnds: context.cwd === null ? ["."] : [],
    home: context.home,
    cdSearchPath: context.cdSearchPath,
    shell: {
      ...NO_SHELL,
      variables: inherited,
      writtenValues: inherited,
      pinned: new Set(context.environment.keys()),
      gitRelocated: GIT_LOCATION_VARIABLES.some((name) => context.environment.has(name)),
    },
    policy: leadingDotPolicyOf(command),
    budget,
    judgedTexts: judgedTexts(budget),
    canonicalize,
    mode: "typed",
  };
}

/**
 * One command line as this guard reads it: parsed once (`lineParser`), in the
 * scope the command is judged in (`pathScope`), its own segments placed and
 * scoped (`scopedLine`). Every reading starts here — `decision` is the refusal
 * walk's answer (`decideSubagentAuthority`), `verifyInvocations` and
 * `gitInvocations` the two collectors' (`securityAuditVerifyInvocations`,
 * `gitInvocations`) — and each folds this one tree, so a fed program they read
 * is parsed once.
 *
 * `moves` is the line's own segments (not its nested bodies), in their
 * pipe-chains, each with the move it makes there: exactly the moves the walk
 * (`lineDirectories`) and admission (`judgeSegment`) read the line with. Empty
 * for a blank line or one nested too deep to read. The state-file guard reads
 * the same moves (`stateGuardLineMoves`); a property holds the two to the same
 * answer (tests/core/shell-directory-moves-agreement.property.test.ts).
 */
export type AuthorityLine = Readonly<{
  moves: readonly (readonly SegmentMove[])[];
  decision: () => SubagentAuthorityDecision;
  verifyInvocations: () => readonly SecurityAuditVerifyInvocation[];
  gitInvocations: () => readonly GitInvocation[];
}>;

/** The written spelling and its plain spelling widened together, so a move or binding only the plain spelling shows reaches the
 *  loose texts too. */
function wideScoped(scoped: ScopedLine, line: ParsedLine, scope: PathScope): ScopedLine {
  if (line.kind !== "parsed" || line.plain === null) return scoped;
  return { ...scoped, everywhere: widenScopes(scoped.everywhere, scopedLine(line.plain, scope).everywhere) };
}

/** The detailed reading of the line in both spellings, then the loose-text net over both: a directory move or binding
 *  only the plain spelling shows reaches the loose texts too. */
function looseDecision(
  scoped: ScopedLine,
  line: ParsedLine,
  scope: PathScope,
  parse: LineParser,
  context: LiteralContext,
): JudgedRefusal | null {
  const refused = judgeReadings(scoped, context, scope);
  if (refused !== null || line.kind !== "parsed" || line.plain === null) {
    return refused ?? judgeLooseTexts(scoped, parse, context);
  }
  return judgeLooseTexts(wideScoped(scoped, line, scope), parse, context);
}

/** Every name a scope binds, with the values either spelling may give it. */
function widenBindings(first: BoundVariables, second: BoundVariables): BoundVariables {
  const merged = new Map<string, readonly string[]>();
  for (const [name, values] of [...first, ...second]) {
    merged.set(name, [...new Set([...(merged.get(name) ?? []), ...values])]);
  }
  return merged;
}

/** The shell state either spelling may make the line run with: every value either binds, and every warning either raises. */
function widenLineShell(first: LineShell, second: LineShell): LineShell {
  return {
    variables: widenBindings(first.variables, second.variables),
    writtenValues: widenBindings(first.writtenValues, second.writtenValues),
    pinned: new Set([...first.pinned].filter((name) => second.pinned.has(name))),
    workingDirectoryRebound: first.workingDirectoryRebound || second.workingDirectoryRebound,
    inertNames: new Set([...first.inertNames].filter((name) => second.inertNames.has(name))),
    searchPathRebound: first.searchPathRebound || second.searchPathRebound,
    splittingRebound: first.splittingRebound || second.splittingRebound,
    separatorsUnreliable: first.separatorsUnreliable || second.separatorsUnreliable,
    commandsRebound: first.commandsRebound || second.commandsRebound,
    gitRelocated: first.gitRelocated || second.gitRelocated,
  };
}

/** What both spellings of one line may reach: every directory, every unplaced end, and every binding either gives, with a
 *  home known in either when one is. */
function widenScopes(first: PathScope, second: PathScope): PathScope {
  return {
    ...first,
    cwds: [...new Set([...first.cwds, ...second.cwds])],
    cwdUnresolved: first.cwdUnresolved || second.cwdUnresolved,
    unplacedEnds: [...new Set([...first.unplacedEnds, ...second.unplacedEnds])],
    home: first.home !== null && second.home !== null && first.home === second.home ? first.home : null,
    shell: widenLineShell(first.shell, second.shell),
  };
}

/** A judgment as the decision it answers: no refusal is the guard's no-opinion
 *  `allow`, and a refusal is shown (`displayFields`). */
const decided = (refusal: JudgedRefusal | null): SubagentAuthorityDecision =>
  (refusal === null ? ALLOW : { kind: "refuse", refusal: displayFields(refusal) });

/**
 * The line both decisions start from. The command is read through
 * `literalText` and the context through `literalFields` first (loom#314,
 * ADR-0125), each once, so every tag in the guard text is one the substitution
 * scan wrote, and a `∗` or `≡` typed on the line is the literal character it
 * is. The decisions are shown (`displayFields`); `moves` stay guard text.
 *
 * Everything asked of the line spends from its one `budget` (ADR-0199). Where
 * that is spent, no answer stands: the decision is a refusal, and each
 * collector finds the one thing that says the line was not read. A refusal
 * found before then ends the walk, so it stands.
 */
export function readAuthorityLine(raw: string, observed: SubagentAuthorityContext, budget: ReadingBudget = readingBudget()): AuthorityLine {
  const command = literalText(raw);
  const context = literalFields(observed);
  const parse = lineParser(budget);
  const line = parse(command, 0);
  const scope = pathScope(command, context, budget);
  const scoped = line.kind === "parsed" ? scopedLine(line, scope) : null;
  const collected = <Found extends Readonly<{ segment: string }>>(reader: LineReader<Found>): readonly Found[] => {
    const found = scoped === null ? collectFromLine(line, context, scope, reader) : collectReadings(scoped, context, scope, reader);
    const loose = scoped === null ? [] : collectLooseTexts(wideScoped(scoped, line, scope), context, parse, reader, found);
    const known = new Set(found.map(foundIdentity));
    const sameUnresolved = (left: Found, right: Found): boolean => {
      if ((left as { readonly kind?: unknown }).kind !== "unresolved" || (right as { readonly kind?: unknown }).kind !== "unresolved") return false;
      return left.segment === right.segment ||
        (left as { readonly reason?: unknown }).reason === (right as { readonly reason?: unknown }).reason;
    };
    const all = [...found, ...loose.filter((one) => !known.has(foundIdentity(one)) && !found.some((existing) => sameUnresolved(existing, one)))];
    return isSpent(budget) ? [reader.tooMuch(commandShown(command))] : all;
  };
  return {
    moves: scoped?.chains.map((chain) => chain.map(({ site, move }) => ({ segment: site.segment, move }))) ?? [],
    decision: () => {
      const judged = scoped === null
        ? judgeLine(line, context, scope)
        : looseDecision(scoped, line, scope, parse, context);
      return decided(isSpent(budget) ? refuseTooMuch(command) : judged);
    },
    verifyInvocations: () => displayFields(collected(verifyReader(context, budget))),
    gitInvocations: () => displayFields(collected(GIT_READER)),
  };
}

// ── `security-audit verify` invocations (the Pi parent's import gate) ────────

/**
 * One `helper security-audit verify` invocation a command line may make. The
 * Pi parent's import gate (ADR-0067) proves the run each one imports, so it
 * needs the invocation's arguments exactly: `static` when every word after the
 * operation has one spelling the shell cannot change, `unresolved` otherwise
 * (an expansion, a substitution, a brace or quote set with several views, a
 * line the guard cannot parse, or an invocation the shell is FED — from a
 * script file, a pipe, a here-string or interpreter code — whose text the
 * shell reads at runtime, after this check). Flags are NOT read here — the
 * shell reads them with the CLI's own reader, so the two cannot disagree.
 *
 * Shown through one display walk (`displayFields`, ADR-0125), as a refusal
 * is: every text field is `DisplayText`. A static invocation's arguments are
 * values the gate reads and hold no tag (a word holding one is unresolved), so
 * showing them leaves them as they are.
 */
export type SecurityAuditVerifyInvocation = DisplayFields<FoundVerifyInvocation>;

/** A verify invocation as the collector found it, in guard text. */
type FoundVerifyInvocation =
  | Readonly<{ kind: "static"; segment: string; args: readonly string[] }>
  | Readonly<{ kind: "unresolved"; segment: string; reason: string }>;

/** A helper invocation that may be `security-audit verify`, or null. */
function verifyInvocationOf(segment: string, invocation: HelperInvocation | null, budget: ReadingBudget): FoundVerifyInvocation | null {
  if (invocation === null || invocation.helper === "orchestration" || invocation.operation === null) return null;
  if (!wordMayBe(invocation.operation, "verify", budget)) return null;
  const args: string[] = [];
  for (const word of invocation.rest) {
    // Brace and glob words are expanded by the shell into words the head
    // tokenizer does not reproduce; they are never read as static.
    const views = hasRuntimePart(word) || /[{}]/.test(word) || holdsGlob(word) ? null : wordViews(word, budget);
    if (views === null || views.length !== 1) {
      return { kind: "unresolved", segment, reason: `argument ${JSON.stringify(word)} is completed by the shell at runtime` };
    }
    args.push(views[0]);
  }
  const operation = hasRuntimePart(invocation.operation) ? null : wordViews(invocation.operation, budget);
  const staticVerify = invocation.helper === "security-audit" && operation?.length === 1 && operation[0] === "verify";
  return staticVerify
    ? { kind: "static", segment, args }
    : { kind: "unresolved", segment, reason: "the helper or operation name is completed by the shell at runtime" };
}

// ── The collecting fold: what each simple command of a line may run ─────────

/** Text a line may run that the walk cannot follow: nested past the depth it
 *  reads, a command of which some words are not known, a line it cannot cut
 *  into commands (`spellings`: every text to
 *  search for a name in its place), a script file it could not read, or a
 *  text that the line does not tell: `unread-program` or `untold-text`, as a
 *  `FedProgram` is `unread` or `untold`. */
type UnreadText =
  | Readonly<{ kind: "unread-program"; segment: string; source: string; reason: string }>
  | Readonly<{ kind: "too-deep"; text: string }>
  | Readonly<{ kind: "unspelled-words"; text: string; reason: string }>
  | Readonly<{ kind: "unparseable"; text: string; spellings: NonEmpty<string> }>
  | Readonly<{ kind: "untold-text"; line: string; segment: string; source: string; reason: string }>
  | Readonly<{ kind: "script"; line: string; segment: string; path: string }>;

/** What a collector reads at each place of a line: what it finds in one simple
 *  command, in interpreter code, and in text the walk cannot follow, how
 *  it marks what it found in a program the shell is FED, and what it answers
 *  for a command too much to read. */
type LineReader<Found> = Readonly<{
  segment: (site: SegmentSite, scope: PathScope) => readonly Found[];
  code: (code: InterpreterCode, segment: string) => readonly Found[];
  unread: (unread: UnreadText, scope: PathScope) => readonly Found[];
  fed: (found: readonly Found[], source: string) => readonly Found[];
  /** Does an unread loose text add a finding when the detailed reading already found what it found? */
  looseUnread: (existing: readonly Found[]) => boolean;
  tooMuch: (command: string) => Found;
}>;

/** Everything `reader` finds in one parsed line (parseLine — the same
 *  structure `judgeLine` folds): executed heredoc and substitution bodies, what
 *  runs later (`later`), every pipe-chain segment, the programs a segment executes (`bash -c`,
 *  `eval`, `xargs`, `find -exec`) and the programs it is FED (scripts, pipes,
 *  here-strings, interpreter code). */
/** The identity of one finding for deduplication across the detailed reading and the loose net. */
const foundIdentity = <Found extends Readonly<{ segment: string }>>(one: Found): string => JSON.stringify({ ...one, segment: null });

/** Every finding the loose-text net reaches, through the same widened scope the decision judges those texts in. A text read
 *  at runtime is marked as fed so a static verify invocation is never mistaken for one the shell reads itself. */
function collectLooseTexts<Found extends Readonly<{ segment: string }>>(
  { line, everywhere }: ScopedLine,
  context: LiteralContext,
  parse: LineParser,
  reader: LineReader<Found>,
  existing: readonly Found[],
): readonly Found[] {
  // The loose net hands these texts to a shell at runtime: a Git invocation found in one is a literal fed to the shell,
  // not a script file's own words, so its origin is the typed line's while its placement stays what the line reaches.
  const scope: PathScope = { ...looseScopeOf(everywhere), mode: "typed" };
  const found: Found[] = [];
  for (const one of looseTexts(line.text, scope.budget, () => false)) {
    if (one.kind === "unread") {
      if (reader.looseUnread(existing)) append(found, reader.unread({ kind: "unread-program", segment: commandShown(line.text), source: one.source, reason: one.reason }, scope));
      continue;
    }
    append(found, reader.fed(collectFromLine(parse(one.text, 1), context, scope, reader), one.source));
  }
  return found;
}

function collectFromLine<Found extends Readonly<{ segment: string }>>(
  line: ParsedLine,
  context: LiteralContext,
  scope: PathScope,
  reader: LineReader<Found>,
): readonly Found[] {
  if (isSpent(scope.budget)) return [];
  return match(line)
    .returnType<readonly Found[]>()
    .with({ kind: "blank" }, () => [])
    .with({ kind: "too-deep" }, ({ text }) => reader.unread({ kind: "too-deep", text }, scope))
    .with({ kind: "unspelled" }, ({ text, reason }) => reader.unread({ kind: "unspelled-words", text, reason }, scope))
    // The line's segments run where its `cd`s lead, exactly as `judgeLine` reads them.
    .with({ kind: "parsed" }, (parsed) => collectReadings(scopedLine(parsed, scope), context, scope, reader))
    .exhaustive();
}

/** What a line as written and its plain spelling hold, together: a find both show is one, however each spells its segment. */
function collectReadings<Found extends Readonly<{ segment: string }>>(
  written: ScopedLine,
  context: LiteralContext,
  scope: PathScope,
  reader: LineReader<Found>,
): readonly Found[] {
  const found = collectScoped(written, context, reader);
  const { plain } = written.line;
  if (plain === null) return found;
  const known = new Set(found.map(foundIdentity));
  return [...found, ...collectFromLine(plain, context, scope, reader).filter((one) => !known.has(foundIdentity(one)))];
}

function collectScoped<Found extends Readonly<{ segment: string }>>(
  scoped: ScopedLine,
  context: LiteralContext,
  reader: LineReader<Found>,
): readonly Found[] {
  const { line, everywhere, chains } = scoped;
  const found: Found[] = [
    ...nestedBodies(scoped).flatMap(({ body, scope }) => collectFromLine(body, context, scope, reader)),
    ...line.code.flatMap((body) => reader.code(heredocProgram(body), body.reader)),
  ];
  const spellings = nonEmpty(line.unparseable ? [line.text, ...line.unreadable] : line.unreadable);
  if (spellings !== null) append(found, reader.unread({ kind: "unparseable", text: line.text, spellings }, everywhere));
  const readFed = (programs: readonly FedProgram[], segment: string, scope: PathScope): readonly Found[] => programs.flatMap((program) =>
    match(program)
      .returnType<readonly Found[]>()
      .with({ kind: "shell" }, ({ text, source, from }) =>
        reader.fed(collectFromLine(line.fed(text), context, from === "file" ? asScript(scope) : scope, reader), source))
      .with({ kind: "code" }, (code) => reader.code(code, segment))
      .with({ kind: "unreadable" }, ({ path }) => reader.unread({ kind: "script", line: line.text, segment, path }, scope))
      .with({ kind: "untold" }, ({ source, reason }) => reader.unread({ kind: "untold-text", line: line.text, segment, source, reason }, scope))
      .with({ kind: "unread" }, ({ source, reason }) => reader.unread({ kind: "unread-program", segment, source, reason }, scope))
      .exhaustive());
  for (const { site, scope } of chains.flat()) {
    append(found, readFed(fedPrograms(site, scope, context.filesystem), site.segment, scope));
    for (const program of site.executed.programs) append(found, collectFromLine(program, context, scope, reader));
    append(found, reader.segment(site, scope));
  }
  return [...found, ...readFed(handedPrograms(line.later, everywhere, context.filesystem, "shell"), line.text, everywhere)];
}

/** Interpreter code that may run `security-audit verify`: unresolved, since
 *  the gate cannot read the arguments code builds. */
const codeVerifyInvocations = ({ text, source }: InterpreterCode, segment: string): readonly FoundVerifyInvocation[] =>
  /security-audit/.test(text) && /verify/.test(text)
    ? [{ kind: "unresolved", segment, reason: `${source} may import a verification run` }]
    : [];

/** Text the walk cannot follow that may run `security-audit verify`. */
const unreadVerifyInvocations = (unread: UnreadText): readonly FoundVerifyInvocation[] =>
  match(unread)
    .returnType<readonly FoundVerifyInvocation[]>()
    .with({ kind: "too-deep" }, ({ text }) => [{ kind: "unresolved", segment: text, reason: "nested too deeply to read" }])
    .with({ kind: "unspelled-words" }, ({ text, reason }) => [{ kind: "unresolved", segment: commandShown(text), reason: `some words of the command are not known: ${reason}` }])
    .with({ kind: "unparseable" }, ({ text, spellings }) => spellings.some((spelling) => /security-audit/.test(spelling))
      ? [{ kind: "unresolved", segment: text, reason: "the command cannot be parsed" }]
      : [])
    .with({ kind: "script" }, ({ line, segment, path }) => /security-audit/.test(line)
      ? [{ kind: "unresolved", segment, reason: `the script ${path} cannot be read to check what it imports` }]
      : [])
    .with({ kind: "untold-text" }, ({ line, segment, source, reason }) => /security-audit/.test(line)
      ? [{ kind: "unresolved", segment, reason: `a program is given a text that cannot be read to check what it imports (${source}: ${reason})` }]
      : [])
    .with({ kind: "unread-program" }, ({ segment, source, reason }) =>
      [{ kind: "unresolved", segment, reason: `a shell is given a text that cannot be read to check what it imports (${source}: ${reason})` }])
    .exhaustive();

/** The collector of verify invocations. Every one found inside FED text is
 *  unresolved: the shell reads that text at runtime, after the gate. */
const verifyReader = (context: LiteralContext, budget: ReadingBudget): LineReader<FoundVerifyInvocation> => ({
  segment: ({ segment, command: { head, args } }) => {
    const invocation = verifyInvocationOf(segment, helperInvocation(context.helperOperations, head, args, { mode: "typed", budget }), budget);
    return invocation === null ? [] : [invocation];
  },
  code: codeVerifyInvocations,
  unread: unreadVerifyInvocations,
  fed: (found, source) => found.map(({ segment }) =>
    ({ kind: "unresolved", segment, reason: `the invocation is fed to the shell from ${source} at runtime` })),
  looseUnread: (existing) => !existing.some((one) => one.kind === "unresolved"),
  tooMuch: (segment) => ({
    kind: "unresolved",
    segment,
    reason: `the command can expand in more ways than the guard reads, so it may import a verification run. ${TOO_MUCH_ADVICE}`,
  }),
});

/** Every `helper security-audit verify` invocation `command` may make. */
export const securityAuditVerifyInvocations = (
  command: string,
  context: SubagentAuthorityContext,
): readonly SecurityAuditVerifyInvocation[] => readAuthorityLine(command, context).verifyInvocations();

// ── `git` invocations (an implementation attempt's shared tree) ──────────────

/**
 * One `git` invocation a command line may make (ADR-0221), as
 * `core/shared-tree-git` judges it: the words after `git`, each with its one
 * spelling (`~` at home) or null when the shell completes it, and where it
 * starts. `program` is `unread` when the command's name has more spellings than
 * the walk builds, so it may be Git and may be another program. `origin` is
 * `script` for one a script FILE holds, which is judged on what it says
 * literally (`ScopeMode`).
 *
 * `unread-line` is typed text the walk does not cut into commands, whole, with
 * every text to search for a command in its place: it cannot be parsed, or it
 * is nested past the depth the walk reads. One whose cause is `too-much` was not
 * read to its end (ADR-0199), of one whose cause is `unspelled-words` some words
 * are not known, and one whose cause is `unread-program` gives a shell a text the
 * line does not tell, so there is no text to search in its place.
 */
export type GitInvocation = DisplayFields<FoundGitInvocation>;

/**
 * Where an invocation starts: in one of the directories the walk knows,
 * somewhere it cannot place (`unknown`), or anywhere, since a variable may
 * move the repository Git finds (`relocated`, `GIT_LOCATION_VARIABLES`).
 */
type GitStart =
  | Readonly<{ kind: "known"; directories: NonEmpty<string> }>
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "relocated" }>;

type FoundGitInvocation =
  | Readonly<{
      kind: "read";
      segment: string;
      program: "git" | "unread";
      words: readonly (string | null)[];
      start: GitStart;
      origin: ScopeMode;
    }>
  | Readonly<{ kind: "unread-line"; cause: "unparseable" | "too-deep"; segment: string; spellings: NonEmpty<string> }>
  | Readonly<{ kind: "unread-line"; cause: "too-much" | "unread-program" | "unspelled-words"; segment: string }>;

/** Is this word one substitution's output and nothing else, quoted or not? */
function isOneOutput(word: string): boolean {
  const [part, ...others] = wordParts(unquote(word));
  return part?.kind === "opaque" && others.length === 0;
}

/**
 * Does this command name run Git: `git`, by any path and in any spelling, a
 * variable the line binds to it, or a substitution where the line looks it up?
 * `unread` when it has more spellings than the walk builds; null for another
 * program. In a script such a name is its runtime's to know, as every word it
 * completes is.
 */
function gitProgram(head: string, lookedUp: readonly string[], scope: PathScope): "git" | "unread" | null {
  const isTyped = scope.mode === "typed";
  const spellings = boundSpellings(head, scope);
  const views = (spellings ?? []).map((spelled) => wordViews(spelled, scope.budget));
  if (views.some((spelled) => spelled?.some((view) => headBase(view) === "git"))) return "git";
  if (!isTyped) return null;
  if (lookedUp.includes("git") && spellings?.some(isOneOutput)) return "git";
  return spellings === null || views.includes(null) ? "unread" : null;
}

/**
 * A word whose globs are all quoted, as the text it spells: Git reads the pattern, and the shell completes nothing.
 * Only the word as written shows its quotes: a pinned value in its place is globbed. One with an expansion is not
 * read here even in single quotes, since inside `bash -c "…"` the outer shell completes it first.
 */
const quotedGlob = (word: string): string | null => (hasRuntimePart(word) ? null : literalSpelling(word));

/** A word's one spelling with an unquoted leading `~/` at home, or null when the shell completes it. */
function spelledAtHome(word: string, scope: PathScope): string | null {
  const spelled = pinnedStaticSpelling(word, segmentBindings(scope).pinnedValue, scope.budget) ?? quotedGlob(word);
  if (spelled === null || !word.startsWith("~")) return spelled;
  const isHome = spelled === "~" || spelled.startsWith("~/");
  return isHome && scope.home !== null ? `${scope.home}${spelled.slice(1)}` : null;
}

/** The Git invocations one simple command makes, its words as bash splits them:
 *  its own, or for `xargs` its command's, which ends in words it reads at runtime.
 *  The first command of a function's body stands behind the definition
 *  (`f() { git add .`) and runs wherever the function is called. */
function gitInvocationsOf({ segment, lookedUp }: SegmentSite, scope: PathScope): readonly FoundGitInvocation[] {
  const body = calledCommand(segment);
  const start: GitStart = body === withoutReservedWords(segment) ? gitStart(scope) : { kind: "unknown" };
  const invocationOf = (text: string, appended: readonly null[]): readonly FoundGitInvocation[] => {
    const command = commandAsSplit(text);
    const program = command === null ? null : gitProgram(command.head, lookedUp, scope);
    if (command === null || program === null) return [];
    const words = [...command.args.map((word) => spelledAtHome(word, scope)), ...appended];
    return [{ kind: "read", segment: text, program, words, start, origin: scope.mode }];
  };
  return commandAsSplit(body)?.head === "xargs"
    ? quotedCommands(body).flatMap((command) => invocationOf(command, [null]))
    : invocationOf(body, []);
}

function gitStart({ cwds, cwdUnresolved, unplacedEnds, shell }: PathScope): GitStart {
  if (shell.gitRelocated) return { kind: "relocated" };
  const directories = cwdUnresolved || unplacedEnds.length > 0 ? null : nonEmpty(cwds);
  return directories === null ? { kind: "unknown" } : { kind: "known", directories };
}

/** The collector of `git` invocations. Interpreter code is not shell text, so
 *  what it runs is not found here. A script file the guard cannot read is let
 *  through unjudged, a stated limit (ADR-0221): a script is refused only for a
 *  certain write, and one nobody read holds none. */
const GIT_READER: LineReader<FoundGitInvocation> = {
  segment: gitInvocationsOf,
  code: () => [],
  unread: (unread, { mode }) => mode === "script" ? [] : match(unread)
    .returnType<readonly FoundGitInvocation[]>()
    .with({ kind: P.union("script", "untold-text") }, () => [])
    .with({ kind: "unread-program" }, ({ kind, segment }) => [{ kind: "unread-line", cause: kind, segment }])
    .with({ kind: "unspelled-words" }, ({ kind, text }) => [{ kind: "unread-line", cause: kind, segment: commandShown(text) }])
    .with({ kind: "too-deep" }, ({ kind, text }) => [{ kind: "unread-line", cause: kind, segment: text, spellings: nonEmptyOf(text) }])
    .with({ kind: "unparseable" }, ({ kind, text, spellings }) => [{ kind: "unread-line", cause: kind, segment: text, spellings }])
    .exhaustive(),
  fed: (found) => found,
  looseUnread: () => true,
  tooMuch: (segment) => ({ kind: "unread-line", cause: "too-much", segment }),
};

/** Every `git` invocation `command` may make, read by the walk every judgment of this guard folds. */
export function gitInvocations(command: string, context: ProtectedPathContext): readonly GitInvocation[] {
  return readAuthorityLine(command, { ...context, protectedDirectories: [], runs: NO_AUDIT_RUNS }).gitInvocations();
}

/** The refusal of a composed Problem Report: this one is to be retried, in the
 *  form that is recorded, so it does not end as every other refusal does. */
const composedProblemReport = (segment: DisplayText): string => [
  "BLOCKED by loom guard-subagent-authority (ADR-0178): this Problem Report would not be recorded.",
  "Rule: composed-problem-report",
  `\`helper ${PROBLEM_REPORT_HELPER}\` is recorded only when the call is that one command and nothing else.`,
  `Offending segment: ${JSON.stringify(segment)}`,
  `Run it again alone, as your brief prints it: \`${BUN_IN_ROOT} <this engine's cli.ts> helper report-problem …\` as the whole command, with the statement in single quotes ` +
    "(write an apostrophe as '\\''). No `cd`, no environment prefix, no pipe, redirect, `;`, `&&`, comment, second line or substitution, and no wrapper, script or other interpreter.",
].join("\n");

/** The refusal of a command that is too much to read: what the guard could not do, and how to have the command read. */
const tooMuchToRead = (segment: DisplayText): string => [
  "BLOCKED by loom guard-subagent-authority (ADR-0199): this command can expand in more ways than the guard reads, so the guard cannot tell what it writes.",
  "Rule: too-much-to-read",
  `Command: ${JSON.stringify(segment)}`,
  TOO_MUCH_ADVICE,
].join("\n");

/** The refusal of a command of which some words are not known: why, and how to have it read. */
const unspelledWords = ({ segment, reason }: Extract<SubagentAuthorityRefusal, { rule: "unspelled-words" }>): string => [
  "BLOCKED by loom guard-subagent-authority (ADR-0179): the guard cannot tell every word of this command, so it cannot tell what the command writes.",
  "Rule: unspelled-words",
  `What the guard found: ${reason}.`,
  `Command: ${JSON.stringify(segment)}`,
  UNSPELLED_ADVICE,
].join("\n");

/** The refusal of a command that gives a program a text the guard cannot tell: which, why, and how to have it read. */
const unreadProgram = ({ segment, reader, source, reason }: Extract<SubagentAuthorityRefusal, { rule: "unread-program" }>): string => [
  "BLOCKED by loom guard-subagent-authority (ADR-0179): this command runs text the guard cannot read, so the guard cannot tell what it writes.",
  "Rule: unread-program",
  reader === "anyone" ? `The guard could not read ${source}: ${reason}.` : `${reader === "shell" ? "A shell" : "An interpreter"} is given ${source}: ${reason}.`,
  `Offending segment: ${JSON.stringify(segment)}`,
  "Write the commands out on the line, or put them in a script file and run that.",
].join("\n");

/** The refusal of a command that holds a text a program on it may run: the text, where it stands, the rule that refuses it as
 *  a command, and how to have it read. */
const unopenedText = ({ segment, source, asCommand, cause }:Extract<SubagentAuthorityRefusal, { rule: "unopened-text" }>): string => [
  "BLOCKED by loom guard-subagent-authority (ADR-0179): a text on this line is refused as a command, and a program on the line may run it.",
  "Rule: unopened-text",
  `The text, ${source}: ${JSON.stringify(segment)}`,
  `The rule \`${asCommand}\` refuses it as a command${cause === null ? "" : `: ${cause}`}.`,
  LOOSE_TEXT_ADVICE,
].join("\n");

/** The refusal text both harnesses show the subagent: the rule that matched
 *  (by its name), why — with the exact path, helper, route or harness it
 *  judged — the segment, and what to do instead. */
export function renderSubagentAuthorityRefusal(
  refusal: SubagentAuthorityRefusal,
  context: Pick<SubagentAuthorityContext, "runs" | "helperOperations">,
): string {
  if (refusal.rule === "composed-problem-report") return composedProblemReport(refusal.segment);
  if (refusal.rule === "unspelled-words") return unspelledWords(refusal);
  if (refusal.rule === "unread-program") return unreadProgram(refusal);
  if (refusal.rule === "unopened-text") return unopenedText(refusal);
  return refusal.rule === "too-much-to-read" ? tooMuchToRead(refusal.segment) : renderAuthorityChange(refusal, context);
}

/** The refusal of a command that may change audit or orchestration authority. */
function renderAuthorityChange(
  refusal: Exclude<SubagentAuthorityRefusal, { rule: "composed-problem-report" | "too-much-to-read" | "unspelled-words" | "unread-program" | "unopened-text" }>,
  context: Pick<SubagentAuthorityContext, "runs" | "helperOperations">,
): string {
  const reason = match(refusal)
    .with({ rule: "authority-helper-operation" }, ({ helper, operation }) => {
      const named = helper === "unresolved" ? AUTHORITY_HELPERS.join("|") : helper;
      return operation === null
        ? `\`helper ${named}\` was invoked without a statically known read-only operation.`
        : `\`helper ${named} ${operation}\` is not a read-only operation; only the parent session runs it.`;
    })
    .with({ rule: "parent-only-helper" }, ({ helper }) =>
      `\`helper ${helper}\` is the operator's; only the parent session runs it.`)
    .with({ rule: "authority-path-write" }, ({ path }) =>
      `The command may write ${path}, an authority path of a security-audit run or a protected Loom directory.`)
    .with({ rule: "unparseable-authority-command" }, () =>
      "The command cannot be parsed and it names audit or orchestration authority.")
    .with({ rule: "harness-hook-entrypoint" }, ({ route }) => route === null
      ? "The first word the command hands the Loom CLI is known only when it runs, so it may be a hook entrypoint, and only the harness runs hooks. For anything else, write that word out."
      : `The command invokes the Loom \`${route}\` hook entrypoint; only the harness runs hooks.`)
    .with({ rule: "nested-harness" }, ({ harness }) =>
      `The command launches a nested agent harness (${harness}); a subagent does not start sessions of its own.`)
    .with({ rule: "interpreter-authority-code" }, ({ reason }) =>
      `Interpreter code in the command may change audit or orchestration authority — ${reason}.`)
    .with({ rule: "unreadable-script" }, ({ path, reason }) =>
      `The command runs a script the guard cannot read (${path}: ${reason}), and the line concerns audit or orchestration authority.`)
    .exhaustive();
  const readOnly = AUTHORITY_HELPERS
    .map((helper) => `${helper} ${[...context.helperOperations[helper].readOnly].sort().join("|")}`)
    .join("; ");
  const lines = [
    "BLOCKED by loom guard-subagent-authority (ADR-0067 D6): subagents may not change audit or orchestration authority.",
    `Rule: ${refusal.rule}`,
    reason,
    `Offending segment: ${JSON.stringify(refusal.segment)}`,
  ];
  if (context.runs.kind === "unreadable") {
    lines.push(`(The security-audit run registry is unreadable — ${context.runs.reason} — so every authority-named path is refused.)`);
  }
  lines.push(
    `Allowed: reading anything, read-only helper operations (${readOnly}), Loom's read-only scripts (${READ_ONLY_SCRIPTS.join(", ")}), the sandbox script, and writes under agents/<owner>/{scratch,artifacts}.`,
    "Do not retry another way. Return your result to the parent session as your final message; the parent records it.",
  );
  return lines.join("\n");
}
