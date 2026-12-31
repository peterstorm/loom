/**
 * The matching-view layer of the shell grammar: every text bash could form
 * from one command line (quote collapse, parameter-expansion states, brace
 * expansion, single-char classes, substitution outputs) and the glob
 * intersection test against a directory. A guard asks "could this text name
 * that path under ANY of these views?" — reveal-monotonic, fail-closed.
 *
 * Pure. Extracted from core/guard-state-file, whose scope predicates are built
 * on referencesPattern.
 */

import { normalizeShellVariants, variantCount } from "./shell-normalize";
import { findSubstitutions, outputRendering, renderSubstitutions, type SubstitutionRendering } from "./shell-substitution";
import { holdsAnyTag, holdsRuntimeTag, tagMeaningAt } from "./shell-word-parts";

/** Maximum per-expansion parameter-state views before the guard fails closed. */
const MAX_PARAMETER_VIEWS = 256;

/**
 * Every bounded reveal/empty cross-product for optional parameter words.
 *
 * Choices are per syntax occurrence, not global axes: separate colonless
 * defaults and alternate forms can occupy different states in one real shell
 * invocation. Repeated references to one variable are deliberately allowed to
 * vary independently here; those extra views over-approximate bash and can only
 * arm the guard. `null` means the cross-product exceeded the bound or the
 * `budget`, which the caller treats as a guarded reference rather than silently
 * truncating it. Every combination is paid for, whether or not it reads as
 * another did. `quoted` is what a view shows for a quoted character, itself
 * where it is left out.
 */
export function collapseVariants(text: string, budget: ReadingBudget, quoted?: (character: string) => string): readonly string[] | null {
  const combinations = variantCount(text);
  if (combinations > MAX_PARAMETER_VIEWS) return null;
  return spend(budget, combinations * (text.length + 1) * NORMALIZED_COST) ? normalizeShellVariants(text, 0, MAX_PARAMETER_VIEWS, quoted) : null;
}

/**
 * What stands in a view for a character that brace expansion or a bracket class
 * reads, or that ends a word, where it was quoted: bash takes it for text
 * (`sta{'{',te}` is `sta{` and `state`, `s[' 't]ate` is one class, and
 * `s[\!t]ate` is not negated). The last code units of the reserved block, which
 * no word tag uses, so no text a guard reads can spell one (`literalText`).
 */
const QUOTED_CHARACTERS = "{}, \t\n;&|()<>]!^-";
const QUOTED_MARKS: ReadonlyMap<string, string> = new Map([...QUOTED_CHARACTERS].map((character, index) =>
  [character, String.fromCharCode(0xfdf0 - QUOTED_CHARACTERS.length + index)]));
const QUOTED_COMMA = QUOTED_MARKS.get(",");
const UNQUOTED_MARKS: ReadonlyMap<string, string> = new Map([...QUOTED_MARKS].map(([character, mark]) => [mark, character]));

const marked = (character: string): string => QUOTED_MARKS.get(character) ?? character;
const unmarked = (view: string): string =>
  view.replace(/[\uFDDF-\uFDEF]/g, (mark) => UNQUOTED_MARKS.get(mark) ?? mark);

/**
 * The variants of `text` (`collapseVariants`) read twice: with a quoted character
 * live, since the text may be another shell's program, and marked as the text it
 * is to this one. Null when the variants or the budget are exceeded.
 */
function quotedBothWays(text: string, budget: ReadingBudget): readonly string[] | null {
  const live = collapseVariants(text, budget);
  const asText = /[{}[]/.test(text) ? collapseVariants(text, budget, marked) : [];
  return live === null || asText === null ? null : [...new Set([...live, ...asText])];
}

/** How many spellings the brace groups of one WORD may multiply to before its
 *  reading fails closed. 8 two-option groups in one word = 256. */
const MAX_BRACE_VIEWS = 256;

/** How many characters one decision may spell out in reading its command,
 *  before it fails closed. Other work is charged as so many characters. */
const MAX_SPELLED_CHARACTERS = 128_000_000;

/** What matching one word costs, one step of reading a word, and normalizing one character, each as so many characters spelled out. */
const WORD_COST = 32;
const STEP_COST = 128;
const NORMALIZED_COST = 4;

/** What building the pattern of a glob costs, and each character of the glob. */
const PATTERN_COST = 64;
const GLOB_CHARACTER_COST = 2;

/** What one place costs that a path may lead to while its parents are folded. */
const FOLDING_COST = 4;

/** What cutting a text into its commands costs, for each character. */
export const PARSED_COST = 16;

/**
 * What is left of one decision's reading. Every reader the decision asks spends
 * from the same budget, before it does the work, and takes it as a parameter it
 * cannot leave out. A reader that finds it spent answers what fails closed, and
 * the decision that owns the budget then refuses the command for its size
 * (`isSpent`), whatever its readers made of that answer.
 */
export type ReadingBudget = { charactersLeft: number };
export const readingBudget = (): ReadingBudget => ({ charactersLeft: MAX_SPELLED_CHARACTERS });

/** Spends `characters`; false when the budget did not hold them. */
export function spend(budget: ReadingBudget, characters: number): boolean {
  budget.charactersLeft -= characters;
  return !isSpent(budget);
}

/** Did a reading ask for more than the budget held? Then no answer it gave can be relied on. */
export const isSpent = (budget: ReadingBudget): boolean => budget.charactersLeft < 0;

/** What to do about a command that is too much to read. */
export const TOO_MUCH_ADVICE = "Split it into smaller commands, and write long text with the Write tool.";

const LONGEST_SHOWN_COMMAND = 200;

/** A command too much to read, as its refusal shows it: how it begins. */
export const commandShown = (command: string): string =>
  command.length > LONGEST_SHOWN_COMMAND ? `${command.slice(0, LONGEST_SHOWN_COMMAND)}…` : command;

const ANY_NUMBER = "[-0-9]*";
const BACKSLASH = 0x5c;

/** What a sequence counts through, one option at a time: who asks says how far, for the range may have no end in sight. */
type Sequence = () => Iterable<string>;

/** `from`, and each number a step further, up to `to`. */
function* counted(from: number, to: number, magnitude: number): Iterable<number> {
  const step = from <= to ? magnitude : -magnitude;
  for (let at = from; step > 0 ? at <= to : at >= to; at += step) yield at;
}

function* mapped<From, To>(all: Iterable<From>, as: (one: From) => To): Iterable<To> {
  for (const one of all) yield as(one);
}

/** Options of a `{…}` sequence body (`a..c`, `1..3`, `3..1`, `a..y..4`,
 *  `10..1..-3`), or null when the body is not a sequence. Covers the forms
 *  bash expands: alpha and signed-integer endpoints, optionally stepped
 *  (`{x..y..s}`). Direction is taken from the ENDPOINTS (bash ignores the
 *  step's sign — `{1..5..-1}` ascends, `{10..1..3}` descends); the step's
 *  MAGNITUDE is used, and a zero step means a full step-1 enumeration
 *  (verified against real bash). A body whose endpoints mix alpha and
 *  numeric types, or carry any other shape, is literal in bash and returns
 *  null. The `\` a letter sequence passes (`{Y..b}`) quotes what follows it and
 *  is gone from the word. */
function sequenceOf(content: string): Sequence | null {
  const seq = content.match(/^([A-Za-z]|[+-]?\d+)\.\.([A-Za-z]|[+-]?\d+)(?:\.\.([+-]?\d+))?$/);
  if (seq === null) return null;
  const first = seq[1], second = seq[2], stepText = seq[3];
  const firstIsAlpha = /^[A-Za-z]$/.test(first);
  const secondIsAlpha = /^[A-Za-z]$/.test(second);
  if (firstIsAlpha !== secondIsAlpha) return null; // `{a..10..2}` stays literal in bash
  const magnitude = Math.max(1, Math.abs(parseInt(stepText ?? "1", 10)));
  if (firstIsAlpha) {
    return () => mapped(counted(first.charCodeAt(0), second.charCodeAt(0), magnitude), (c) => (c === BACKSLASH ? "" : String.fromCharCode(c)));
  }
  // Zero-padding fidelity (verified against real bash): when either
  // endpoint's digits start with `0`, every produced integer is rendered
  // left-padded so its TOTAL length (sign included) equals the longer RAW
  // endpoint string, exactly as bash does (`{01..100}` → `001 … 100`;
  // `{-5..-01}` → `-05 … -01`). `{0..0}` stays unpadded: a lone `0`
  // endpoint is not a padded form.
  const digits = (s: string): string => s.replace(/^[+-]/, "");
  const padWidth = Math.max(first.length, second.length);
  // An endpoint is a PADDED form only when its own digit run is longer than one
  // AND starts with `0`. Testing `startsWith("0")` alone made a lone `0`
  // endpoint padded whenever its partner was wider: `{0..10}` rendered
  // `00 01 … 10` where bash renders `0 1 … 10`. (`{0..0}` was right by accident
  // — `padWidth > 1` alone caught it — which is why the existing single
  // padded fixture, asserted as `allow`, could never fail.) Pinned by the
  // differential sweep against real bash in
  // `tests/core/guard-state-file-coverage.test.ts`.
  const padded = [first, second].some((s) => digits(s).length > 1 && digits(s).startsWith("0"));
  const render = (c: number): string => {
    if (!padded) return String(c);
    const negative = c < 0;
    const body = String(Math.abs(c)).padStart(padWidth - (negative ? 1 : 0), "0");
    return (negative ? "-" : "") + body;
  };
  return () => mapped(counted(parseInt(first, 10), parseInt(second, 10), magnitude), render);
}

/** The options of a sequence as views. Of more than MAX_BRACE_VIEWS, which only numbers are, one stands for each: a glob
 *  that matches them. */
function sequenceViews(sequence: Sequence): readonly string[] {
  const options: string[] = [];
  for (const option of sequence()) {
    options.push(option);
    if (options.length > MAX_BRACE_VIEWS) return [ANY_NUMBER];
  }
  return options;
}

/**
 * Every text a piece of a line can expand to, by what may still join it to its
 * neighbours. A text without a blank (`solid`) joins on both sides. Any other
 * joins with the word before its first blank (`heads`) and the one after its
 * last (`tails`). A word between two blanks begins a part of its own.
 */
type Fragments = Readonly<{ solid: ReadonlySet<string>; heads: ReadonlySet<string>; tails: ReadonlySet<string> }>;

const NONE: ReadonlySet<string> = new Set();
const solidly = (...texts: readonly string[]): Fragments => ({ solid: new Set(texts), heads: NONE, tails: NONE });
const NOTHING_WRITTEN = solidly("");
const BLANK_WRITTEN: Fragments = { solid: NONE, heads: new Set([""]), tails: new Set([""]) };

/** A brace group of a text: the `}` that ends it, and what it counts through when it is a sequence. */
export type BraceGroup = Readonly<{ close: number; sequence: Sequence | null }>;

/** The braces of a text: its groups, by where each starts; where each `{…}` ends that has a `..` for its separator and
 *  counts through nothing; and the braces that a bash may drop though they are no group. */
type Braces = Readonly<{ groups: ReadonlyMap<number, BraceGroup>; brokenRanges: ReadonlyMap<number, number>; droppable: ReadonlySet<number> }>;

/**
 * The brace groups of `text`, by where each starts. bash ends a group at the
 * first `}` of its own level that has a separator of that level before it: a
 * comma, or a `..` with something after it. A `}` before those is text
 * (`sta{x},te}` is `stax}` and `state`). A `{` is text when no such `}`
 * follows, or when what it opens has no comma and is no sequence (`{a..{b,c}}`
 * is `{a..b}` and `{a..c}`). Nothing before a `{` decides any of this, so the
 * text is read from its end, and each position knows what follows it on its own
 * level.
 *
 * bash 5.2 takes a `{…}` with a `..` for a list of one when a comma stands in it
 * that is quoted or of a deeper level, and drops its braces: `sta{te/..{,}}` is
 * `state/..` there, and `sta{te/..}` to bash 5.3.
 */
export function bracesOf(text: string): Braces {
  const balanced = new Map<number, number>();
  const open: number[] = [];
  for (const { index, 0: brace } of text.matchAll(/[{}]/g)) {
    if (brace === "{") {
      open.push(index);
      continue;
    }
    const start = open.pop();
    if (start !== undefined) balanced.set(start, index);
  }
  const groups = new Map<number, BraceGroup>();
  const brokenRanges = new Map<number, number>();
  const droppable = new Set<number>();
  const none = text.length;
  const comma = new Int32Array(none + 1).fill(none);
  const separator = new Int32Array(none + 1).fill(none);
  const close = new Int32Array(none + 1).fill(none);
  const at = (next: Int32Array, index: number): number => next[index] ?? none;
  let anyComma = none;
  for (let index = none - 1; index >= 0; index--) {
    const mark = text[index];
    // The next position of this level is past the whole of a `{…}`; after a `{` that nothing balances there is none.
    const next = mark === "{" ? (balanced.get(index) ?? none - 1) + 1 : index + 1;
    const isRange = mark === "." && text[index + 1] === "." && text[index + 2] !== "}";
    comma[index] = mark === "," ? index : at(comma, next);
    separator[index] = mark === "," || isRange ? index : at(separator, next);
    close[index] = mark === "}" ? index : at(close, next);
    if (mark === "," || mark === QUOTED_COMMA) anyComma = index;
    if (mark !== "{") continue;
    const end = at(close, at(separator, index + 1));
    if (end === none) continue;
    const isList = at(comma, index + 1) < end;
    const sequence = isList ? null : sequenceOf(text.slice(index + 1, end));
    if (isList || sequence !== null) {
      groups.set(index, { close: end, sequence });
      continue;
    }
    brokenRanges.set(index, end);
    if (anyComma < end) droppable.add(index).add(end);
  }
  return { groups, brokenRanges, droppable };
}

/** The reading of one text: its braces, where the parts of its words begin, the words found, what it may still spend, and
 *  whether it went past a bound. What is read after that counts for nothing. */
type Reading = {
  readonly text: string;
  readonly braces: Braces;
  readonly starts: Set<number>;
  readonly words: Set<string>;
  readonly budget: ReadingBudget;
  isPastBound: boolean;
};

const charactersOf = (texts: ReadonlySet<string>): number => [...texts].reduce((total, text) => total + text.length, 0);

/** Each of `a` followed by each of `b`. Nothing when choices on both sides multiply past the bound, or the budget is spent. */
function eachThenEach(reading: Reading, a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  const isProduct = a.size > 1 && b.size > 1 && a.size * b.size > MAX_BRACE_VIEWS;
  const cost = charactersOf(a) * b.size + charactersOf(b) * a.size + a.size * b.size * WORD_COST;
  if (isProduct || !spend(reading.budget, cost)) {
    reading.isPastBound = true;
    return NONE;
  }
  return new Set([...a].flatMap((left) => [...b].map((right) => left + right)));
}

/** What any of the `parts` can expand to. */
function anyOf(parts: readonly Fragments[]): Fragments {
  const all = (kind: keyof Fragments): ReadonlySet<string> => new Set(parts.flatMap((part) => [...part[kind]]));
  return { solid: all("solid"), heads: all("heads"), tails: all("tails") };
}

/** A comma group being read: the `}` that ends it, what stands before it, and the options read so far. */
type OpenGroup = Readonly<{ close: number; before: Fragments; options: Fragments[] }>;

/** A word being read: the groups open at this point, what the innermost option (or the word) can be so far, and how far the text is read. */
type WordReading = { readonly open: OpenGroup[]; here: Fragments; readTo: number };

/**
 * How far a word is read. bash ends a word at a blank or a metacharacter. A
 * guarded name holds neither those nor a comma, so a name lies within the
 * `part` between two of them, and the groups on either side need not multiply.
 * A name reaches over such a character in two ways. In a bracket class
 * (`s[t,x]ate`), which the part is read through (`openClasses`). And by a parent
 * segment that folds it away (`a,b/../state`), where the `whole` word is read, up
 * to the blank. A `text` is one word to its end.
 */
type Extent = "part" | "whole" | "text";

/** The marks of brace expansion, and what ends a word or a part of one. */
const MARKS = /[{},;&|()<>]|\s+/g;
const PART_END = /[,;&|()<>\s]/;
const BEGINS_BLANK = /^\s/;

/** A parent segment, whose dots groups may offer one by one. Beside it, what a word begins after. */
const PARENT_SEGMENTS = /(?<=[/{,}])\.{1,2}(?=[/{,}])|[;&|()<>]|\s+/g;

/** Where the words begin that hold a parent segment: after the blank before it, and after the metacharacter. */
function wordsWithParents(text: string): ReadonlySet<number> {
  const starts = new Set<number>();
  let [afterBlank, afterBreak] = [0, 0];
  for (const { index, 0: mark } of text.matchAll(PARENT_SEGMENTS)) {
    if (!PART_END.test(mark)) {
      starts.add(afterBlank).add(afterBreak);
      continue;
    }
    afterBreak = index + mark.length;
    if (BEGINS_BLANK.test(mark)) afterBlank = afterBreak;
  }
  return starts;
}

/** The longest `[:name:]` and its kin that a class is read with. */
const LONGEST_NAMED_CLASS = 32;

/**
 * The index of the `]` that ends the bracket class opened at `open`, or -1. As
 * bash reads it: a `]` that comes first is a member (`[]t]`, `[!]t]`), and so is
 * one that ends a `[:alpha:]`, `[.x.]` or `[=x=]`.
 */
function classEnd(text: string, open: number): number {
  const first = open + (/[!^]/.test(text[open + 1] ?? "") ? 2 : 1);
  for (let index = text[first] === "]" ? first + 1 : first; index < text.length; index++) {
    if (text[index] === "]") return index;
    if (text[index] !== "[" || !/[:.=]/.test(text[index + 1] ?? "")) continue;
    const named = text.slice(index + 2, index + LONGEST_NAMED_CLASS).indexOf(`${text[index + 1]}]`);
    if (named !== -1) index += named + 3;
  }
  return -1;
}

/** The start of a class that matches any character, a leading `.` too, whatever else is written into it. */
const ANY_CHARACTER = "[.\u0001-\uffff";
const LONGEST_CLASS = 64;

/**
 * Those of `texts` that end within a bracket class of their last path segment,
 * so that what follows may be in the class. Classes that follow one text are
 * read as one that matches any character, and so is a long one: the objects of
 * a JSON array stand in such a class, and would multiply.
 */
function openClasses(texts: ReadonlySet<string>): ReadonlySet<string> {
  const classes = new Map<string, string>();
  for (const text of texts) {
    let open = text.indexOf("[", text.lastIndexOf("/") + 1);
    for (let end = classEnd(text, open); open !== -1 && end !== -1; end = classEnd(text, open)) open = text.indexOf("[", end);
    if (open === -1) continue;
    const before = text.slice(0, open);
    const written = text.slice(open);
    classes.set(before, classes.has(before) || written.length > LONGEST_CLASS ? ANY_CHARACTER : written);
  }
  return new Set([...classes].map(([before, written]) => before + written));
}

/** `word` goes on with `next`. */
function append(reading: Reading, word: WordReading, next: Fragments): void {
  const { solid, heads, tails } = word.here;
  // Where this is more than is left, the texts spelled out below are past the bound.
  spend(reading.budget, STEP_COST);
  word.here = anyOf([
    { solid: eachThenEach(reading, solid, next.solid), heads: eachThenEach(reading, solid, next.heads), tails: next.tails },
    { solid: NONE, heads: eachThenEach(reading, heads, NOTHING_WRITTEN.solid), tails: eachThenEach(reading, tails, next.solid) },
  ]);
}

/** Appends the text up to `end`, and goes on from `next`. */
function appendText(reading: Reading, word: WordReading, end: number, next: number): void {
  append(reading, word, solidly(reading.text.slice(word.readTo, end)));
  word.readTo = next;
}

/** A group begins at `index`: a sequence is appended whole, a list is opened. */
function readGroup(reading: Reading, word: WordReading, index: number, { close, sequence }: BraceGroup): void {
  appendText(reading, word, index, sequence === null ? index + 1 : close + 1);
  if (sequence !== null) return append(reading, word, solidly(...sequenceViews(sequence)));
  word.open.push({ close, before: word.here, options: [] });
  word.here = NOTHING_WRITTEN;
}

/** An option of the innermost group `group` ends at `index`, and the group with it when that is its `}`. */
function readOption(reading: Reading, word: WordReading, index: number, group: OpenGroup): void {
  appendText(reading, word, index, index + 1);
  group.options.push(word.here);
  word.here = NOTHING_WRITTEN;
  if (index !== group.close) return;
  word.open.pop();
  word.here = group.before;
  append(reading, word, anyOf(group.options));
}

/** The word, or a part of it, ends at `index`: all it can be is found. */
function endWord(reading: Reading, word: WordReading, index: number): void {
  appendText(reading, word, index, index);
  for (const found of [word.here.solid, word.here.heads, word.here.tails]) for (const text of found) reading.words.add(text);
}

/**
 * Does the `{` at `index` begin a `{}` that bash takes for text? So it does where
 * it begins to read: at the start of a word, and of what follows a group. A view
 * cannot tell it from `{''}`, which is no such text, so a word with one is read
 * both ways.
 */
const isEmptyBraces = ({ text }: Reading, word: WordReading, index: number): boolean =>
  index === word.readTo && text.startsWith("{}", index);

/**
 * Finds what the word that begins at `start` can be, as far as its `extent`. A
 * blank or a metacharacter inside a group was quoted, or it ends the word and
 * the group is none, so both are read: the group goes on, and the word is read
 * by itself up to there (`s[{t,x]ate }` holds one class).
 */
function readWord(reading: Reading, start: number, extent: Extent, emptyBraces: "group" | "text" = "group"): void {
  const { text, braces: { groups, droppable }, starts } = reading;
  const word: WordReading = { open: [], here: NOTHING_WRITTEN, readTo: start };
  let isCut = false;
  let isReadAgain = false;
  const marks = new RegExp(MARKS);
  marks.lastIndex = start;
  for (const { index, 0: mark } of text.matchAll(marks)) {
    if (reading.isPastBound) return;
    const outer = word.open.at(-1);
    const after = index + mark.length;
    const isBlank = extent !== "text" && BEGINS_BLANK.test(mark);
    if (outer === undefined && (isBlank || (extent === "part" && index > start && PART_END.test(mark)))) {
      starts.add(isBlank ? after : index);
      // A part keeps the comma on either side of it: `.*` in `s,.*,x,` is no word, and no guarded name.
      endWord(reading, word, mark === "," ? after : index);
      word.here = { solid: isBlank ? NONE : openClasses(word.here.solid), heads: NONE, tails: NONE };
      if (word.here.solid.size === 0) return;
      continue;
    }
    if (outer !== undefined && mark !== "," && PART_END.test(mark)) {
      starts.add(after);
      if (!isCut) readAlone(reading, start, index);
      isCut = true;
    }
    const group = groups.get(index);
    if (group !== undefined) {
      // To bash, a group that would end outside the one it stands in is text of that one.
      if (outer !== undefined && group.close >= outer.close) continue;
      if (isEmptyBraces(reading, word, index)) {
        if (emptyBraces === "text") continue;
        if (!isReadAgain) readWord(reading, start, extent, "text");
        isReadAgain = true;
      }
      readGroup(reading, word, index, group);
    } else if (outer !== undefined && (mark === "," || index === outer.close)) {
      // A comma of a deeper level stands in a deeper group, so a comma met here is this group's. And its `}` ends it, though
      // a droppable `{` before that may claim it too.
      readOption(reading, word, index, outer);
    } else if (droppable.has(index)) {
      appendText(reading, word, index, after);
      append(reading, word, solidly("", mark));
    } else if (isBlank) {
      appendText(reading, word, index, after);
      append(reading, word, BLANK_WRITTEN);
    }
  }
  endWord(reading, word, text.length);
}

/** Reads the text from `start` to `end` by itself: a `}` after it ends none of its groups. */
function readAlone(reading: Reading, start: number, end: number): void {
  const alone = braceWords(reading.text.slice(start, end), reading.budget, "part");
  if (alone === null) reading.isPastBound = true;
  for (const word of alone ?? []) reading.words.add(word);
}

/**
 * Every word bash brace expansion can make of `text`: comma groups
 * (`st{a,a}te` → `state`), sequences (`{a..c}`) and the groups nested in
 * either, or in braces that are no group themselves (`{ rm sta{te,x}; }`,
 * `{a{b,c}d}` → `{abd}` `{acd}`). bash expands each word by itself, so the
 * choices of two words never multiply: the words are found without spelling out
 * the text in every combination, and a word in the parts a name can lie in
 * (`Extent`). A view no longer shows what was quoted, so a part also begins
 * inside what looks like a group: `{x sta{b},te}` holds `state`. Null past
 * either bound: the caller fails closed.
 */
function braceWords(text: string, budget: ReadingBudget, extent: "part" | "text"): ReadonlySet<string> | null {
  if (!spend(budget, text.length * NORMALIZED_COST)) return null;
  const reading: Reading = { text, braces: bracesOf(text), starts: new Set([0]), words: new Set(), budget, isPastBound: false };
  // A Set hands out what is added to it while it is walked.
  for (const start of reading.starts) readWord(reading, start, extent);
  if (extent === "part") for (const start of wordsWithParents(text)) readWord(reading, start, "whole");
  return reading.isPastBound ? null : reading.words;
}

/**
 * Every text bash brace expansion can make of one word (`braceWords`), so a
 * guarded literal fragmented across brace syntax reassembles in at least one.
 * Null past either bound.
 */
export function expandBraces(word: string, budget: ReadingBudget): string[] | null {
  const expanded = braceWords(word, budget, "text");
  return expanded && [...expanded];
}

/** `[c]` matches exactly `c`; reveal it in the matching view. Multi-char
 *  (`[ab]`), negated (`[!a]`), and range (`[a-z]`) classes stay for the
 *  glob-intersection test. `/` never appears in a bash glob class operand. */
function collapseSingleCharClass(text: string): string {
  return text.replace(/\[([^!^/\]])\]/g, "$1");
}

/**
 * Is this one character a wildcard stand-in: `*`, `?`, or a tag that stands in
 * like `*` (the codec's `TagMeaning.standsIn`: a substitution's opaque output,
 * which may also produce a leading `.`, segmentGlobMatches)? A stand-in
 * carries no literal text of its own, so a path segment made only of
 * stand-ins names nothing. Every stand-in is a glob.
 */
export const isWildcardStandIn = (character: string): boolean =>
  character === "*" || character === "?" || tagMeaningAt(character)?.standsIn === true;

/** Does the text hold a glob for the guarded-dir intersection: a wildcard
 *  stand-in, or the `[` that opens a bracket expression? */
export const holdsGlob = (text: string): boolean =>
  [...text].some((character) => character === "[" || isWildcardStandIn(character));

/** Does the text hold a tag that stands in like `*` (a substitution's opaque
 *  output)? Text the shell never globs — inside a word, in a program's code —
 *  is a pattern only through such a tag: its own `*`, `?` and `[` are the
 *  characters they spell. */
export const holdsStandInTag = (text: string): boolean =>
  [...text].some((character) => tagMeaningAt(character)?.standsIn === true);

/** Text the shell completes at runtime: an expansion, a backtick, or a tag
 *  the codec says is completed at runtime (a substitution's opaque output). */
export const hasRuntimePart = (word: string): boolean => /[$`]/.test(word) || holdsRuntimeTag(word);

/** Every spelling bash could give one word (quote collapse, parameter
 *  states, brace expansion with quoted braces live and as text). Null when the
 *  view set is unbounded, or more than the `budget` holds. */
export function wordViews(word: string, budget: ReadingBudget): readonly string[] | null {
  const variants = quotedBothWays(word, budget);
  if (variants === null) return null;
  const views = new Set<string>();
  for (const variant of variants) {
    const expanded = braceWords(variant, budget, "text");
    if (expanded === null) return null;
    for (const view of expanded) views.add(unmarked(view));
  }
  return [...views];
}

/**
 * The one spelling bash gives a word, or null when it has a runtime part, more
 * than one spelling (a brace expansion), or a glob: the word an allowlist may
 * judge by its text, because the shell cannot turn it into something else. A
 * word the `budget` does not hold has none either.
 */
export const spellingWithin = (budget: ReadingBudget) => (word: string): string | null => {
  if (hasRuntimePart(word)) return null;
  const views = wordViews(word, budget);
  return views !== null && views.length === 1 && !holdsGlob(views[0] as string) ? (views[0] as string) : null;
};

/** The spelling of one word read by itself, outside any decision (`spellingWithin`). */
export const staticSpelling = (word: string): string | null => spellingWithin(readingBudget())(word);

/**
 * May a wildcard (`*`, `?`, `[…]`) match a path segment's LEADING `.`? Bash's
 * default (no `dotglob`) — and zsh's (no `GLOB_DOTS`) — is no: the dot must be
 * written explicitly (`.l*`, `.loo?`, `.[l]oom`, `.*`). A command line that so
 * much as names a switch able to flip that (`shopt -s dotglob`, `GLOBIGNORE=`,
 * `BASHOPTS=…`, zsh `setopt globdots`) is judged with wildcards matching dots
 * — fail closed: the guard cannot tell which segment the switch precedes.
 */
export type LeadingDotPolicy = "explicit-only" | "wildcards-match";

const DOT_GLOB_ENABLERS = /dotglob|glob_?dots|GLOBIGNORE|BASHOPTS/i;

export const leadingDotPolicyOf = (command: string): LeadingDotPolicy =>
  DOT_GLOB_ENABLERS.test(command) ? "wildcards-match" : "explicit-only";

/** Under the default policy, can this glob segment's first character match a
 *  literal leading `.`? Only an explicit `.`, a tag that may produce one (the
 *  codec's `TagMeaning.leadingDot`: a substitution's opaque output), or a
 *  non-negated bracket expression listing `.` (POSIX leaves that case
 *  unspecified — fail closed). `*`, `?`, ranges, and negated classes cannot. */
function leadingDotReachable(glob: string): boolean {
  const first = glob[0];
  if (first === "." || tagMeaningAt(first)?.leadingDot === true) return true;
  if (first !== "[") return false;
  const close = classEnd(glob, 0);
  if (close === -1) return false; // a lone `[` is the literal `[`, never `.`
  const body = glob.slice(1, close);
  return !body.startsWith("!") && !body.startsWith("^") && body.includes(".");
}

/** A literal character as a pattern matching exactly itself. */
const literalPattern = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A bracket expression's body (after any `!`/`^`) as the inside of a regex
 *  class, as bash reads it: each character itself, and a range from one
 *  character to another — EMPTY when the second sorts before the first
 *  (`[t-r]` matches nothing, not even t or r; verified against bash 5.3). A
 *  dash first or last is itself, and so is one that was quoted. */
function bracketClass(body: string): string {
  const escaped = (c: string): string => unmarked(c).replace(/[\]\\^[-]/g, "\\$&");
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const from = body[i] as string;
    const to = body[i + 2];
    if (body[i + 1] === "-" && to !== undefined) {
      if (unmarked(from) <= unmarked(to)) out += `${escaped(from)}-${escaped(to)}`;
      i += 2;
    } else {
      out += escaped(from);
    }
  }
  return out;
}

/** fnmatch one path segment: does the glob segment (bash `*`/`?`/`[…]`, none
 *  crossing `/`, plus a tag that stands in like `*`: a substitution's opaque
 *  output) match the literal segment exactly? A tag that does not stand in (a
 *  known word's) matches only itself, as a literal character would. Bash's
 *  leading-dot rule applies unless `policy` says a dotglob switch may be on. A
 *  bracket body is read as bash reads it (`bracketClass`: a reversed range is
 *  empty), and one that names a class (`[[:alpha:]]`) is read as matching every
 *  character; a class the regex engine still cannot build fails closed (matches),
 *  and so does a glob the `budget` does not hold. */
export function segmentGlobMatches(glob: string, literal: string, policy: LeadingDotPolicy, budget: ReadingBudget): boolean {
  if (policy === "explicit-only" && literal.startsWith(".") && !leadingDotReachable(glob)) return false;
  if (!spend(budget, PATTERN_COST + glob.length * GLOB_CHARACTER_COST)) return true;
  let re = "^";
  const lastClose = glob.lastIndexOf("]");
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    const meaning = tagMeaningAt(c);
    if (meaning !== null) re += meaning.standsIn ? "[^/]*" : literalPattern(c);
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const close = i < lastClose ? classEnd(glob, i) : -1;
      if (close === -1) { re += "\\["; continue; }
      const body = glob.slice(i + 1, close);
      const negated = body.startsWith("!") || body.startsWith("^");
      const members = bracketClass(negated ? body.slice(1) : body);
      // An empty class matches nothing; negated, it matches any one character.
      if (/\[[:.=]/.test(body)) re += "[^/]";
      else re += members === "" ? (negated ? "[^/]" : "(?!)") : `[${negated ? "^" : ""}${members}]`;
      i = close;
    } else {
      re += literalPattern(unmarked(c));
    }
  }
  re += "$";
  try { return new RegExp(re).test(literal); } catch { return true; }
}

/** A run of the metacharacters that end a bash word where they stand unquoted. */
const WORD_ENDING_METACHARACTERS = /[;&|()<>]+/;

/** Is this path segment nothing but substitution outputs that stand in like `*`,
 *  and the word-ending metacharacters a glued spelling leaves in the uncut
 *  token (`$(cat f)/$(cat g))`)? Neither is text a guarded name holds. */
const onlySubstitutionOutput = (segment: string): boolean =>
  [...segment].every((unit) => tagMeaningAt(unit)?.standsIn === true || WORD_ENDING_METACHARACTERS.test(unit));

/** Could this token — an unquoted glob (star/question/`[…]`) — expand to a
 *  path that reaches AT or INTO one of the given guarded dirs? True when the
 *  dir's segments are a leading fnmatch of the token's, so a globbed state-dir
 *  prefix or a `rm /tmp/<star>` both enter scope even though no literal
 *  survives collapse. `.` segments are dropped first — `./.l*` names exactly
 *  what `.l*` names, so a leading `./` cannot shift the alignment past the
 *  guarded dir.
 *
 *  A token whose every segment is only substitution output (`$(cat f)`,
 *  `./$(a)/$(b)`) names nothing: it carries no literal text, so it could name
 *  any path at all. Matched like `*`, it would put every line that uses a
 *  substitution's output as a word in scope (`kill $(pgrep x)`, every
 *  `for f in $(…); do` loop), because it matches each one-segment guarded
 *  directory (`.loom`). A substitution's output reaches guarded state through
 *  the literal text it completes (`.claude/stat$(printf e)`) or through the
 *  text its body spells (`$(echo .loom)`, the substitutions-literal view), and
 *  both are still read (ADR-0148). */
function tokenGlobHitsGuardedDir(
  token: string,
  dirs: readonly (readonly string[])[],
  policy: LeadingDotPolicy,
  budget: ReadingBudget,
): boolean {
  if (!holdsGlob(token)) return false;
  const tok = token.split("/").filter((s) => s !== "" && s !== ".");
  if (tok.every(onlySubstitutionOutput)) return false;
  return dirs.some(
    (dir) => tok.length >= dir.length && dir.every((seg, k) => segmentGlobMatches(tok[k], seg, policy, budget)),
  );
}

/** Each substitution as empty output: the rendering behind `blankSubstitutions`. */
const BLANK: SubstitutionRendering = () => [];

/**
 * A matching view where command/process substitutions and backticks are
 * collapsed to EMPTY — one output a substitution can produce (`$(:)` → "",
 * `` `false` `` → ""). bash reassembles a guarded literal fragmented across
 * such a substitution (`.claude/stat$(:)e` → `.claude/state`), which the
 * substitutions-LITERAL view conceals; testing BOTH views (see
 * referencesPattern) closes that fragmentation channel while the literal view
 * still surfaces a guarded token sitting INSIDE a body, so flattenSubstitutions
 * + recursive judging still engages for a write hidden in a substitution.
 * Reveal-monotonic: emptying a span only JOINS the literal fragments around it,
 * exactly as an empty-output substitution does. Quote-awareness is delegated to
 * findSubstitutions (single quotes suppress substitution; a `'` inside double
 * quotes stays literal); an unclosed opener blanks to end (maximal reveal —
 * decide() fails such unbalanced lines closed anyway).
 *
 * EXPORTED for the walker-divergence property net. */
export function blankSubstitutions(text: string): string {
  return renderSubstitutions(findSubstitutions(text), BLANK);
}

/**
 * A matching view where command/process substitutions and backticks are
 * replaced by their output part (`substitutionOutput`): the substitution
 * WILDCARD (the `opaque` word part, matched like `*` but exempt from the
 * leading-dot rule) for all but the one known word below — modeling the
 * THIRD output channel the empty and literal views miss: a substitution whose
 * runtime output is a NONEMPTY fragment that COMPLETES a guarded literal when
 * concatenated with the literal text around it.
 * `rm -rf .claude/stat$(printf e)` reassembles to
 * `.claude/state` bash-side (verified against real bash), but the empty view
 * DROPS the completing `e` (`.claude/stat` → no match) and the literal view
 * keeps `$(printf e)` inline (no `.claude/state`) — neither models output that
 * ADDS characters joining two literal fragments into a guarded token. Since a
 * substitution's output is not statically knowable, `*` is the fail-closed
 * model: referencesPattern's existing per-segment glob / guarded-dir
 * intersection test then fires whenever the surrounding literal plus the
 * wildcard can reach a guarded path (`.claude/stat*` fnmatches the
 * `.claude/state` dir; `.claude/*` reaches it too). Reveal-monotonic and
 * strictly ADDITIVE — this base is tested ALONGSIDE the empty and literal bases
 * (see referencesPattern), never instead of them, so it can only surface MORE
 * references, never hide one. referencesPattern renders this view and the
 * empty view from ONE walk (`findSubstitutions`), so the completion view
 * cannot diverge from the empty view on where a substitution is. Nested forms (`${x:-$(printf e)}` default,
 * `${PWD:+$(printf e)}` alternate) are covered because the wildcard is left in
 * the default/alternate word for collapseVariants to reveal (`${x:-*}` → `*`).
 *
 * The known word: the one substitution whose output the guard can know is a
 * `cat` quoted heredoc (`staticHeredocCat`) standing as an entire
 * double-quoted word — `gh pr create --body "$(cat <<'EOF' … EOF)"`. Its
 * output is the literal body, one word that joins no adjacent text, so it
 * cannot COMPLETE a guarded literal the way an opaque output can; it stands as
 * the known-word tag, which matches no guarded pattern and can form no
 * redirect, separator, quote or glob. Whether the literal itself names
 * guarded state is still judged: the substitutions-LITERAL view keeps the body
 * text inline, and placeholderFor classifies the body. Every other
 * substitution — an unquoted delimiter, any other command, unquoted or
 * adjacent placement, a literal that starts with `-` — keeps the opaque
 * wildcard. bash 3.2 (macOS `/bin/bash`) mis-parses this form, closing `$(` by
 * quote-tracked paren scanning; an apostrophe in the body is then a syntax
 * error and nothing runs. Any shorter span it could pick still lies inside the
 * body, whose text is judged for guarded references either way.
 *
 * It is the one output rendering (`outputRendering`): the subagent guard's
 * known view of a line renders each substitution the same way.
 */
const WILDCARD: SubstitutionRendering = outputRendering;

/** Characters an unquoted word may hold and still mean exactly themselves:
 *  no expansion, glob, brace, tilde, comment or operator character. */
const LITERAL_UNQUOTED = /^[A-Za-z0-9_.,:/@%+=-]$/;

/** The characters a backslash escapes inside double quotes; before any other
 *  character it stays literal. */
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", '"', "\\"]);

/**
 * The value of a word bash performs no expansion on, read through its quotes,
 * or null: single-quoted text as written, double-quoted text with no `$` or
 * backtick (and its backslash escapes applied), and unquoted characters from
 * {@link LITERAL_UNQUOTED} or escaped by a backslash. Unlike staticSpelling it
 * reads `'{print $1}'` as `{print $1}` — the `$` is inside single quotes — so
 * a program word can be judged by its text (loom#282). A word holding a
 * substitution's output (an opaque or a known-word part, alone or in a
 * guarded placeholder) has no value the guard read from it, so it is null too.
 */
export function literalSpelling(word: string): string | null {
  if (holdsAnyTag(word)) return null;
  let value = "";
  for (let index = 0; index < word.length; index++) {
    const char = word[index] as string;
    if (char === "'") {
      const close = word.indexOf("'", index + 1);
      if (close === -1) return null;
      value += word.slice(index + 1, close);
      index = close;
    } else if (char === '"') {
      const inner = doubleQuotedValue(word, index + 1);
      if (inner === null) return null;
      value += inner.value;
      index = inner.close;
    } else if (char === "\\") {
      const next = word[index + 1];
      if (next === undefined) return null;
      if (next !== "\n") value += next;
      index++;
    } else if (LITERAL_UNQUOTED.test(char)) {
      value += char;
    } else {
      return null;
    }
  }
  return value;
}

/** The value of a double-quoted region opened before `start` and the index of
 *  its closing quote, or null when it expands something or never closes. */
function doubleQuotedValue(word: string, start: number): Readonly<{ value: string; close: number }> | null {
  let value = "";
  for (let index = start; index < word.length; index++) {
    const char = word[index] as string;
    if (char === '"') return { value, close: index };
    if (char === "$" || char === "`") return null;
    if (char === "\\") {
      const next = word[index + 1];
      if (next === undefined) return null;
      if (DOUBLE_QUOTE_ESCAPABLE.has(next)) { value += next; index++; continue; }
      if (next === "\n") { index++; continue; }
    }
    value += char;
  }
  return null;
}

/**
 * A view with every path's `.` segments dropped and each `..` folded into the
 * segment before it, as the kernel resolves them: `/tmp/./claude-subagents`
 * and `/tmp/x/../claude-subagents` both name the subagent dir, and the front
 * gate must see either spelling as that dir (loom#282). Lexical, so a symlink
 * before a `..` may resolve elsewhere; that only reveals a name the kernel
 * would not reach. referencesPattern tests these views BESIDE the unfolded one,
 * never instead of it, so folding cannot hide a mention. The first is the view
 * with each path folded; every other way a path may fold (`foldedPaths`) stands
 * alone. Null when one may fold in too many.
 */
function foldDotSegments(view: string, budget: ReadingBudget): readonly string[] | null {
  const others: string[] = [];
  let first = "";
  for (const path of view.split(/(\s+)/)) {
    const folded = path.includes("/") ? foldedPaths(path, budget) : [path];
    if (folded === null) return null;
    first += folded[0] ?? "";
    for (const other of folded.slice(1)) others.push(other);
  }
  return [first, ...others];
}

/** How many ways one path may fold before its reading fails closed. */
const MAX_FOLDINGS = 256;

/** May the shell put parent segments in this one's place: a substitution's output in it (`$(echo ..)`, `.$(echo .)`), or
 *  a pattern that an older bash matches with `..` (`.?`)? */
const mayBeParents = (segment: string, budget: ReadingBudget): boolean =>
  holdsGlob(segment) && segmentGlobMatches(segment, "..", "explicit-only", budget);

/** Does the segment hold text of its own, no wildcard stand-in and no dot? */
const holdsText = (segment: string): boolean => [...segment].some((character) => character !== "." && !isWildcardStandIn(character));

/** A place in a path: its last segment, and the place that stands in. Null before the first segment. */
type Place = Readonly<{ segment: string; above: Place }> | null;

const ROOT: Place = Object.freeze({ segment: "", above: null });

/** The place above `place`; null at the root, and among the parents a relative path starts with. */
function parentOf(place: Place): Place {
  if (place === null || place.segment === "" || place.segment === "..") return null;
  // What a relative path folds away entirely leaves a leading `/`: only a name is asked for, not where it is.
  return place.above ?? ROOT;
}

function spelled(place: Place): string {
  const segments: string[] = [];
  for (let at = place; at !== null; at = at.above) segments.push(at.segment);
  return segments.reverse().join("/");
}

/**
 * Every path `path` may be once its `.` and `..` segments are folded: one, unless a segment before a name may itself be
 * parents (`mayBeParents`), which then goes up any number of segments, since a command may print `../..` too. With
 * nothing named after it, such a segment is any path at all, and is left to be one. Null past `MAX_FOLDINGS`, and past the
 * `budget`.
 */
export function foldedPaths(path: string, budget: ReadingBudget): readonly string[] | null {
  if (!spend(budget, path.length)) return null;
  const segments = path.replace(/\/{2,}/g, "/").split("/");
  const lastNamed = segments.findLastIndex(holdsText);
  let places: ReadonlySet<Place> = new Set([null]);
  for (const [index, segment] of segments.entries()) {
    if (segment === "." && index > 0) continue;
    const rising = index < lastNamed && mayBeParents(segment, budget);
    if (!spend(budget, places.size * (rising ? index + 1 : 1) * FOLDING_COST)) return null;
    const next = new Set<Place>();
    for (const place of places) {
      const parent = parentOf(place);
      next.add(segment === ".." && parent !== null ? parent : { segment, above: place });
      for (let up = rising ? parent : null; up !== null && next.size <= MAX_FOLDINGS; up = parentOf(up)) next.add(up);
      if (next.size > MAX_FOLDINGS) return null;
    }
    places = next;
  }
  if (!spend(budget, places.size * path.length)) return null;
  return [...new Set([...places].map(spelled))];
}

/**
 * The glob tokens of a matching view: each whitespace-cut token, and beside it
 * each part a word-ending metacharacter cuts from it. bash ends a word at an
 * unquoted `;`, `&`, `|`, `(`, `)`, `<` or `>`, so `(rm -rf .claude/stat*)`
 * globs the word `.claude/stat*`; as one token, the glued `)` would sit in the
 * last path segment and match no guarded name. The view is quote-collapsed, so
 * it cannot tell a quoted metacharacter from an unquoted one: the parts are
 * tested beside the uncut token, never instead of it, and a quoted pattern a
 * program expands itself (`find -path '/tmp/[!;]laude-subagents'`) keeps its
 * reading. Additive, like every base view of referencesPattern (ADR-0148).
 */
const globTokens = (view: string): readonly string[] =>
  view.split(/\s+/).flatMap((token) => {
    const parts = token.split(WORD_ENDING_METACHARACTERS);
    return parts.length > 1 ? [token, ...parts] : [token];
  });

/** Does one expanded word name a guarded path, or reach a guarded directory as a glob? */
function wordReferences(
  word: string,
  pattern: RegExp,
  dirs: readonly (readonly string[])[],
  policy: LeadingDotPolicy,
  budget: ReadingBudget,
): boolean {
  // `s[x[t]ate` is one class, which revealing `[t]` would break: the word is read as written too.
  return [...new Set([word, collapseSingleCharClass(word)])].some((revealed) => {
    // Bash collapses a run of `/` in a path to one (`/tmp//claude-subagents`
    // → `/tmp/claude-subagents`); reveal it so a doubled slash can't hide the
    // guarded dir literal. Reveal-monotonic — only ever joins path parts.
    const view = revealed.replace(/\/{2,}/g, "/");
    const folded = foldDotSegments(view, budget);
    return folded === null || [...new Set([view, ...folded])].some((spelled) =>
      pattern.test(unmarked(spelled)) || globTokens(spelled).some((token) => tokenGlobHitsGuardedDir(token, dirs, policy, budget)));
  });
}

/**
 * Does the text reference a guarded path under EVERY bash word-expansion that
 * can reassemble a guarded literal (quote collapse, substitution-to-empty,
 * brace expansion, single-char class reveal) or reach a guarded directory via a
 * residual glob? Reveal-monotonic and fail-closed: a word of unbounded brace
 * expansion, or a `budget` that is spent, counts as a reference. A guarded name
 * holds nothing that ends a word, so each view is judged by its words
 * (`braceWords`, ADR-0199); where a configured directory does hold such a
 * character, the view is judged as one word. This is the front gate and
 * chain/segment scope predicate. THREE substitution base views are
 * tested — substitutions LITERAL (surfaces a guarded token inside a body),
 * substitutions EMPTY (surfaces a literal fragmented across an empty-output
 * `$(…)`/backtick, which joins the fragments bash-side), and substitutions WILDCARD (surfaces a literal
 * COMPLETED by a nonempty substitution output — `.claude/stat$(printf e)` →
 * `.claude/state`, caught as the glob `.claude/stat*` reaching the guarded
 * dir). All three are additive: a reference under any one blocks.
 */
export function referencesPattern(
  text: string,
  pattern: RegExp,
  dirs: readonly (readonly string[])[],
  policy: LeadingDotPolicy,
  budget: ReadingBudget,
): boolean {
  const found = findSubstitutions(text);
  // Reveal-monotonic bases, deduped: substitutions LITERAL vs EMPTY vs WILDCARD,
  // each under every bounded per-expansion parameter-state cross-product. An
  // unbounded parameter view set fails closed, exactly like brace expansion.
  const variantGroups = [text, renderSubstitutions(found, BLANK), renderSubstitutions(found, WILDCARD)]
    .map((base) => quotedBothWays(base, budget));
  const extent = dirs.some((dir) => dir.some((segment) => PART_END.test(segment))) ? "text" : "part";
  // The views share most of their words, and each is matched once.
  const words = new Set<string>();
  for (const group of variantGroups) {
    if (group === null) return true;
    for (const base of group) {
      const found = braceWords(base, budget, extent);
      if (found === null) return true;
      // What was quoted still counts within a bracket class.
      for (const word of found) words.add(word.includes("[") ? word : unmarked(word));
    }
  }
  return [...words].some((word) => wordReferences(word, pattern, dirs, policy, budget));
}
