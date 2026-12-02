/**
 * The one move resolver (loom#286 item 2, ADR-0120): where one simple command
 * sends the directory its line's relative paths resolve in. Both Bash guards
 * read every directory change through `directoryMove` — the state-file guard
 * to decide which chains a move puts in scope, the subagent authority guard
 * to walk where each segment runs — so a spelling one guard follows the other
 * follows too.
 *
 * A segment moves when its command, as the head walker resolves it behind
 * reserved words, group and subshell openers, assignment prefixes, quotes and
 * backslashes, is:
 *
 *  - `cd`, `pushd` or `popd`, also behind `builtin` or `command` (they run the
 *    builtin in this shell): the builtin moves the shell (`builtin`), or only
 *    edits the directory stack (`pushd -n`: `stack`). Such a segment writes
 *    nothing (`changesDirectoryOnly`);
 *  - a literal `eval` whose text makes one move, or the `time` keyword or a
 *    runner option (`command -p`) in front of the builtin: the shell moves,
 *    through a command that runs other text too (`indirect`);
 *  - a launcher's directory option (`env -C DIR`, `sudo -D DIR`): only the
 *    command it launches runs there (`launcher`).
 *
 * A move resolves to a target only when it has exactly one operand with one
 * static spelling (the caller's `spell`), `~` resolved against a known home and
 * a leading `$PWD` read as `.` while the line cannot set it. Everything else —
 * `popd`, `cd -`, a stack rotation, an option that changes how the target
 * resolves, a runtime-built or globbed operand, several operands, an assignment
 * prefix that may steer the builtin, an `eval` of runtime text or of text that
 * does more than move — is `unknown`: never a guess. A command that runs the
 * builtin in another process (`sudo cd`, `env cd`, `nohup cd`, `exec cd`, a
 * loop header binding the name `cd`) moves nothing and `stays`.
 *
 * Where a move leads from where the shell is (the search path, the separators,
 * subshells) is each guard's own question; what the move IS is answered here.
 * Pure.
 */

import { match } from "ts-pattern";
import {
  analyzeCommandHead,
  commandName,
  loopHeader,
  MAX_EVAL_DEPTH,
  mayBindUnseenName,
  mayRebind,
  pipeChains,
  resolvedInterpreter,
  shellWords,
  unquote,
  withoutReservedWords,
} from "./shell-command-head";
import { hasRuntimePart, staticSpelling } from "./shell-match-views";
import { wordParts } from "./shell-word-parts";

/** How a move is made, which decides what it moves and whether the segment does anything else. */
export type MoveVia =
  /** `cd`, `pushd` or `popd` is the segment's command: the shell moves, and nothing is written. */
  | "builtin"
  /** `pushd -n`: the shell stays; only the directory stack changes, so a later `popd` may land on the target. */
  | "stack"
  /** An `eval` of a move, or `time`/a runner option in front of the builtin: the shell moves, through a command that may do more. */
  | "indirect"
  /** `env -C DIR`, `sudo -D DIR`: the shell stays; only the launched command runs in the target. */
  | "launcher";

/**
 * Where one simple command sends the directory relative paths resolve in:
 * nowhere (`stays`), a target with one static spelling (`moves`), or a
 * destination the guard cannot place (`unknown`). `operand` is the word the
 * target is spelled from, as the command wrote it (one layer of quotes off),
 * or null when the move has none (`cd` alone, `popd`, an `eval` of runtime text).
 */
export type DirectoryMove =
  | Readonly<{ kind: "stays" }>
  | Readonly<{ kind: "moves"; via: MoveVia; target: string; operand: string | null }>
  | Readonly<{ kind: "unknown"; via: MoveVia; operand: string | null }>;

/**
 * What a guard knows about the values a move's operand may read:
 * - `home`: the directory `~` expands to, or null when unknown;
 * - `spell`: a word's one static spelling — with any variable whose one value
 *   the guard knows in place — or null;
 * - `workingDirectoryKnown`: the line cannot set `PWD`, so a leading `$PWD` names
 *   where the shell already is (`mayRebindWorkingDirectory`).
 */
export type MoveBindings = Readonly<{
  home: string | null;
  spell: (word: string) => string | null;
  workingDirectoryKnown: boolean;
}>;

export const STAYS: DirectoryMove = Object.freeze({ kind: "stays" });

/** A guard that knows no value: no home, each word's static spelling alone, `$PWD` never read as `.`. */
export const NO_MOVE_BINDINGS: MoveBindings = Object.freeze({ home: null, spell: staticSpelling, workingDirectoryKnown: false });

/** The builtins that move the shell to another directory. */
const MOVE_BUILTINS: ReadonlySet<string> = new Set(["cd", "pushd", "popd"]);

/** Builtins that run the builtin they name in this shell (`builtin cd`, `command cd`). */
const IN_SHELL_RUNNERS: ReadonlySet<string> = new Set(["builtin", "command"]);

/** Words in front of a command that may still run it in this shell: a runner
 *  with an option (`command -p cd`), or the `time` keyword. */
const MAY_RUN_IN_SHELL: ReadonlySet<string> = new Set([...IN_SHELL_RUNNERS, "time"]);

/** The variable bash keeps naming the directory the shell is in. */
export const WORKING_DIRECTORY_VARIABLE = "PWD";

/** An operand that starts by reading `$PWD` (`$PWD/sub`, `"$PWD"/sub`). */
const PWD_LEAD = /^("?)\$(?:\{PWD\}|PWD(?![A-Za-z0-9_]))/;

/**
 * May `line` set `PWD`, so that `$PWD` no longer names where the shell is? Any
 * mention but a plain read, and any line that may bind a name it does not
 * spell (`read "$n"`, `eval`, a sourced file).
 */
export const mayRebindWorkingDirectory = (line: string): boolean =>
  mayBindUnseenName(line) || mayRebind(line, WORKING_DIRECTORY_VARIABLE);

/**
 * The directory one operand word names: its one static spelling, `~` and
 * `~/…` resolved against a known home, a leading `$PWD` read as `.` when the
 * line cannot set it; null for `-` (the previous directory), `~user`, `~` with
 * no known home, or a word with no one static spelling or with text the guard
 * did not read (a word tag).
 */
export function moveTarget(operand: string, bindings: MoveBindings): string | null {
  const written = bindings.workingDirectoryKnown ? operand.replace(PWD_LEAD, "$1.") : operand;
  const spelled = bindings.spell(written);
  return spelled === null || holdsUnreadText(spelled) ? null : homeResolved(spelled, bindings.home);
}

/**
 * One directory an unplaced move may land in, from one spelling of its
 * operand: `~` and `~/…` resolved against a known home, and a word tag read as
 * the character it is. A landing is never the only place the move may go, so
 * reading a tag as text only adds one: a tag character typed on the line
 * (ADR-0117) still lands where the same word with any other character would.
 * Null for `-`, `~user`, `~` with no known home, or a part built at runtime.
 */
export const landingOf = (spelling: string, home: string | null): string | null =>
  hasRuntimePart(spelling) ? null : homeResolved(spelling, home);

/** A spelled operand with `~` resolved; null for `-`, `~user` or `~` with no known home. */
function homeResolved(spelled: string, home: string | null): string | null {
  if (spelled === "-") return null;
  if (spelled === "~" || spelled.startsWith("~/")) return home === null ? null : `${home}${spelled.slice(1)}`;
  return spelled.startsWith("~") ? null : spelled;
}

/** The move one simple command makes. */
export function directoryMove(segment: string, bindings: MoveBindings): DirectoryMove {
  return moveAt(segment, bindings, 0);
}

/** Does the segment do nothing but change directory (or the stack)? Such a
 *  segment writes no file: a guard may admit it, and judge where it leads. */
export const changesDirectoryOnly = (move: DirectoryMove): boolean =>
  match(move)
    .with({ kind: "stays" }, () => false)
    .with({ kind: "moves" }, { kind: "unknown" }, ({ via }) => via === "builtin" || via === "stack")
    .exhaustive();

const unknown = (via: MoveVia, operand: string | null): DirectoryMove => ({ kind: "unknown", via, operand });

/** Does `text` hold anything the guard does not read as written: a part built
 *  at runtime, or a word tag standing for text the guard replaced (a
 *  substitution's output, a quoted `cat` heredoc)? */
const holdsUnreadText = (text: string): boolean =>
  hasRuntimePart(text) || !wordParts(text).every((part) => part.kind === "literal");

/** A move that goes somewhere, placed or not. */
type Move = Exclude<DirectoryMove, { kind: "stays" }>;
const isMove = (move: DirectoryMove): move is Move => move.kind !== "stays";

function moveAt(segment: string, bindings: MoveBindings, depth: number): DirectoryMove {
  if (depth > MAX_EVAL_DEPTH) return unknown("indirect", null);
  const analyzed = analyzeCommandHead(segment);
  // A loop header binds its name (`for cd in …`); it runs nothing.
  if (analyzed === null || loopHeader(shellWords(withoutReservedWords(segment))) !== null) return STAYS;
  // The words as written: an operand is spelled once, from what bash reads.
  let head = analyzed.head;
  let args = analyzed.written;
  while (IN_SHELL_RUNNERS.has(head) && args.length > 0 && !unquote(args[0] as string).startsWith("-")) {
    head = commandName(args[0] as string);
    args = args.slice(1);
  }
  // `command -v cd` / `command -V cd` describes the command; it runs nothing.
  if (head === "command" && /^-[A-Za-z]*[vV]/.test(unquote(args[0] ?? ""))) return STAYS;
  if (MOVE_BUILTINS.has(head)) return builtinMove(head, args, analyzed.prefixed, bindings);
  if (head === "eval") return evalMove(args.map(unquote), bindings, depth);
  return launchedMove(head, args, bindings, depth);
}

/**
 * `cd`, `pushd` or `popd` as the segment's command. Options end at `--` or the
 * first operand; `-L` is the default, `pushd -n` only edits the stack, and
 * every other option (`-P` resolves `..` physically, `-e`, `-@`) moves where the
 * guard cannot follow. An assignment prefix may steer the builtin (`CDPATH=…`,
 * `HOME=…`), so the move is unknown.
 */
function builtinMove(head: string, written: readonly string[], prefixed: boolean, bindings: MoveBindings): DirectoryMove {
  if (head === "popd") return unknown("builtin", null);
  const args = written.map(unquote);
  let index = 0;
  const options: string[] = [];
  for (; index < args.length && /^-./.test(args[index] as string) && !/^-\d+$/.test(args[index] as string); index++) {
    if (args[index] === "--") { index++; break; }
    options.push(args[index] as string);
  }
  const operands = written.slice(index);
  const via: MoveVia = head === "pushd" && options.some((option) => /^-[A-Za-z]*n/.test(option)) ? "stack" : "builtin";
  const operand = operands[0] ?? null;
  // `pushd` alone swaps the stack's top two; `pushd +N`/`-N` rotates it: no word names where it lands.
  if (head === "pushd" && (operand === null || /^[+-]\d+$/.test(unquote(operand)))) return unknown(via, null);
  const unplaced = prefixed || operands.length > 1 || (via === "builtin" && options.some((option) => option !== "-L"));
  if (unplaced) return unknown(via, operand);
  const target = moveTarget(operand ?? "~", bindings);
  return target === null ? unknown(via, operand) : { kind: "moves", via, target, operand };
}

/**
 * An `eval`: its text is parsed as a line of its own. Text that moves nothing
 * stays; text that is exactly one move of the builtin is that move, made
 * indirectly, and placed only when the text holds nothing built at runtime (a
 * runtime part may add words or separators once bash reads it); a command name
 * built at runtime may be a move; anything else that moves is unknown.
 */
function evalMove(args: readonly string[], bindings: MoveBindings, depth: number): DirectoryMove {
  const program = args.join(" ");
  const segments = pipeChains(program).flat();
  const runtimeHead = segments.some((segment) => {
    const analyzed = analyzeCommandHead(segment);
    return analyzed !== null && holdsUnreadText(analyzed.head);
  });
  if (runtimeHead) return unknown("indirect", null);
  const moved = segments.map((segment) => moveAt(segment, bindings, depth + 1)).filter(isMove);
  const only = moved.length === 1 ? moved[0] : undefined;
  if (only === undefined) return moved.length === 0 ? STAYS : unknown("indirect", null);
  const alone = segments.length === 1 && !holdsUnreadText(program);
  // A launcher's directory reaches only the command it launches, wherever the text is run.
  if (alone && only.via === "launcher") return only;
  if (alone && only.kind === "moves" && (only.via === "builtin" || only.via === "indirect")) {
    return { kind: "moves", via: "indirect", target: only.target, operand: only.operand };
  }
  return unknown("indirect", only.operand);
}

/**
 * A command that is neither the builtin nor `eval`, resolved through its
 * wrapper chain. The builtin or `eval` behind `time` or a runner option may
 * still run in this shell: unknown, keeping the operand the move it fronts
 * names, so a guard still knows where it may land; behind any other launcher
 * it runs in another process and moves nothing. A launcher's directory option
 * runs the launched command in its target.
 */
function launchedMove(head: string, args: readonly string[], bindings: MoveBindings, depth: number): DirectoryMove {
  const resolved = resolvedInterpreter(head, args);
  if (resolved === null) return STAYS;
  if (MOVE_BUILTINS.has(resolved.head) || resolved.head === "eval") {
    if (!MAY_RUN_IN_SHELL.has(head)) return STAYS;
    const fronted = resolved.head === "eval"
      ? evalMove(resolved.args.map(unquote), bindings, depth)
      : builtinMove(resolved.head, resolved.args, false, bindings);
    return unknown("indirect", isMove(fronted) ? fronted.operand : null);
  }
  const [directory, ...more] = resolved.directories;
  if (directory === undefined) return STAYS;
  if (directory === null || more.length > 0) return unknown("launcher", directory);
  const target = moveTarget(directory, bindings);
  return target === null ? unknown("launcher", directory) : { kind: "moves", via: "launcher", target, operand: directory };
}
