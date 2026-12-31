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
 * Of one kind of `{…}` bash 5.3 and the versions before it make different words:
 * one with a `..` that counts through nothing (`{x..{b,c}}`). Nobody knows which
 * bash will run a command, so such a word has both readings (`olderWords`).
 *
 * Pure.
 */

import { append } from "./append";
import { bracesOf, type BraceGroup } from "./shell-match-views";

/** What brace expansion makes of a word: its words as shell text, those that a bash before 5.3 makes where they are others,
 *  whether some were left out for their number, and how many joins of two texts it took, which is what the words of a
 *  product cost. */
export type BraceWords = Readonly<{ words: readonly string[]; olderWords: readonly string[] | null; isCut: boolean; joins: number }>;

/** The body of the substitution that stands, in the plain spelling, where nobody can tell which words bash makes: for those
 *  that an expansion left out (`isCut`), and before each of two readings. It runs nothing, and who reads it knows that
 *  nobody can tell its output. */
const LEFT_OUT = ": words that were left out";
export const WORDS_LEFT_OUT = `$(${LEFT_OUT})`;
/** Does the body of a substitution stand for words that nobody can tell? */
export const standsForLeftOut = (body: string): boolean => body.trim() === LEFT_OUT;

/** The words of an expansion as the plain spelling writes them. Where there are two readings, the words that both begin with
 *  come first, and then the rest of each behind a mark: from there on nobody knows what a word is, or where it stands. */
export function spelledWords({ words, olderWords, isCut }: BraceWords): readonly string[] {
  const end = isCut ? [WORDS_LEFT_OUT] : [];
  if (olderWords === null) return [...words, ...end];
  const parted = words.findIndex((word, at) => word !== olderWords[at]);
  const same = parted === -1 ? words.length : parted;
  return [...words.slice(0, same), WORDS_LEFT_OUT, ...words.slice(same), WORDS_LEFT_OUT, ...olderWords.slice(same), ...end];
}

/** The characters that brace expansion reads where nothing quotes them. */
export const isBraceSyntax = (char: string): boolean => /^[{},.]$/.test(char);

/** How many empty words are kept of a product of nothing else: an empty word is none, and spends no room. */
const KEPT_EMPTY = 64;
/** How deep groups may stand in one another. */
const MAX_DEPTH = 200;

/** A `{…}` that bash takes for a sequence, finds to be none, and leaves as it stands: no group in it is one. */
type KeptRange = Readonly<{ close: number; sequence: "kept" }>;

/** The groups of a word as one bash has them, by where each starts. */
type Groups = ReadonlyMap<number, BraceGroup | KeptRange>;

/** One word being expanded: its text, the same with each quoted brace, comma and dot masked, and what may still be spelled. */
type Expansion = { readonly text: string; readonly masked: string; readonly groups: Groups; room: number; isCut: boolean; joins: number };

/** How the two ends of a sequence begin, both numbers or both letters by themselves. */
const SEQUENCE_ENDS: readonly Readonly<{ first: RegExp; last: RegExp }>[] = [
  { first: /^[+-]?\d/, last: /^[+-]?\d/ },
  { first: /^[A-Za-z]\./, last: /^[A-Za-z][.}]/ },
];

/**
 * What a bash before 5.3 makes of the `ranges` of `word`, which count through nothing. One with a comma anywhere in it, in
 * quotes or in a group too, is a list of one option, whose braces go; only a backslash hides the comma. Any other stays.
 */
function olderRanges(word: string, ranges: ReadonlyMap<number, number>): readonly (readonly [start: number, range: BraceGroup | KeptRange])[] {
  const commas = [...word.matchAll(/\\[^]|,/g)].filter(({ 0: mark }) => mark === ",").map(({ index }) => index);
  let next = 0;
  // By where they start, so that no comma is looked at twice.
  return [...ranges].reverse().map(([start, close]) => {
    while ((commas[next] ?? close) < start) next++;
    return [start, { close, sequence: (commas[next] ?? close) < close ? null : "kept" }] as const;
  });
}

/**
 * Those of the `ranges` of `word` that count through nothing and that bash 5.3 takes for a sequence all the same. It looks
 * only at how the two ends begin (`SEQUENCE_ENDS`). They part at the first `..`, wherever that stands and whatever quotes it.
 */
function keptRanges(word: string, ranges: ReadonlyMap<number, number>): readonly (readonly [start: number, range: KeptRange])[] {
  let parted = -1;
  // By where they start, so that the `..` is looked for only ahead of the last one found. Each range holds one.
  return [...ranges].reverse().flatMap(([start, close]) => {
    if (parted <= start) parted = word.indexOf("..", start + 1);
    const isKept = parted < close &&
      SEQUENCE_ENDS.some(({ first, last }) => first.test(word.slice(start + 1, start + 3)) && last.test(word.slice(parted + 2, parted + 4)));
    return isKept ? [[start, { close, sequence: "kept" }] as const] : [];
  });
}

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
function groupAt({ groups, masked }: Expansion, index: number, from: number, to: number): BraceGroup | KeptRange | null {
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

/** What the group that begins at `index` offers, in turn. */
function optionsOf(expansion: Expansion, index: number, { close, sequence }: BraceGroup | KeptRange, depth: number): readonly string[] {
  if (sequence === "kept") return [asText(expansion, index, close + 1)];
  return sequence === null ? listOptions(expansion, index + 1, close, depth + 1) : sequenceOptions(expansion, sequence);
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
    words = eachWithEach(expansion, words, optionsOf(expansion, index, group, depth));
    index = group.close;
    read = index + 1;
  }
  return eachWithEach(expansion, words, [asText(expansion, read, to)]);
}

/** One option of a sequence as shell text. A number stands for itself, and so does the glob that stands for a long range. */
const asCharacters = (option: string): string => (/^[^A-Za-z0-9]$/.test(option) ? `\\${option}` : option);

/** A `#` that begins a word of its own would open a comment. */
const asWord = (word: string): string => (word.startsWith("#") ? `\\${word}` : word);

/** The words of `text` with these `groups`, and the expansion they came from. */
function wordsWith(groups: Groups, text: string, masked: string, room: number): Readonly<{ words: readonly string[]; expansion: Expansion }> {
  const expansion: Expansion = { text, masked, groups, room, isCut: false, joins: 0 };
  return { words: expand(expansion, 0, text.length, 0).filter((one) => !isEmpty(one)).map(asWord), expansion };
}

/**
 * The words of `word`, or null when it stays as it is in every bash. `syntax` are the places of its braces, commas and dots
 * that nothing quotes, and `room` is how many characters may be spelled in counting out sequences and joining what groups
 * offer: a list alone does neither, so each of its words is always there. A second reading has what the first left of it.
 */
export function braceExpansion(word: string, syntax: ReadonlySet<number>, room: number): BraceWords | null {
  const masked = word.replace(/[{},.]/g, (char, at: number) => (syntax.has(at) ? char : "_"));
  const { groups, brokenRanges } = bracesOf(masked);
  if (groups.size === 0 && brokenRanges.size === 0) return null;
  const { words, expansion } = wordsWith(new Map<number, BraceGroup | KeptRange>([...groups, ...keptRanges(word, brokenRanges)]), word, masked, room);
  if (brokenRanges.size === 0) return { words, olderWords: null, isCut: expansion.isCut, joins: expansion.joins };
  const older = wordsWith(new Map([...groups, ...olderRanges(word, brokenRanges)]), word, masked, expansion.room);
  const isSame = words.length === older.words.length && words.every((one, at) => one === older.words[at]);
  if (isSame && groups.size === 0) return null;
  return { words, olderWords: isSame ? null : older.words, isCut: expansion.isCut || older.expansion.isCut, joins: expansion.joins + older.expansion.joins };
}
