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
 *     looked for (`rows.find((row) => !row.ok)`, `rows.every((row) => row.ok)`).
 *     One that picks only the successes settles nothing.
 *
 * A test that decides nothing where it stands is not judged: whoever gets its
 * answer is (`rows.filter((row) => row.ok)`, `const good = found.ok`). What is
 * then done with that answer is not followed.
 *
 * Text only, like every rule of the edit tier, and it errs toward silence:
 * where a stretch cannot be proven a success, a read in it counts.
 *
 * Pure.
 */

import { bindingAt, bindingsOf, collectionOf, type Binding } from "../script-bindings";
import { functionLevel, waysOut } from "../script-flow";
import {
  CLOSERS,
  OPENERS,
  blockEnd,
  isGrouping,
  isTernary,
  matchAt,
  nameBefore,
  placesOf,
  scan,
  significantBefore,
  significantFrom,
  statementEnd,
  ternaryColon,
  wordAt,
  wordEndingAt,
  wordStart,
  type Extent,
  type ScriptText,
} from "../script-text";
import { endsInFailure, yieldsFailure } from "./own-failure";
import { TAG_READ, isResultTag, type ResultTag } from "./result-tag";

/** One Result whose failure is dropped. */
export type UnreadResult = Readonly<{
  /** Offset of the name in its first test: the place reported. */
  at: number;
  name: string;
  tag: ResultTag;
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

/** `asks` is the side the test itself is true for: `!row.ok` asks for a failure. */
type Test = Readonly<{ kind: "test"; at: number; tag: ResultTag; asks: "succeeded" | "failed"; arms: readonly Arm[] }>;
/** One use of a bound name. */
type Use =
  | Test
  | Readonly<{ kind: "property"; at: number; property: string }>
  | Readonly<{ kind: "method"; at: number }>
  | Readonly<{ kind: "whole"; at: number }>;

/** What a success carries under these names, no failure does. */
const PAYLOADS: ReadonlySet<string> = new Set(["value", "data"]);

const TAG_READS = new RegExp(TAG_READ, "g");
const MEMBER = /\s*\??\.\s*([A-Za-z_$][\w$]*)/y;
const COMPARED_TO_BOOLEAN = /\s*(={2,3}|!={1,2})\s*(true|false)(?![\w$])/y;

const within = (at: number, { start, end }: Extent): boolean => at >= start && at < end;

// --- What a test decides ---

/** Does the statement always leave the code around it? */
const leaves = (text: ScriptText, extent: Extent): boolean => waysOut(text, extent).every(({ kind }) => kind !== "falls-through");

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
  const operator = (["&&", "||"] as const).find((candidate) => code.startsWith(candidate, at));
  if (operator !== undefined) {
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

/** The test of a name's tag, the name at `at` and the tag ending at `end`: which side it asks for, and the arms it decides. */
function testOf(text: ScriptText, at: number, end: number): Pick<Test, "asks" | "arms"> {
  const { code } = text;
  const compared = matchAt(COMPARED_TO_BOOLEAN, code, end);
  let negations = compared !== null && (compared[1].startsWith("!") === (compared[2] === "true")) ? 1 : 0;
  let start = at;
  while (code[significantBefore(code, start)] === "!") {
    start = significantBefore(code, start);
    negations += 1;
  }
  const asks = negations % 2 === 0 ? "succeeded" : "failed";
  const holds: Outcome = { whenTrue: asks, whenFalse: asks === "failed" ? "succeeded" : "failed" };
  return { asks, arms: armsFrom(text, end + (compared?.[0].length ?? 0), joinedToTheLeft(text, start, holds)) };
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
  const [, property] = member;
  return isResultTag(property)
    ? { kind: "test", at, tag: property, ...testOf(text, at, stop) }
    : { kind: "property", at, property };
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

/** Where the whole expression around `at` begins, out of the parentheses that only group it. */
function wholeExpressionStart(text: ScriptText, at: number): number {
  const start = expressionStart(text, at);
  return text.code[start - 1] === "(" && isGrouping(text.code, start - 1) ? wholeExpressionStart(text, start - 1) : start;
}

/** Is the test itself what the function holding the Result returns, from whichever of its blocks? */
function answersCaller(text: ScriptText, { binding: { home }, tests }: Judged): boolean {
  const { code, block } = text;
  const level = functionLevel(text, home);
  return tests.every(({ at, arms }) => {
    if (arms.some(({ form }) => form !== "operand")) return false;
    const start = wholeExpressionStart(text, at);
    const returned = wordEndingAt(code, start - 1) === "return" && functionLevel(text, block[start - 1]) === level;
    return returned || significantFrom(code, start) === home;
  });
}

/** A file's bindings, by the name they bind. */
type Bindings = ReadonlyMap<string, readonly Binding[]>;

/** Every use of one binding, in source order. Only its scope is searched: a file holds hundreds of names, each used in one function. */
function usesOf(text: ScriptText, bindings: Bindings, binding: Binding): readonly Use[] {
  const { name, scope } = binding;
  const visible = bindings.get(name) ?? [];
  return placesOf(text.code, name, scope)
    .filter((at) => at !== binding.at && bindingAt(visible, at) === binding)
    .flatMap((at) => useAt(text, name, at) ?? []);
}

/** Every tested name of the file with its uses. */
function judgedNames(text: ScriptText, bindings: Bindings): readonly Judged[] {
  const tested = new Set([...text.code.matchAll(TAG_READS)].flatMap(({ index }) => {
    const found = nameBefore(text.code, index);
    return (found === null ? undefined : bindingAt(bindings.get(found.name) ?? [], found.at)) ?? [];
  }));
  return [...tested].map((binding) => {
    const uses = usesOf(text, bindings, binding);
    const tests = uses.filter((use) => use.kind === "test");
    return { binding, uses, tests, arms: tests.flatMap((test) => test.arms) };
  });
}

/** Does the callback or loop that `name` is an element in deal with the failures of its collection: read them, or ask for one? */
function settlesCollection(text: ScriptText, name: Judged): boolean {
  if (readsFailure(name)) return true;
  // Whether every one succeeded is the question whether one failed.
  const asksOfEach = collectionOf(text, name.binding)?.method === "every";
  return name.arms.every(({ form }) => form === "operand") && name.tests.some(({ asks }) => asks === "failed" || asksOfEach);
}

/** Every Result of the file whose failure is dropped. */
export function unreadResults(text: ScriptText): readonly UnreadResult[] {
  if (text.code.search(TAG_READS) === -1) return [];
  const byName = Map.groupBy(bindingsOf(text), ({ name }) => name);
  const judged = judgedNames(text, byName);
  /** The binding of the collection a name is one element of; undefined for a name that is none. */
  const collection = ({ binding }: Judged): Binding | undefined =>
    bindingAt(byName.get(collectionOf(text, binding)?.name ?? "") ?? [], binding.at);
  const dropped = judged
    // A test that decides nothing here only asks: the answer goes to whoever asked.
    .filter((name) => name.arms.length > 0 && !readsFailure(name) && name.uses.every((use) => use.kind !== "method"))
    .filter((name) => !failsInOwnWords(text, name) && !answersCaller(text, name));
  if (dropped.length === 0) return [];
  // Holds no `undefined`: a name that is no element is never settled by another.
  const settledCollections = new Set<Binding | undefined>(judged.filter((name) => settlesCollection(text, name)).flatMap((name) => collection(name) ?? []));
  return dropped
    .filter((name) => !settledCollections.has(collection(name)))
    .map(({ binding: { name }, tests: [{ at, tag }], arms }) => ({
      at,
      name,
      tag,
      failedArms: arms.filter(({ knows }) => knows === "failed"),
    }));
}
