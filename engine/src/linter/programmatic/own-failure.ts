/**
 * Does the code that runs after a failure fail in its own words?
 *
 * `if (!id.ok) return refused("the request names no order")` loses the cause
 * and stays a failure: whoever called still learns that it failed, and where.
 * That is a weaker defect than a failure turned into an empty list, and it is
 * how code states a parse failure in its caller's terms, so no-unread-failure
 * lets it pass (ADR-0223).
 *
 * Statements fail when every way out of them does: a `throw`, or a `return` of
 * a value that says so. Falling off the end, a `continue` or a `break` goes on
 * as if nothing had failed. A value says so when each arm of its ternaries
 * does, by its shape:
 *   - it is tagged `ok: false` or `success: false`;
 *   - it calls a constructor of failures, by the words such functions are named
 *     with (`err(…)`, `rejectOrder(…)`, `new OrderError(…)`), or by a namespace
 *     of results (`Promise.reject(…)`, `Either.left(…)`);
 *   - it holds a string of more than one word, itself or as what it hands to a
 *     call (`bad("no such order")`).
 * What a log call is handed is told to the log and not to the caller, so none
 * of it counts: `logger.error("not saved")`, `log(new OrderError(id))`.
 *
 * Pure.
 */

import { waysOut, type WayOut } from "../script-flow";
import {
  CLOSERS,
  closeOf,
  isTernary,
  isWordChar,
  literalsIn,
  scan,
  significantBefore,
  significantFrom,
  ternaryColon,
  wordEndingAt,
  wordStart,
  type Extent,
  type ScriptText,
} from "../script-text";
import { ANY_TAG } from "./result-tag";

const TAGGED_FAILED = new RegExp(`(?<![\\w$])${ANY_TAG}\\s*:\\s*false(?![\\w$])`);
/** What a function that tells of something is named with. */
const TELLING = "log|warn|info|debug|trace|print|report|show|track|capture|notify";
const OWN_NAME =
  "(?!(?:handle|on|is|has)[A-Z_])(?:(?:err|error|fail|failed|failure|reject|rejected|refuse|refused|invalid|unavailable)(?![a-z])[\\w$]*|left|[\\w$]*(?:Err|Error|Failure|Failed|Rejected|Refused|Invalid|Unavailable))";
const NAMESPACED = "(?:Promise|Result|ResultAsync|Either|TaskEither|Effect|E|TE|R)\\s*\\.\\s*(?:err|error|fail|failure|left|reject)";
const FAILURE_CALL = new RegExp(
  `(?:(?<![\\w$.])(?:${OWN_NAME}|${NAMESPACED}|this\\s*\\.\\s*${OWN_NAME})|(?<![\\w$.])new\\s+(?:[\\w$]+\\s*\\.\\s*)*${OWN_NAME})\\s*\\(`,
);
const TELLING_NAME = new RegExp(`^(?:${TELLING})(?![a-z])`);
/** An object that writes a log, somewhere in the callee. */
const LOG_OBJECT = /(?<![\w$])(?:console|stdout|stderr|log|logger|[\w$]*(?:Log|Logger))(?![\w$])/;
const TWO_WORDS = /\p{L}{2,}[^\p{L}\s]*\s+[^\p{L}\s]*\p{L}{2,}/u;

/** Where the callee of the call whose `(` is at `open` begins: its name and every member and call before it. */
function calleeStart({ code, partner }: ScriptText, open: number): number {
  let start = open;
  for (;;) {
    const last = significantBefore(code, start);
    if (isWordChar(code[last])) start = wordStart(code, last);
    else if (last !== -1 && CLOSERS.includes(code.charAt(last)) && partner[last] !== -1) {
      start = partner[last];
      continue;
    } else return start;
    const dot = significantBefore(code, start);
    if (code[dot] !== ".") return start;
    start = code[dot - 1] === "?" ? dot - 1 : dot;
  }
}

/** Does the call whose `(` is at `open` write to a log? */
const tells = (text: ScriptText, open: number): boolean =>
  TELLING_NAME.test(wordEndingAt(text.code, significantBefore(text.code, open)))
  || LOG_OBJECT.test(text.code.slice(calleeStart(text, open), open));

/** The parts of a yielded value outside what its log calls are handed. */
function yieldedParts(text: ScriptText, { start, end }: Extent): readonly Extent[] {
  const parts: Extent[] = [];
  let from = start;
  for (let open = text.code.indexOf("(", start); open !== -1 && open < end; open = text.code.indexOf("(", open + 1)) {
    if (!tells(text, open)) continue;
    parts.push({ start: from, end: open });
    from = closeOf(text, open);
    open = from;
  }
  return from < end ? [...parts, { start: from, end }] : parts;
}

/** Each value the expression in the extent can come out as: the arms of its ternaries, or itself. */
function outcomesOf(text: ScriptText, value: Extent): readonly Extent[] {
  const { code } = text;
  const first = significantFrom(code, value.start);
  if (code[first] === "(" && significantFrom(code, closeOf(text, first) + 1) >= value.end) {
    return outcomesOf(text, { start: first + 1, end: closeOf(text, first) });
  }
  const question = scan(text, value.start, (at) => isTernary(code, at));
  if (question >= value.end || !isTernary(code, question)) return [value];
  const colon = ternaryColon(text, question);
  return [...outcomesOf(text, { start: question + 1, end: colon }), ...outcomesOf(text, { start: colon + 1, end: value.end })];
}

/** Does the value written in the extent say that something failed, whichever way it comes out? */
export const yieldsFailure = (text: ScriptText, value: Extent): boolean =>
  outcomesOf(text, value).every((outcome) =>
    yieldedParts(text, outcome).some((part) => {
      const code = text.code.slice(part.start, part.end);
      return TAGGED_FAILED.test(code)
        || FAILURE_CALL.test(code)
        || literalsIn(text, part).some(({ start, end }) => TWO_WORDS.test(text.content.slice(start, end)));
    }));

const isFailure = (text: ScriptText, way: WayOut): boolean =>
  way.kind === "throws" || (way.kind === "returns" && yieldsFailure(text, way.value));

/** Do the statements of the extent, or of the one block it holds, fail on every way out? */
export const endsInFailure = (text: ScriptText, extent: Extent): boolean => waysOut(text, extent).every((way) => isFailure(text, way));
