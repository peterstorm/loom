/**
 * Text measured and cut in bytes of its JSON string escape: what it costs
 * inside a retry reason, which a context packet stores JSON-escaped. Every
 * byte-bounded retry reason and every budgeted part of one (ADR-0110) is
 * sized and cut here, so two budgets that must add up are measured the same way.
 * Reviewer text that goes into one is first put on one line ({@link oneLine}).
 *
 * Pure leaf module: no I/O, no imports.
 */
const encoder = new TextEncoder();

/** `text` on one line: control characters and runs of whitespace become one space. */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();

/** The UTF-8 size of `text`'s JSON string escape. Never smaller than the UTF-8 text itself. */
export function escapedByteLength(text: string): number {
  return encoder.encode(JSON.stringify(text).slice(1, -1)).byteLength;
}

/**
 * The longest prefix of `text`, whole code points only, whose escape fits
 * `budget` bytes. Cutting raw characters (never the escape) keeps the result's
 * escape one valid JSON string, so a stored bounded reason always inverts.
 */
export function escapedPrefix(text: string, budget: number): string {
  let kept = "";
  let used = 0;
  for (const character of text) {
    const cost = escapedByteLength(character);
    if (used + cost > budget) break;
    kept += character;
    used += cost;
  }
  return kept;
}

/** `text` cut to `budget` escaped bytes, ending in an ellipsis when it was cut, so a reader can see that it was. */
export function escapedWithin(text: string, budget: number): string {
  return escapedByteLength(text) <= budget ? text : `${escapedPrefix(text, budget - escapedByteLength("…"))}…`;
}
