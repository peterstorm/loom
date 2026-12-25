/**
 * The receipt line an engine helper prints LAST, after everything else it has
 * to say: a fixed prefix, then the receipt as compact JSON. Only the last
 * non-empty line of a command's output is ever read as a receipt, so text
 * printed before it, by a runner or by an agent, cannot take its place.
 *
 * Pure, and free of Node: the evidence recorder reads receipts through it.
 */

import { parseErr, parseOk, type LineParseResult } from "./parse-result";
import { isRecord, type UnknownRecord } from "./plain-record";

/** The JSON record on the LAST non-empty line of `stdout` behind `prefix`, or why there is none. `receipt` names what was looked for. */
export function readReceiptLine(stdout: string, prefix: string, receipt: string): LineParseResult<Readonly<UnknownRecord>> {
  const last = stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "").at(-1);
  if (last === undefined || !last.startsWith(prefix)) return parseErr(`the last output line is not ${receipt}`);
  let raw: unknown;
  try {
    raw = JSON.parse(last.slice(prefix.length));
  } catch {
    return parseErr("the receipt is not JSON");
  }
  return isRecord(raw) ? parseOk(raw) : parseErr("the receipt must be an object");
}
