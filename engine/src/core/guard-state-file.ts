/**
 * Core: Guard state files from direct modification via Bash.
 * Harness-agnostic — no stdin parsing — and pure: the guarded directories
 * arrive as a `GuardedLocations` value the shell resolves from configuration
 * at decision time, and the task-graph existence gate lives in the shells
 * (the `pre-tool-use/guard-state-file` hook, the Pi extension).
 *
 * DENY-BY-DEFAULT (round 14, replacing the WRITE_PATTERNS denylist): a line
 * that never references a guarded path (state files, state dir, subagent dir,
 * machine definitions) is allowed untouched. A line that does is judged by
 * PIPE-CHAIN: segments are split quote-aware on `&&`/`||`/`;`/`&`/newline,
 * with `|`-linked segments grouped into one chain (a pipe carries data — a
 * guarded path echoed into `xargs`/`sh` becomes a write argument two segments
 * later, so the whole chain is one trust unit). Every segment of a chain that
 * references a guarded path must be one of:
 *
 *   - a whitelisted helper invocation (`bun --cwd=/ <path>/cli.ts helper <name>`,
 *     matched token-by-token at the segment head — a helper name in an echo
 *     argument, comment, or file path never matches). The helper vouches only
 *     for its OWN segment, and never for a protected-dir (ledger / machine
 *     definitions) write;
 *   - a read-only command: head token ∈ READ_ONLY_STATE_COMMANDS (commands
 *     that cannot write a file under any flag), or a read-only git, gh, sort,
 *     uniq, find or awk invocation (`isReadOnlySubcommandInvocation`; awk by
 *     `read-only-awk.ts`, loom#282), behind any reserved words (`do`, `then`, `!`,
 *     `{`, …), whose output redirects each name a file with one static
 *     spelling that, lexically normalized, names no guarded state (loom#216).
 *     The exact stderr discard `2>/dev/null` and fd-dups (`2>&1`, `>&2`,
 *     `>&-`) write no file; a runtime, glob, brace or `~` target, `<>`,
 *     `>&file`, and a relative target on a line that changes directory are
 *     unknown and block;
 *   - a binding: only `NAME=value` words, `for NAME in …` or `read NAME…`, of
 *     a name the shell does not read itself (SHELL_STATE_NAMES). A line that
 *     binds puts EVERY chain in scope, so `$NAME` cannot carry a guarded path
 *     into a chain that never names it;
 *   - a directory change: a segment that only moves (`changesDirectoryOnly`:
 *     `cd`, `pushd` or `popd` in any spelling the one move resolver reads,
 *     loom#282, ADR-0120). It writes nothing, but it re-scopes every relative
 *     path after it, so a move that may lead toward guarded state
 *     (`mayLeadTowardGuarded`; any move core/shell-directory-moves reads,
 *     `\cd`, `command cd`, `eval`, `time` and `env -C` included) puts EVERY
 *     chain in scope too, and the writer that names nothing guarded
 *     (`cd .claude && rm -rf state`) is judged.
 *
 * A guarded line that may rebind a command name (`commandNamesRebound`: in
 * any command position, a function definition, alias, hash, enable, source,
 * trap, mapfile, or an eval that may do one; PATH, BASH_CMDS, BASH_ALIASES or
 * a loader variable in any spelling) is blocked outright: no head on it is
 * trusted by its name.
 *
 * Pattern tests (the front gate, chain scoping, protected-dir checks, and
 * placeholder classification) run against a QUOTE-COLLAPSED view of the
 * text: bash concatenates adjacent quoted word parts, so
 * `.cl'aude'/state/active_'task_graph'.json` names the guarded file even
 * though the raw text never contains the literal contiguously. Collapsing
 * only errs fail-closed — a quoted argument that MENTIONS a guarded name is
 * judged, never skipped — and the collapsed view is used for matching only,
 * never for placeholder substitution output.
 *
 * Everything else blocks — including writers nobody enumerated (`patch`,
 * `rsync`, `shred`, `git checkout --`), wrappers (`xargs`, `env`, `timeout`),
 * and shells/interpreters executing piped content.
 *
 * Substitutions (`$(…)`, backticks, `<(…)`, `>(…)`) execute independently and
 * are opaque to segment scoping, so on a guarded line each body is extracted
 * and recursively judged by the same rules (depth-capped), then replaced by a
 * placeholder that PRESERVES the body's guarded-token status — a write
 * command consuming `$(printf 'active_task_graph').json` is therefore still
 * seen as touching guarded state. Unbalanced substitution syntax on a guarded
 * line fails closed.
 *
 * A text the line hands to a shell of its own (`bash -c`, `eval`, a trap, a
 * here-string: core/shell-nested-programs) is judged as a line too, one level
 * deeper, whether or not this line names guarded state: the quotes inside that
 * text are the inner shell's, and only its own reading takes them off. What the
 * outer line's reading refuses stays refused. Under this lies a net for the
 * routes nobody knows (`judgeLooseTexts`): where a program on the line is known
 * to run texts, a printed, given or kept text blocks too if it would as a
 * command, and so does what was not read. The net is not whole
 * (core/shell-loose-texts says what it leaves out).
 *
 * One decision reads its command within one budget (`ReadingBudget`,
 * core/shell-match-views, ADR-0199), and a command that costs more is blocked
 * for that, whatever it names: what was not read may name guarded state.
 *
 * ── Walker map ──────────────────────────────────────────────────────────────
 * The shell grammar this guard judges through lives in pure modules shared
 * with every other Bash guard (the subagent authority guard included):
 * core/shell-command-head (simple commands, wrappers, read-only heads,
 * pipe-chains), core/shell-redirects (output redirects), core/shell-heredoc
 * (heredoc bodies), core/shell-nested-programs (the texts a line hands to a
 * shell of its own), core/shell-match-views (matching views and glob
 * intersection) and core/shell-directory-moves (the move each simple command
 * makes, read the same way by the subagent authority guard). This module
 * keeps only the state-file POLICY: what is guarded, which helpers vouch, and
 * the decision. The names below are those modules' walkers.
 *
 * The grammar is a de-facto POSIX grammar, implemented as a few \"walkers\".
 * Their history is a series of divergence bugs (rounds 15–18 twin-scanner
 * drift; the round-20 double-quoted-apostrophe regression; the heredoc
 * inline-program gap), so each walker's purpose and its DIVERGENT semantics
 * are named here, and tests/core/guard-state-file-walkers.test.ts pins the
 * contracts an independent reference walker would catch if any of them drift:
 *
 *  - plainReading (core/shell-line-lexer) — not a reader of this grammar but
 *    what feeds it: the one walk that knows comments, continued lines and what
 *    nests in what, which respells a whole text so that the walkers below read
 *    it as bash does. `decideAt` judges both spellings (ADR-0179).
 *  - lexShellQuotes / scanUnquoted (core/shell-quoting) — THE quote lexer
 *    (`"` `'` `` ` `` regions, `\` escapes except in single quotes). Every
 *    command-level scan walks it: the segment splitter, stripComment,
 *    stripEnvPrefix, shellWords / commandWords, splitFusedRedirect,
 *    redirectsOf, segmentInvokesHelper (through shellWords) and the evidence
 *    scanner's word reader. A new command-level scan supplies a visitor; it
 *    never writes a quote loop.
 *  - redirectsOf (core/shell-redirects) — THE output-redirect scan, a typed
 *    union per redirect. hasOutputRedirect, outputRedirectTargets and the
 *    evidence reader's redirectTargetsOf are projections of it by kind, so
 *    the guard and the ledger cannot disagree on which redirects a segment
 *    has.
 *  - findSubstitutions (core/shell-substitution) — the ONE shared substitution
 *    traversal (quote state `'"' | "'" | null`; a `'` inside `"…"` is literal;
 *    `$(…)`/backticks stay LIVE inside double quotes; `<(…)`/`>(…)` is live
 *    only unquoted); scanSubstitutions is one walk rendered once. Shared by
 *    blankSubstitutions + flattenSubstitutions so the two views cannot
 *    diverge, by the subagent guard's opaque and known views, and by
 *    test-evidence classification so the guard and the evidence ledger agree
 *    on substitution spans.
 *  - findClosingParen / findClosingBacktick (core/shell-substitution) and
 *    findClosingBrace — span closers, quote-aware; used by every scanner that
 *    must skip a whole span. findClosingParen first tries staticHeredocCat:
 *    `$(cat <<'D' … D)` closes at its exact span (the body is data, so its
 *    quotes and parens never count), and scanSubstitutions reports such a
 *    span standing as a whole double-quoted word as a `known-word` context —
 *    the only case whose output the guard treats as known. Each output stands
 *    in the rebuilt text as a tagged word part (core/shell-word-parts), never
 *    as a spelling a later walker could read as literal text.
 *  - commandWords / splitFusedRedirect / unquote — the simple-command
 *    tokenizer feeding analyzeCommandHead; treats `( ) { }` as standalone
 *    tokens so compound syntax never hides a head. redirectIn is the one parse
 *    of a word's redirect: its descriptor, its operator and the operand it
 *    holds, for the head walk and for redirectOperands. The caller names the cut
 *    of the words after the head (`WordCut`): `head-judgment` for a judgment
 *    by the head, `as-bash-splits` for a move's operand.
 *  - directoryMove (core/shell-directory-moves) — THE one move resolver:
 *    `stays`, `moves` to a target with one static spelling, `unknown`, or
 *    `launches` (a launcher's directory, where only the launched command
 *    runs). Both Bash guards read every `cd`/`pushd`/`popd`, `eval`'d, timed
 *    and launched move through it; each judges where the move leads.
 *  - openerLineGroups — heredoc opener-line group cut at depth 0 on
 *    `; && || &` with compound tracking ({ }, ( ), if/fi, while…done,
 *    case…esac, [[ ]]); pipe members stay in ONE group.
 *  - scanPastHeredocSpans / parseHeredocDelimiter / scanHeredocBodySubstitutions
 *    — the heredoc pre-pass; bodies are data unless the owning group EXECUTES
 *    stdin (commandsExecuteStdin, which recurses into
 *    inline `-c` programs because they inherit the command's stdin).
 *  - unquoted-heredoc bodies are scanned quote-INSENSITIVELY (only `\`
 *    escapes), because quote chars are literal data there.
 *  - stdinUse (core/shell-heredoc) — what ONE command does with its stdin:
 *    runs it, reads it, or runs what was read. commandsExecuteStdin joins it
 *    over a here-document's group and core/shell-nested-programs over a whole
 *    line, so a pipe and a here-document have one answer.
 *  - looseTexts (core/shell-loose-texts) — the net under all of these: the
 *    texts that none of them opened, on a line that may run one.
 *
 * When adding a walker, prefer extending these rather than writing a new
 * quote loop; when changing quote semantics, run the walker net + every pin
 * in the heredoc and edge-case describes below.
 */

import { match, P } from "ts-pattern";
import type { HookResult } from "../types";
import { append } from "./append";
import { findSubstitutions, scanSubstitutions, substitutionOutput, type RenderedBodies, type SubstitutionContext } from "./shell-substitution";
import { displayText, holdsAnyTag, literalFields, literalText, tagAt, wordParts, type LiteralFields, type LiteralText, type WordPart } from "./shell-word-parts";
import { guardedDirsOf, protectedDirsOf, type GuardedLocations } from "./guarded-locations";
import { scriptArguments } from "./bun-root-start";
import { stripComment, stripEnvPrefix } from "./shell-command";
import {
  analyzeCommandHead,
  bindingNames,
  commandNamesRebound,
  escapeRegExp,
  hasReadOnlyHead,
  isRedirectsOnly,
  isSetByShell,
  mayBindUnseenName,
  pipeChains,
  placedPipeChains,
  resolvedCommand,
  SHELL_STATE_NAMES,
  type PlacedSegment,
  shellWords,
  unquote,
  withoutReservedWords,
} from "./shell-command-head";
import {
  changesDirectoryOnly,
  directoryMove,
  mayRebindWorkingDirectory,
  type DirectoryMove,
  type MoveBindings,
  type SegmentMove,
} from "./shell-directory-moves";
import { MAX_SUBSTITUTION_DEPTH, splitHeredocs, type HeredocBody, type HeredocDocument } from "./shell-heredoc";
import { plainReading, UNSPELLED_ADVICE } from "./shell-line-lexer";
import { nestedShellTexts, placeNested } from "./shell-nested-programs";
import { hasOutputRedirect, outputRedirectTargets } from "./shell-redirects";
import { LOOSE_TEXT_ADVICE, looseTexts, type LooseText } from "./shell-loose-texts";
import {
  commandShown,
  isSpent,
  leadingDotPolicyOf,
  PARSED_COST,
  readingBudget,
  referencesPattern,
  spellingWithin,
  spend,
  TOO_MUCH_ADVICE,
  type LeadingDotPolicy,
  type ReadingBudget,
} from "./shell-match-views";
import { lexicalPath } from "./shell-path-pieces";
import { CONTINUE, lexShellQuotes, type ShellQuoteToken } from "./shell-quoting";

/** The helpers whose own segment may write guarded state (never a protected
 *  directory) — matched by `segmentInvokesHelper` below. */
export const WHITELISTED_HELPERS: readonly string[] = [
  "mark-tests-passed",
  "store-review-findings",
  "store-spec-check",
  "populate-task-graph",
  "write-verification-manifest",
  "upgrade-spec-trace",
  "amend-spec-trace",
  "amend-spec",
  "revise-contract",
  "repair-task-graph",
  "review-packet",
  "reconcile-implementation-proof",
  "set-phase",
  "cleanup-state",
  "record-retro",
];

const ALLOWED_LINE = "Allowed: read-only commands (jq, cat, grep, head, ls, diff, …), read-only git, gh, sort, uniq and find invocations, loops and variable bindings over reads, output redirected to a named file outside guarded state, or whitelisted helpers.";

const BLOCK: HookResult = {
  kind: "block",
  message: [
    "BLOCKED: Command referencing loom-guarded state must be read-only.",
    "State is managed by hooks and helper scripts only.",
    ALLOWED_LINE,
  ].join("\n"),
};

/** The block for a command whose reading spends the whole budget of its decision (ADR-0199). It may name nothing guarded,
 *  so it is told what the guard could not do, not that it writes. */
const TOO_MUCH_BLOCK: HookResult = {
  kind: "block",
  message: [
    "BLOCKED: This command can expand in more ways than the guard reads, so the guard cannot tell whether it changes loom-guarded state.",
    TOO_MUCH_ADVICE,
  ].join("\n"),
};

/** Block message that NAMES the offending segment (and its pipe-chain when
 *  the chain has more than one link) so operators stop bisecting command
 *  text to find the tripwire. First line is byte-identical to BLOCK for
 *  anything that pattern-matches the message. The segments are guard text, so
 *  each tag shows as its glyph (`displayText`). `advice` is a line on how to
 *  write the command instead, where there is one. */
function blockFor(chain: readonly string[], segment: string, advice: string | null): HookResult {
  const shown = (text: string): string => JSON.stringify(displayText(text));
  const lines = [
    "BLOCKED: Command referencing loom-guarded state must be read-only.",
    `Offending segment: ${shown(segment)}`,
  ];
  if (chain.length > 1) {
    lines.push(`In chain: ${chain.map(shown).join(" | ")}`);
  }
  if (advice !== null) lines.push(advice);
  lines.push("State is managed by hooks and helper scripts only.", ALLOWED_LINE);
  return { kind: "block", message: lines.join("\n") };
}

/**
 * The engine helper a simple-command segment invokes, or null. The only
 * documented invocation shape is `bun --cwd=/ <path>/cli.ts helper <name>`, or
 * the same without the option (`scriptArguments`) — matched
 * word-by-word at the segment HEAD (after comment/env-prefix stripping), so a
 * helper name appearing anywhere else in the segment (echo argument, comment,
 * path component) never matches. The words are the shell's (`shellWords`),
 * and a word holding whitespace (`"/a b/cli.ts"`, `${X:-a b}`) never matches:
 * an allowlist admits only what every reading of the line agrees on.
 */
function engineHelperOf(segment: string): string | null {
  const [head = "", ...args] = shellWords(stripEnvPrefix(stripComment(segment).trim())).slice(0, 5).map(unquote);
  const [cli = "", kind, name] = scriptArguments(args);
  if ([head, cli, kind, name].some((token) => token !== undefined && /\s/.test(token))) return null;
  const headBase = head.slice(head.lastIndexOf("/") + 1);
  if (headBase !== "bun") return null;
  if (cli !== "cli.ts" && !cli.endsWith("/cli.ts")) return null;
  return kind === "helper" ? name ?? null : null;
}

/** Does this simple-command segment ACTUALLY invoke a whitelisted helper (`engineHelperOf`)? */
const segmentInvokesHelper = (segment: string): boolean => WHITELISTED_HELPERS.includes(engineHelperOf(segment) ?? "");

/** The characters bash reads as glob or brace syntax when they stand unquoted. */
const PATTERN_SYNTAX = /[*?[\]{}]/;

/** What a quoted pattern character reads as in the matching view: a literal character outside the literal class. */
const INERT = "\uFFFD";

/** One quoted region of a helper segment while it is walked: its quote, whether it is literal, and its pattern characters. */
type QuotedRegion = { readonly quote: "'" | '"'; literal: boolean; readonly positions: number[] };

/** Does this unit of a double-quoted region expand at runtime (`$`, a backtick, an escape, a substitution's output)? */
const expandsInDoubleQuotes = (token: ShellQuoteToken): boolean =>
  token.kind === "escape" || (token.kind === "text" && (token.char === "$" || token.char === "`" || tagAt(token.char) !== null));

/** The positions, in `segment`, of every pattern character inside a literal quoted region. */
function literalQuotedPatternPositions(segment: string): readonly number[] {
  const inert: number[] = [];
  let region: QuotedRegion | null = null;
  lexShellQuotes(segment, 0, (token) => {
    if (region === null) {
      if (token.kind === "open" && token.quote !== "`") region = { quote: token.quote, literal: true, positions: [] };
      return CONTINUE;
    }
    if (token.kind === "close" && token.quote === region.quote) {
      if (region.literal) append(inert, region.positions);
      region = null;
    } else if (region.quote === '"' && expandsInDoubleQuotes(token)) {
      region.literal = false;
    } else if (token.kind === "text" && PATTERN_SYNTAX.test(token.char)) {
      region.positions.push(token.index);
    }
    return CONTINUE;
  });
  return inert;
}

/**
 * Is this pipe-chain one engine helper invocation (`engineHelperOf`) whose
 * arguments reach the engine alone: no pipe carries its output on (a pipe-chain
 * is one trust unit, so text it prints could run in the next command), and no
 * substitution runs inside it (a substitution's body is a command of its own,
 * whose quoted patterns its own program may expand)?
 */
const soleHelperInvocation = (chain: readonly PlacedSegment[]): chain is readonly [PlacedSegment] => {
  const [only, ...rest] = chain;
  if (only === undefined || rest.length > 0 || engineHelperOf(only.text) === null) return false;
  // A flattened line holds a substitution as its output tag, a raw line as its opener.
  if (holdsAnyTag(only.text)) return false;
  const found = findSubstitutions(only.text);
  return !found.unclosed && found.pieces.every(({ kind }) => kind === "written");
};

/**
 * `text` with every glob or brace character inside a LITERAL quoted region of
 * a sole engine helper invocation (`soleHelperInvocation`) made inert
 * (ADR-0142): a single-quoted region, or a double-quoted one holding no `$`,
 * backtick, backslash or substitution output. Bash never expands a pattern
 * inside quotes, and the engine parses its own arguments and hands none to a
 * shell, so such a word is the literal it spells: `--remove-file 'scripts/*'`
 * is the entry `scripts/*`, judged like the plain `--remove-file scripts/x`.
 * Every other reading is unchanged: an unquoted glob, a quoted pattern handed to
 * any other command (`bash -c`, `find -path`, a Git pathspec, each of which
 * expands it itself) or piped on from the helper, a substitution, and a literal
 * guarded spelling (`'.claude/state/x'`, still matched as written). Position preserving, one
 * code unit for one, so segment spans keep their offsets.
 */
export function inertHelperPatterns(text: string): string {
  const inert = new Set(placedPipeChains(text)
    .filter(soleHelperInvocation)
    .flatMap(([{ text: segment, start }]) => literalQuotedPatternPositions(segment).map((index) => start + index)));
  return inert.size === 0 ? text : text.split("").map((unit, index) => (inert.has(index) ? INERT : unit)).join("");
}

/** The scope of ONE decision: its two predicates, fixed to the guarded
 *  locations and to the whole command line's leading-dot policy (a segment
 *  judged alone must not lose a `shopt -s dotglob` that an earlier segment of
 *  the same line ran), and the placeholder a protected-dir substitution body
 *  flattens to. */
export interface GuardScope {
  readonly guardedState: (text: string) => boolean;
  readonly protectedDir: (text: string) => boolean;
  /** Does a lexical path END with a leading part of a guarded directory
   *  (.claude of the state directory, /tmp of the subagent directory)? A
   *  relative path from there reaches guarded state without naming it. */
  readonly ancestorOfGuarded: (path: string) => boolean;
  /** The placeholder for a substitution whose body names a protected
   *  directory: a path inside the subagent dir, itself a protected-dir
   *  reference, ending in the substitution's `output` part. The dir is
   *  operator input (LOOM_SUBAGENT_DIR), read like the command line
   *  (`LiteralLocations`, ADR-0125), so it is one literal part: no character
   *  of it can be a tag. */
  readonly protectedPlaceholder: (output: WordPart) => readonly WordPart[];
  /** The decision for a text at a depth (`decideAt`), made once in this scope.
   *  One text is reached as a substitution's body, as what it prints and from
   *  both spellings of its line, so without this the work would multiply at
   *  every level and spend the budget. */
  readonly judgedOnce: Judge;
  /** Has `judgedOnce` been asked for this text as a shell's, at any depth? */
  readonly wasJudged: (text: string) => boolean;
  /** What is left of this decision's reading: every reader it asks spends from here. */
  readonly budget: ReadingBudget;
  /** The one spelling bash gives a word (`spellingWithin` the budget), or null. */
  readonly spell: (word: string) => string | null;
}

/**
 * The guarded locations as a scope reads them: operator configuration is text
 * from outside the word-parts codec, so every directory in it is
 * `LiteralText`, read by one walk (`literalFields`, ADR-0125) before it is
 * matched or spliced. A scope takes nothing else, so a location left unread
 * does not compile.
 */
export type LiteralLocations = LiteralFields<GuardedLocations>;

/** A directory as `/`-split segments (empty segments dropped) for the glob-
 *  intersection scope test: a glob path reaching AT or INTO a guarded dir
 *  could name a guarded file even when no literal survives quote-collapse. */
const toSegments = (dir: string): readonly string[] => dir.split("/").filter((s) => s !== "");

/**
 * The scope one decision judges with. Guarded state is the task-graph and
 * review-invocations names plus every guarded directory: an agent writing the
 * evidence ledger or binding files in the subagent dir would forge trusted
 * test evidence or fake attribution, `rm` of a machine definition makes the
 * gate see "no machine" for a bound agent, and a glob (`active_task*.json`,
 * `.claude/state/*.json`) or brace (`active_task_{graph,x}.json`) write names
 * a state directory but never the file literal — so only a dir match catches
 * it. The protected dirs (subagent, machine definitions) are additionally
 * never helper-writable. `policy` defaults to the fail-closed leading-dot
 * policy for callers judging a fragment without its line. Everything the scope
 * is asked spends from one `budget`. The locations are read as outside text
 * first (`LiteralLocations`).
 */
export function guardScope(
  locations: LiteralLocations,
  policy: LeadingDotPolicy = "wildcards-match",
  budget: ReadingBudget = readingBudget(),
): GuardScope {
  const guardedDirs = guardedDirsOf(locations);
  const protectedDirs = protectedDirsOf(locations);
  const statePattern = new RegExp(
    ["active_task_graph", "review-invocations", ...guardedDirs].map(escapeRegExp).join("|"),
  );
  const protectedPattern = new RegExp(protectedDirs.map(escapeRegExp).join("|"));
  const guardedSegments = guardedDirs.map(toSegments);
  const protectedSegments = protectedDirs.map(toSegments);
  const insideSubagentDir = wordParts(`${locations.subagentDir}/`);
  const scope: GuardScope = {
    guardedState: (text) => referencesPattern(text, statePattern, guardedSegments, policy, budget),
    protectedDir: (text) => referencesPattern(text, protectedPattern, protectedSegments, policy, budget),
    ancestorOfGuarded: (path) => guardedSegments.some((dir) => endsWithLeadingPart(toSegments(path), dir)),
    protectedPlaceholder: (output) => [...insideSubagentDir, output],
    ...rememberedJudgments((text, kind, depth) => decideBothSpellings(text, kind, depth, scope)),
    budget,
    spell: spellingWithin(budget),
  };
  return scope;
}

/** The decision for a text of a kind, at its nesting depth. */
type Judge = (text: string, kind: HeredocBody["kind"], depth: number) => HookResult;

/** What one decision remembers of its judgments: the answers `judge` gave so far are its own. */
function rememberedJudgments(judge: Judge): Pick<GuardScope, "judgedOnce" | "wasJudged"> {
  const answers = new Map<string, HookResult>();
  const judged = new Set<string>();
  return {
    judgedOnce: (text, kind, depth) => {
      const key = `${kind}:${depth}:${text}`;
      const answer = answers.get(key) ?? judge(text, kind, depth);
      answers.set(key, answer);
      if (kind === "shell") judged.add(text);
      return answer;
    },
    wasJudged: (text) => judged.has(text),
  };
}

/** Do `path`'s last segments equal the first k segments of `dir`, for some k
 *  shorter than `dir`? */
const endsWithLeadingPart = (path: readonly string[], dir: readonly string[]): boolean =>
  dir.slice(0, -1).some((_, last) => {
    const lead = dir.slice(0, last + 1);
    return lead.length <= path.length && lead.every((segment, index) => path[path.length - lead.length + index] === segment);
  });

/** The guarded class a guarded placeholder starts with, as literal text. */
const GUARDED_CLASS: readonly WordPart[] = wordParts("active_task_graph_");

/** A line without its substitutions: each body is judged as its own line. */
interface FlattenedCommand extends RenderedBodies {
  /** The line with each substitution replaced by a token-preserving placeholder. */
  readonly flattened: string;
}

/** Placeholder for an extracted substitution: preserves the body's guarded-
 *  token class so the ENCLOSING segment is still judged as touching guarded
 *  state (`sed -i … $(printf 'active_task_graph').json` must not launder the
 *  token away). The body is classified on its quote-collapsed view so quote
 *  splitting inside a substitution cannot launder the class either. A body
 *  with NO guarded token flattens to the substitution WILDCARD, the opaque
 *  word part — the fail-closed model of a substitution's statically-unknowable output
 *  (matched like `*`, except that it may produce a leading `.`). This subsumes
 *  BOTH output channels the flattened text must reflect: an EMPTY output
 *  (`$(:)` → "") where a guarded literal fragmented across the substitution
 *  rejoins bash-side (`.claude/stat$(:)e` → `.claude/state`, matched here as
 *  the wildcard form of `.claude/stat*e` fnmatching the `.claude/state` dir),
 *  AND a NONEMPTY output that COMPLETES a guarded literal
 *  (`.claude/stat$(printf e)` → `.claude/state`, the round-26 fail-open — an
 *  empty placeholder yielded `.claude/stat`, which the chain-scope check then
 *  skipped as out-of-scope). The wildcard is special to the matching layer
 *  (segmentGlobMatches / tokenGlobHitsGuardedDir expand it), so unlike a
 *  LITERAL filler — the round-20 concealment, which re-split the literal and
 *  hid the rejoin — it can never itself break a guarded match; it can only
 *  surface more references. The load-bearing property of the non-empty
 *  placeholders is that they cannot form a redirect or separator: the tags
 *  are characters outside every shell syntax class (core/shell-word-parts),
 *  the literal guarded prefix is [A-Za-z_], and the subagent-dir prefix of
 *  `protectedPlaceholder` is redirect/separator-free as shipped
 *  (`/tmp/claude-subagents`) — this is contingent on an operator-set
 *  LOOM_SUBAGENT_DIR staying free of shell-special characters.
 *
 *  A guarded placeholder is the guarded class as literal text followed by the
 *  substitution's output part (`substitutionOutput`): the opaque tag, so the
 *  word has a runtime part and no static spelling, or — for a KNOWN word, a
 *  quoted `cat` heredoc standing as a whole double-quoted word whose literal
 *  does not start with `-` — the known-word tag (loom#282). The known word
 *  stays guarded for every writer, redirect and program, and has the one
 *  static spelling the read-only classifiers need, so `gh issue comment
 *  --body "$(cat <<'EOF' … EOF)"` whose body names a state path is the comment
 *  it is. Its literal cannot be an option, so no classifier misreads it. */
function placeholderFor(body: string, scope: GuardScope, context: SubstitutionContext): readonly WordPart[] {
  const output = substitutionOutput(context);
  if (scope.protectedDir(body)) return scope.protectedPlaceholder(output);
  if (scope.guardedState(body)) return [...GUARDED_CLASS, output];
  return [output];
}

/**
 * Extract `$(…)` / `<(…)` / `>(…)` / backtick substitution bodies (one
 * nesting level — recursion re-enters for nested bodies) and replace each
 * with a placeholder. Quote-awareness is delegated to scanSubstitutions: single
 * quotes suppress substitution (sh semantics), a `'` inside double quotes stays
 * literal, and `$(…)`/backticks stay live in double quotes while `<(…)`/`>(…)`
 * do not. Returns null when an opener has no closer — unbalanced substitution
 * syntax on a guarded line is judged unparseable, and unparseable fails closed
 * at the caller. `scope` classifies each body for its placeholder (a caller
 * judging text out of context passes `guardScope(locations)`, whose default
 * leading-dot policy is the fail-closed one).
 */
export function flattenSubstitutions(
  command: string,
  scope: GuardScope,
): FlattenedCommand | null {
  const scan = scanSubstitutions(command, (body, context) => placeholderFor(body, scope, context));
  if (scan.unclosed) return null;
  return { bodies: scan.bodies, starts: scan.starts, resumes: scan.resumes, flattened: scan.rebuilt };
}

/**
 * The pure guard decision over the guarded locations the shell resolved for
 * this call. The shells (the `pre-tool-use/guard-state-file` hook, the Pi
 * extension) gate it on the task graph existing. The command line is read
 * through `literalText` first (loom#314, ADR-0125), so no character it holds
 * is a word tag: a typed `∗` or `≡` is judged exactly as `é` is. A command that
 * spends the whole `budget` is blocked for that, whatever was made of the part
 * that was read: a block found before then ends the reading, and stands.
 */
export function guardStateFileDecision(command: string, configured: GuardedLocations, budget: ReadingBudget = readingBudget()): HookResult {
  const line = literalText(command);
  const decision = decide(line, guardScope(literalFields(configured), leadingDotPolicyOf(line), budget));
  return isSpent(budget) ? TOO_MUCH_BLOCK : decision;
}

/** The decision for a command line read as outside text: the grammar's entry. What the reading of the line allows, the
 *  net under it may still refuse (`judgeLooseTexts`). */
function decide(line: LiteralText, scope: GuardScope): HookResult {
  const judged = decideAt(line, 0, scope);
  return judged.kind === "block" ? judged : judgeLooseTexts(line, scope);
}

/** The judgment of every text that no reading of the line opened and that a program on it may run
 *  (core/shell-loose-texts): one that names guarded state is judged as the line it would be, and what was not read may name
 *  it. */
function judgeLooseTexts(line: LiteralText, scope: GuardScope): HookResult {
  for (const one of looseTexts(line, scope.budget, scope.wasJudged)) {
    if (one.kind === "unread") return unreadBlock(`could not read ${displayText(one.source)}: ${displayText(one.reason)}`);
    if (scope.guardedState(one.text) && decideAt(one.text, 1, scope).kind === "block") return looseBlock(one);
  }
  return { kind: "allow" };
}

/** The block for a line that holds such a text. */
const looseBlock = ({ text, source }: Extract<LooseText, { kind: "literal" }>): HookResult => ({
  kind: "block",
  message: [
    "BLOCKED: A text on this line names loom-guarded state, and a program on the line may run it.",
    `The text, ${source}: ${JSON.stringify(displayText(commandShown(text)))}`,
    LOOSE_TEXT_ADVICE,
    "State is managed by hooks and helper scripts only.",
    ALLOWED_LINE,
  ].join("\n"),
});

/** What may hide a name from who reads a text without opening it: a quote or a backslash, which a shell further in takes
 *  off, and a substitution joined to other text, which its output completes. */
const MAY_HIDE_A_NAME = /['"\\]|[^\s(;|&]\$\(|\)[^\s);|&]|[^\s(;|&]`|`[^\s);|&]/;

/** May a text name guarded state, itself or in a text nested in it? One that names none and hides nothing is not opened,
 *  so what only nests deeply costs little and is not refused for its depth, on a line that runs no text (`judgeLooseTexts`). */
const mayNameGuarded = (text: string, scope: GuardScope): boolean => MAY_HIDE_A_NAME.test(text) || scope.guardedState(text);

/** The decision for guard text at a nesting depth: the line at 0, and each
 *  text cut from it (a heredoc's, a substitution's, a nested shell's) one
 *  level deeper. */
const decideAt = (command: string, depth: number, scope: GuardScope, kind: HeredocBody["kind"] = "shell"): HookResult =>
  scope.judgedOnce(command, kind, depth);

/** A text is judged as written and in its plain spelling, and either may refuse
 *  it (ADR-0179); a text bash may not parse is refused for a guarded name
 *  anywhere in it. A command of which some words are not known is refused for
 *  that; code of another interpreter has no such words. */
function decideBothSpellings(command: string, kind: HeredocBody["kind"], depth: number, scope: GuardScope): HookResult {
  if (!spend(scope.budget, command.length * PARSED_COST)) return TOO_MUCH_BLOCK;
  const plain = plainReading(command);
  if (plain.kind === "unspelled" && kind === "shell") return unspelledBlock(plain.reason);
  if (plain.kind === "unreadable" && plain.spellings.some(scope.guardedState)) return BLOCK;
  const written = judgeReading(command, depth, scope, kind);
  const respelled = plain.kind === "unspelled" ? plain.shown : plain.text;
  return written.kind === "block" || respelled === command ? written : judgeReading(respelled, depth, scope, kind);
}

/** The block for a command of which some words are not known. */
const unspelledBlock = (reason: string): HookResult => ({
  kind: "block",
  message: [
    "BLOCKED: The guard cannot tell every word of this command, so it cannot tell whether it changes loom-guarded state.",
    `What the guard found: ${reason}.`,
    UNSPELLED_ADVICE,
  ].join("\n"),
});

/** The judgment of one spelling of a text. */
function judgeReading(command: string, depth: number, scope: GuardScope, kind: HeredocBody["kind"] = "shell"): HookResult {
  if (!command) return { kind: "allow" };

  // Heredoc bodies are data, not command text: strip them BEFORE the front
  // gate so inert prose inside a heredoc (backticked package names, mentions
  // of the state dirs, the review-invocations literal) can never block a
  // command whose only writes are unguarded. Live parts of unquoted bodies
  // come back through `bodies` below. Another interpreter's code is no shell
  // text: a `<<` in it is an operator of its language, never a heredoc opener.
  const hd = kind === "code"
    ? { stripped: command, bodies: [] as readonly HeredocBody[], documents: [] as readonly HeredocDocument[], unparseable: false }
    : splitHeredocs(command);
  if (hd.unparseable && scope.guardedState(hd.stripped)) return BLOCK;

  // Unquoted-heredoc bodies: substitutions execute, the rest is data. These
  // are judged BEFORE the stripped-text front gate so a body substitution
  // (`$(rm .claude/state/…)` inside `cat << EOF … EOF`) cannot hide behind a
  // stripped text that otherwise references nothing guarded. Quoted bodies
  // contribute nothing (opaque data). A body another interpreter runs is
  // judged here as the whole text it is, like a shell's: its substitutions
  // are inside that text.
  if (depth > MAX_SUBSTITUTION_DEPTH) return BLOCK;
  for (const body of hd.bodies) {
    if (decideAt(body.text, depth + 1, scope, body.kind).kind === "block") return BLOCK;
  }

  // Lines that never reference a guarded path are not this guard's business.
  // (Checked on the quote-COLLAPSED line: a token hidden inside a
  // substitution body is still present in the raw text, and a token split
  // across adjacent quoted parts — `.cl'aude'/state/…` — reassembles under
  // collapse. One that is split by the quotes INSIDE a text the line hands to
  // a shell does not: that text passes this gate and is judged by itself,
  // below. Patterns resolve machinesDir() at decision time — a re-pointed
  // LOOM_MACHINES_DIR is guarded without a module reload.)
  // An engine helper's quoted literal argument is the literal it spells (ADR-0142, `inertHelperPatterns`).
  const namesGuarded = scope.guardedState(inertHelperPatterns(hd.stripped));
  const flat = flattenSubstitutions(hd.stripped, scope);
  if (flat === null) return namesGuarded ? BLOCK : { kind: "allow" };
  // On a line that names nothing guarded too: an expansion drops the text a command stands in (`${x:?$(rm …)}`), and a
  // program inside a body names what this line's own reading does not show.
  for (const body of flat.bodies) {
    if ((namesGuarded || mayNameGuarded(body, scope)) && decideAt(body, depth + 1, scope).kind === "block") return BLOCK;
  }

  const own: HookResult = namesGuarded ? judgePipeChains(command, flat.flattened, scope) : { kind: "allow" };
  return own.kind === "block" ? own : judgeNestedTexts(flat, hd.documents, depth, scope);
}

/**
 * The judgment of every text the line hands to a shell of its own (core/shell-nested-programs), each as a line one
 * level deeper. A line's own reading takes one layer of quotes off, so it does not show what the quotes inside such a
 * text spell (`bash -c 'rm -rf ".claude"/state'`): the text is read as the shell that gets it reads it. One the guard
 * cannot tell may name guarded state whatever the line shows.
 */
function judgeNestedTexts(flat: FlattenedCommand, documents: readonly HeredocDocument[], depth: number, scope: GuardScope): HookResult {
  for (const handed of nestedShellTexts(placeNested(placedPipeChains(flat.flattened), flat.flattened, flat, documents).chains, scope.budget)) {
    if (handed.kind === "unread") {
      return unreadBlock(`cannot tell what text a shell is given by ${displayText(handed.source)}: ${displayText(handed.reason)}`);
    }
    if (!mayNameGuarded(handed.text, scope)) continue;
    const judged = decideAt(handed.text, depth + 1, scope);
    if (judged.kind === "block") return judged;
  }
  return { kind: "allow" };
}

/** The block for a line with a text that the guard cannot tell, for the `failure`: what the guard could not do, and why. */
const unreadBlock = (failure: string): HookResult => ({
  kind: "block",
  message: [
    "BLOCKED: This command runs text the guard cannot read, so the guard cannot tell whether it changes loom-guarded state.",
    `The guard ${failure}.`,
    "Write the commands out on the line, or put them in a script file and run that.",
  ].join("\n"),
});

/** The block for a guarded line on which a command name may run another program. */
const REBOUND_BLOCK: HookResult = {
  kind: "block",
  message: [
    "BLOCKED: Command referencing loom-guarded state must be read-only.",
    "This line may rebind a command name (a function, alias, hash, enable, source, trap, mapfile, eval, PATH, BASH_CMDS, BASH_ALIASES or a loader variable), so no command on it is trusted as a read.",
    "State is managed by hooks and helper scripts only.",
    ALLOWED_LINE,
  ].join("\n"),
};

/** A `..` path segment anywhere on a line that changes directory, before the
 *  move or after it: a relative path holding one may climb from where the
 *  shell went into guarded state (`cd /tmp/scratch && rm -rf
 *  ../claude-subagents`). The whole line is tested, so no order is implied. */
const PARENT_SEGMENT = /(?:^|[\s/'"=:])\.\.(?=[/\s'"]|$)/;

/**
 * The line-wide facts a segment is judged with:
 *
 * - `everyChainInScope`: a segment binds a variable (`$NAME` can carry a
 *   guarded path into any chain), or a directory change may lead where a
 *   relative path names guarded state without spelling it (`cd .claude && rm
 *   -rf state`, or a static move and then a `..` climb) — then a chain that
 *   names nothing guarded is judged too;
 * - `relativeTargetsKnown`: no segment changes directory, so a relative
 *   redirect target can still be judged by its text.
 */
interface LineFacts {
  readonly everyChainInScope: boolean;
  readonly relativeTargetsKnown: boolean;
}

/**
 * What this guard knows about a move operand's values on `command`: no home
 * and no variable values (it judges words as written), and whether `$PWD` still
 * names where the shell is — the same reading the subagent authority guard
 * gives a line whose environment it does not know.
 */
const moveBindingsOf = (command: string, { spell }: GuardScope): MoveBindings => ({
  home: null,
  spell,
  workingDirectoryKnown: !mayRebindWorkingDirectory(command),
});

/**
 * This guard's reading of a line's moves: each pipe-chain of `flattened` (the
 * line `command` with its substitutions replaced, `flattenSubstitutions`),
 * each segment paired with the move it makes (core/shell-directory-moves).
 * `judgePipeChains` judges every line from it, so each segment's move is the
 * one it was cut with, never a lookup. The subagent authority guard reads the
 * same moves (`readAuthorityLine`); a property holds the two to the same
 * answer (tests/core/shell-directory-moves-agreement.property.test.ts).
 */
export function stateGuardLineMoves(command: string, flattened: string, scope: GuardScope): readonly (readonly SegmentMove[])[] {
  const bindings = moveBindingsOf(command, scope);
  return pipeChains(flattened).map((chain) => chain.map((segment) => ({ segment, move: directoryMove(segment, bindings) })));
}

/**
 * Judge every pipe-chain of a flattened guarded line (loom#216: by what each
 * segment can write, not by what it mentions). A line that may rebind a command
 * name trusts no head. Otherwise every segment of an in-scope chain must be a
 * whitelisted helper, a binding, a directory change, or a read whose output
 * redirects all name known, unguarded files. `command` is the line as written,
 * `flattened` the same line with each substitution replaced.
 */
function judgePipeChains(command: string, flattened: string, scope: GuardScope): HookResult {
  if (commandNamesRebound(flattened, scope.budget)) return REBOUND_BLOCK;
  const chains = stateGuardLineMoves(command, flattened, scope);
  // Which chains touch a guarded path, each segment read as the scope test
  // reads it: an engine helper's quoted literal argument is the literal it
  // spells (ADR-0142). Cut from the same line at the same spans, so it is chain
  // for chain the chains above; a chain it has no answer for is judged.
  const inert = inertHelperPatterns(flattened);
  const touchesGuarded = placedPipeChains(flattened)
    .map((chain) => chain.some(({ start, text }) => scope.guardedState(inert.slice(start, start + text.length))));
  const moved = chains.flat().map(({ move }) => move).filter((move) => move.kind !== "stays");
  const movesTowardGuarded = moved.some((move) => mayLeadTowardGuarded(move, scope)) ||
    (moved.length > 0 && PARENT_SEGMENT.test(flattened));
  const facts: LineFacts = {
    everyChainInScope: movesTowardGuarded || chains.some((chain) => chain.some(({ segment }) => bindingNames(segment) !== null)),
    relativeTargetsKnown: moved.length === 0,
  };
  for (const [index, chain] of chains.entries()) {
    // A chain none of whose segments touch a guarded path is out of scope —
    // `npm install && jq . <state>` must not block on the npm segment —
    // unless a binding or a directory change on the line may carry a guarded
    // path there. (Tested quote-collapsed, like every pattern site.)
    if (!facts.everyChainInScope && touchesGuarded[index] === false) continue;
    const refused = chain.find((segmentMove) => !segmentAdmitted(segmentMove, scope, facts));
    if (refused === undefined) continue;
    const texts = chain.map(({ segment }) => segment);
    // Nothing but a binding brought this chain into scope: it names nothing guarded, and no move leads there.
    const bindingAlone = touchesGuarded[index] === false && !movesTowardGuarded;
    const harmless = bindingAlone && !headedForGuarded(texts, flattened, scope);
    return blockFor(texts, refused.segment, harmless ? BINDING_ADVICE : null);
  }
  return { kind: "allow" };
}

/** What a refusal adds where only a binding on the line had the command judged (loom#400). */
const BINDING_ADVICE =
  "It is judged only because this line sets a variable, which could carry a guarded path into it. Write the value out in place of the variable, or run this command in a Bash call of its own.";

/**
 * May a refused chain that names nothing guarded be on its way there all the
 * same? It decides the advice of a refusal, never a verdict: advice for such a
 * command would say how to get past this guard. Yes unless every variable on
 * the line is given one written value, each command of the chain only reads or
 * is one that touches what it names (`touchesWhatItNames`), and each word is
 * plain and leads nowhere near guarded state, both with the values written in and
 * with the variables empty, as a binding that did not run leaves them.
 */
function headedForGuarded(chain: readonly string[], line: string, scope: GuardScope): boolean {
  const values = writtenValues(line, scope);
  if (values === null) return true;
  const readings = [(name: string) => values.get(name), (name: string) => (values.has(name) ? "" : undefined)];
  return chain.some((segment) => !(hasReadOnlyHead(segment, scope.spell) || touchesWhatItNames(segment)) || readings.some((valueOf) =>
    shellWords(segment.replace(/\$(?:\{(\w+)\}|(\w+))/g, (read, braced?: string, bare?: string) => valueOf(braced ?? bare ?? "") ?? read))
      .some((word) => wordLeadsTowardGuarded(word, scope))));
}

/** The value written for each variable the line binds, or null when one may hold anything else. */
function writtenValues(line: string, scope: GuardScope): ReadonlyMap<string, string> | null {
  if (mayBindUnseenName(line)) return null;
  const words = pipeChains(line).flat().filter((segment) => bindingNames(segment) !== null).flatMap(shellWords);
  const values = new Map<string, string>();
  for (const word of words) {
    const [, name = "", value = ""] = /^(\w+)=(.*)$/s.exec(word) ?? [];
    const spelled = scope.spell(value);
    if (name === "" || values.has(name) || isSetByShell(name) || spelled === null) return null;
    values.set(name, spelled);
  }
  return values;
}

/** The commands the advice is for: build and test runs, and writers of the files they name. A package runner counts
 *  only with a form that launches no other program. */
const ADVISED_COMMAND =
  /^(?:npm (?:test|run)|bun (?:test|\S+\.[cm]?[jt]s)|node|nvim|python3|pytest|vitest|tsc|eslint|cargo|go|gradle|make|sed|tee|touch|mkdir)(?: |$)/;

/** Is the program the segment runs, behind any wrapper, one of those? */
function touchesWhatItNames(segment: string): boolean {
  const analyzed = analyzeCommandHead(segment, "head-judgment");
  const command = analyzed && (resolvedCommand(analyzed) ?? analyzed);
  return command !== null && ADVISED_COMMAND.test([command.head, ...command.args].join(" "));
}

/** May this word, or a path fused into it, lead toward guarded state? A word that could be code may. */
function wordLeadsTowardGuarded(word: string, scope: GuardScope): boolean {
  const spelled = scope.spell(word);
  if (spelled === null || /[\s"'`()\\$~]/.test(spelled)) return true;
  return spelled.split(/[^\w./-]+/)
    .flatMap((piece) => [piece, piece.replace(/^-+[A-Za-z]*/, "")])
    .some((piece) => piece !== "" && leadsTowardGuarded(piece, scope));
}

/** May this segment of an in-scope chain, making `move`, run? */
function segmentAdmitted({ segment, move }: SegmentMove, scope: GuardScope, facts: LineFacts): boolean {
  if (segmentInvokesHelper(segment)) {
    // The helper vouches for its own segment (including a redirect of its
    // output into a state file) — but NEVER for a protected-dir write:
    // ledger and machine-definition forgery stay blocked even here, including
    // through a target a binding or a directory change on the line could
    // have aimed there.
    if (!hasOutputRedirect(segment)) return true;
    if (scope.protectedDir(segment)) return false;
    return (!facts.everyChainInScope && facts.relativeTargetsKnown) ||
      redirectsKnownAndUnguarded(segment, facts, scope, scope.protectedDir);
  }
  const names = bindingNames(segment);
  if (names !== null) return names.every((name) => !SHELL_STATE_NAMES.has(name)) && !hasOutputRedirect(segment);
  const command = withoutReservedWords(segment);
  // A move writes nothing; where it leads was judged line-wide (`mayLeadTowardGuarded`).
  const runs = command === "" || isRedirectsOnly(command) || hasReadOnlyHead(command, scope.spell) || changesDirectoryOnly(move);
  return runs && (!hasOutputRedirect(command) || redirectsKnownAndUnguarded(command, facts, scope, scope.guardedState));
}

/**
 * May this move leave the shell (or the command it launches) somewhere a
 * relative path names guarded state without spelling it? Yes unless the move,
 * or the launcher's directory, is placed at a target — not one starting `-`,
 * `+N` or `~…`, not a `..` climb, `.` or `/` — that neither names guarded
 * state nor ends with a leading part of a guarded directory (`.claude`,
 * `/tmp`): from such a target, a write that names nothing guarded writes
 * nothing guarded.
 */
function mayLeadTowardGuarded(move: DirectoryMove, scope: GuardScope): boolean {
  return match(move)
    .with({ kind: "stays" }, () => false)
    .with({ kind: "unknown" }, { kind: "launches", target: null }, () => true)
    .with({ kind: "moves" }, { kind: "launches", target: P.string }, ({ target }) =>
      /^[-+~]/.test(target) || leadsTowardGuarded(target, scope))
    .exhaustive();
}

/** Does `target` name guarded state, a place a relative path reaches it from, or a place the guard cannot tell from one (`.`, `/`, a `..` climb)? */
function leadsTowardGuarded(target: string, scope: GuardScope): boolean {
  const path = lexicalPath(target);
  if (path === "" || path === "/" || path.split("/").includes("..")) return true;
  return scope.guardedState(target) || scope.guardedState(path) || scope.ancestorOfGuarded(path);
}

/**
 * Does every output redirect of the segment write a file whose one static
 * spelling, lexically normalized, `guarded` does not match? A runtime, glob,
 * brace or `~` target, a read-write open and a `>&file` are unknown; a
 * relative target is unknown on a line that changes directory.
 */
function redirectsKnownAndUnguarded(
  segment: string,
  facts: LineFacts,
  { spell }: GuardScope,
  guarded: (text: string) => boolean,
): boolean {
  const targets = outputRedirectTargets(segment);
  if (targets === null) return false;
  return targets.every((word) => {
    const spelled = spell(word);
    if (spelled === null || spelled === "" || spelled.startsWith("~")) return false;
    if (!facts.relativeTargetsKnown && !spelled.startsWith("/")) return false;
    return !guarded(spelled) && !guarded(lexicalPath(spelled));
  });
}
