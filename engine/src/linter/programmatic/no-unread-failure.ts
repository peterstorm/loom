/**
 * Programmatic rule: no-unread-failure
 *
 * A failure somebody returned or threw is information. Code that asks only
 * whether there was one, and goes on, turns it into an empty list, a default
 * or a success, and nobody downstream can tell that from the real thing.
 *
 * Reported:
 *
 *   const found = lookUp(id);
 *   return found.ok ? found.value : [];      — the error of `found` is never read
 *   try { … } catch { return null; }         — the caught error is not even bound
 *   catch (error) { return null; }           — bound, and never used
 *   await load().catch(() => null)           — the same for a promise
 *   load().then(show, () => null)            — and for its second handler
 *
 * What counts as a Result, as reading its failure, and which unread failures
 * are not dropped ones, is `unread-results.ts`. A failure that stays a failure
 * in the code's own words passes, in a catch too (`own-failure.ts`).
 *
 * An intended drop says so where it happens, in a comment that opens with the
 * marker and gives its reason:
 *
 *   // unread-failure: a missing cache file only means a cold start
 *
 * on the line of the site, on its own line above it, or inside the branch that
 * drops the failure. A waiver of fewer than three words, and one that excuses
 * nothing, are violations themselves.
 *
 * Not seen, because the rule reads TEXT with no type information:
 *   - a Result that is destructured (`const { ok, value } = …`), tested
 *     without being bound (`lookUp(id).ok`), or that has methods;
 *   - a Result told by another tag than `ok` or `success`;
 *   - a test kept under a name of its own (`const good = found.ok`), or asked
 *     by a filter (`rows.filter((row) => row.ok).map(…)`): what is done with
 *     the answer is not followed;
 *   - an error that is read and then misjudged, or replaced by a vaguer one;
 *   - a value discarded beside a success, where no failure is involved.
 *
 * SCOPE: every non-test TypeScript file, in every project. Pre-existing sites
 * are grandfathered per project in `unreadFailureBaseline`, keyed
 * `path::name.ok`, `path::catch`, `path::.catch()` or `path::.then()` with
 * multiplicity.
 */

import { match } from "ts-pattern";
import type { Violation } from "../types";
import { makeViolation } from "../types";
import { functionBody } from "../script-bindings";
import {
  closeOf,
  expressionFrom,
  located,
  matchAt,
  placesOf,
  scan,
  scriptText,
  significantBefore,
  significantFrom,
  type Extent,
  type Located,
  type ScriptText,
} from "../script-text";
import { baselineCounter, baselineKey, projectRelative, type Baseline, type BaselineKey } from "./baseline";
import { isTestFile } from "./config";
import { endsInFailure, yieldsFailure } from "./own-failure";
import { TAG_READ, type ResultTag } from "./result-tag";
import { unreadResults } from "./unread-results";

export const RULE_NAME = "no-unread-failure";

const MARKER = "unread-failure:";
const MIN_REASON_WORDS = 3;

export const FIX_HINT =
  "Read the failure — return it, pass it on, or name it in what you report — or, when dropping it is right, say why at " +
  `the site: \`// ${MARKER} <reason, three words or more>\`. Pre-existing sites: \`lint-project --write-baseline\`.`;

export type UnreadFailureOptions = Readonly<{
  /** Grandfathered `path::name.ok` / `path::catch` / `path::.catch()` / `path::.then()` keys, one site each. */
  baseline: Baseline;
  /** The root of the project whose config supplied `baseline` — the frame its
   *  keys are written in. Null when no project config is in play. */
  projectRoot: string | null;
}>;

export const DEFAULT_UNREAD_FAILURE_OPTIONS: UnreadFailureOptions = Object.freeze({ baseline: Object.freeze([]), projectRoot: null });

/** What holds the failure nobody reads. */
type FailureSource =
  | Readonly<{ kind: "result"; name: string; tag: ResultTag }>
  | Readonly<{ kind: "catch-clause" | "promise-catch" | "promise-then" }>;

/** One dropped failure: where it is reported, and the code that runs when it happens. */
type Drop = Readonly<{ at: number; holder: FailureSource; failedArms: readonly Extent[] }>;

/** One waiver comment. */
type Waiver = Readonly<{ at: number; end: number; reasoned: boolean }>;

/** A file's drops and waivers, and which excuses which. */
type Reading = Readonly<{
  /** Drops no waiver excuses, in source order. */
  open: readonly Located<Drop>[];
  waivers: readonly Readonly<{ waiver: Located<Waiver>; excuses: boolean }>[];
}>;

/** What a file must hold somewhere, a comment included, for the rule to have anything to say: a tag read, a handled rejection, a catch or a waiver. */
const STARTS_FROM = new RegExp(`${TAG_READ}|\\.\\s*then\\s*\\(|catch|${MARKER}`);
const CATCH_CLAUSE = /(?<![\w$.])catch\s*[({]/g;
const REJECTION_HANDLED = /\.\s*(catch|then)\s*\(/g;
/** A caught name with nothing but its type beside it; a destructured error is read by its pattern. */
const PLAIN_PARAMETER = /^\s*([A-Za-z_$][\w$]*)\s*(?::[^=]*)?$/;
/** The head of an inline handler: its parameter list's `(`, or its one bare parameter and the arrow. */
const INLINE_HANDLER = /\s*(?:async\s+)?(?:function\s*[\w$]*\s*)?(?:(\()|([A-Za-z_$][\w$]*\s*)=>)/y;

/** Is the parameter list between the brackets one whose error `body` never uses? */
function ignoresParameter(code: string, parameters: Extent, body: Extent): boolean {
  const list = code.slice(parameters.start, parameters.end);
  if (list.trim() === "") return true;
  const plain = PLAIN_PARAMETER.exec(list);
  return plain !== null && placesOf(code, plain[1], body).length === 0;
}

/** Every `catch` clause that never uses what it caught. */
function droppedByClause(text: ScriptText): readonly Drop[] {
  const { code, partner } = text;
  return [...code.matchAll(CATCH_CLAUSE)].flatMap((found): readonly Drop[] => {
    const first = found.index + found[0].length - 1;
    const bound = code[first] === "(";
    const open = bound ? significantFrom(code, partner[first] + 1) : first;
    const isClause = code[significantBefore(code, found.index)] === "}" && code[open] === "{" && partner[open] !== -1;
    if (!isClause) return [];
    const body = { start: open + 1, end: partner[open] };
    const ignored = !bound || ignoresParameter(code, { start: first + 1, end: partner[first] }, body);
    return ignored && !endsInFailure(text, body) ? [{ at: found.index, holder: { kind: "catch-clause" }, failedArms: [body] }] : [];
  });
}

/** The parameters and the body's start of the inline handler written from `from`, or null when a name or a value stands there. */
function inlineHandler(text: ScriptText, from: number): Readonly<{ parameters: Extent; start: number }> | null {
  const head = matchAt(INLINE_HANDLER, text.code, from);
  if (head === null) return null;
  const after = from + head[0].length;
  if (head[1] === undefined) {
    const arrow = after - "=>".length;
    return { parameters: { start: arrow - head[2].length, end: arrow }, start: expressionFrom(text, after) };
  }
  const parameters = { start: after, end: text.partner[after - 1] };
  const start = functionBody(text, parameters.end);
  return start === null ? null : { parameters, start };
}

/** The body of the handler written from `from`, when it neither uses the rejection nor fails in its own words. */
function droppingBody(text: ScriptText, from: number): Extent | null {
  const handler = inlineHandler(text, from);
  if (handler === null) return null;
  const { parameters, start } = handler;
  const isBlock = text.code[start] === "{";
  const body = { start, end: isBlock ? closeOf(text, start) + 1 : scan(text, start, (at) => text.code[at] === ",") };
  const fails = isBlock ? endsInFailure(text, body) : yieldsFailure(text, body);
  return ignoresParameter(text.code, parameters, body) && !fails ? body : null;
}

/** Every `.catch(…)`, and every `.then(…)` with a second argument, whose inline handler never uses the rejection. A handler passed by name reads it. */
function droppedByPromise(text: ScriptText): readonly Drop[] {
  const { code, partner } = text;
  return [...code.matchAll(REJECTION_HANDLED)].flatMap((found): readonly Drop[] => {
    const open = found.index + found[0].length - 1;
    if (partner[open] === -1) return [];
    const isThen = found[1] === "then";
    const before = isThen ? scan(text, open + 1, (at) => code[at] === ",") : open;
    const body = isThen && code[before] !== "," ? null : droppingBody(text, before + 1);
    return body === null ? [] : [{ at: found.index, holder: { kind: isThen ? "promise-then" : "promise-catch" }, failedArms: [body] }];
  });
}

const dropsOf = (text: ScriptText): readonly Drop[] =>
  [
    ...unreadResults(text).map(({ at, name, tag, failedArms }): Drop => ({ at, holder: { kind: "result", name, tag }, failedArms })),
    ...droppedByClause(text),
    ...droppedByPromise(text),
  ].sort((left, right) => left.at - right.at);

/** Every comment that opens with the marker. */
const waiversOf = ({ content, comments }: ScriptText): readonly Waiver[] =>
  comments.flatMap(({ start, end }): readonly Waiver[] => {
    const said = content.slice(start, end).replace(/^\/[/*]+\s*/, "").replace(/\*\/$/, "");
    if (!said.startsWith(MARKER)) return [];
    const words = said.slice(MARKER.length).match(/\p{L}{2,}/gu) ?? [];
    return [{ at: start, end, reasoned: words.length >= MIN_REASON_WORDS }];
  });

/**
 * The drops one waiver excuses: those on the line it speaks for — its own when
 * code stands before it there, else the next line of code — or, when that line
 * drops nothing, the innermost one whose failed branch it is written in.
 */
function excusedBy({ content, code }: ScriptText, { site: waiver, line }: Located<Waiver>, drops: readonly Located<Drop>[]): readonly Located<Drop>[] {
  const lineStart = content.lastIndexOf("\n", waiver.at) + 1;
  const trailing = code.slice(lineStart, waiver.at).trim() !== "";
  const spoken = trailing ? line : line + content.slice(waiver.at, significantFrom(code, waiver.end)).split("\n").length - 1;
  const onLine = drops.filter((drop) => drop.line === spoken);
  if (onLine.length > 0) return onLine;
  const around = drops
    .flatMap((drop) => drop.site.failedArms
      .filter(({ start, end }) => waiver.at >= start && waiver.at < end)
      .map(({ start, end }) => ({ drop, size: end - start })))
    .sort((left, right) => left.size - right.size);
  return around.slice(0, 1).map(({ drop }) => drop);
}

/**
 * The rule's ONE analysis of a file: `handler` spends baseline entries against
 * its open drops, and `detectedUnreadFailureKeys` hands the same drops to the
 * staleness pass. A file that holds nothing the rule starts from is answered
 * before it is lexed.
 */
function readingOf(content: string, filePath: string, options: UnreadFailureOptions): Reading {
  if (!STARTS_FROM.test(content) || isTestFile(projectRelative(filePath, options.projectRoot))) return { open: [], waivers: [] };
  const text = scriptText(content);
  const drops = located(content, dropsOf(text));
  const waivers = located(content, waiversOf(text)).map((waiver) => ({ waiver, excused: excusedBy(text, waiver, drops) }));
  const excused = new Set(waivers.flatMap((entry) => entry.excused));
  return {
    open: drops.filter((drop) => !excused.has(drop)),
    waivers: waivers.map((entry) => ({ waiver: entry.waiver, excuses: entry.excused.length > 0 })),
  };
}

/** What a baseline entry names: the Result and its tag, or the form of the catch. */
const keyOf = (holder: FailureSource): string =>
  match(holder)
    .with({ kind: "result" }, ({ name, tag }) => `${name}.${tag}`)
    .with({ kind: "catch-clause" }, () => "catch")
    .with({ kind: "promise-catch" }, () => ".catch()")
    .with({ kind: "promise-then" }, () => ".then()")
    .exhaustive();

const describe = (holder: FailureSource): string =>
  match(holder)
    .with({ kind: "result" }, ({ name, tag }) => `\`${name}.${tag}\` is tested, and the failure \`${name}\` then holds is never read`)
    .with({ kind: "catch-clause" }, () => "This `catch` never uses the error it caught")
    .with({ kind: "promise-catch" }, () => "This `.catch(…)` never uses the rejection it handles")
    .with({ kind: "promise-then" }, () => "The second argument of this `.then(…)` never uses the rejection it handles")
    .exhaustive();

/** What is wrong with a waiver itself, or null. */
function waiverProblem({ reasoned }: Waiver, excuses: boolean): string | null {
  if (!excuses) return `This \`${MARKER}\` comment excuses nothing: no failure is dropped here. Delete it, or move it to the site it speaks for.`;
  return reasoned ? null : `This \`${MARKER}\` comment gives no reason. Say in three words or more why dropping the failure is right.`;
}

export function handler(
  content: string,
  filePath: string,
  options: UnreadFailureOptions = DEFAULT_UNREAD_FAILURE_OPTIONS,
): readonly Violation[] {
  const relative = projectRelative(filePath, options.projectRoot);
  const baseline = baselineCounter(options.baseline);
  const { open, waivers } = readingOf(content, filePath, options);
  const dropped = open
    .filter(({ site }) => !baseline.consume(baselineKey(relative, keyOf(site.holder))))
    .map(({ site, line, text }) => makeViolation(RULE_NAME, filePath, line, text, `${describe(site.holder)}. ${FIX_HINT}`));
  const misused = waivers.flatMap(({ waiver: { site, line, text }, excuses }) => {
    const problem = waiverProblem(site, excuses);
    return problem === null ? [] : [makeViolation(RULE_NAME, filePath, line, text, problem)];
  });
  return Object.freeze([...dropped, ...misused].sort((left, right) => left.line - right.line));
}

/** The baseline keys of every site the rule would flag absent its baseline —
 *  the input of the staleness pass and of `lint-project --write-baseline`. */
export function detectedUnreadFailureKeys(
  content: string,
  filePath: string,
  options: UnreadFailureOptions = DEFAULT_UNREAD_FAILURE_OPTIONS,
): readonly BaselineKey[] {
  const relative = projectRelative(filePath, options.projectRoot);
  return readingOf(content, filePath, options).open.map(({ site }) => baselineKey(relative, keyOf(site.holder)));
}
