/**
 * Word parts: what a guard text is made of once its substitutions are
 * replaced (loom#286, ADR-0117). Pure.
 *
 * A substitution's output is not text the guard read from the command line,
 * so it is not a literal. It is one of two tags:
 *
 *   opaque     — output unknown at guard time: any text, a leading `.`
 *                included. Matched like the glob `*`, except that bash's
 *                leading-dot rule does not apply (`$(printf .lo)om` really can
 *                produce `.loom`), and never a static spelling.
 *   known-word — the output of a quoted `cat` heredoc standing as a whole
 *                double-quoted word whose text is not an option: one static
 *                word, judged as an operand. Its text is read where the guard
 *                judges the body, never from the tag, so the tag has no literal
 *                value.
 *
 * The shell grammar the guards judge through is a set of text scanners, so a
 * tag travels inside the text as one reserved code unit outside every shell
 * syntax class: it can never form a redirect, separator, quote, glob or
 * expansion, and a word holding one stays one word. This module is the only
 * place that knows those code units, in one table that pairs each tag with its
 * code unit, its glyph, its part and what it means ({@link TagMeaning});
 * rendering, reading, display and every stage's judgment of a tag are derived
 * from it. Code writes a tag by rendering a {@link WordPart} and reads one
 * through {@link tagAt} / {@link wordParts} / {@link tagMeaningAt}; nothing
 * compares text against a tag's code unit, no stage outside this module
 * compares a tag's name, and no tag is spelled with letters a pattern or a
 * classifier could read as a word.
 *
 * No text from outside the codec can spell a tag (loom#314, ADR-0125). A tag's
 * code unit is a Unicode noncharacter from the reserved block U+FDD0–U+FDEF,
 * which Unicode keeps for a program's internal use, and text from outside —
 * the command line, a script the guard reads, operator configuration such as
 * `LOOM_SUBAGENT_DIR` — enters guard text only through {@link literalText},
 * which reads every code unit of that block as U+FFFD, a literal character
 * outside the literal class. So a `∗` or `≡` typed on the line is the literal
 * character it is, judged exactly as `é` is, and every tag in guard text is one
 * this codec wrote. A refusal shows each tag as its glyph ({@link displayText}):
 * `∗` for an opaque output, `≡` for a known word.
 *
 * The types carry both readings. {@link LiteralText} is outside text read, and
 * {@link GuardText} is any text the guard judges. {@link DisplayText} is text
 * shown, which no grammar entry takes. A whole structure is read
 * ({@link literalFields}) or shown ({@link displayFields}) by one walk over
 * every text it holds, so no caller lists its fields.
 *
 * A literal part never holds a tag: {@link wordParts} is its only minter, and
 * it mints one only from the text between tags, so every part list renders and
 * reads back to itself.
 */

/** The kinds of part the guard did not read from the command line. */
export type WordTag = "opaque" | "known-word";

/** A tag's part: the tag alone, carrying no text. */
export type TagPart<K extends WordTag = WordTag> = K extends WordTag ? Readonly<{ kind: K }> : never;

/**
 * Text the guard read from the command line, holding no tag character. The
 * class is this module's own and {@link wordParts} alone constructs it. Its
 * private mark is a name no object built elsewhere can carry, whatever that
 * object is cast to, and rendering reads a literal's text only through the
 * mark ({@link LiteralPart.textOf}): a forged literal never becomes guard text.
 */
class LiteralPart {
  readonly kind: "literal" = "literal";
  readonly #minted = true;

  constructor(readonly text: string) {
    Object.freeze(this);
  }

  /** A literal part's text. A part this module did not mint is a defect in
   *  its caller, never text: it throws rather than render. */
  static textOf(part: LiteralPart): string {
    if (!(#minted in part)) throw new Error(`not a literal part the word-parts codec minted: ${JSON.stringify(part)}`);
    return part.text;
  }
}

/** One part of a guard word. */
export type WordPart = LiteralPart | TagPart;

/**
 * What a tag means to every stage that reads guard text. Each stage asks this
 * record, never a tag's name, so what a tag means is decided once, here:
 *
 * - `standsIn`: it matches like the glob `*`, any text inside one path segment,
 *   and carries no literal text of its own (a wildcard stand-in). A tag that
 *   does not stand in matches only itself, as a literal character does.
 * - `leadingDot`: it may produce a path segment's leading `.`, which bash's
 *   leading-dot rule never lets `*`, `?` or a range match.
 * - `runtime`: the shell completes its text at runtime.
 * - `splices`: a bound value holding it splices faithfully in place of a plain
 *   reference to the name (it stands for exactly what the shell would print).
 */
export type TagMeaning = Readonly<{ standsIn: boolean; leadingDot: boolean; runtime: boolean; splices: boolean }>;

/**
 * The code units a tag may be: the 32 noncharacters U+FDD0–U+FDEF, which
 * Unicode reserves for a program's internal use. None is half of a surrogate
 * pair, so a reader that walks code units and one that walks code points read
 * the same tags.
 */
const RESERVED_UNIT = /[\uFDD0-\uFDEF]/g;

/** Is `text` exactly one reserved code unit? */
const isReservedUnit = (text: string): boolean => /^[\uFDD0-\uFDEF]$/.test(text);

/** What a reserved code unit in outside text reads as: a literal character outside the literal class. */
const REPLACEMENT = "\uFFFD";

/** One row of the tag table: the tag's reserved code unit, the glyph a refusal shows it as, its part and its meaning. */
type TagRow<K extends WordTag> = Readonly<{ character: string; glyph: string; part: TagPart<K>; meaning: TagMeaning }>;

/**
 * A table row whose character is exactly one code unit of the reserved block.
 * One code unit, so the tag renders as one position of guard text: two
 * renderings of one scan that differ only in which tag a substitution stands
 * as are then aligned position for position (`substitutionViews` in
 * core/shell-substitution relies on it). Reserved, so no outside text read
 * through {@link literalText} can spell it. Its glyph is display text and holds
 * no reserved code unit. A row that breaks any of this throws when the module
 * loads, so no build ships it.
 */
function tagRow<K extends WordTag>(kind: K, character: string, glyph: string, meaning: TagMeaning): TagRow<K> {
  if (!isReservedUnit(character)) {
    throw new Error(`the ${kind} tag's character must be one code unit of U+FDD0–U+FDEF, got ${JSON.stringify(character)}`);
  }
  if (glyph === "" || [...glyph].some(isReservedUnit)) {
    throw new Error(`the ${kind} tag's glyph must be display text with no reserved code unit, got ${JSON.stringify(glyph)}`);
  }
  return Object.freeze({ character, glyph, part: Object.freeze({ kind }) as TagPart<K>, meaning: Object.freeze(meaning) });
}

/**
 * The one tag table: each tag's reserved code unit, its glyph, its part and
 * what it means (`TagMeaning`). U+FDD0, shown as `∗`, is the opaque output:
 * unknown text that matches like `*`, may produce a leading `.`, is completed
 * at runtime and splices as what the substitution prints. U+FDD1, shown as
 * `≡`, is a known word: one static operand whose text the guard reads from the
 * body, so it matches only itself and never splices. Total over
 * {@link WordTag}, so a new tag does not compile until it has a code unit, a
 * glyph, a part and a meaning here.
 */
const TAG_TABLE: { readonly [K in WordTag]: TagRow<K> } = Object.freeze({
  opaque: tagRow("opaque", "\uFDD0", "∗", { standsIn: true, leadingDot: true, runtime: true, splices: true }),
  "known-word": tagRow("known-word", "\uFDD1", "≡", { standsIn: false, leadingDot: false, runtime: false, splices: false }),
});

const TAG_OF_CHARACTER: ReadonlyMap<string, WordTag> = new Map(
  (Object.keys(TAG_TABLE) as WordTag[]).map((tag) => [TAG_TABLE[tag].character, tag]),
);

declare const guardTextBrand: unique symbol;
declare const literalTextBrand: unique symbol;
declare const displayTextBrand: unique symbol;

/**
 * Text the guard judges: every tag it holds is one this codec wrote. Minted by
 * {@link literalText} (outside text, read) and {@link renderWordParts} (parts,
 * rendered). Each grammar entry takes the line it judges branded. A span the
 * grammar cuts from guard text, or a word it joins, is guard text too but
 * stays a plain `string`: the brand marks where text enters the grammar, not
 * every derivation inside it (ADR-0125).
 */
export type GuardText = string & { readonly [guardTextBrand]: true };

/** Text from outside the codec, read: guard text that holds no reserved code
 *  unit, so no tag. Minted only by {@link literalText}. */
export type LiteralText = GuardText & { readonly [literalTextBrand]: true };

/** Guard text as a refusal shows it: each tag as its glyph. It is not guard
 *  text, so no grammar entry takes it. Minted only by {@link displayText}. */
export type DisplayText = string & { readonly [displayTextBrand]: true };

/**
 * Text from outside the codec — a command line, a script's text, operator
 * configuration, a decoded escape — as guard text: every code unit of the
 * reserved block reads as U+FFFD, a literal character outside the literal
 * class, and every other code unit is kept. Total and idempotent; the only way
 * outside text becomes guard text, so no outside text can spell a tag.
 */
export const literalText = (raw: string): LiteralText => raw.replace(RESERVED_UNIT, REPLACEMENT) as LiteralText;

/**
 * Guard text as a refusal shows it: each tag as its glyph (`∗`, `≡`), every
 * other code unit as it is. For messages and refusal fields only: the result is
 * {@link DisplayText}, which no grammar entry takes, since a glyph is literal
 * text.
 */
export const displayText = (guardText: string): DisplayText =>
  guardText.replace(RESERVED_UNIT, (unit) => {
    const tag = TAG_OF_CHARACTER.get(unit);
    return tag === undefined ? REPLACEMENT : TAG_TABLE[tag].glyph;
  }) as DisplayText;

/**
 * A structure with every free text in it as `Text`: a `string` field, or one
 * of guard or display text, becomes `Text`, through arrays, records and what a
 * function returns. A string literal type (a rule's name, a union's kind) is
 * not free text and stays as it is. A set or a map keeps its declared type,
 * because a membership query takes any word; the walk still reads every entry.
 */
type Texts<T, Text extends string> =
  T extends string ? (string extends T ? Text : T extends GuardText | DisplayText ? Text : T)
  : T extends (...args: infer A) => infer R ? (...args: A) => Texts<R, Text>
  : T extends ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> ? T
  : T extends readonly (infer U)[] ? readonly Texts<U, Text>[]
  : T extends object ? { readonly [K in keyof T]: Texts<T[K], Text> }
  : T;

/** A structure of outside text, read: every text in it is {@link LiteralText}. */
export type LiteralFields<T> = Texts<T, LiteralText>;

/** A structure of guard text, shown: every text in it is {@link DisplayText}. */
export type DisplayFields<T> = Texts<T, DisplayText>;

const isRecord = (value: object): value is Readonly<Record<string, unknown>> => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Every text of `value` through `read`: a string, the items of an array, the
 * entries of a set, the keys and values of a map, the fields of a plain record
 * and what a function returns, which is read each time it is called (with its
 * record as `this`, its arguments as they are). A number, a boolean, null and
 * undefined hold no text. Any other object might hold text the walk cannot
 * see, so it throws: such a structure is a defect in the caller's type, never
 * input.
 */
function mapTexts(value: unknown, read: (text: string) => string, owner?: object): unknown {
  if (typeof value === "string") return read(value);
  if (typeof value === "function") return (...args: readonly unknown[]): unknown => mapTexts(Reflect.apply(value, owner, args), read);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.map((item) => mapTexts(item, read));
  }
  if (value instanceof Set) return new Set([...value].map((item: unknown) => mapTexts(item, read)));
  if (value instanceof Map) {
    return new Map([...value].map(([key, item]: readonly [unknown, unknown]) => [mapTexts(key, read), mapTexts(item, read)]));
  }
  if (!isRecord(value)) throw new Error(`a structure of text holds only text, arrays, records, sets, maps and functions: ${Object.prototype.toString.call(value)}`);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapTexts(item, read, value)]));
}

/**
 * A structure of outside text — the subagent context, the guarded locations —
 * as guard text: every text in it read through {@link literalText}, in one
 * walk. A field added to the structure is read with the rest, since no caller
 * lists the fields; its type says so ({@link LiteralFields}).
 */
export const literalFields = <T>(value: T): LiteralFields<T> => mapTexts(value, literalText) as LiteralFields<T>;

/**
 * A structure of guard text — a refusal, a verify invocation — as it is shown:
 * every text in it through {@link displayText}, in one walk, so a field added
 * to it is shown with the rest and never shows a reserved code unit.
 */
export const displayFields = <T>(value: T): DisplayFields<T> => mapTexts(value, displayText) as DisplayFields<T>;

/** A substitution's output the guard cannot know. */
export const OPAQUE_PART: TagPart = TAG_TABLE.opaque.part;

/** A known heredoc word's output: a static operand. */
export const KNOWN_WORD_PART: TagPart = TAG_TABLE["known-word"].part;

/** The tag one character of guard text stands for, or null for literal text. */
export const tagAt = (character: string | undefined): WordTag | null =>
  character === undefined ? null : TAG_OF_CHARACTER.get(character) ?? null;

/** What a tag part means. */
export const tagMeaning = (part: TagPart): TagMeaning => TAG_TABLE[part.kind].meaning;

/** What the tag one character of guard text stands for means, or null for literal text. */
export function tagMeaningAt(character: string | undefined): TagMeaning | null {
  const tag = tagAt(character);
  return tag === null ? null : TAG_TABLE[tag].meaning;
}

/** The guard text for a sequence of parts. A literal part this module did not
 *  mint throws (`LiteralPart.textOf`). */
export const renderWordParts = (parts: readonly WordPart[]): GuardText =>
  parts.map((part) => (part.kind === "literal" ? LiteralPart.textOf(part) : TAG_TABLE[part.kind].character)).join("") as GuardText;

/**
 * Guard text read into its parts: each tag is its tag, and the text between
 * them is literal; adjacent literal text is one part. Total, and
 * `renderWordParts(wordParts(text))` is `text`. Outside text is guard text
 * only once read through {@link literalText}, and then holds no tag.
 */
export function wordParts(text: string): readonly WordPart[] {
  const parts: WordPart[] = [];
  let literal = "";
  for (const character of text) {
    const tag = tagAt(character);
    if (tag === null) {
      literal += character;
      continue;
    }
    if (literal !== "") parts.push(new LiteralPart(literal));
    literal = "";
    parts.push(TAG_TABLE[tag].part);
  }
  if (literal !== "") parts.push(new LiteralPart(literal));
  return parts;
}

/** Does the text hold a tag whose text the shell completes at runtime ({@link TagMeaning}`.runtime`)? */
export const holdsRuntimeTag = (text: string): boolean => [...text].some((character) => tagMeaningAt(character)?.runtime === true);

/** Does the text hold any part the guard did not read from the command line? */
export const holdsAnyTag = (text: string): boolean => [...text].some((character) => tagAt(character) !== null);
