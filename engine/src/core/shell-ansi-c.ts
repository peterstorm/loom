/**
 * Shared bash ANSI-C (`$'…'`) decoding, used by BOTH the guard's matching view
 * (core/guard-state-file) and the evidence scanner's redirect-target reader
 * (core/shell-write-targets). Keeping one implementation is what stops the two
 * from diverging point-wise: the guard is taught to SEE a guarded path spelled
 * `$'\x2e\x63…'`, the scanner is taught to MINT the same decoded path as a
 * FileWrite target. (The standing "shared shell tokenizer" refactor subsumes
 * this module; until it lands, this is the shared decode.)
 */

import { literalText, type LiteralText } from "./shell-word-parts";

/** Index of the `'` closing a `$'…'` (ANSI-C) body opened before `start`,
 *  backslash-escape aware (`\'` and `\\` do not close). -1 when unclosed. */
export function findAnsiCClose(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "'") return i;
  }
  return -1;
}

/** A numeric escape's grammar: where its digits start (after the backslash),
 *  which digits, their radix, how the value is reduced, and how it decodes. */
type NumericEscape = Readonly<{
  offset: number;
  digits: RegExp;
  radix: number;
  reduce: (value: number) => number;
  decode: (code: number) => string;
}>;

const asIs = (value: number): number => value;

/** One code point's text, or U+FFFD for a value past U+10FFFF: bash still
 *  writes bytes for it (`$'\U110000'`), but no string holds it. */
const codePointText = (code: number): string => (code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD");

/** The numeric escape introduced by `n` (`\xHH`, `\uHHHH`, `\UHHHHHHHH`, `\NNN`), or null. */
function numericEscape(n: string): NumericEscape | null {
  if (n === "x") return { offset: 2, digits: /^[0-9a-fA-F]{1,2}/, radix: 16, reduce: asIs, decode: String.fromCharCode };
  if (n === "u") return { offset: 2, digits: /^[0-9a-fA-F]{1,4}/, radix: 16, reduce: asIs, decode: codePointText };
  if (n === "U") return { offset: 2, digits: /^[0-9a-fA-F]{1,8}/, radix: 16, reduce: asIs, decode: codePointText };
  if (n >= "0" && n <= "7") return { offset: 1, digits: /^[0-7]{1,3}/, radix: 8, reduce: (value) => value & 0xff, decode: String.fromCharCode };
  return null;
}

/**
 * Decode a bash ANSI-C (`$'…'`) body to the characters bash produces at
 * execution: `\xHH` / `\uHHHH` / `\UHHHHHHHH` hex, `\NNN` octal, and the
 * named escapes (`\n`, `\t`, …). A decoded NUL TRUNCATES the body: bash stops
 * at the first NUL and drops the NUL and everything after it IN THAT BODY
 * (`$'a\x00b'` → `a`). Truncating (rather than merely dropping the NUL and
 * decoding on) matches bash for BOTH consumers: the guard sees the real
 * executed span, and the evidence twin (redirectTargetsOf) mints the real
 * written path instead of an over-long one. A standalone `$'\x00'` body decodes
 * to empty, so any literal after the close-quote still rejoins (`x$'\x00'y` →
 * `xy`). An unknown escape drops the backslash and keeps the char
 * (reveal-monotonic).
 *
 * The decoded characters are text from outside the word-parts codec, so they
 * are read through its `literalText` once, on the way out (ADR-0125): an
 * escape naming a code unit the codec reserves for its tags (`$'\uFDD0'`) is
 * the literal character bash prints, never a tag. A code point past U+10FFFF
 * decodes to U+FFFD, one literal character outside the literal class: bash
 * still writes bytes for it, but no string holds it, and
 * `String.fromCodePoint` would throw.
 */
export const decodeAnsiC = (body: string): LiteralText => literalText(decodeRaw(body));

/** The characters bash produces for an ANSI-C body (`decodeAnsiC`), not yet read as outside text. */
function decodeRaw(body: string): string {
  const NAMED: Readonly<Record<string, string>> = {
    a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n",
    r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
  };
  let out = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      out += body[i];
      continue;
    }
    const n = body[i + 1];
    if (n === undefined) {
      out += "\\";
      break;
    }
    const numeric = numericEscape(n);
    if (numeric !== null) {
      const digits = body.slice(i + numeric.offset).match(numeric.digits);
      if (digits) {
        const code = numeric.reduce(parseInt(digits[0], numeric.radix));
        if (code === 0) return out; // bash truncates the body at a NUL
        out += numeric.decode(code);
        i += numeric.offset - 1 + digits[0].length;
        continue;
      }
    } else if (n in NAMED) {
      out += NAMED[n];
      i++;
      continue;
    }
    // Unknown escape: bash keeps the char; drop the backslash (reveal-monotonic).
    out += n;
    i++;
  }
  return out;
}
