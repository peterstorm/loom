/**
 * Does the code that runs after a failure fail in its own words?
 *
 * `if (!id.ok) return refused("the request names no order")` loses the cause
 * and stays a failure: whoever called still learns that it failed, and where.
 * That is a weaker defect than a failure turned into an empty list, and it is
 * how code states a parse failure in its caller's terms, so no-unread-failure
 * lets it pass (ADR-0223).
 *
 * Told by shape, from what the code yields:
 *   - a `throw`;
 *   - a value tagged `ok: false` or `success: false`;
 *   - a call to a constructor of failures, by the words such functions are
 *     named with (`err(…)`, `failure(…)`, `rejectOrder(…)`, `new OrderError(…)`);
 *   - a string of more than one word: what is yielded says what went wrong.
 *
 * Pure.
 */

import { OPENERS, closeOf, isWordChar, literalsIn, matchAt, scan, significantFrom, type Extent, type ScriptText } from "../script-text";

const TAGGED_FAILED = /(?<![\w$])(?:ok|success)\s*:\s*false(?![\w$])/;
const FAILURE_CALL =
  /(?<![\w$])(?:(?:err|error|fail|failed|failure|reject|rejected|refuse|refused|invalid)(?![a-z])[\w$]*|left|[\w$]*(?:Error|Failure|Failed|Rejected|Refused|Invalid))\s*\(/;
const TWO_WORDS = /\p{L}{2,}[^\p{L}\s]*\s+[^\p{L}\s]*\p{L}{2,}/u;
const YIELDS = /(return|throw)(?![\w$])/y;

/** Does the value written in the extent say that something failed? */
export function yieldsFailure(text: ScriptText, value: Extent): boolean {
  const written = text.code.slice(value.start, value.end);
  return TAGGED_FAILED.test(written)
    || FAILURE_CALL.test(written)
    || literalsIn(text, value).some(({ start, end }) => TWO_WORDS.test(text.content.slice(start, end)));
}

/** Every `return` and `throw` standing at the top level of the statements, and whether each fails. */
function outcomes(text: ScriptText, { start, end }: Extent): readonly boolean[] {
  const { code } = text;
  const found: boolean[] = [];
  for (let at = start; at < end; at += 1) {
    if (OPENERS.includes(code.charAt(at))) {
      at = closeOf(text, at);
      continue;
    }
    const word = isWordChar(code[at - 1]) ? null : matchAt(YIELDS, code, at);
    if (word === null) continue;
    const from = at + word[0].length;
    at = scan(text, from, () => false);
    found.push(word[1] === "throw" || yieldsFailure(text, { start: from, end: at }));
  }
  return found;
}

/** Do the statements of the extent — or of the one block it holds — end in a failure on every way out they show? */
export function endsInFailure(text: ScriptText, { start, end }: Extent): boolean {
  const first = significantFrom(text.code, start);
  const isBlock = text.code[first] === "{" && closeOf(text, first) === end - 1;
  const ways = outcomes(text, isBlock ? { start: first + 1, end: end - 1 } : { start, end });
  return ways.length > 0 && ways.every(Boolean);
}
