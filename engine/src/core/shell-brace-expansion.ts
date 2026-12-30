/**
 * The words bash makes of one brace word, in its order: `{git,add,x{1,2}}` is
 * `git add x1 x2`. The plain spelling (core/shell-line-lexer) writes them in the
 * word's place, so that every reader of a command sees the words it runs with.
 *
 * What a `{…}` is a group of is `bracesOf`'s answer (core/shell-match-views).
 * The views there find each text a word may be, for a match by name, and know
 * no order and no quotes. Here the caller says which characters are syntax. A
 * `{` within a `${…}` is none to it, though bash counts one there when it looks
 * for the end of a group around it (`{a,${x:-{b}}c}`).
 *
 * Pure.
 */

import { append } from "./append";
import { bracesOf, type BraceGroup } from "./shell-match-views";

/** What brace expansion makes of a word: its words as shell text, whether some were left out for their number, and how
 *  many joins of two texts it took, which is what the words of a product cost. */
export type BraceWords = Readonly<{ words: readonly string[]; isCut: boolean; joins: number }>;

/** The characters that brace expansion reads where nothing quotes them. */
export const isBraceSyntax = (char: string): boolean => /^[{},.]$/.test(char);

/** How many empty words are kept of a product of nothing else: an empty word is none, and spends no room. */
const KEPT_EMPTY = 64;
/** How deep groups may stand in one another. */
const MAX_DEPTH = 200;

/** One word being expanded: its text, the same with each quoted brace, comma and dot masked, and what may still be spelled. */
type Expansion = { readonly text: string; readonly masked: string; readonly groups: ReadonlyMap<number, BraceGroup>; room: number; isCut: boolean; joins: number };

const isEmpty = (word: string): boolean => word === "";
const isNothing = (words: readonly string[]): boolean => words.length === 1 && words.every(isEmpty);

/** Each of `before` followed by each of `after`, as far as the room goes: no word is made before it is charged, and of
 *  empty ones no more than are kept. */
function eachWithEach(expansion: Expansion, before: readonly string[], after: readonly string[]): readonly string[] {
  if (isNothing(before)) return after;
  if (isNothing(after)) return before;
  if (before.every(isEmpty) && after.every(isEmpty)) {
    const kept = Math.min(before.length * after.length, KEPT_EMPTY);
    expansion.joins += kept;
    return Array<string>(kept).fill("");
  }
  const words: string[] = [];
  for (const left of before) {
    for (const right of after) {
      expansion.room -= left.length + right.length + 1;
      if (expansion.room < 0 && words.length > 0) {
        expansion.isCut = true;
        return words;
      }
      expansion.joins++;
      words.push(left + right);
    }
  }
  return words;
}

/** The text of `[from, to)`, which holds no group: a brace in it is a character like every other. */
const asText = ({ text, masked }: Expansion, from: number, to: number): string =>
  text.slice(from, to).replace(/[{}]/g, (brace, at: number) => (masked[from + at] === brace ? `\\${brace}` : brace));

/**
 * The group that begins at `index` of what is read from `from` to `to`. To bash, one that would end past `to` is text,
 * and so is a `{}` where it begins to read: at `from`, which is after the last group too.
 */
function groupAt({ groups, masked }: Expansion, index: number, from: number, to: number): BraceGroup | null {
  const group = groups.get(index);
  return group === undefined || group.close >= to || (index === from && masked.startsWith("{}", index)) ? null : group;
}

/** What each option of the list between `from` and `close` can be, in turn. */
function listOptions(expansion: Expansion, from: number, close: number, depth: number): readonly string[] {
  const options: string[] = [];
  let start = from;
  let read = from;
  for (let index = from; index < close; index++) {
    const group = groupAt(expansion, index, read, close);
    if (group !== null) {
      index = group.close;
      read = index + 1;
    } else if (expansion.masked[index] === ",") {
      append(options, expand(expansion, start, index, depth));
      start = index + 1;
      read = start;
    }
  }
  return [...options, ...expand(expansion, start, close, depth)];
}

/** The options of a sequence as far as the room goes: the word does not spell them, as it does those of a list. */
function sequenceOptions(expansion: Expansion, sequence: readonly string[]): readonly string[] {
  const options: string[] = [];
  for (const option of sequence) {
    expansion.room -= option.length + 1;
    if (expansion.room < 0 && options.length > 0) {
      expansion.isCut = true;
      return options;
    }
    options.push(asCharacters(option));
  }
  return options;
}

/** Every word that `[from, to)` can be, in bash's order. */
function expand(expansion: Expansion, from: number, to: number, depth: number): readonly string[] {
  if (depth > MAX_DEPTH) expansion.isCut = true;
  let words: readonly string[] = [""];
  let read = from;
  for (let index = from; index < to && depth <= MAX_DEPTH; index++) {
    const group = groupAt(expansion, index, read, to);
    if (group === null) continue;
    words = eachWithEach(expansion, words, [asText(expansion, read, index)]);
    words = eachWithEach(expansion, words,
      group.sequence === null ? listOptions(expansion, index + 1, group.close, depth + 1) : sequenceOptions(expansion, group.sequence));
    index = group.close;
    read = index + 1;
  }
  return eachWithEach(expansion, words, [asText(expansion, read, to)]);
}

/** One option of a sequence as shell text. A number stands for itself, and so does the glob that stands for a long range. */
const asCharacters = (option: string): string => (/^[^A-Za-z0-9]$/.test(option) ? `\\${option}` : option);

/** A `#` that begins a word of its own would open a comment. */
const asWord = (word: string): string => (word.startsWith("#") ? `\\${word}` : word);

/**
 * The words of `word`, or null when it holds no group. `syntax` are the places of its braces, commas and dots that nothing
 * quotes, and `room` is how many characters may be spelled in counting out sequences and joining what groups offer: a list
 * alone does neither, so each of its words is always there.
 */
export function braceExpansion(word: string, syntax: ReadonlySet<number>, room: number): BraceWords | null {
  const masked = word.replace(/[{},.]/g, (char, at: number) => (syntax.has(at) ? char : "_"));
  const { groups } = bracesOf(masked);
  if (groups.size === 0) return null;
  const expansion: Expansion = { text: word, masked, groups, room, isCut: false, joins: 0 };
  const words = expand(expansion, 0, word.length, 0).filter((one) => !isEmpty(one)).map(asWord);
  return { words, isCut: expansion.isCut, joins: expansion.joins };
}
