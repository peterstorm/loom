/**
 * Where a value written in an expression goes.
 *
 * A name that stands for a Result is mentioned for two reasons: to hand the
 * value on (it is returned, thrown, yielded, passed, stored, spread, or put in
 * an object, an array or a template), or to ask something about it (is it
 * there, what type is it, is it that other one). `goesOn` tells which by
 * climbing out of the expression, operator by operator, until something takes
 * the value or an answer about it stands in its place.
 *
 * `a || b` and `a ?? b` come out as one of their operands, and a ternary as one
 * of its arms, so there the climb goes on from the whole. The left of `&&` comes
 * out only when it is nothing, and a condition never does.
 *
 * What the climb does not know (arithmetic, an index, a member of a
 * parenthesised value) counts as going on: the rule errs to silence.
 *
 * Pure.
 */

import {
  expressionStart,
  groupStart,
  isGrouping,
  isTernary,
  listItemEnd,
  matchAt,
  nameBefore,
  operandBefore,
  scan,
  significantBefore,
  significantFrom,
  ternaryColon,
  ternaryQuestion,
  wordEndingAt,
  wordStart,
  type Extent,
  type ScriptText,
} from "../script-text";
import { isPayload } from "./result-tag";

const ASSERTED = /\s*(?:as|satisfies)(?![\w$])/y;
/** An operator whose answer is a boolean, after its left operand. */
const COMPARES = /\s*(?:[=!]==?|[<>](?![<>])|(?:instanceof|in)(?![\w$]))/y;
/** The same, before its right operand; not the `>` of an arrow. */
const COMPARED = /(?:[=!]=|(?<!=)>|<|[<>]=)$/;
const ASKING_WORDS: ReadonlySet<string> = new Set(["typeof", "void", "delete", "instanceof", "in", "case"]);
const ASKING_HEADS: ReadonlySet<string> = new Set(["if", "while", "switch", "for"]);
const PATTERN_KEYS = /(?:^|,)\s*(\.\.\.|[\w$]+)/g;

/** Is one of the operators that come out as an operand written at `at`? */
const isLogical = (code: string, at: number): boolean => ["&&", "||", "??"].some((operator) => code.startsWith(operator, at));

/** The operand with its non-null `!`. */
function pastNonNull(code: string, end: number): number {
  const next = significantFrom(code, end);
  return code[next] === "!" && code[next + 1] !== "=" ? pastNonNull(code, next + 1) : end;
}

/** The operand with its non-null `!` and the types asserted of it. */
function pastAssertions(text: ScriptText, end: number): number {
  const { code } = text;
  const from = pastNonNull(code, end);
  const asserted = matchAt(ASSERTED, code, from);
  if (asserted === null) return from;
  return scan(text, from + asserted[0].length, (at) => "!=".includes(code.charAt(at)) || isTernary(code, at) || isLogical(code, at));
}

/** The operand with everything that leaves it the same value: a non-null `!`, and grouping parentheses, a type asserted inside them included. */
export function sameValue(text: ScriptText, { start, end }: Extent): Extent {
  const { code, partner } = text;
  const open = significantBefore(code, start);
  const close = significantFrom(code, pastAssertions(text, end));
  return code[open] === "(" && partner[open] === close && isGrouping(code, open)
    ? sameValue(text, { start: open, end: close + 1 })
    : { start, end: pastNonNull(code, end) };
}

/** The plain name whose member the `.` at `dot` may read: through a non-null `!`, a `?.`, or as the first name in parentheses.
 *  Whether those leave it the same value is `sameValue`'s to say, of each use. */
export function memberOwner(text: ScriptText, dot: number): Readonly<{ name: string; at: number }> | null {
  const { code, partner } = text;
  const last = operandBefore(code, dot);
  if (partner[last] === -1) return nameBefore(code, dot);
  const named = /^\([\s(]*([A-Za-z_$][\w$]*)/.exec(code.slice(partner[last], last));
  return named === null ? null : { name: named[1], at: partner[last] + named[0].length - named[1].length };
}

/** Does the pattern closing at `close` take more of the value than its tag and its payload? */
function takesFailure({ code, partner }: ScriptText, close: number): boolean {
  if (code[close] !== "}" || partner[close] === -1) return true;
  return [...code.slice(partner[close] + 1, close).matchAll(PATTERN_KEYS)].some(([, key]) => !isPayload(key));
}

/** Does the value written first between the parentheses opening at `open` go on? */
function isTakenByParentheses(text: ScriptText, open: number): boolean {
  const { code, partner } = text;
  const group = groupStart(code, open);
  if (group === null) return !ASKING_HEADS.has(wordEndingAt(code, significantBefore(code, open)));
  // `Boolean(…)` answers; plain parentheses come out as what they hold.
  return group === open && (partner[open] === -1 || goesOn(text, { start: open, end: partner[open] + 1 }));
}

/** Does what stands before an expression that has no operator left to either side take its value? */
function isTaken(text: ScriptText, { start, end }: Extent): boolean {
  const { code } = text;
  const before = significantBefore(code, start);
  // A statement of its own: the value is dropped there.
  if (before === -1 || ";})".includes(code.charAt(before))) return false;
  if (code[before] === "=") return takesFailure(text, significantBefore(code, before));
  if (code[before] === "(") return isTakenByParentheses(text, before);
  // An object or a template holds it; a block does not.
  if (code[before] === "{") return [",", "}"].includes(code[significantFrom(code, end)]);
  // `return`, `throw`, `yield`, a `,`, a `:`, a `...`, and whatever this does not know.
  return true;
}

/** The whole expression that comes out as the value in the extent on one of its ways, or null when none is around it. */
function comesOutAs(text: ScriptText, { start, end }: Extent): Extent | null {
  const { code } = text;
  const before = significantBefore(code, start);
  const after = significantFrom(code, end);
  if (isLogical(code, before - 1)) return { start: expressionStart(text, before - 1), end };
  // Not the left of a `&&`: `goesOn` has answered that one.
  if (isLogical(code, after)) {
    const stops = (at: number): boolean => ",:".includes(code.charAt(at)) || isTernary(code, at);
    return { start: expressionStart(text, start), end: scan(text, after + 2, stops) };
  }
  if (isTernary(code, before)) {
    return { start: expressionStart(text, before), end: listItemEnd(text, ternaryColon(text, before) + 1) };
  }
  const question = code[before] === ":" ? ternaryQuestion(text, before) : -1;
  return question === -1 ? null : { start: expressionStart(text, question), end };
}

/** Does the value written in the extent go on, or does the code around it only ask about it? */
export function goesOn(text: ScriptText, operand: Extent): boolean {
  const { code } = text;
  const { start } = operand;
  const end = pastAssertions(text, operand.end);
  const before = significantBefore(code, start);
  const after = significantFrom(code, end);
  const word = wordEndingAt(code, before);
  if (word === "await") return goesOn(text, { start: wordStart(code, before), end });
  const asked = ASKING_WORDS.has(word)
    || code[before] === "!"
    || matchAt(COMPARES, code, end) !== null
    || COMPARED.test(code.slice(Math.max(0, before - 1), before + 1))
    || code.startsWith("&&", after)
    || isTernary(code, after);
  if (asked) return false;
  if (code[after] === "." || code[after] === "[" || code[after] === "(") return true;
  const whole = comesOutAs(text, { start, end });
  return whole === null ? isTaken(text, { start, end }) : goesOn(text, whole);
}
