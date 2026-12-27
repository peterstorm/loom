/**
 * The values a flat line binds, followed into the segments that read them
 * (loom#400, ADR-0205).
 *
 * `T=/tmp/s; npm test > $T/out` runs what `npm test > /tmp/s/out` runs, but
 * only while nothing else can change what `$T` holds or what a segment is
 * given. `followedValues` proves that for a whole line and hands back a reader
 * of its segments with the values written in; it is null for every line it
 * cannot prove it for, so a guard keeps judging such a line as it stands.
 *
 * A line is followed when:
 *
 *  - its bindings lead it, each run in this shell and whatever came before it,
 *    so every value is held from the first command on (`T=/tmp/s & …` and
 *    `… && T=/tmp/s` bind nothing a later segment can count on);
 *  - every binding is `NAME=value`, each name bound once, each value one plain
 *    literal (no expansion, glob, escape, blank or `~`) the caller accepts;
 *  - the rest is a flat list of simple commands: no group, subshell, condition,
 *    loop, coprocess or here-document;
 *  - no segment mentions a bound name, however quoted, other than by reading it
 *    plainly (`$NAME`, `${NAME}`), reads anything through another `${…}`, or
 *    runs a builtin that carries something unseen to a later one.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import {
  analyzeCommandHead,
  bindingNames,
  commandWords,
  mayRebind,
  resolvedCommand,
  shellWords,
  withoutReservedWords,
  type PlacedSegment,
} from "./shell-command-head";
import type { SegmentOp } from "./shell-command";
import { staticSpelling } from "./shell-match-views";
import { CONTINUE, lexShellQuotes } from "./shell-quoting";

/** A segment's words with every value written in and their quotes gone, or null when one has no single static spelling. */
export type FollowedReading = (segment: string) => readonly string[] | null;

/** `NAME=value` with a value of plain characters, bare or in one pair of quotes. */
const PLAIN_BINDING = /^(\w+)=(["']?)([\w.,:/@%+=-]*)\2$/;

/** Builtins that bind a name they are given, in a spelling the line may not show, and `exec`, which moves the shell's own descriptors. */
const CARRYING_BUILTINS: ReadonlySet<string> = new Set([
  "printf", "exec", "eval", "read", "declare", "typeset", "local", "export", "readonly", "let", "getopts", "unset",
]);

/** What makes a segment part of a compound command, or a process later segments can talk to. */
const COMPOUND_WORDS: ReadonlySet<string> = new Set(["(", ")", "{", "}", "coproc"]);

/** The separators after which a binding has run, in this shell, before what follows: an assignment of a literal does not fail. */
const HOLDS_AFTER: ReadonlySet<SegmentOp | null> = new Set<SegmentOp | null>([";", "&&"]);

/** A line cut into the bindings that lead it and the commands after them. */
type LedLine = Readonly<{ bindings: readonly string[]; commands: readonly string[] }>;

/** The line's bindings and commands, or null when a binding stands anywhere it may not have run by the first command. */
function ledByBindings(segments: readonly PlacedSegment[]): LedLine | null {
  const binds = ({ text }: PlacedSegment): boolean => bindingNames(text) !== null;
  const first = segments.findIndex((segment) => !binds(segment));
  const [bindings, commands] = [segments.slice(0, first), segments.slice(first)];
  if (commands.some(binds) || !bindings.every(({ opAfter }) => HOLDS_AFTER.has(opAfter))) return null;
  return { bindings: bindings.map(({ text }) => text), commands: commands.map(({ text }) => text) };
}

/** The value each name is bound to, or null when a binding is not plain, not accepted, or not its name's only one. */
function plainValues(bindings: readonly string[], accepts: (value: string) => boolean): ReadonlyMap<string, string> | null {
  const values = new Map<string, string>();
  for (const word of bindings.flatMap(shellWords)) {
    const plain = PLAIN_BINDING.exec(word);
    if (plain === null) return null;
    const [, name, , value] = plain;
    if (values.has(name) || !accepts(value)) return null;
    values.set(name, value);
  }
  return values;
}

/**
 * `text` with each plain read of a name in `values` replaced by its value. A
 * `$` this shell does not expand (`'$T'`, `\$T`) stays as written: a program
 * given that text reads its own `$T`, which need not hold the value.
 */
function withValues(text: string, values: ReadonlyMap<string, string>): string {
  const expanded = new Set<number>();
  lexShellQuotes(text, 0, (token) => {
    if (token.kind === "text" && token.quote !== "'") expanded.add(token.index);
    return CONTINUE;
  });
  return text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (read, braced: string | undefined, bare: string | undefined, index: number) =>
    (expanded.has(index) ? values.get(braced ?? bare ?? "") : undefined) ?? read);
}

/** Is the segment one simple command, with nothing of a compound around it? */
const isSimpleCommand = (segment: string): boolean =>
  withoutReservedWords(segment) === segment && !commandWords(segment).some((word) => COMPOUND_WORDS.has(word));

/** Does the segment, itself or behind a wrapper, run a builtin that carries something unseen to a later segment? */
function runsCarryingBuiltin(segment: string): boolean {
  const analyzed = analyzeCommandHead(segment, "head-judgment");
  return analyzed !== null && [analyzed, resolvedCommand(analyzed)].some((command) => command !== null && CARRYING_BUILTINS.has(command.head));
}

/** The words of `text`, each in its one static spelling, or null when one has none. */
function staticWords(text: string): readonly string[] | null {
  const spelled = shellWords(text).map(staticSpelling);
  return spelled.every((word) => word !== null) ? spelled : null;
}

/**
 * The reader of a line's segments with its values written in, or null when the
 * line is not followed. `line` is the text the segments were cut from, and
 * `accepts` the caller's judgment of one value.
 */
export function followedValues(line: string, segments: readonly PlacedSegment[], accepts: (value: string) => boolean): FollowedReading | null {
  const led = line.includes("<<") ? null : ledByBindings(segments);
  const values = led === null ? null : plainValues(led.bindings, accepts);
  if (led === null || values === null) return null;
  const follows = led.commands.every((segment) => {
    const read = withValues(segment, values);
    // Quotes and escapes inside a name do not hide it from the builtin that is given it.
    const unquoted = read.replace(/['"\\]/g, "");
    return !read.includes("${") && isSimpleCommand(read) && !runsCarryingBuiltin(read) &&
      [...values.keys()].every((name) => !mayRebind(unquoted, name));
  });
  return follows ? (segment) => staticWords(withValues(segment, values)) : null;
}
