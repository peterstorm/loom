/**
 * Antigravity CLI (`agy`) agent tool lowering and read-only command confinement
 * for Loom's 5 no-Bash agents (ADR-0233).
 *
 * `agy` 1.6.1 exposes `read_file`, `write_file`, `edit_file`, `run_command`,
 * `ask_question`, and web search (no built-in `grep`/`glob` tools). To avoid
 * shipping any global `mcp_config.json` (which would violate ADR-0232):
 *  - Claude's `Grep` and `Glob` lower to `run_command`.
 *  - The 5 Loom agents whose Claude frontmatter omits `Bash`
 *    (`arch-judge-agent`, `decompose-agent`, `plan-alignment-agent`,
 *    `review-verifier-agent`, `security-critic-agent`) receive `run_command`
 *    strictly confined in Child `PreToolUse` to local read-only inspection
 *    commands (`agyReadOnlyCommandRefusal`).
 *  - Only the 4 interactive agents (`agentRequiresInteractiveTransport`) receive
 *    `ask_question` so `agy`'s TUI bubbles their questions natively.
 *  - `send_message` is deliberately omitted from every rendered Loom agent so
 *    completion always goes through final `PLANNER_RESPONSE` → Child `Stop`
 *    without racing the parent wakeup.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { agentRequiresInteractiveTransport } from "./agent-catalog-projections";
import type { ClaudeAgentTool } from "./agent-tools";
import { frozenSet } from "./frozen";
import type { LoomAgentName } from "./model-profiles";
import { bundles, namesLongOption } from "./option-words";
import { isReadOnlyFilterInvocation } from "./read-only-filters";
import { isReadOnlyGitInvocation } from "./read-only-git";
import { hasUnbalancedQuotes, splitCommandSegmentsWithOps, stripComment, stripEnvPrefix } from "./shell-command";
import { commandName, commandNamesRebound, shellWords } from "./shell-command-head";
import { plainReading } from "./shell-line-lexer";
import { isSpent, literalSpelling, readingBudget, spellingWithin, type ReadingBudget } from "./shell-match-views";
import { CONTINUE, halt, scanUnquoted } from "./shell-quoting";
import { hasOutputRedirect } from "./shell-redirects";
import { findSubstitutions } from "./shell-substitution";
import { extractShellWriteTargets } from "./shell-write-targets";

const CLAUDE_TO_AGY = {
  Read: ["read_file"],
  Write: ["write_file"],
  Edit: ["edit_file"],
  MultiEdit: ["edit_file"],
  Bash: ["run_command"],
  Grep: ["run_command"],
  Glob: ["run_command"],
} as const satisfies Readonly<Record<ClaudeAgentTool, readonly string[]>>;

export type AgyAgentTool = (typeof CLAUDE_TO_AGY)[ClaudeAgentTool][number] | "ask_question";

/**
 * The 5 Loom agents whose Claude frontmatter omits `Bash` (they declare only
 * Read/Grep/Glob[/Write/Edit]). In `agy` they are given `run_command` strictly
 * for local read-only search/list/inspect commands, enforced fail-closed by
 * `agyReadOnlyCommandRefusal`.
 */
export const AGY_READONLY_COMMAND_AGENTS: ReadonlySet<string> = frozenSet([
  "arch-judge-agent",
  "decompose-agent",
  "plan-alignment-agent",
  "review-verifier-agent",
  "security-critic-agent",
]);

export const isAgyReadOnlyCommandAgent = (agent: string): boolean => AGY_READONLY_COMMAND_AGENTS.has(agent);

/** Lower declared Claude agent tools to `agy` tool names, injecting `ask_question` exclusively for interactive agents. */
export function lowerToolsForAgy(
  agent: LoomAgentName,
  declared: readonly ClaudeAgentTool[] | null,
): readonly AgyAgentTool[] {
  const base: readonly ClaudeAgentTool[] = declared ?? ["Read", "Write", "Edit", "Bash", "Grep", "Glob"];
  const tools = new Set<AgyAgentTool>();
  for (const tool of base) {
    for (const mapped of CLAUDE_TO_AGY[tool]) tools.add(mapped);
  }
  if (agentRequiresInteractiveTransport(agent)) tools.add("ask_question");
  return Object.freeze([...tools]);
}

/** Strictly local read-only commands that cannot write files, mutate shell state (`printf -v`, `test -v`), or call external services. */
const STRICT_LOCAL_READONLY_COMMANDS: ReadonlySet<string> = frozenSet([
  "cat", "head", "tail", "wc", "ls", "stat", "basename", "dirname",
  "realpath", "readlink", "pwd", "which", "echo", "true", "false",
  "grep", "egrep", "fgrep", "cut", "tr", "paste", "comm", "diff", "cmp", "jq",
  "nl", "rev", "fold", "fmt", "column", "du", "df",
]);

const UNSAFE_RG_LONG_OPTIONS = ["pre", "pre-glob", "hostname-bin"] as const;
const UNSAFE_GIT_LONG_OPTIONS = ["output", "ext-diff", "open-files-in-pager"] as const;
const UNSAFE_SORT_LONG_OPTIONS = ["output", "temporary-directory", "compress-program"] as const;
const UNSAFE_SORT_SHORT_OPTIONS = ["o", "T"] as const;

function hasUnquotedCompoundSyntax(segment: string): boolean {
  return scanUnquoted<boolean>(segment, 0, (ch) =>
    ch === "(" || ch === ")" || ch === "{" || ch === "}" ? halt(true) : CONTINUE,
  ) === true;
}

/** True when `--` immediately follows a flag or unknown-spelling token, which can consume `--` as a flag value and hide later options. */
function hasFlagBeforeDoubleDash(args: readonly (string | null)[]): boolean {
  for (let i = 1; i < args.length; i++) {
    const prev = args[i - 1];
    if (args[i] === "--" && (prev === null || (prev.startsWith("-") && prev !== "--"))) return true;
  }
  return false;
}

/** Admit `rg` strictly when every argument has one static spelling and no command-executing option appears anywhere. */
function isSafeRipgrep(words: readonly [string, ...string[]], spell: (word: string) => string | null): boolean {
  if (commandName(words[0]) !== "rg") return false;
  const spellings = words.slice(1).map(spell);
  if (spellings.some((word) => word === null)) return false;
  const concrete = spellings as readonly string[];
  return !hasFlagBeforeDoubleDash(concrete)
    && concrete.every((word) => word === "--" || !namesLongOption(word, UNSAFE_RG_LONG_OPTIONS));
}

/** Admit local read-only `git` invocations (excluding network verbs and post-`--` option smuggling, without crashing on post-`--` globs). */
function isStrictLocalReadOnlyGit(words: readonly string[], spell: (word: string) => string | null): boolean {
  const spellings = words.map(spell);
  if (!isReadOnlyGitInvocation(spellings)) return false;
  const args = spellings.slice(1);
  if (hasFlagBeforeDoubleDash(args)) return false;
  if (spellings.includes("fetch") || spellings.includes("ls-remote")) return false;
  if (args.some((word) => word !== null && word !== "--" && namesLongOption(word, UNSAFE_GIT_LONG_OPTIONS))) return false;
  return !(args.includes("grep") && args.some((word) => word !== null && bundles(word, ["O"])));
}

/** Admit `sort`, `uniq`, and `find` via `isReadOnlyFilterInvocation`, scanning past `--` on `sort` to block option smuggling. */
function isStrictLocalReadOnlyFilter(words: readonly string[], spell: (word: string) => string | null): boolean {
  const spellings = words.map(spell);
  if (!isReadOnlyFilterInvocation(spellings)) return false;
  const concrete = spellings as readonly string[];
  if (concrete[0] !== "sort") return true;
  const args = concrete.slice(1);
  return !hasFlagBeforeDoubleDash(args)
    && args.every((word) => word === "--" || (!namesLongOption(word, UNSAFE_SORT_LONG_OPTIONS) && !bundles(word, UNSAFE_SORT_SHORT_OPTIONS)));
}

/** Admit `grep`/`egrep`/`fgrep` or simple local read-only commands when every word has one static spelling. */
function isStrictLocalReadOnlyCommand(words: readonly [string, ...string[]], spell: (word: string) => string | null): boolean {
  const headSpelling = spell(words[0]);
  if (headSpelling === null) return false;
  if (!STRICT_LOCAL_READONLY_COMMANDS.has(headSpelling)) return false;
  return words.slice(1).every((word) => spell(word) !== null);
}

/** Strip benign stderr redirects already cleared by `hasOutputRedirect` (`2>/dev/null`, `2>&1`). */
function stripSafeStderrRedirects(words: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "2>&1" || word === "2>/dev/null") continue;
    if (word === "2>" && words[i + 1] === "/dev/null") {
      i++;
      continue;
    }
    out.push(word);
  }
  return out;
}

function isReadOnlySegment(rawSegment: string, budget: ReadingBudget): boolean {
  const text = stripComment(rawSegment).trim();
  if (text === "") return true;
  if (hasUnbalancedQuotes(text) || hasUnquotedCompoundSyntax(text)) return false;
  if (hasOutputRedirect(text)) return false;
  // Refuse any environment variable prefix (`PATH=...`, `LD_PRELOAD=...`, `RIPGREP_CONFIG_PATH=...`, etc.).
  if (stripEnvPrefix(text) !== text) return false;
  const [head, ...rest] = stripSafeStderrRedirects(shellWords(text));
  if (head === undefined) return false;
  const words: readonly [string, ...string[]] = [head, ...rest];
  const staticSpell = spellingWithin(budget);
  const spell = (word: string): string | null => literalSpelling(word) ?? staticSpell(word);
  return isStrictLocalReadOnlyCommand(words, spell)
    || isStrictLocalReadOnlyFilter(words, spell)
    || isStrictLocalReadOnlyGit(words, spell)
    || isSafeRipgrep(words, spell);
}

/**
 * Why a `run_command` call by one of `AGY_READONLY_COMMAND_AGENTS` is refused,
 * or `null` when every segment is proven strictly local and read-only.
 *
 * Fail closed on: empty/unparseable commands, unbalanced quotes, compound/subshell
 * syntax (`(`, `)`, `{`, `}`), command/process/nofork substitutions on both raw and
 * `plainReading` views, command-name rebinding, environment prefixes, background `&`,
 * output file redirects (allowing quote-aware `2>/dev/null` and `2>&1`), budget
 * exhaustion, or any command outside the strict local read-only allowlist.
 */
export function agyReadOnlyCommandRefusal(agent: string, command: string): string | null {
  if (!isAgyReadOnlyCommandAgent(agent)) return null;
  const trimmed = command.trim();
  if (trimmed === "") return `BLOCKED: ${agent} may run only read-only search/inspect commands (empty command refused)`;
  if (hasUnbalancedQuotes(trimmed)) {
    return `BLOCKED: ${agent} may run only read-only search/inspect commands (unbalanced quotes refused)`;
  }
  const plain = plainReading(trimmed);
  if (plain.kind !== "readable") {
    return `BLOCKED: ${agent} may run only read-only search/inspect commands (command could not be parsed safely)`;
  }
  const budget = readingBudget();
  for (const reading of [trimmed, plain.text]) {
    if (commandNamesRebound(reading, budget)) {
      return `BLOCKED: ${agent} may run only read-only search/inspect commands (command rebinding is forbidden)`;
    }
    const subs = findSubstitutions(reading);
    if (subs.unclosed || subs.pieces.some((piece) => piece.kind === "substitution")) {
      return `BLOCKED: ${agent} may run only read-only search/inspect commands (command/process substitutions are forbidden)`;
    }
    if (extractShellWriteTargets(reading).length > 0) {
      return `BLOCKED: ${agent} may run only read-only search/inspect commands (output redirection and file writes are forbidden)`;
    }
    const segments = splitCommandSegmentsWithOps(reading);
    for (const seg of segments) {
      if (seg.opBefore === "&") {
        return `BLOCKED: ${agent} may run only read-only search/inspect commands (background execution "&" is forbidden)`;
      }
      if (hasOutputRedirect(seg.text)) {
        return `BLOCKED: ${agent} may run only read-only search/inspect commands (output redirection and file writes are forbidden)`;
      }
      if (!isReadOnlySegment(seg.text, budget) || isSpent(budget)) {
        return `BLOCKED: ${agent} is a read-only agent without general Bash access; only local read-only search/inspect commands (grep, rg, find, ls, cat, head, tail, git status/diff/log/show, jq, etc.) are permitted`;
      }
    }
  }
  return null;
}
