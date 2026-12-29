/**
 * How a stretch of statements can end, read from text: every way out of it, a
 * nested block's included and a nested function's not. A rule that asks
 * whether a branch leaves, or whether it always fails, derives the answer from
 * this one reading.
 *
 * A condition is never judged: both sides of an `if` are ways out, a loop may
 * always end, and a `switch` with no `default` may match nothing.
 *
 * Pure: the text in, ways out.
 */

import { STATEMENT_HEADS, functionBody } from "./script-bindings";
import {
  closeOf,
  matchAt,
  scan,
  significantBefore,
  significantFrom,
  statementEnd,
  wordAt,
  wordEndingAt,
  type Extent,
  type ScriptText,
} from "./script-text";

type Leaving =
  | Readonly<{ kind: "returns"; value: Extent }>
  | Readonly<{ kind: "throws" }>
  /** `process.exit(…)`. */
  | Readonly<{ kind: "exits" }>
  /** A `break` or `continue` of a loop or `switch` around the stretch, or of a labelled one (`labelled`). */
  | Readonly<{ kind: "breaks" | "continues"; labelled: boolean }>;

/** One way out of a stretch of statements. `falls-through` is its end: what follows it runs. */
export type WayOut = Leaving | Readonly<{ kind: "falls-through" }>;

/** What one statement does: how it can leave, whether what follows it can run, and where it ends. */
type Flow = Readonly<{ ways: readonly Leaving[]; completes: boolean; end: number }>;

const STATEMENT_WORD = /(?:async function|process\.exit(?=\s*\()|[A-Za-z_$][\w$]*)(?![\w$])/y;
const LABEL = /[A-Za-z_$][\w$]*\s*:/y;
const JUMP_LABEL = /[^\S\n]+[A-Za-z_$]/y;
/** Words directly before a statement's block. */
const BLOCK_WORDS: ReadonlySet<string> = new Set(["else", "try", "finally", "do", "catch"]);

/** Just past the statement whose code ends at `stop`: past its semicolon, when it has one. */
const pastSemicolon = (code: string, stop: number): number => (code[stop] === ";" ? stop + 1 : stop);

/** Just past the first `bracket` pair of the statement at `at`; where the statement stops, when broken text holds none. Never before `at`. */
function pastPair(text: ScriptText, at: number, bracket: "(" | "{"): number {
  const open = scan(text, at, (offset) => text.code[offset] === bracket);
  return text.code[open] === bracket ? closeOf(text, open) + 1 : open;
}

/** Just past the parenthesised head of the statement at `at`. */
const pastHead = (text: ScriptText, at: number): number => pastPair(text, at, "(");

/** The ways of a loop's or a `switch`'s body that leave the statement itself. */
const leavingLoop = (ways: readonly Leaving[]): readonly Leaving[] =>
  ways.filter((way) => !((way.kind === "breaks" || way.kind === "continues") && !way.labelled));

function ifFlow(text: ScriptText, at: number): Flow {
  const then = flowOf(text, pastHead(text, at));
  const next = significantFrom(text.code, then.end);
  if (!wordAt(text.code, next, "else")) return { ...then, completes: true };
  const otherwise = flowOf(text, next + "else".length);
  return { ways: [...then.ways, ...otherwise.ways], completes: then.completes || otherwise.completes, end: otherwise.end };
}

function loopFlow(text: ScriptText, at: number): Flow {
  const body = flowOf(text, pastHead(text, at));
  return { ways: leavingLoop(body.ways), completes: true, end: body.end };
}

function doFlow(text: ScriptText, at: number): Flow {
  const body = flowOf(text, at + "do".length);
  return { ways: leavingLoop(body.ways), completes: true, end: pastSemicolon(text.code, pastHead(text, body.end)) };
}

function switchFlow(text: ScriptText, at: number): Flow {
  const { code } = text;
  const open = significantFrom(code, pastHead(text, at));
  if (code[open] !== "{") return { ways: [], completes: true, end: open };
  const close = closeOf(text, open);
  const ways: Leaving[] = [];
  let isReached = false;
  let hasDefault = false;
  for (let next = significantFrom(code, open + 1); next < close; next = significantFrom(code, next)) {
    const isDefault = wordAt(code, next, "default");
    if (isDefault || wordAt(code, next, "case")) {
      hasDefault ||= isDefault;
      isReached = true;
      next = scan(text, next, (offset) => code[offset] === ":") + 1;
      continue;
    }
    const clause = flowOf(text, next);
    if (isReached) ways.push(...clause.ways);
    isReached &&= clause.completes;
    // A stray closer ends a statement where it began.
    next = Math.max(clause.end, next + 1);
  }
  const isLeft = ways.some((way) => way.kind === "breaks" && !way.labelled);
  // A `continue` in a `switch` is of the loop around it.
  const leaving = ways.filter((way) => way.kind !== "breaks" || way.labelled);
  return { ways: leaving, completes: isReached || isLeft || !hasDefault, end: close + 1 };
}

function tryFlow(text: ScriptText, at: number): Flow {
  const { code } = text;
  const tried = flowOf(text, at + "try".length);
  const next = significantFrom(code, tried.end);
  const isCaught = wordAt(code, next, "catch");
  const afterCatch = significantFrom(code, next + "catch".length);
  const caught = isCaught ? flowOf(text, code[afterCatch] === "(" ? closeOf(text, afterCatch) + 1 : afterCatch) : null;
  const guarded: Flow = caught === null ? tried : {
    ways: [...tried.ways.filter(({ kind }) => kind !== "throws"), ...caught.ways],
    completes: tried.completes || caught.completes,
    end: caught.end,
  };
  const last = significantFrom(code, guarded.end);
  if (!wordAt(code, last, "finally")) return guarded;
  const finished = flowOf(text, last + "finally".length);
  return finished.completes ? { ...guarded, ways: [...guarded.ways, ...finished.ways], end: finished.end } : finished;
}

/** A nested function: declared here, run elsewhere. */
function functionFlow(text: ScriptText, at: number): Flow {
  const body = functionBody(text, pastHead(text, at) - 1);
  return { ways: [], completes: true, end: body === null ? pastSemicolon(text.code, statementEnd(text, at)) : closeOf(text, body) + 1 };
}

/** A nested class, whose methods run elsewhere. */
const classFlow = (text: ScriptText, at: number): Flow => ({ ways: [], completes: true, end: pastPair(text, at, "{") });

/** A statement that leaves: `wayOf` reads the way from the stretch between its word and its end. */
const leavesBy = (wayOf: (text: ScriptText, rest: Extent) => Leaving) => (text: ScriptText, at: number, word: string): Flow => {
  const rest = { start: at + word.length, end: scan(text, at + word.length, () => false) };
  return { ways: [wayOf(text, rest)], completes: false, end: pastSemicolon(text.code, rest.end) };
};

const isLabelled = ({ code }: ScriptText, { start }: Extent): boolean => matchAt(JUMP_LABEL, code, start) !== null;

/** Each statement that is not a plain expression, by the word it opens with. */
const FLOWS: ReadonlyMap<string, (text: ScriptText, at: number, word: string) => Flow> = new Map([
  ["return", leavesBy((_text, value) => ({ kind: "returns", value }))],
  ["throw", leavesBy(() => ({ kind: "throws" }))],
  ["process.exit", leavesBy(() => ({ kind: "exits" }))],
  ["break", leavesBy((text, rest) => ({ kind: "breaks", labelled: isLabelled(text, rest) }))],
  ["continue", leavesBy((text, rest) => ({ kind: "continues", labelled: isLabelled(text, rest) }))],
  ["if", ifFlow],
  ["for", loopFlow],
  ["while", loopFlow],
  ["do", doFlow],
  ["switch", switchFlow],
  ["try", tryFlow],
  ["function", functionFlow],
  ["async function", functionFlow],
  ["class", classFlow],
]);

/** The statement at or after `from`. */
function flowOf(text: ScriptText, from: number): Flow {
  const { code } = text;
  const at = significantFrom(code, from);
  if (code[at] === "{") return { ...sequence(text, { start: at + 1, end: closeOf(text, at) }), end: closeOf(text, at) + 1 };
  const word = matchAt(STATEMENT_WORD, code, at)?.[0] ?? "";
  return FLOWS.get(word)?.(text, at, word)
    ?? labelledFlow(text, at)
    ?? { ways: [], completes: true, end: pastSemicolon(code, scan(text, at, () => false)) };
}

/** The labelled statement at `at`, or null when none stands there. A jump to a label may be to this one, and what follows then runs. */
function labelledFlow(text: ScriptText, at: number): Flow | null {
  const label = matchAt(LABEL, text.code, at);
  if (label === null) return null;
  const flow = flowOf(text, at + label[0].length);
  return { ...flow, completes: flow.completes || flow.ways.some((way) => way.kind === "breaks" && way.labelled) };
}

/** The statements of a stretch, one after another, up to the first that nothing follows. */
function sequence(text: ScriptText, { start, end }: Extent): Omit<Flow, "end"> {
  const ways: Leaving[] = [];
  for (let at = significantFrom(text.code, start); at < end; at = significantFrom(text.code, at)) {
    const flow = flowOf(text, at);
    ways.push(...flow.ways);
    if (!flow.completes) return { ways, completes: false };
    // A stray closer ends a statement where it began.
    at = Math.max(flow.end, at + 1);
  }
  return { ways, completes: true };
}

/** Every way out of the statements of the extent, or of the one block it holds. */
export function waysOut(text: ScriptText, extent: Extent): readonly WayOut[] {
  const { ways, completes } = sequence(text, extent);
  return completes ? [...ways, { kind: "falls-through" }] : ways;
}

/** Is the `{` at `open` the block of a statement, not the body of a function? */
function isStatementBlock({ code, partner }: ScriptText, open: number): boolean {
  const before = significantBefore(code, open);
  if (before === -1 || "{};:".includes(code.charAt(before))) return true;
  if (code[before] !== ")") return BLOCK_WORDS.has(wordEndingAt(code, before));
  return STATEMENT_HEADS.has(wordEndingAt(code, significantBefore(code, partner[before])));
}

/** The body of the function whose statements `block` holds, itself or through nested statement blocks; -1 at the top level. */
export function functionLevel(text: ScriptText, block: number): number {
  let level = block;
  while (level !== -1 && text.code[level] === "{" && isStatementBlock(text, level)) level = text.block[level];
  return level;
}
