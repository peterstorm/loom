/**
 * Results whose failure nobody reads — the half of no-unread-failure that
 * follows a name through its scope.
 *
 * A Result is told by its use, not by a type's name: a `const` / `let` / `var`
 * or a parameter whose `.ok` or `.success` is tested. A name any method is
 * called on is an object with behaviour, not a Result (an HTTP response, a
 * library's own result class), and is not judged.
 *
 * Its failure is READ when, somewhere it can still be a failure,
 *   - the whole value goes on: returned, passed, stored, spread; or
 *   - any property but the tag and the payload (`value`, `data`) is read.
 * A read where the test has already proven success (the arm of a ternary, the
 * right of `&&`, the code after `if (!r.ok) return`) says nothing about the
 * failure and does not count.
 *
 * Three unread failures are not dropped ones, and pass:
 *   - every branch the failure can reach fails in its own words (`own-failure.ts`);
 *   - the function that holds the Result returns the test itself
 *     (`return r.ok && r.value.open`): its caller asked whether, and is told;
 *   - the name is one element of a collection, and another callback or loop
 *     over that collection reads the failures or picks them out: a list split
 *     into its successes and its failures, or one whose first failure was
 *     looked for (`rows.find((row) => !row.ok)`).
 *
 * Text only, like every rule of the edit tier, and it errs toward silence:
 * where a stretch cannot be proven a success, a read in it counts.
 *
 * Pure.
 */

import { bindingAt, bindingsOf, collectionOf, type Binding } from "../script-bindings";
import {
  CLOSERS,
  OPENERS,
  blockEnd,
  closeOf,
  isGrouping,
  isWordChar,
  matchAt,
  nameBefore,
  scan,
  significantBefore,
  significantFrom,
  statementEnd,
  wordAt,
  wordEndingAt,
  wordStart,
  type Extent,
  type ScriptText,
} from "../script-text";
import { endsInFailure, yieldsFailure } from "./own-failure";

/** One Result whose failure is dropped. */
export type UnreadResult = Readonly<{
  /** Offset of the name in its first test: the place reported. */
  at: number;
  name: string;
  tag: string;
  /** The stretches that run when it failed, as far as the text shows them. */
  failedArms: readonly Extent[];
}>;

/** What one side of a test says about the Result. */
type Knowledge = "succeeded" | "failed" | "unknown";
/** What is known where a condition came out true, and where it came out false. */
type Outcome = Readonly<{ whenTrue: Knowledge; whenFalse: Knowledge }>;
/** A stretch of code a test decides, and what is known in it. An `operand` is
 *  the right side of `&&` or `||`; a `value` a ternary's arm; `statements` a
 *  branch of an `if`, or the code after one. */
type Arm = Extent & Readonly<{ knows: Knowledge; form: "operand" | "value" | "statements" }>;

type Test = Readonly<{ kind: "test"; at: number; tag: string; arms: readonly Arm[] }>;
/** One use of a bound name. */
type Use =
  | Test
  | Readonly<{ kind: "property"; at: number; property: string }>
  | Readonly<{ kind: "method"; at: number }>
  | Readonly<{ kind: "whole"; at: number }>;

const TAGS: ReadonlySet<string> = new Set(["ok", "success"]);
/** What a success carries under these names, no failure does. */
const PAYLOADS: ReadonlySet<string> = new Set(["value", "data"]);

const TAG_READ = /\.\s*(?:ok|success)(?![\w$])/g;
const MEMBER = /\s*\??\.\s*([A-Za-z_$][\w$]*)/y;
const COMPARED_TO_BOOLEAN = /\s*(={2,3}|!={1,2})\s*(true|false)(?![\w$])/y;
const LEAVES = /(?:return|throw|continue|break|process\s*\.\s*exit)(?![\w$])/y;

const within = (at: number, { start, end }: Extent): boolean => at >= start && at < end;

// --- What a test decides ---

/** Does the statement always leave the code around it, by its own last words? */
function leaves(text: ScriptText, { start, end }: Extent): boolean {
  const { code } = text;
  const first = significantFrom(code, start);
  if (code[first] !== "{") return matchAt(LEAVES, code, first) !== null;
  let last = -1;
  for (let at = first + 1; at < end - 1; at += 1) {
    if (OPENERS.includes(code.charAt(at))) at = closeOf(text, at);
    else if (!isWordChar(code[at - 1]) && matchAt(LEAVES, code, at) !== null) last = at;
  }
  if (last === -1) return false;
  const stop = statementEnd(text, last);
  return significantFrom(code, code[stop] === ";" ? stop + 1 : stop) >= end - 1;
}

/** Is the character at `at` a ternary's `?` — neither `?.` nor half of a `??`? */
const isTernary = (code: string, at: number): boolean =>
  code[at] === "?" && code[at + 1] !== "?" && code[at - 1] !== "?" && !(code[at + 1] === "." && !/\d/.test(code.charAt(at + 2)));

/** The `:` that pairs the ternary `?` at `question`. */
function ternaryColon(text: ScriptText, question: number): number {
  let nested = 0;
  return scan(text, question + 1, (at) => {
    if (isTernary(text.code, at)) nested += 1;
    if (text.code[at] !== ":") return false;
    nested -= 1;
    return nested < 0;
  });
}

/** What is known past `operator`, given what each outcome of its left side says. */
const past = (outcome: Outcome, operator: "&&" | "||"): Outcome =>
  operator === "&&" ? { ...outcome, whenFalse: "unknown" } : { ...outcome, whenTrue: "unknown" };

/** Where the expression around `start` begins, at its own bracket depth: after an opener, a separator, an assignment or a `return`. */
function expressionStart({ code, partner }: ScriptText, start: number): number {
  for (let at = start - 1; at >= 0; at -= 1) {
    const char = code.charAt(at);
    if (char === "}" || OPENERS.includes(char) || ";,?:".includes(char)) return at + 1;
    if (code.startsWith("=>", at)) return at + 2;
    if (char === "=" && !"=!<>".includes(code.charAt(at - 1)) && code[at + 1] !== "=") return at + 1;
    if (char === "n" && wordAt(code, at - 5, "return")) return at + 1;
    if (CLOSERS.includes(char)) at = Math.max(partner[at], 0);
  }
  return 0;
}

/** The outcome of a condition once the operands written before `start` are taken into it. */
function joinedToTheLeft(text: ScriptText, start: number, outcome: Outcome): Outcome {
  const { code, partner } = text;
  const from = expressionStart(text, start);
  let joined = outcome;
  for (let at = start - 1; at >= from; at -= 1) {
    if (CLOSERS.includes(code.charAt(at))) at = partner[at];
    else if (code.startsWith("&&", at)) joined = past(joined, "&&");
    else if (code.startsWith("||", at)) joined = past(joined, "||");
  }
  return joined;
}

/** The arms of the `if` / `while` whose condition closes at `close`: its branches, and what follows when one of them leaves. */
function branchArms(text: ScriptText, close: number, { whenTrue, whenFalse }: Outcome): readonly Arm[] {
  const { code, partner } = text;
  const form = "statements";
  const body = { start: close + 1, end: statementEnd(text, close + 1) };
  const next = significantFrom(code, code[body.end] === ";" ? body.end + 1 : body.end);
  const otherwise = wordAt(code, next, "else") ? { start: next + 4, end: statementEnd(text, next + 4) } : null;
  const rest = { start: (otherwise ?? body).end, end: blockEnd(text, close) };
  const branches: readonly Arm[] = [
    { ...body, form, knows: whenTrue },
    ...(otherwise === null ? [] : [{ ...otherwise, form, knows: whenFalse } as const]),
  ];
  // What follows an `else if` is also reached by the branches before it, which say nothing about this name.
  if (wordEndingAt(code, significantBefore(code, wordStart(code, significantBefore(code, partner[close])))) === "else") return branches;
  return [
    ...branches,
    ...(leaves(text, body) ? [{ ...rest, form, knows: whenFalse } as const] : []),
    ...(otherwise !== null && leaves(text, otherwise) ? [{ ...rest, form, knows: whenTrue } as const] : []),
  ];
}

/** The two arms of the ternary whose `?` is at `question`. */
function ternaryArms(text: ScriptText, question: number, { whenTrue, whenFalse }: Outcome): readonly Arm[] {
  const colon = ternaryColon(text, question);
  return [
    { start: question + 1, end: colon, form: "value", knows: whenTrue },
    { start: colon + 1, end: scan(text, colon + 1, (at) => text.code[at] === ","), form: "value", knows: whenFalse },
  ];
}

/**
 * Every stretch a condition decides, read on from `from`, just past the
 * operand whose outcome is known: the right side of each `&&` and `||`, a
 * ternary's arms, and through closing parentheses to the `if` they belong to.
 */
function armsFrom(text: ScriptText, from: number, outcome: Outcome): readonly Arm[] {
  const { code, partner } = text;
  const endsOperand = (at: number): boolean => code.startsWith("||", at) || isTernary(code, at) || ",:".includes(code.charAt(at));
  const at = scan(text, from, (offset) => code.startsWith("&&", offset) || code.startsWith("??", offset) || endsOperand(offset));
  for (const operator of ["&&", "||"] as const) {
    if (!code.startsWith(operator, at)) continue;
    const knows = operator === "&&" ? outcome.whenTrue : outcome.whenFalse;
    return [{ start: at + 2, end: scan(text, at + 2, endsOperand), form: "operand", knows }, ...armsFrom(text, at + 2, past(outcome, operator))];
  }
  if (isTernary(code, at)) return ternaryArms(text, at, outcome);
  if (code[at] !== ")" || partner[at] === -1) return [];
  const open = partner[at];
  if (["if", "while"].includes(wordEndingAt(code, significantBefore(code, open)))) return branchArms(text, at, outcome);
  if (!isGrouping(code, open)) return [];
  const negated = code[significantBefore(code, open)] === "!";
  const grouped = negated ? { whenTrue: outcome.whenFalse, whenFalse: outcome.whenTrue } : outcome;
  return armsFrom(text, at + 1, joinedToTheLeft(text, open, grouped));
}

/** The arms of the test of a name's tag, the name at `at` and the tag ending at `end`. */
function testArms(text: ScriptText, at: number, end: number): readonly Arm[] {
  const { code } = text;
  const compared = matchAt(COMPARED_TO_BOOLEAN, code, end);
  let negations = compared !== null && (compared[1].startsWith("!") === (compared[2] === "true")) ? 1 : 0;
  let start = at;
  while (code[significantBefore(code, start)] === "!") {
    start = significantBefore(code, start);
    negations += 1;
  }
  const holds: Outcome = negations % 2 === 0
    ? { whenTrue: "succeeded", whenFalse: "failed" }
    : { whenTrue: "failed", whenFalse: "succeeded" };
  return armsFrom(text, end + (compared?.[0].length ?? 0), joinedToTheLeft(text, start, holds));
}

// --- Uses ---

/** Is the word ending at `end` a property's key, or the target of an assignment — a use of the name that reads nothing? */
function readsNothing(code: string, at: number, end: number): boolean {
  const next = significantFrom(code, end);
  const isKey = (code[next] === ":" || code.startsWith("?:", next)) && "{,;".includes(code.charAt(significantBefore(code, at)));
  return isKey || (code[next] === "=" && code[next + 1] !== "=" && code[next + 1] !== ">");
}

/** The use of `name` at `at`, or null when the word there reads nothing. */
function useAt(text: ScriptText, name: string, at: number): Use | null {
  const { code } = text;
  const end = at + name.length;
  if (readsNothing(code, at, end)) return null;
  const member = matchAt(MEMBER, code, end);
  if (member === null) return { kind: "whole", at };
  const stop = end + member[0].length;
  if (code[significantFrom(code, stop)] === "(") return { kind: "method", at };
  return TAGS.has(member[1])
    ? { kind: "test", at, tag: member[1], arms: testArms(text, at, stop) }
    : { kind: "property", at, property: member[1] };
}

/** One tested name: its binding, its uses, and every arm its tests decide. */
type Judged = Readonly<{ binding: Binding; uses: readonly Use[]; tests: readonly Test[]; arms: readonly Arm[] }>;

const isProven = (at: number, arms: readonly Arm[]): boolean => arms.some((arm) => arm.knows === "succeeded" && within(at, arm));

/** Does any use read the failure, where it can still be one? */
const readsFailure = ({ uses, arms }: Judged): boolean =>
  uses.some((use) =>
    (use.kind === "whole" || (use.kind === "property" && !PAYLOADS.has(use.property))) && !isProven(use.at, arms));

/** Does every branch the failure can reach fail in its own words? */
function failsInOwnWords(text: ScriptText, { arms }: Judged): boolean {
  const reached = arms.filter((arm) => arm.knows !== "succeeded" && !isProven(arm.start, arms));
  const branches = reached.filter(({ form }) => form !== "operand");
  const deciding = branches.length > 0 ? branches : reached;
  return deciding.length > 0
    && deciding.every((arm) => (arm.form === "statements" ? endsInFailure(text, arm) : yieldsFailure(text, arm)));
}

/** Is the test itself what the function holding the Result returns? */
function answersCaller(text: ScriptText, { binding: { home }, tests }: Judged): boolean {
  const { code, block } = text;
  return tests.every(({ at, arms }) => {
    if (arms.some(({ form }) => form !== "operand")) return false;
    const start = expressionStart(text, at);
    const returned = wordEndingAt(code, start - 1) === "return" && block[start - 1] === home;
    return returned || significantFrom(code, start) === home;
  });
}

/** A file's bindings, by the name they bind. */
type Bindings = ReadonlyMap<string, readonly Binding[]>;

/** Is `name` written at `at` as a name on its own — no part of a longer word, and no property? The operand of a spread is one. */
const standsAlone = (code: string, name: string, at: number): boolean =>
  wordAt(code, at, name) && (code[at - 1] !== "." || code.startsWith("...", at - 3));

/** Every use of one binding, in source order. Only its scope is searched: a file holds hundreds of names, each used in one function. */
function usesOf(text: ScriptText, bindings: Bindings, binding: Binding): readonly Use[] {
  const { name, scope } = binding;
  const visible = bindings.get(name) ?? [];
  // Cut first: a search of the whole text would run on from the last use to the end of the file.
  const searched = text.code.slice(scope.start, scope.end);
  const uses: Use[] = [];
  for (let found = searched.indexOf(name); found !== -1; found = searched.indexOf(name, found + name.length)) {
    const at = scope.start + found;
    if (at === binding.at || !standsAlone(text.code, name, at) || bindingAt(visible, at) !== binding) continue;
    const use = useAt(text, name, at);
    if (use !== null) uses.push(use);
  }
  return uses;
}

/** Every tested name of the file with its uses. */
function judgedNames(text: ScriptText, bindings: Bindings): readonly Judged[] {
  const tested = new Set([...text.code.matchAll(TAG_READ)].flatMap(({ index }) => {
    const found = nameBefore(text.code, index);
    return (found === null ? undefined : bindingAt(bindings.get(found.name) ?? [], found.at)) ?? [];
  }));
  return [...tested].map((binding) => {
    const uses = usesOf(text, bindings, binding);
    const tests = uses.filter((use) => use.kind === "test");
    return { binding, uses, tests, arms: tests.flatMap((test) => test.arms) };
  });
}

/** Every Result of the file whose failure is dropped, in source order. */
export function unreadResults(text: ScriptText): readonly UnreadResult[] {
  if (text.code.search(TAG_READ) === -1) return [];
  const byName = Map.groupBy(bindingsOf(text), ({ name }) => name);
  const judged = judgedNames(text, byName);
  /** The binding of the collection a name is one element of; undefined for a name that is none. */
  const collection = ({ binding }: Judged): Binding | undefined =>
    bindingAt(byName.get(collectionOf(text, binding) ?? "") ?? [], binding.at);
  // A test that decides nothing here only asks whether it succeeded: the answer goes to whoever asked.
  const isSettled = (name: Judged): boolean => name.arms.length === 0 || readsFailure(name);
  const dropped = judged
    .filter((name) => !isSettled(name) && name.uses.every((use) => use.kind !== "method"))
    .filter((name) => !failsInOwnWords(text, name) && !answersCaller(text, name));
  if (dropped.length === 0) return [];
  // Holds no `undefined`: a name that is no element is never settled by another.
  const settledCollections = new Set<Binding | undefined>(judged.filter(isSettled).flatMap((name) => collection(name) ?? []));
  return dropped
    .filter((name) => !settledCollections.has(collection(name)))
    .map(({ binding: { name }, tests: [{ at, tag }], arms }) => ({
      at,
      name,
      tag,
      failedArms: arms.filter(({ knows }) => knows === "failed").map(({ start, end }) => ({ start, end })),
    }))
    .sort((left, right) => left.at - right.at);
}
