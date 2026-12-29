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
 *   - the whole value goes on: returned, thrown, passed, stored, spread, put in
 *     an object or a template (`value-use.ts`). A question about it (`!found`,
 *     `found !== undefined`, `typeof found`) hands nothing on; or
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
 *     One that picks only the successes settles nothing, and neither does one
 *     over a list whose binding is not seen (`this.rows`, a destructured `rows`).
 *
 * A test that decides nothing where it stands is not reported
 * (`rows.filter((row) => row.ok)`, `const good = found.ok`), and neither is
 * what is then done with its answer: the rule does not follow it.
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
  closeOf,
  expressionStart,
  groupStart,
  isKey,
  isTernary,
  isWordChar,
  listItemEnd,
  matchAt,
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
import { TAG_READ, isPayload, isResultTag, type ResultTag } from "./result-tag";
import { goesOn, memberOwner, sameValue } from "./value-use";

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

const TAG_READS = new RegExp(TAG_READ, "g");
const MEMBER = /\s*\??\.\s*([A-Za-z_$][\w$]*)/y;
const COMPARED_TO_BOOLEAN = /\s*(={2,3}|!={1,2})\s*(true|false)(?![\w$])/y;
const COMPARED_FIRST = /(?<![\w$.])(true|false)\s*(={2,3}|!={1,2})\s*$/;
/** The longest stretch searched for a boolean written first. */
const COMPARED_WITHIN = 40;
/** A comparison, white space and parentheses taken out. */
const NULLNESS = /^([\w$]+)([=!]==?)([\w$]+)$/;
const NOTHING: ReadonlySet<string> = new Set(["null", "undefined"]);
const CLAUSE =/(?:case(?![\w$])\s*([^:{}()]*?)|default)\s*:/y;

const within = (at: number, { start, end }: Extent): boolean => at >= start && at < end;

// --- What a test decides ---

/** Does the statement always leave the code around it? */
const leaves = (text: ScriptText, extent: Extent): boolean => waysOut(text, extent).every(({ kind }) => kind !== "falls-through");

/** What is known past `operator`, given what each outcome of its left side says. */
const past = (outcome: Outcome, operator: "&&" | "||"): Outcome =>
  operator === "&&" ? { ...outcome, whenFalse: "unknown" } : { ...outcome, whenTrue: "unknown" };

/** The operator past which `name` is known to hold something, because `operand` asked for that (`name !== null &&`, `!name ||`).
 *  Null when the operand asks anything else. */
function asksPresence(operand: string, name: string): "&&" | "||" | null {
  const asked = operand.replace(/[\s()]/g, "");
  if ([name, `!!${name}`, `Boolean${name}`].includes(asked)) return "&&";
  if (asked === `!${name}`) return "||";
  const [, left, operator = "", right] = NULLNESS.exec(asked) ?? [];
  const isAbout = (left === name && NOTHING.has(right)) || (right === name && NOTHING.has(left));
  const joins = operator.startsWith("!") ? "&&" : "||";
  return isAbout ? joins : null;
}

/** The outcome of a condition on `name` once the operands written before `start` are taken into it. One that only makes sure
 *  `name` holds something changes nothing: where there is no Result, there is no failure. */
function joinedToTheLeft(text: ScriptText, name: string, start: number, outcome: Outcome): Outcome {
  const { code, partner } = text;
  const from = expressionStart(text, start);
  const operators: { at: number; operator: "&&" | "||" }[] = [];
  for (let at = start - 1; at >= from; at -= 1) {
    if (CLOSERS.includes(code.charAt(at))) at = partner[at];
    else if (code.startsWith("&&", at)) operators.push({ at, operator: "&&" });
    else if (code.startsWith("||", at)) operators.push({ at, operator: "||" });
  }
  return operators.reduce((joined, { at, operator }, index) => {
    const before = operators[index + 1];
    const operand = code.slice(before === undefined ? from : before.at + 2, at);
    return asksPresence(operand, name) === operator ? joined : past(joined, operator);
  }, outcome);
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

/** The clauses of the `switch` whose braces open at `open`: what each is entered for, and its statements. One with none shares the next one's. */
function clausesOf(text: ScriptText, open: number): readonly Readonly<{ label: string; start: number; end: number }>[] {
  const { code } = text;
  const close = closeOf(text, open);
  const labels: { label: string; from: number; start: number }[] = [];
  for (let at = open + 1; at < close; at += 1) {
    const label = isWordChar(code[at - 1]) ? null : matchAt(CLAUSE, code, at);
    if (label !== null) labels.push({ label: label[1] ?? "default", from: at, start: at + label[0].length });
    if (OPENERS.includes(code.charAt(at))) at = closeOf(text, at);
  }
  const endOf = (index: number): number => {
    const end = labels[index + 1]?.from ?? close;
    return end === close || code.slice(labels[index].start, end).trim() !== "" ? end : endOf(index + 1);
  };
  return labels.map(({ label, start }, index) => ({ label, start, end: endOf(index) }));
}

/** The arms of the `switch` whose head closes at `close`, on a tag: its clauses for `true` and `false`, and what follows when one of them leaves. */
function switchArms(text: ScriptText, close: number, { whenTrue, whenFalse }: Outcome): readonly Arm[] {
  const open = significantFrom(text.code, close + 1);
  if (text.code[open] !== "{") return [];
  const form = "statements";
  const clauses = clausesOf(text, open);
  const isListed = (side: string): boolean => clauses.some(({ label }) => label === side);
  const rest = { start: closeOf(text, open) + 1, end: blockEnd(text, close) };
  return clauses.flatMap(({ label, start, end }): readonly Arm[] => {
    // A `default` is entered for the side no clause names.
    const side = label === "default" && isListed("true") !== isListed("false") ? String(isListed("false")) : label;
    if (side === "default") return [];
    const [knows, others] = side === "true" ? [whenTrue, whenFalse] : [whenFalse, whenTrue];
    const body = { start, end };
    const isLeft = waysOut(text, body).every((way) => way.kind !== "falls-through" && !(way.kind === "breaks" && !way.labelled));
    return [{ ...body, form, knows }, ...(isLeft ? [{ ...rest, form, knows: others } as const] : [])];
  });
}

/** The two arms of the ternary whose `?` is at `question`. */
function ternaryArms(text: ScriptText, question: number, { whenTrue, whenFalse }: Outcome): readonly Arm[] {
  const colon = ternaryColon(text, question);
  return [
    { start: question + 1, end: colon, form: "value", knows: whenTrue },
    { start: colon + 1, end: listItemEnd(text, colon + 1), form: "value", knows: whenFalse },
  ];
}

/**
 * Every stretch a condition on `name` decides, read on from `from`, just past
 * the operand whose outcome is known: the right side of each `&&` and `||`, a
 * ternary's arms, and through closing parentheses to the `if` they belong to.
 */
function armsFrom(text: ScriptText, name: string, from: number, outcome: Outcome): readonly Arm[] {
  const { code, partner } = text;
  const endsOperand = (at: number): boolean => code.startsWith("||", at) || isTernary(code, at) || ",:".includes(code.charAt(at));
  const at = scan(text, from, (offset) => code.startsWith("&&", offset) || code.startsWith("??", offset) || endsOperand(offset));
  const operator = (["&&", "||"] as const).find((candidate) => code.startsWith(candidate, at));
  if (operator !== undefined) {
    const knows = operator === "&&" ? outcome.whenTrue : outcome.whenFalse;
    return [{ start: at + 2, end: scan(text, at + 2, endsOperand), form: "operand", knows }, ...armsFrom(text, name, at + 2, past(outcome, operator))];
  }
  if (isTernary(code, at)) return ternaryArms(text, at, outcome);
  if (code[at] !== ")" || partner[at] === -1) return [];
  const open = partner[at];
  const head = wordEndingAt(code, significantBefore(code, open));
  if (head === "if" || head === "while") return branchArms(text, at, outcome);
  if (head === "switch") return switchArms(text, at, outcome);
  const group = groupStart(code, open);
  return group === null ? [] : armsOfTest(text, name, { start: group, end: at + 1 }, outcome).arms;
}

/** The arms decided by the boolean in the extent, which says of `name` what `outcome` holds, once its negations and a
 *  comparison with `true` or `false` are taken in; and whether those turn it round. */
function armsOfTest(text: ScriptText, name: string, { start, end }: Extent, outcome: Outcome):Readonly<{ isTurned: boolean; arms: readonly Arm[] }> {
  const { code } = text;
  const negated = negationStart(code, start);
  const left = COMPARED_FIRST.exec(code.slice(Math.max(0, negated.start - COMPARED_WITHIN), negated.start));
  const right = matchAt(COMPARED_TO_BOOLEAN, code, end);
  const turns = [
    negated.isTurned,
    left !== null && left[2].startsWith("!") === (left[1] === "true"),
    right !== null && right[1].startsWith("!") === (right[2] === "true"),
  ].filter(Boolean).length;
  const isTurned = turns % 2 === 1;
  const holds = isTurned ? { whenTrue: outcome.whenFalse, whenFalse: outcome.whenTrue } : outcome;
  return { isTurned, arms: armsFrom(text, name, end + (right?.[0].length ?? 0), joinedToTheLeft(text, name, negated.start, holds)) };
}

/** Where the `!`s before `start` begin, and whether they turn the answer round. */
function negationStart(code: string, start: number): Readonly<{ start: number; isTurned: boolean }> {
  const before = significantBefore(code, start);
  if (code[before] !== "!") return { start, isTurned: false };
  const outer = negationStart(code, before);
  return { start: outer.start, isTurned: !outer.isTurned };
}

/** The test written in the extent, `name` and its tag: which side it asks for, and the arms it decides. */
function testOf(text: ScriptText, name: string, tagged: Extent): Pick<Test, "asks" | "arms"> {
  const { isTurned, arms } = armsOfTest(text, name, tagged, { whenTrue: "succeeded", whenFalse: "failed" });
  return { asks: isTurned ? "failed" : "succeeded", arms };
}

// --- Uses ---

/** Is the word ending at `end` the target of an assignment? */
function isAssigned(code: string, end: number): boolean {
  const next = significantFrom(code, end);
  return code[next] === "=" && code[next + 1] !== "=" && code[next + 1] !== ">";
}

/** The use of `name` at `at`, or null when the word there neither hands the value on nor reads a member of it. */
function useAt(text: ScriptText, name: string, at: number): Use | null {
  const { code } = text;
  const end = at + name.length;
  const value = sameValue(text, { start: at, end });
  const member = matchAt(MEMBER, code, value.end);
  if (member === null) return goesOn(text, value) ? { kind: "whole", at } : null;
  const stop = value.end + member[0].length;
  if (code[significantFrom(code, stop)] === "(") return { kind: "method", at };
  const [, property] = member;
  return isResultTag(property)
    ? { kind: "test", at, tag: property, ...testOf(text, name, { start: value.start, end: stop }) }
    : { kind: "property", at, property };
}

/** One tested name: its binding, its uses, and every arm its tests decide. */
type Judged = Readonly<{ binding: Binding; uses: readonly Use[]; tests: readonly Test[]; arms: readonly Arm[] }>;

const isProven = (at: number, arms: readonly Arm[]): boolean => arms.some((arm) => arm.knows === "succeeded" && within(at, arm));

/** Does any use read the failure, where it can still be one? */
const readsFailure = ({ uses, arms }: Judged): boolean =>
  uses.some((use) =>
    (use.kind === "whole" || (use.kind === "property" && !isPayload(use.property))) && !isProven(use.at, arms));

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
  const group = text.code[start - 1] === "(" ? groupStart(text.code, start - 1) : null;
  return group === null ? start : wholeExpressionStart(text, group);
}

/** Is the test itself what the function holding the Result returns, from whichever of its blocks? */
function answersCaller(text: ScriptText, { binding: { home }, tests }: Judged): boolean {
  const { code, block } = text;
  const level = functionLevel(text, home);
  return tests.every(({ at, arms }) => {
    const start = wholeExpressionStart(text, at);
    const returned = wordEndingAt(code, start - 1) === "return" && functionLevel(text, block[start - 1]) === level;
    return arms.every(({ form }) => form === "operand") && (returned || significantFrom(code, start) === home);
  });
}

/** A file's bindings, by the name they bind. */
type Bindings = ReadonlyMap<string, readonly Binding[]>;

/** Every use of one binding, in source order. Only its scope is searched: a file holds hundreds of names, each used in one function. */
function usesOf(text: ScriptText, bindings: Bindings, binding: Binding): readonly Use[] {
  const { code } = text;
  const { name, scope } = binding;
  const visible = bindings.get(name) ?? [];
  return placesOf(code, name, scope)
    .filter((at) => at !== binding.at && bindingAt(visible, at) === binding)
    .filter((at) => !isKey(code, at, at + name.length) && !isAssigned(code, at + name.length))
    .flatMap((at) => useAt(text, name, at) ?? []);
}

/** Every tested name of the file with its uses. */
function judgedNames(text: ScriptText, bindings: Bindings): readonly Judged[] {
  const tested = new Set([...text.code.matchAll(TAG_READS)].flatMap(({ index }) => {
    const found = memberOwner(text, index);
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
  /** One key for each collection: where the path's first name is bound, and the path. Null for a name that is no element, and
   *  for a first name with no binding here (`this`, a destructured one): two of those may be two lists. */
  const collectionKey = ({ binding }: Judged): string | null => {
    const collection = collectionOf(text, binding);
    const root = collection === null ? undefined : bindingAt(byName.get(collection.root) ?? [], binding.at);
    return collection === null || root === undefined ? null : `${root.at}:${collection.path}`;
  };
  const dropped = judged
    // A test that decides nothing here only asks: the answer goes to whoever asked.
    .filter((name) => name.arms.length > 0 && !readsFailure(name) && name.uses.every((use) => use.kind !== "method"))
    .filter((name) => !failsInOwnWords(text, name) && !answersCaller(text, name));
  const settled: ReadonlySet<string> = new Set(judged.filter((name) => settlesCollection(text, name)).flatMap((name) => collectionKey(name) ?? []));
  const isSettled = (name: Judged): boolean => {
    const key = collectionKey(name);
    return key !== null && settled.has(key);
  };
  return dropped
    .filter((name) => !isSettled(name))
    .map(({ binding: { name }, tests: [{ at, tag }], arms }) => ({
      at,
      name,
      tag,
      failedArms: arms.filter(({ knows }) => knows === "failed"),
    }));
}
