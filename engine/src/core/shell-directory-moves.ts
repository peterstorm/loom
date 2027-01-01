/**
 * The one move resolver (loom#286 item 2, ADR-0120): where one simple command
 * sends the directory its line's relative paths resolve in. Both Bash guards
 * read every directory change through it — the state-file guard to decide
 * which chains a move puts in scope, the subagent authority guard to walk where
 * each segment runs — so a spelling one guard follows the other follows too.
 *
 * A move is read in two steps:
 *
 *  - `writtenMove(segment)`: what the command's words say, before any value is
 *    known. It is read once per segment; the operand and whether any value
 *    could place it never depend on what a guard knows.
 *  - `placedMove(written, bindings)`: where it leads, given what a guard knows
 *    (`MoveBindings`). `directoryMove` is the two in one.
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
 *  - a launcher's directory option (`env -C DIR`, `sudo -D DIR`): the shell
 *    stays, and only the command it launches runs there (`launches`).
 *
 * A move resolves to a target only when it has exactly one operand with one
 * static spelling (the caller's `spell`), `~` resolved against a known home and
 * a leading `$PWD` read as `.` while the line cannot set it. Everything else —
 * `popd`, `cd -`, a stack rotation, an option that changes how the target
 * resolves, a runtime-built or globbed operand, several operands, an assignment
 * prefix that may steer the builtin, an `eval` of runtime text or of text that
 * does more than move — is unplaced: never a guess. A command that runs the
 * builtin in another process (`sudo cd`, `env cd`, `nohup cd`, `exec cd`, a
 * loop header binding the name `cd`) moves nothing and stays.
 *
 * Where a move leads from where the shell is (the search path, the separators,
 * subshells) is each guard's own question; what the move IS is answered here.
 * Pure.
 */

import { match, P } from "ts-pattern";
import {
  analyzeCommandHead,
  calledCommand,
  evaluatedWords,
  loopHeader,
  MAX_EVAL_DEPTH,
  mayBindUnseenName,
  mayRebind,
  pipeChains,
  resolvedCommand,
  shellWords,
  unquote,
  withoutQuotes,
  withoutReservedWords,
  type CutCommand,
} from "./shell-command-head";
import { hasRuntimePart, staticSpelling } from "./shell-match-views";
import { holdsAnyTag } from "./shell-word-parts";

/** How the builtin is reached, which decides what it moves and whether the segment does anything else. */
export type MoveVia =
  /** `cd`, `pushd` or `popd` is the segment's command: the shell moves, and nothing is written. */
  | "builtin"
  /** `pushd -n`: the shell stays; only the directory stack changes, so a later `popd` may land on the target. */
  | "stack"
  /** An `eval` of a move, or `time`/a runner option in front of the builtin: the shell moves, through a command that may do more. */
  | "indirect";

/** The command does nothing to where relative paths resolve. */
type Stays = Readonly<{ kind: "stays" }>;

/** A launcher's directory option word, as written, and whether a value may
 *  place it: none when the guard cannot read one (an option cluster such as
 *  `-iC`, a value fused into a quoted option word). */
type LauncherOperand = Readonly<{ operand: string; placeable: boolean }> | Readonly<{ operand: null; placeable: false }>;

/**
 * A simple command's move as its words write it, before any value is known
 * (`writtenMove`). `operand` is the word the target is spelled from, as the
 * command wrote it — quotes included — or null when the move has none (`cd`
 * alone, `popd`, an `eval` of runtime text). `placeable`: a value the guard
 * knows may place the move — at its operand's one spelling, or at home for `cd`
 * alone. False when none could: `popd`, `cd -P`, an assignment prefix, several
 * operands, `time cd`, an `eval` of more than one move or of runtime text.
 *
 * - `stays`: the command moves nothing;
 * - `shell`: the move is the shell's own, of its directory or of its directory
 *   stack (`pushd -n`), made `via` one way;
 * - `launcher`: a launcher's directory option runs the launched command there,
 *   in another process.
 */
export type WrittenMove =
  | Stays
  | Readonly<{ kind: "shell"; via: MoveVia; operand: string | null; placeable: boolean }>
  | (Readonly<{ kind: "launcher" }> & LauncherOperand);

/** A launcher's directory as placed: its target, or null when the guard
 *  cannot place it; always null when the option names no word. */
type LauncherDirectory = Readonly<{ operand: string; target: string | null }> | Readonly<{ operand: null; target: null }>;

/**
 * Where one simple command sends the directory relative paths resolve in, as
 * one guard reads it (`placedMove`). `operand` is the word as written, quotes
 * included, exactly as in its `WrittenMove`; each guard spells it with what it
 * knows (`MoveBindings`).
 *
 * - `stays`: nowhere;
 * - `moves`: the builtin moves the shell, or its stack, to a target with one
 *   static spelling;
 * - `unknown`: the builtin moves where the guard cannot place;
 * - `launches`: the shell stays, and the launched command runs in the target
 *   (null when the guard cannot place it). No reader can take it for a move of
 *   the shell.
 */
export type DirectoryMove =
  | Stays
  | Readonly<{ kind: "moves"; via: MoveVia; target: string; operand: string | null }>
  | Readonly<{ kind: "unknown"; via: MoveVia; operand: string | null }>
  | (Readonly<{ kind: "launches" }> & LauncherDirectory);

/**
 * One segment of a line and the move it makes, as one guard reads the line:
 * the unit each guard's reading of a line's moves is made of, so the two
 * guards' readings can be held to the same answer
 * (tests/core/shell-directory-moves-agreement.property.test.ts).
 */
export type SegmentMove = Readonly<{ segment: string; move: DirectoryMove }>;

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

export const STAYS: Stays = Object.freeze({ kind: "stays" });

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

/** `path` with a leading `$PWD` read as `.`: relative to wherever the shell is. */
export const fromWorkingDirectory = (path: string): string => path.replace(PWD_LEAD, "$1.");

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
  const written = bindings.workingDirectoryKnown ? fromWorkingDirectory(operand) : operand;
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

/** The move one simple command makes, as a guard knowing `bindings` reads it. */
export const directoryMove = (segment: string, bindings: MoveBindings): DirectoryMove =>
  placedMove(writtenMove(segment), bindings);

/** The move one simple command's words write. */
export const writtenMove = (segment: string): WrittenMove => writtenAt(segment, 0);

/** Where a written move leads, as a guard knowing `bindings` reads it. */
export function placedMove(move: WrittenMove, bindings: MoveBindings): DirectoryMove {
  return match(move)
    .returnType<DirectoryMove>()
    .with({ kind: "stays" }, () => STAYS)
    .with({ kind: "shell" }, ({ via, operand, placeable }) => {
      const target = placeable ? moveTarget(operand ?? "~", bindings) : null;
      return target === null ? { kind: "unknown", via, operand } : { kind: "moves", via, target, operand };
    })
    .with({ kind: "launcher", operand: P.string }, ({ operand, placeable }) =>
      ({ kind: "launches", operand, target: placeable ? moveTarget(operand, bindings) : null }))
    .with({ kind: "launcher", operand: null }, () => ({ kind: "launches", operand: null, target: null }))
    .exhaustive();
}

/** Does the segment do nothing but change directory (or the stack)? Such a
 *  segment writes no file: a guard may admit it, and judge where it leads. */
export const changesDirectoryOnly = (move: DirectoryMove): boolean =>
  match(move)
    .with({ kind: "stays" }, { kind: "launches" }, () => false)
    .with({ kind: "moves" }, { kind: "unknown" }, ({ via }) => via === "builtin" || via === "stack")
    .exhaustive();

const shell = (via: MoveVia, operand: string | null, placeable: boolean): WrittenMove =>
  ({ kind: "shell", via, operand, placeable });

/** Does `text` hold anything the guard does not read as written: a part built
 *  at runtime, or a word tag standing for text the guard replaced (a
 *  substitution's output, a quoted `cat` heredoc)? */
const holdsUnreadText = (text: string): boolean => hasRuntimePart(text) || holdsAnyTag(text);

/** A move that goes somewhere, placed or not. */
type Move = Exclude<WrittenMove, Stays>;
const isMove = (move: WrittenMove): move is Move => move.kind !== "stays";

/** A command's words as a move reads them: as written, cut as bash cuts them. */
type MoveCommand = CutCommand<"as-bash-splits">;

function writtenAt(segment: string, depth: number): WrittenMove {
  if (depth > MAX_EVAL_DEPTH) return shell("indirect", null, false);
  // A function body's first command stands behind its definition (`f() { cd …`), wherever the function is called.
  const body = calledCommand(segment);
  const analyzed = analyzeCommandHead(body, "as-bash-splits");
  // A loop header binds its name (`for cd in …`); it runs nothing.
  if (analyzed === null || loopHeader(shellWords(withoutReservedWords(body))) !== null) return STAYS;
  let command: MoveCommand = analyzed;
  for (let first = command.args[0]; IN_SHELL_RUNNERS.has(command.head) && first !== undefined && !unquote(first).startsWith("-"); first = command.args[0]) {
    command = { cut: command.cut, head: withoutQuotes(first), args: command.args.slice(1) };
  }
  // `command -v cd` / `command -V cd` describes the command; it runs nothing.
  if (command.head === "command" && /^-[A-Za-z]*[vV]/.test(unquote(command.args[0] ?? ""))) return STAYS;
  if (MOVE_BUILTINS.has(command.head)) return builtinMove(command, analyzed.prefixed);
  if (command.head === "eval") return evalMove(command.args, depth);
  return launchedMove(command, depth);
}

/**
 * `cd`, `pushd` or `popd` as the segment's command. Options end at `--` or the
 * first operand; `-L` is the default, `pushd -n` only edits the stack, and
 * every other option (`-P` resolves `..` physically, `-e`, `-@`) moves where the
 * guard cannot follow. An assignment prefix may steer the builtin (`CDPATH=…`,
 * `HOME=…`), so no value places the move.
 */
function builtinMove({ head, args: written }: MoveCommand, prefixed: boolean): WrittenMove {
  if (head === "popd") return shell("builtin", null, false);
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
  if (head === "pushd" && (operand === null || /^[+-]\d+$/.test(unquote(operand)))) return shell(via, null, false);
  const unplaced = prefixed || operands.length > 1 || (via === "builtin" && options.some((option) => option !== "-L"));
  return shell(via, operand, !unplaced);
}

/**
 * An `eval`: its text is parsed as a line of its own. Text that moves nothing
 * stays; text that is exactly one move of the builtin is that move, made
 * indirectly, and placeable only when the text holds nothing built at runtime
 * (a runtime part may add words or separators once bash reads it); a command
 * name built at runtime may be a move; anything else that moves is unplaced.
 */
function evalMove(words: readonly string[], depth: number): WrittenMove {
  const program = evaluatedWords(words).map(unquote).join(" ");
  const segments = pipeChains(program).flat();
  const runtimeHead = segments.some((segment) => {
    const analyzed = analyzeCommandHead(segment, "as-bash-splits");
    return analyzed !== null && holdsUnreadText(analyzed.head);
  });
  if (runtimeHead) return shell("indirect", null, false);
  const moved = segments.map((segment) => writtenAt(segment, depth + 1)).filter(isMove);
  const only = moved.length === 1 ? moved[0] : undefined;
  if (only === undefined) return moved.length === 0 ? STAYS : shell("indirect", null, false);
  const alone = segments.length === 1 && !holdsUnreadText(program);
  // A launcher's directory reaches only the command it launches, wherever the text is run.
  if (alone && only.kind === "launcher") return only;
  // Only a move of the working directory itself is placed through `eval`; a stack edit is not.
  const movesWorkingDirectory = only.kind === "shell" && (only.via === "builtin" || only.via === "indirect");
  return shell("indirect", only.operand, alone && movesWorkingDirectory && only.placeable);
}

/**
 * A command that is neither the builtin nor `eval`, resolved through its
 * wrapper chain with its words in the same cut (`resolvedCommand`). The
 * builtin or `eval` behind `time` or a runner option may still run in this
 * shell: unplaced, keeping the operand the move it fronts names, so a guard
 * still knows where it may land; behind any other launcher it runs in another
 * process and moves nothing. A launcher's directory option runs the launched
 * command in its directory: placeable when it is the chain's one directory.
 */
function launchedMove(command: MoveCommand, depth: number): WrittenMove {
  const resolved = resolvedCommand(command);
  if (resolved === null) return STAYS;
  if (MOVE_BUILTINS.has(resolved.head) || resolved.head === "eval") {
    if (!MAY_RUN_IN_SHELL.has(command.head)) return STAYS;
    const fronted = resolved.head === "eval" ? evalMove(resolved.args, depth) : builtinMove(resolved, false);
    return shell("indirect", isMove(fronted) ? fronted.operand : null, false);
  }
  const [directory, ...more] = resolved.directories;
  if (directory === undefined) return STAYS;
  return directory === null
    ? { kind: "launcher", operand: null, placeable: false }
    : { kind: "launcher", operand: directory, placeable: more.length === 0 };
}
