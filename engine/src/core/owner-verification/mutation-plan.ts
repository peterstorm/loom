/**
 * The deterministic mutation plan of one owner module (AD-6; FR-009..FR-012,
 * FR-017). One of the two INV-1 seams allowed to import `typescript`: it
 * parses already-read owner text through `parseModule`, the parse it shares
 * with the import-graph seam (one path-to-script-kind rule, so a `.tsx` or
 * `.jsx` owner is parsed with JSX) — no `ts.sys`, no Program, no language
 * service, no filesystem. A Java owner's sites come from `java-syntax.ts`, the
 * one Java seam, so this module decides which reader a path needs
 * (`language.ts`) and never reads Java bytes itself.
 *
 * An owner with syntax errors has no plan: its sites would come from a
 * recovered tree, so it is `owner-unparseable`, which the shell reports as an
 * infrastructure failure, never a pass. An owner in a language no reader reads
 * is `unsupported-language`: the check refuses a language it cannot read
 * instead of reporting a parse error for one it never tried to parse.
 *
 * The engine fixes the Wave Gate's operator set (`WAVE_GATE_OPERATORS`), in
 * this order. Each operator is a syntax-neutral name with one text per
 * language; a Java site is the text its grammar makes valid, and the Java
 * seam withholds every site it knows javac rejects (`java-syntax.ts` lists
 * them: pattern variables, final-field and blank-local assignments, endless
 * loops, `try` blocks with handlers):
 * 1. `condition-negation`: an `if`/`while`/`do`/`for`/`?:` condition becomes
 *    `!(…)`. A Java condition that declares a pattern variable offers none:
 *    negating it would put the variable out of scope in the guarded body.
 * 2. `comparison-flip`: TypeScript `<`↔`>=`, `>`↔`<=`, `===`↔`!==`, `==`↔`!=`;
 *    Java has no `===`, so `<`↔`>=`, `>`↔`<=`, `==`↔`!=`.
 * 3. `logical-swap`: `&&`↔`||`.
 * 4. `boolean-literal-flip`: `true`↔`false` (TypeScript never inside a type).
 * 5. `return-value-replacement`: TypeScript `return e` becomes
 *    `return undefined` for a non-empty return whose value is not already
 *    `undefined`; Java becomes `return !(e)` in a `boolean` method,
 *    `return 0` in a numeric one, `return null` in a reference one, and a
 *    `void` method offers no site.
 * 6. `statement-removal`: an expression statement becomes `;`, TypeScript
 *    prologue directives excluded. A Java declaration is not an expression
 *    statement, so a local variable declaration is never removed.
 *
 * The Task mutation check (ADR-0071) and Change Gate (ADR-0165) run
 * `TASK_MUTATION_OPERATORS`: five Task/Change-only operators, then the same six.
 * - `guard-removal`: an `if` with no `else` whose body only exits (`throw`,
 *   `return`, `continue` or `break`, alone or as a block's only statements)
 *   becomes `;`.
 * - `boundary-shift`: off-by-one boundary shifts: `<`↔`<=`, `>`↔`>=`
 *   (TypeScript and Java), arithmetic `+ 1`↔`- 1` (TypeScript, when the left
 *   operand is not a string literal, template expression, or `+`-chained
 *   string concatenation), and `.slice(0, n)` → `.slice(0, n - 1)` (TypeScript,
 *   when `n` is neither literal `0` nor a spread element).
 * - `nullish-fallback`: TypeScript `a ?? b` becomes `a` (dropping the fallback
 *   when `b` is not already `undefined`), proving tests exercise nullish inputs.
 * - `error-path-suppression`: a non-empty TypeScript `catch` block becomes `{}`.
 * - `await-drop`: TypeScript `await e` becomes `e` (parenthesised when
 *   the operand starts with `+`, `-`, `{`, `function`, `async`, or `class` so
 *   dropped `await` never fuses unary operators or turns an expression into a
 *   block/declaration).
 * The operator set is a parameter of the candidates, so `mutationPlan` never
 * yields a Task-only mutant and the Wave Gate's plans and mutant ids are
 * unchanged.
 *
 * A site is a candidate when its replaced span starts on a changed line
 * (1-based). Candidates sort by (start, operator order, end); over the cap the
 * Wave Gate selection is the evenly spaced indices `floor(i * n / cap)` for
 * `i < cap`, so mutants never cluster at the top of the file. `taskMutants`
 * uses risk-weighted tier selection (`OPERATOR_RISK_TIER`): highest-risk
 * constructs (guards, boundaries, error paths, conditions, comparisons) fill
 * the cap before medium-risk logic (`nullish-fallback`, `await-drop`,
 * `logical-swap`, `return-value-replacement`, `boolean-literal-flip`) and
 * boilerplate (`statement-removal`), spacing evenly within the saturating tier
 * and restoring deterministic file + position order. The cap's parser is the
 * only way to hold a `MutantCap`. A `MutationPlan` is held only through its
 * constructor `mutationPlanOf`, which checks fields it is handed, or through
 * the selection itself (`selectedPlan`), whose evenly spaced choice holds
 * `min(candidates, cap)` mutants by construction: the bound has one home and
 * `mutationPlan` stays total, with no unreachable failure to throw.
 */

import ts from "typescript";
import { sha256Hex } from "../digest";
import { failure, isNonEmpty, success, type DomainResult } from "../orchestration-contract/identity";
import { parseModule, syntaxErrorsOf } from "./import-graph";
import { parseJava } from "./java-syntax";
import { ownerLanguageOf, unsupportedPathText } from "./language";
import type {
  MatrixTestRun,
  Mutant,
  MutantCap,
  MutationOperator,
  MutationPlan,
  MutationPlanFn,
  MutationPlanOfFn,
  MutationPlanRefusal,
  ParseMutantCapFn,
  TaskMutationOperator,
} from "./types";

/** The brand's one minting point: callers hold a cap only through `parseMutantCap`. */
const mintCap = (raw: number): MutantCap => raw as MutantCap;

/** The engine's per-Invariant mutant cap. */
export const MUTANT_CAP_PER_INVARIANT: MutantCap = mintCap(24);

/** The Task mutation check's cap, over all of one Task's files together (ADR-0071). */
export const MUTANT_CAP_PER_TASK: MutantCap = mintCap(8);

/** The Change Gate's cap, over a whole change: usually wider than a Task, and its quick tests settle most mutants in seconds (ADR-0165). */
export const MUTANT_CAP_PER_CHANGE: MutantCap = mintCap(16);

/** The shortest limit a mutant's run gets, however fast its tests are: a busy machine must not turn a slow run into a kill. */
export const MIN_MUTANT_LIMIT_MS = 30_000;

/** How many times as long as its unmutated tests a mutant's run may take. */
const MUTANT_LIMIT_FACTOR = 3;

/**
 * How long one mutant's run may take, from what the same tests took unmutated
 * (ADR-0172). A mutant stopped at its limit counts as killed, so the limit is
 * measured and generous, and only the longest run the runner may have cuts it.
 */
export const mutantLimitMs = ({ unmutatedMs, longestRunMs }: Readonly<{ unmutatedMs: number; longestRunMs: number }>): number =>
  Math.min(longestRunMs, Math.max(MIN_MUTANT_LIMIT_MS, Math.ceil(unmutatedMs * MUTANT_LIMIT_FACTOR)));

/** How long an unmutated run may take, and whether the runner or the check's deadline says so; or how much time it lacks to start. */
export type UnmutatedLimit =
  | Readonly<{ kind: "too-late"; neededMs: number }>
  | Readonly<{ kind: "runner" | "deadline"; limitMs: number }>;

/**
 * What an unmutated run gets with `leftMs` before a check's deadline
 * (ADR-0172): all the runner may take, or the time left when that is less but
 * still the shortest limit. The deadline may cut only this run: stopped, it
 * decides nothing, so no kill is claimed for it.
 */
export function unmutatedLimit({ longestRunMs, leftMs }: Readonly<{ longestRunMs: number; leftMs: number }>): UnmutatedLimit {
  if (leftMs >= longestRunMs) return { kind: "runner", limitMs: longestRunMs };
  const neededMs = Math.min(longestRunMs, MIN_MUTANT_LIMIT_MS);
  return leftMs >= neededMs ? { kind: "deadline", limitMs: leftMs } : { kind: "too-late", neededMs };
}

/** `run` as it went under `limit`: one the deadline's limit stopped says so, or it would read as a slow test. */
export const ranUnder = (limit: UnmutatedLimit, run: MatrixTestRun): MatrixTestRun =>
  limit.kind === "deadline" && run.kind === "timed-out" ? { ...run, cutByDeadline: true } : run;

export const parseMutantCap: ParseMutantCapFn = (raw) =>
  Number.isInteger(raw) && raw > 0 ? success(mintCap(raw)) : failure({ kind: "not-positive-integer", raw });

const isCount = (value: number): boolean => Number.isInteger(value) && value >= 0;

/** The plan brand's one minting point, reached only once the bounds hold. */
const mintPlan = (mutants: readonly Mutant[], candidates: number, cap: MutantCap): MutationPlan =>
  Object.freeze({ mutants: Object.freeze([...mutants]), candidates, cap }) as MutationPlan;

export const mutationPlanOf: MutationPlanOfFn = ({ mutants, candidates, cap }) => {
  if (!isCount(candidates)) return failure({ kind: "candidates-not-a-count", candidates });
  if (mutants.length > candidates) return failure({ kind: "mutants-exceed-candidates", mutants: mutants.length, candidates });
  if (mutants.length > cap) return failure({ kind: "mutants-exceed-cap", mutants: mutants.length, cap });
  return success(mintPlan(mutants, candidates, cap));
};

/** The Wave Gate's operator set, in its fixed application order (ADR-0036). */
export const WAVE_GATE_OPERATORS: readonly MutationOperator[] = Object.freeze([
  "condition-negation",
  "comparison-flip",
  "logical-swap",
  "boolean-literal-flip",
  "return-value-replacement",
  "statement-removal",
]);

/** Compile-time exhaustive tuple check: refuses omitting any `TaskMutationOperator`. */
const exhaustiveTaskOperators = <const T extends readonly TaskMutationOperator[]>(
  operators: T & ([Exclude<TaskMutationOperator, T[number]>] extends [never] ? unknown : never),
): readonly TaskMutationOperator[] => Object.freeze(operators);

/** The Task mutation check and Change Gate operator set, in its application order. */
export const TASK_MUTATION_OPERATORS: readonly TaskMutationOperator[] = exhaustiveTaskOperators([
  "guard-removal",
  "boundary-shift",
  "nullish-fallback",
  "error-path-suppression",
  "await-drop",
  "condition-negation",
  "comparison-flip",
  "logical-swap",
  "boolean-literal-flip",
  "return-value-replacement",
  "statement-removal",
]);

const RISK_TIERS = Object.freeze([1, 2, 3] as const);

/** Risk priority tiers for capped `taskMutants` selection: 1 (highest) before 2 before 3. */
export type MutationRiskTier = (typeof RISK_TIERS)[number];

/**
 * Risk tier of each Task/Change Gate operator:
 * - Tier 1: guards, off-by-one boundaries, error paths, branch conditions, comparisons.
 * - Tier 2: nullish fallbacks, dropped awaits, logical swaps, return values, boolean literals.
 * - Tier 3: boilerplate expression-statement removals.
 */
export const OPERATOR_RISK_TIER: Readonly<Record<TaskMutationOperator, MutationRiskTier>> = Object.freeze({
  "guard-removal": 1,
  "boundary-shift": 1,
  "error-path-suppression": 1,
  "condition-negation": 1,
  "comparison-flip": 1,
  "nullish-fallback": 2,
  "await-drop": 2,
  "logical-swap": 2,
  "return-value-replacement": 2,
  "boolean-literal-flip": 2,
  "statement-removal": 3,
});

const BOUNDARY_SHIFTS: ReadonlyMap<ts.SyntaxKind, string> = new Map([
  [ts.SyntaxKind.LessThanToken, "<="],
  [ts.SyntaxKind.LessThanEqualsToken, "<"],
  [ts.SyntaxKind.GreaterThanToken, ">="],
  [ts.SyntaxKind.GreaterThanEqualsToken, ">"],
]);

const ARITHMETIC_UNIT_SHIFTS: ReadonlyMap<ts.SyntaxKind, string> = new Map([
  [ts.SyntaxKind.PlusToken, "-"],
  [ts.SyntaxKind.MinusToken, "+"],
]);

const COMPARISON_FLIPS: ReadonlyMap<ts.SyntaxKind, string> = new Map([
  [ts.SyntaxKind.LessThanToken, ">="],
  [ts.SyntaxKind.GreaterThanEqualsToken, "<"],
  [ts.SyntaxKind.GreaterThanToken, "<="],
  [ts.SyntaxKind.LessThanEqualsToken, ">"],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, "!=="],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, "==="],
  [ts.SyntaxKind.EqualsEqualsToken, "!="],
  [ts.SyntaxKind.ExclamationEqualsToken, "=="],
]);

const LOGICAL_SWAPS: ReadonlyMap<ts.SyntaxKind, string> = new Map([
  [ts.SyntaxKind.AmpersandAmpersandToken, "||"],
  [ts.SyntaxKind.BarBarToken, "&&"],
]);

/** A site before its position is resolved: the node whose span is replaced, and how. */
type Site = Readonly<{ operator: TaskMutationOperator; node: ts.Node; replace: (original: string) => string }>;

const isExit = (statement: ts.Statement): boolean =>
  ts.isThrowStatement(statement) || ts.isReturnStatement(statement) || ts.isContinueStatement(statement) || ts.isBreakStatement(statement);

/** Whether an `if` is a guard: it has no `else`, and its body does nothing but exit. */
function isExitGuard(node: ts.IfStatement): boolean {
  if (node.elseStatement !== undefined) return false;
  const body = node.thenStatement;
  return ts.isBlock(body) ? body.statements.length > 0 && body.statements.every(isExit) : isExit(body);
}

/** The condition a statement or conditional expression tests, if it tests one. */
function conditionOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) return node.expression;
  if (ts.isForStatement(node)) return node.condition;
  if (ts.isConditionalExpression(node)) return node.condition;
  return undefined;
}

/**
 * Whether an expression statement belongs to a directive prologue: the
 * leading run of string-literal statements of a file or a function body.
 */
function isPrologueDirective(statement: ts.ExpressionStatement): boolean {
  if (!ts.isStringLiteral(statement.expression)) return false;
  const container = statement.parent;
  const isPrologueContainer = ts.isSourceFile(container) || (ts.isBlock(container) && ts.isFunctionLike(container.parent));
  if (!isPrologueContainer) return false;
  for (const sibling of container.statements) {
    if (sibling === statement) return true;
    if (!ts.isExpressionStatement(sibling) || !ts.isStringLiteral(sibling.expression)) return false;
  }
  return false;
}

const isNumericValue = (node: ts.Expression, expected: number): boolean =>
  ts.isNumericLiteral(node) && Number(node.text) === expected;

const isStringLike = (node: ts.Expression): boolean =>
  ts.isStringLiteralLike(node) ||
  ts.isTemplateExpression(node) ||
  (ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    (isStringLike(node.left) || isStringLike(node.right)));

/** The upper-bound argument of `.slice(0, n)` when `n` is neither literal `0` nor a spread element, else undefined. */
function sliceUpperBoundOf(node: ts.CallExpression): ts.Expression | undefined {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "slice") return undefined;
  const [startArg, endArg, extra] = node.arguments;
  if (startArg === undefined || endArg === undefined || extra !== undefined) return undefined;
  return isNumericValue(startArg, 0) && !isNumericValue(endArg, 0) && !ts.isSpreadElement(endArg) ? endArg : undefined;
}

const isSimpleSliceBound = (node: ts.Expression): boolean =>
  ts.isIdentifier(node) || ts.isNumericLiteral(node) || ts.isPropertyAccessExpression(node) ||
  ts.isCallExpression(node) || ts.isElementAccessExpression(node) || ts.isParenthesizedExpression(node);

const sliceBoundReplacement = (node: ts.Expression, original: string): string =>
  isSimpleSliceBound(node) ? `${original} - 1` : `(${original}) - 1`;

const NEEDS_AWAIT_DROP_PARENS = /^(?:[+-]|\{|(?:function|async|class)\b)/;

/** Binary-expression sites (boundary-shift, nullish-fallback, comparison-flip, logical-swap). */
function binarySitesOf(node: ts.BinaryExpression, source: ts.SourceFile): readonly Site[] {
  const sites: Site[] = [];
  const kind = node.operatorToken.kind;
  const shifted = BOUNDARY_SHIFTS.get(kind);
  if (shifted !== undefined) sites.push({ operator: "boundary-shift", node: node.operatorToken, replace: () => shifted });
  const unitShift = ARITHMETIC_UNIT_SHIFTS.get(kind);
  if (unitShift !== undefined && isNumericValue(node.right, 1) && !isStringLike(node.left)) {
    sites.push({ operator: "boundary-shift", node: node.operatorToken, replace: () => unitShift });
  }
  if (kind === ts.SyntaxKind.QuestionQuestionToken && !(ts.isIdentifier(node.right) && node.right.text === "undefined")) {
    const leftText = node.left.getText(source);
    sites.push({ operator: "nullish-fallback", node, replace: () => leftText });
  }
  const flipped = COMPARISON_FLIPS.get(kind);
  if (flipped !== undefined) sites.push({ operator: "comparison-flip", node: node.operatorToken, replace: () => flipped });
  const swapped = LOGICAL_SWAPS.get(kind);
  if (swapped !== undefined) sites.push({ operator: "logical-swap", node: node.operatorToken, replace: () => swapped });
  return sites;
}

/** Every site one node offers, in operator order. */
function sitesOf(node: ts.Node, source: ts.SourceFile): readonly Site[] {
  const sites: Site[] = [];
  if (ts.isIfStatement(node) && isExitGuard(node)) sites.push({ operator: "guard-removal", node, replace: () => ";" });
  if (ts.isCallExpression(node)) {
    const upperBound = sliceUpperBoundOf(node);
    if (upperBound !== undefined) {
      sites.push({ operator: "boundary-shift", node: upperBound, replace: (original) => sliceBoundReplacement(upperBound, original) });
    }
  }
  if (ts.isCatchClause(node) && node.block.statements.length > 0) {
    sites.push({ operator: "error-path-suppression", node: node.block, replace: () => "{}" });
  }
  if (ts.isAwaitExpression(node)) {
    const inner = node.expression.getText(source);
    const replacement = NEEDS_AWAIT_DROP_PARENS.test(inner) ? `(${inner})` : inner;
    sites.push({ operator: "await-drop", node, replace: () => replacement });
  }
  const condition = conditionOf(node);
  if (condition !== undefined) sites.push({ operator: "condition-negation", node: condition, replace: (original) => `!(${original})` });
  if (ts.isBinaryExpression(node)) sites.push(...binarySitesOf(node, source));
  if ((node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) && !ts.isLiteralTypeNode(node.parent)) {
    const flipped = node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true";
    sites.push({ operator: "boolean-literal-flip", node, replace: () => flipped });
  }
  if (ts.isReturnStatement(node) && node.expression !== undefined && !(ts.isIdentifier(node.expression) && node.expression.text === "undefined")) {
    sites.push({ operator: "return-value-replacement", node: node.expression, replace: () => "undefined" });
  }
  if (ts.isExpressionStatement(node) && !isPrologueDirective(node)) {
    sites.push({ operator: "statement-removal", node, replace: () => ";" });
  }
  return sites;
}

/** Every site of the owner, pre-order. */
function allSites(source: ts.SourceFile): readonly Site[] {
  const sites: Site[] = [];
  const visit = (node: ts.Node): void => {
    sites.push(...sitesOf(node, source));
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return sites;
}

/** A candidate before its identity: the resolved span of one site of one operator set. */
type Candidate<Operator extends TaskMutationOperator> = Omit<Mutant, "id" | "operator"> & Readonly<{ operator: Operator }>;

/**
 * Every item when they fit `cap`, otherwise the evenly spaced indices
 * `floor(i * n / cap)` for `i < cap`: `min(n, cap)` items, in their order.
 */
function evenlySpaced<T>(items: readonly T[], cap: MutantCap): readonly T[] {
  const n = items.length;
  return n <= cap ? items : Array.from({ length: cap }, (_, i) => items[Math.floor((i * n) / cap)]);
}

/**
 * Risk-weighted selection of at most `cap` candidates: takes Tier 1 before
 * Tier 2 before Tier 3, spacing evenly within the tier that saturates the
 * remaining budget, and restores the original file + position order.
 */
function riskWeighted<T extends Readonly<{ operator: TaskMutationOperator }>>(items: readonly T[], cap: MutantCap): readonly T[] {
  const indexed = items.map((item, index) => ({ item, index }));
  const chosen = RISK_TIERS.reduce<readonly { item: T; index: number }[]>((acc, tier) => {
    const remaining = parseMutantCap(cap - acc.length);
    // unread-failure: zero remaining budget simply stops taking lower-risk tiers
    return remaining.ok
      ? [...acc, ...evenlySpaced(indexed.filter(({ item }) => OPERATOR_RISK_TIER[item.operator] === tier), remaining.value)]
      : acc;
  }, []);
  return [...chosen].sort((left, right) => left.index - right.index).map(({ item }) => item);
}

const mutantId = (path: string, candidate: Candidate<TaskMutationOperator>): string =>
  sha256Hex(JSON.stringify([path, candidate.start, candidate.end, candidate.operator]));

/** The plan of the sorted candidates: the evenly spaced selection, within both bounds by construction. */
function selectedPlan(ownerPath: string, candidates: readonly Candidate<MutationOperator>[], cap: MutantCap): MutationPlan {
  const mutants = evenlySpaced(candidates, cap).map((candidate): Mutant => Object.freeze({ id: mutantId(ownerPath, candidate), ...candidate }));
  return mintPlan(mutants, candidates.length, cap);
}

/** One module's text and its 1-based changed lines: what its candidates are read from. */
type ModuleChange = Readonly<{ path: string; text: string; changedLines: ReadonlySet<number> }>;

/**
 * A site as a language reader reports it: the operator, the 1-based position
 * of its span, and the span with the text that replaces it. Both readers
 * report this shape, so the candidate and its filter are language-blind.
 */
type ReportedSite = Readonly<{
  operator: TaskMutationOperator;
  line: number;
  column: number;
  start: number;
  end: number;
  original: string;
  replacement: string;
}>;

/** The 1-based line and column of an offset, from the text's line starts. */
function positionsIn(text: string): (offset: number) => Readonly<{ line: number; column: number }> {
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - (starts[low] ?? 0) + 1 };
  };
}

/** The TypeScript reader: the compiler's tree, or its syntax errors. */
function typescriptSites(path: string, text: string): DomainResult<readonly ReportedSite[], MutationPlanRefusal> {
  const source = parseModule(path, text);
  const errors = syntaxErrorsOf(source);
  if (isNonEmpty(errors)) return failure({ kind: "owner-unparseable", diagnostics: errors });
  return success(allSites(source).map((site): ReportedSite => {
    const start = site.node.getStart(source);
    const end = site.node.getEnd();
    const { line, character } = source.getLineAndCharacterOfPosition(start);
    const original = text.slice(start, end);
    return { operator: site.operator, line: line + 1, column: character + 1, start, end, original, replacement: site.replace(original) };
  }));
}

/** The Java reader: the one Java seam's projection, or the grammar's refusal. */
function javaSites(text: string): DomainResult<readonly ReportedSite[], MutationPlanRefusal> {
  const parsed = parseJava(text);
  if (!parsed.ok) return failure({ kind: "owner-unparseable", diagnostics: parsed.error.diagnostics });
  const position = positionsIn(text);
  return success(parsed.value.sites.map((site): ReportedSite => {
    const { line, column } = position(site.start);
    return { operator: site.operator, line, column, start: site.start, end: site.end, original: text.slice(site.start, site.end), replacement: site.replacement };
  }));
}

/**
 * The candidates `operators` offer on a module's changed lines, sorted by
 * (start, the operators' own order, end). The module's language picks its
 * reader; a path no reader reads is `unsupported-language`, never a parse
 * error. A site of an operator outside the set is not a candidate, so the set
 * alone decides what a plan can hold.
 */
function candidatesOf<Operator extends TaskMutationOperator>(
  change: ModuleChange,
  operators: readonly Operator[],
): DomainResult<readonly Candidate<Operator>[], MutationPlanRefusal> {
  const language = ownerLanguageOf(change.path);
  if (language.kind === "unsupported") return failure({ kind: "unsupported-language", detail: unsupportedPathText(change.path, language.reason) });
  const reported = language.language === "java" ? javaSites(change.text) : typescriptSites(change.path, change.text);
  if (!reported.ok) return reported;
  const order = (operator: Operator): number => operators.indexOf(operator);
  const candidates = reported.value.flatMap((site): readonly Candidate<Operator>[] => {
    const operator = operators.find((candidate) => candidate === site.operator);
    return operator === undefined ? [] : [{ ...site, operator }];
  });
  return success(candidates
    .filter((candidate) => change.changedLines.has(candidate.line))
    .sort((left, right) => left.start - right.start || order(left.operator) - order(right.operator) || left.end - right.end));
}

export const mutationPlan: MutationPlanFn = ({ ownerPath, ownerText, changedLines, cap }) => {
  const candidates = candidatesOf({ path: ownerPath, text: ownerText, changedLines }, WAVE_GATE_OPERATORS);
  return candidates.ok ? success(selectedPlan(ownerPath, candidates.value, cap)) : candidates;
};

/** One mutant of a Task or Change Gate file: the file it rewrites, and a candidate under `TaskMutationOperator`. */
export type TaskMutant = Candidate<TaskMutationOperator> & Readonly<{ id: string; path: string }>;

/** The mutants one Task mutation check runs: at most `cap`, in file then position order, of `candidates` sites. */
export type TaskMutants = Readonly<{ mutants: readonly TaskMutant[]; candidates: number }>;

/** Why a Task's files yield no trustworthy mutants: one of them does not parse or is not a source language a reader reads. */
export type TaskFileRefusal = MutationPlanRefusal & Readonly<{ path: string }>;

/**
 * The mutants of a Task's changed lines under `TASK_MUTATION_OPERATORS`: every
 * file's sorted candidates, concatenated in the order the files are given,
 * then risk-weighted selection of at most `cap` over all of them (restored to
 * file then position order). Pure.
 */
export function taskMutants(files: readonly ModuleChange[], cap: MutantCap): DomainResult<TaskMutants, TaskFileRefusal> {
  const all: Omit<TaskMutant, "id">[] = [];
  for (const file of files) {
    const candidates = candidatesOf(file, TASK_MUTATION_OPERATORS);
    if (!candidates.ok) return failure({ ...candidates.error, path: file.path });
    all.push(...candidates.value.map((candidate) => ({ ...candidate, path: file.path })));
  }
  const mutants = riskWeighted(all, cap).map((candidate): TaskMutant => Object.freeze({ id: mutantId(candidate.path, candidate), ...candidate }));
  return success(Object.freeze({ mutants: Object.freeze(mutants), candidates: all.length }));
}

/**
 * Why a plan was refused, as the one line a shell's diagnostic appends to the
 * path: the parser's diagnostics for a syntax error, the language's reason for
 * a path no reader reads.
 */
export const mutationPlanRefusalText = (refusal: MutationPlanRefusal): string =>
  refusal.kind === "owner-unparseable"
    ? `does not parse, so its mutation sites cannot be trusted: ${refusal.diagnostics.join("; ")}`
    : `cannot be mutated: ${refusal.detail}`;

/** A file's text with one mutant of either operator set applied: `[start, end)` replaced by `replacement`. */
export const applyMutant = (text: string, mutant: Pick<TaskMutant, "start" | "end" | "replacement">): string =>
  text.slice(0, mutant.start) + mutant.replacement + text.slice(mutant.end);
