/**
 * Reshapes: a type whose shape a Task changes (a Type Reshape), or a function
 * whose callers it makes change (a Function Reshape), travels with the files
 * that depend on it (loom#375, loom#530, ADR-0168).
 *
 * A Task that adds a case to a sealed type, a component to a record or a
 * method to an interface takes nothing out of the repository, so no Removal
 * names what it breaks. Yet an exhaustive switch, a constructor call or an
 * anonymous implementation elsewhere stops compiling, and where a module's
 * tests compile together one such file fails every run of the Wave
 * (alert-bridge website monitors: six Tasks, most of 24 plan edits).
 *
 * A function is the same: a required parameter, a new parameter order, another
 * return type or error mode breaks callers of a name that stays.
 *
 * A Task declares each in `reshaped_types`: a type as `{type, path, change,
 * waivers}`, a function as `{function, path, waivers}`. What depends on a
 * type's shape is a file of the defining file's Reference Family that spells
 * the type as a whole identifier and, by `change`:
 *
 * - `case` (a sealed type, enum or union gains a case): also spells a
 *   construct that may have to cover every case (`COVERS_CASES`);
 * - `construction` (a record component, constructor parameter or required
 *   field): on the JVM, constructs, deconstructs or extends the type; in any
 *   other family every spelling, since a TypeScript object literal or a Rust
 *   struct is built without a constructor call;
 * - `implementation` (an interface or abstract class gains a required member):
 *   every spelling, since a lambda or an object literal implements a type it
 *   only annotates.
 *
 * What depends on a function is every file of that family that spells its name,
 * and its owner too for an owned name (`Review.new`). A use is not told from a
 * mention: a function is also passed on as a value, imported, or called without
 * parentheses, so a file that only mentions it is waived.
 *
 * Every one is in the Task's own `file_list`, declared deleted by a Task of
 * its Wave or an earlier one, or waived with a reason. A Task it depends on
 * answers nothing here, unlike for a Removal: a caller can stop using a name
 * before the name goes, but it cannot fit a shape that does not exist yet.
 *
 * The rule is judged at decompose admission (`reshapeProblems`) and again
 * before the Task's first attempt (`reshape-start.ts`), since earlier Waves
 * write files admission could not see. The reading is lexical: a file that
 * never spells the type (a switch over a value a call returned) is missed. So
 * is one that calls an owned function and never spells its owner: it binds the
 * owner to another name (`const R = require("./review")`) or calls the method
 * on an instance. When no file spells the owner at all while others spell the
 * bare name, admission refuses the declaration, since it would find nothing.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { concatNonEmpty, nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { isRecord, surplusKeyOf } from "./plain-record";
import {
  deletedByWave,
  familyReferences,
  isIdentifier,
  judgeReferences,
  parseWaivers,
  referenceFamilyOf,
  spellsSymbol,
  textsInScope,
  type ReferenceWaiver,
  type RemovalSources,
  type WaiverDefect,
} from "./removals";
import { parseReviewPath } from "./review-path";

const SHAPE_CHANGES = ["case", "construction", "implementation"] as const;

/** What a type gains that a file depending on its shape must answer. */
export type ShapeChange = (typeof SHAPE_CHANGES)[number];

/** A type a Task reshapes in its defining file `path`, with the references it waives. */
export type TypeReshape = Readonly<{ type: string; path: string; change: ShapeChange; waivers: readonly ReferenceWaiver[]; function?: never }>;

declare const FUNCTION_NAME: unique symbol;

/** A function's name as callers spell it, one identifier or an owner's and its own joined by `.` or `::`; only this module's parser makes one. */
export type FunctionName = string & Readonly<{ [FUNCTION_NAME]: true }>;

/**
 * A function, method or constructor function whose callers a Task makes
 * change, in its defining file `path`, with the references it waives.
 */
export type FunctionReshape = Readonly<{ function: FunctionName; path: string; waivers: readonly ReferenceWaiver[]; type?: never; change?: never }>;

/** One `reshaped_types` entry, stored as declared: exactly one of the two, told apart by `function`. */
export type Reshape = TypeReshape | FunctionReshape;

/** A parsed value, or at least one reason it is none. */
type Parsed<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; errors: NonEmpty<string> }>;

export type ReshapesParse = Parsed<readonly Reshape[]>;

const TYPE_KEYS = ["type", "path", "change", "waivers"] as const;
const FUNCTION_KEYS = ["function", "path", "waivers"] as const;
const ENTRY_SHAPES = "{type, path, change, waivers} or {function, path, waivers}";

const isShapeChange = (value: unknown): value is ShapeChange => (SHAPE_CHANGES as readonly unknown[]).includes(value);

/** The identifiers a function's name is spelled with: its owner's, when it has one, then its own. */
const identifiersIn = (spelling: string): readonly string[] => spelling.split(/\.|::/u);

const isFunctionName = (value: unknown): value is FunctionName =>
  typeof value === "string" && identifiersIn(value).length <= 2 && identifiersIn(value).every(isIdentifier);

const refused = (first: string): Parsed<never> => ({ ok: false, errors: nonEmptyOf(first) });

/** Both values, or every reason either is refused, the left's first. */
function both<Left, Right>(left: Parsed<Left>, right: Parsed<Right>): Parsed<readonly [Left, Right]> {
  if (left.ok) return right.ok ? { ok: true, value: [left.value, right.value] } : right;
  return right.ok ? left : { ok: false, errors: concatNonEmpty([], left.errors, right.errors) };
}

/** The defining file of an entry that reshapes a `noun`, and its waivers. */
function parsePathAndWaivers(
  entry: Readonly<Record<string, unknown>>,
  at: string,
  fileList: readonly string[],
  noun: "type" | "function",
): Readonly<{ path: Parsed<string>; waivers: Parsed<readonly ReferenceWaiver[]> }> {
  const parsed = parseReviewPath(entry.path, `${at}.path`);
  const { waivers, errors } = parseWaivers(entry.waivers, at, { path: parsed.ok ? parsed.value : "", role: `the file that defines the ${noun}` });
  const defects = nonEmpty(errors);
  const declaredPath = (path: string): Parsed<string> =>
    fileList.includes(path)
      ? { ok: true, value: path }
      : refused(`${at}.path '${path}' is not in this Task's file_list; a Task reshapes a ${noun} only in a file it declares`);
  return {
    path: parsed.ok ? declaredPath(parsed.value) : { ok: false, errors: nonEmpty(parsed.errors) ?? nonEmptyOf(`${at}.path is not a repository path`) },
    waivers: defects === null ? { ok: true, value: waivers } : { ok: false, errors: defects },
  };
}

function parseTypeReshape(entry: Readonly<Record<string, unknown>>, at: string, fileList: readonly string[]): Parsed<TypeReshape> {
  const surplus = surplusKeyOf(entry, TYPE_KEYS);
  if (surplus !== undefined) return refused(`${at} carries exactly type, path, change and waivers; found '${surplus}'`);
  const type: Parsed<string> = isIdentifier(entry.type)
    ? { ok: true, value: entry.type }
    : refused(`${at}.type must be one identifier (the type's name as other files spell it), got ${JSON.stringify(entry.type)}`);
  const change: Parsed<ShapeChange> = isShapeChange(entry.change)
    ? { ok: true, value: entry.change }
    : refused(`${at}.change must be one of ${SHAPE_CHANGES.join(", ")}, got ${JSON.stringify(entry.change)}`);
  const { path, waivers } = parsePathAndWaivers(entry, at, fileList, "type");
  const fields = both(both(type, path), both(change, waivers));
  if (!fields.ok) return fields;
  const [[name, definedIn], [gains, waived]] = fields.value;
  return { ok: true, value: Object.freeze({ type: name, path: definedIn, change: gains, waivers: waived }) };
}

function parseFunctionReshape(entry: Readonly<Record<string, unknown>>, at: string, fileList: readonly string[]): Parsed<FunctionReshape> {
  const surplus = surplusKeyOf(entry, FUNCTION_KEYS);
  if (surplus !== undefined) return refused(`${at} carries exactly function, path and waivers; found '${surplus}'`);
  const called: Parsed<FunctionName> = isFunctionName(entry.function)
    ? { ok: true, value: entry.function }
    : refused(`${at}.function must be the function's name as callers spell it, one identifier or an owner and a name joined by '.' or '::', got ${JSON.stringify(entry.function)}`);
  const { path, waivers } = parsePathAndWaivers(entry, at, fileList, "function");
  const fields = both(called, both(path, waivers));
  if (!fields.ok) return fields;
  const [name, [definedIn, waived]] = fields.value;
  return { ok: true, value: Object.freeze({ function: name, path: definedIn, waivers: waived }) };
}

/** One entry of `reshaped_types`, or every reason it is not one. */
function parseReshape(entry: unknown, at: string, fileList: readonly string[]): Parsed<Reshape> {
  if (!isRecord(entry)) return refused(`${at} must be an object ${ENTRY_SHAPES}, got ${JSON.stringify(entry)}`);
  return "function" in entry ? parseFunctionReshape(entry, at, fileList) : parseTypeReshape(entry, at, fileList);
}

const isFunctionReshape = (reshape: Reshape): reshape is FunctionReshape => reshape.function !== undefined;

/** The type or function a reshape names, as its entry spells it. */
export const reshapedName = (reshape: Reshape): string => (isFunctionReshape(reshape) ? reshape.function : reshape.type);

/** The name a reshape is found by, and its owner's, null for a type and for a function without one. */
function ownerAndName(reshape: Reshape): Readonly<{ owner: string | null; name: string }> {
  if (!isFunctionReshape(reshape)) return { owner: null, name: reshape.type };
  // A FunctionName holds one identifier or two, the name last.
  const identifiers = identifiersIn(reshape.function);
  return { owner: identifiers.at(-2) ?? null, name: identifiers.at(-1) ?? reshape.function };
}

/** What a reshape alters: a type's shape by its `change`, or how to call a function. */
const changeOf = (reshape: Reshape): ShapeChange | "call" => (isFunctionReshape(reshape) ? "call" : reshape.change);

/** Whether two entries declare one change; `Dir.glob` and `Dir::glob` name one function. */
function sameReshape(left: Reshape, right: Reshape): boolean {
  const [one, other] = [ownerAndName(left), ownerAndName(right)];
  return changeOf(left) === changeOf(right) && left.path === right.path && one.owner === other.owner && one.name === other.name;
}

/**
 * Parse a Task's `reshaped_types`: required (an omission is refused, never
 * read as none), each entry exactly `{type, path, change, waivers}` or
 * `{function, path, waivers}` with `path` one of the Task's own declared
 * files, and no change of one type or function twice. Every error names the
 * Task through `label`.
 */
export function parseReshapes(raw: unknown, label: string, fileList: readonly string[]): ReshapesParse {
  if (raw === undefined) {
    return refused(`${label}: missing required 'reshaped_types' (use [] when the Task changes no existing type's shape and breaks no existing function's callers)`);
  }
  if (!Array.isArray(raw)) return refused(`${label}: 'reshaped_types' must be an array of ${ENTRY_SHAPES}`);
  const entries = (raw as readonly unknown[]).map((entry, index) => parseReshape(entry, `${label}: reshaped_types[${index}]`, fileList));
  const reshapes = entries.flatMap((entry) => (entry.ok ? [entry.value] : []));
  const defects = nonEmpty([
    ...entries.flatMap((entry) => (entry.ok ? [] : entry.errors)),
    ...reshapes
      .filter((reshape, index) => reshapes.findIndex((earlier) => sameReshape(earlier, reshape)) < index)
      .map((reshape) => `${label}: reshaped_types repeats the ${changeOf(reshape)} change of '${reshapedName(reshape)}' in '${reshape.path}'`),
  ]);
  return defects === null ? { ok: true, value: Object.freeze(reshapes) } : { ok: false, errors: defects };
}

export type StoredReshapesParse =
  | Readonly<{ ok: true; value: NonEmpty<Reshape> | undefined }>
  | Readonly<{ ok: false; error: string }>;

/** Parse a stored Task's `reshaped_types`: absent is none; present, a non-empty list of what `parseReshapes` admits. */
export function parseStoredReshapes(raw: unknown, fileList: readonly string[], label: string): StoredReshapesParse {
  if (raw === undefined) return { ok: true, value: undefined };
  const parsed = parseReshapes(raw, label, fileList);
  if (!parsed.ok) return { ok: false, error: parsed.errors.join("; ") };
  const reshapes = nonEmpty([...parsed.value]);
  return reshapes === null
    ? { ok: false, error: `${label}: reshaped_types is omitted, not empty, when the Task reshapes no type or function` }
    : { ok: true, value: Object.freeze(reshapes) };
}

/** What a Task reshapes; nothing when it carries no `reshaped_types`. */
export const reshapesOf = (task: Readonly<{ reshaped_types?: readonly Reshape[] }>): readonly Reshape[] => task.reshaped_types ?? [];

/** The `reshaped_types` field a Task record carries: the reshapes when there are any, nothing otherwise. */
export const reshapesField = (reshapes: readonly Reshape[]): Readonly<{ reshaped_types?: NonEmpty<Reshape> }> => {
  const present = nonEmpty([...reshapes]);
  return present === null ? {} : { reshaped_types: Object.freeze(present) };
};

/** Whether `reshape` waives the file `path`. */
export const waives = (reshape: Reshape, path: string): boolean => reshape.waivers.some((waiver) => waiver.path === path);

/**
 * `reshapes` for a Task that now lists `fileList` and waives `paths` for each
 * of them: one whose defining file it no longer lists is gone, a waiver
 * already there keeps its own reason, and no file it lists is waived, since
 * holding a file answers for it.
 */
export const rescopedReshapes = (
  reshapes: readonly Reshape[],
  fileList: readonly string[],
  { paths, reason }: Readonly<{ paths: readonly string[]; reason: string }>,
): readonly Reshape[] =>
  reshapes.filter(({ path }) => fileList.includes(path)).map((reshape) => {
    const fresh = paths.filter((path) => !waives(reshape, path)).map((path) => Object.freeze({ path, reason }));
    return Object.freeze({ ...reshape, waivers: Object.freeze([...reshape.waivers, ...fresh].filter(({ path }) => !fileList.includes(path))) });
  });

/**
 * What a file that covers every case of a type is recognised by, in any
 * language: a branch, or a table keyed by it (`Record`, `satisfies`, a mapped
 * type). It asks only whether the file holds one, not over which type.
 */
const COVERS_CASES = /(?<![\w$])(?:switch|match|when|case|instanceof|satisfies|assertNever|Record)(?![\w$])|\[\s*[\w$]+\s+in\s/u;

/**
 * Whether a JVM file calls the type's constructor (type arguments in `<>`, or
 * `[]` in Scala), takes a record apart, names the constructor (`Type::new`,
 * Kotlin's `::Type`), or extends the type, by a qualified name too.
 */
function constructsOnJvm(text: string, type: string): boolean {
  // The name is an identifier, whose one special character is `$`.
  const name = `(?<![\\w$])${type.replaceAll("$", "\\$")}(?![\\w$])`;
  return [
    `${name}\\s*(?:<[^()]*>|\\[[^()]*\\])?\\s*(?:\\(|::\\s*new(?![\\w$]))`,
    `::\\s*${name}`,
    `(?<![\\w$])extends\\s+(?:[\\w$]+\\s*\\.\\s*)*${name}(?!\\s*\\.)`,
  ].some((pattern) => new RegExp(pattern, "u").test(text));
}

/** Whether a file of the defining file's family depends on what `reshape` alters: it spells the name, its owner when it has one and, for a type, meets its `change`. */
function dependsOnReshape(text: string, reshape: Reshape): boolean {
  const { owner, name } = ownerAndName(reshape);
  return spellsSymbol(text, name) && (owner === null || spellsSymbol(text, owner)) && match(changeOf(reshape))
    .with("case", () => COVERS_CASES.test(text))
    .with("construction", () => referenceFamilyOf(reshape.path) !== "jvm" || constructsOnJvm(text, name))
    .with("implementation", "call", () => true)
    .exhaustive();
}

/**
 * The other files of the family that spell a function's bare name when none,
 * the defining file included, spells its owner: the declared owner is misspelt,
 * or every caller binds it to another name. Null when some file spells it.
 */
function bareNameOnly(reshape: Reshape, defining: string, texts: ReadonlyMap<string, string>): NonEmpty<string> | null {
  const { owner, name } = ownerAndName(reshape);
  const spelling = (symbol: string): readonly string[] => familyReferences(texts, reshape.path, (text) => spellsSymbol(text, symbol));
  if (owner === null || spellsSymbol(defining, owner) || spelling(owner).length > 0) return null;
  return nonEmpty(spelling(name));
}

/** What the rule reads of one Task. */
export type ReshapeTaskView = Readonly<{
  id: string;
  wave: number;
  fileList: readonly string[];
  deletedFiles: readonly string[];
  reshapes: readonly Reshape[];
}>;

export type ReshapeProblem = Readonly<{ taskId: string; reshape: Reshape }> & (
  | Readonly<{ kind: "defining-file-absent" | "defining-file-deleted" | "name-not-in-defining-file" }>
  | Readonly<{ kind: "owner-not-spelled"; bareNameIn: NonEmpty<string> }>
  | Readonly<{ kind: "references-out-of-scope"; wave: number; references: NonEmpty<string> }>
  | Readonly<{ kind: WaiverDefect["kind"]; waived: string }>
);

/** The files that answer for `holder`: its own `file_list`, and those a Task of its Wave or an earlier one declares deleted. */
const scopeOf = (holder: ReshapeTaskView, roster: readonly ReshapeTaskView[]): ReadonlySet<string> =>
  new Set([...holder.fileList, ...deletedByWave(roster.flatMap(({ wave, deletedFiles }) => deletedFiles.map((path) => ({ path, wave }))), holder.wave)]);

/** The other files that depend on what `reshape` changes, against `scope` and the reshape's waivers. */
const judgeDependents = (reshape: Reshape, scope: ReadonlySet<string>, texts: ReadonlyMap<string, string>) =>
  judgeReferences(familyReferences(texts, reshape.path, (text) => dependsOnReshape(text, reshape)), scope, reshape.waivers);

/** One reshape's problems: its declaration, then the files it leaves broken, then its waivers. */
function problemsOf(
  { id: taskId, wave, deletedFiles }: ReshapeTaskView,
  reshape: Reshape,
  scope: ReadonlySet<string>,
  texts: ReadonlyMap<string, string>,
): readonly ReshapeProblem[] {
  if (deletedFiles.includes(reshape.path)) return [{ kind: "defining-file-deleted", taskId, reshape }];
  const defining = texts.get(reshape.path);
  if (defining === undefined) return [{ kind: "defining-file-absent", taskId, reshape }];
  // Not the owner: a module file need not spell what its callers bind it to (Lua's `function M.new`, called as `Review.new`).
  if (!spellsSymbol(defining, ownerAndName(reshape).name)) return [{ kind: "name-not-in-defining-file", taskId, reshape }];
  const bareNameIn = bareNameOnly(reshape, defining, texts);
  if (bareNameIn !== null) return [{ kind: "owner-not-spelled", taskId, reshape, bareNameIn }];
  const { unreached, defects } = judgeDependents(reshape, scope, texts);
  return [
    ...(unreached === null ? [] : [{ kind: "references-out-of-scope" as const, taskId, wave, reshape, references: unreached }]),
    ...defects.map(({ kind, waived }) => ({ kind, taskId, reshape, waived })),
  ];
}

/**
 * Every reshape problem of a roster, in roster order, then declared order,
 * then waiver order. Empty means every reshaped type and function is where its
 * Task says, and every file that depends on the change is in that Task's
 * `file_list`, deleted by its Wave, or waived.
 */
export function reshapeProblems(roster: readonly ReshapeTaskView[], sources: RemovalSources): readonly ReshapeProblem[] {
  const texts = textsInScope(sources);
  return Object.freeze(roster.filter(({ reshapes }) => reshapes.length > 0).flatMap((holder) => {
    const scope = scopeOf(holder, roster);
    return holder.reshapes.flatMap((reshape) => problemsOf(holder, reshape, scope, texts));
  }));
}

/** A reshape and the files that depend on its change which its Task neither holds nor waives. */
export type UnansweredReshape = Readonly<{ reshape: Reshape; references: NonEmpty<string> }>;

/**
 * What `holder` leaves unanswered in the repository as it is now. Only the
 * files count: a name that moved since its declaration is still spelled by the
 * files that depend on it, and a waiver that answers nothing breaks nobody. A
 * name an earlier Wave renamed is spelled by none, so nothing is found for it.
 */
export function unansweredReshapes(holder: ReshapeTaskView, roster: readonly ReshapeTaskView[], sources: RemovalSources): readonly UnansweredReshape[] {
  const texts = textsInScope(sources);
  const scope = scopeOf(holder, roster);
  return holder.reshapes.flatMap((reshape) => {
    const { unreached } = judgeDependents(reshape, scope, texts);
    return unreached === null ? [] : [Object.freeze({ reshape, references: unreached })];
  });
}

/** What a reshape does and what the files that depend on it may owe, as a refusal says it. */
export const describeUnanswered = ({ reshape, references }: UnansweredReshape): string =>
  `${describeChange(reshape)}, and ${references.join(", ")} ${describeDependence(reshape)}`;

/** What the change does to the type or function and where, as a refusal says it. */
const describeChange = (reshape: Reshape): string => {
  const verb = match(changeOf(reshape))
    .with("case", () => "adds a case to")
    .with("construction", () => "changes how to construct")
    .with("implementation", () => "adds a required member to")
    .with("call", () => "changes how to call")
    .exhaustive();
  return `${verb} '${reshapedName(reshape)}' in '${reshape.path}'`;
};

/** What a file does that makes it depend on the change. */
const describeDependence = (reshape: Reshape): string =>
  match(changeOf(reshape))
    .with("case", () => "may have to cover the new case")
    .with("construction", () => "may construct it the old way")
    .with("implementation", () => "may implement it without the new member")
    .with("call", () => "may call it the old way")
    .exhaustive();

/** How many files that spell a bare name one refusal names; a name such as `new` can be in hundreds. */
const NAMED_FILES = 5;

const nameSome = (paths: readonly string[]): string =>
  `${paths.slice(0, NAMED_FILES).join(", ")}${paths.length > NAMED_FILES ? ` and ${paths.length - NAMED_FILES} more` : ""}`;

/** One problem in the operator's and decompose agent's words, naming the remedy. */
export function renderReshapeProblem(problem: ReshapeProblem): string {
  const { taskId, reshape } = problem;
  const { path } = reshape;
  const declared = reshapedName(reshape);
  const { owner, name } = ownerAndName(reshape);
  const { noun, form } = isFunctionReshape(reshape) ? { noun: "function", form: "signature" } : { noun: "type", form: "shape" };
  const changing = `Task ${taskId} ${describeChange(reshape)}`;
  const waiving = `Task ${taskId} waives`;
  return match(problem)
    .with({ kind: "defining-file-absent" }, () =>
      `${changing}, but '${path}' does not exist; reshaped_types names a ${noun} the repository already holds, so name the file ` +
        `that defines it, or drop the entry for a ${noun} this Task creates`)
    .with({ kind: "defining-file-deleted" }, () =>
      `${changing}, but deletes '${path}' too; drop one, or, for a ${noun} that moves, declare the deletion alone`)
    .with({ kind: "name-not-in-defining-file" }, () =>
      `${changing}, but '${path}' does not spell '${name}'; name the ${noun} as other files spell it and the file that defines it`)
    .with({ kind: "owner-not-spelled" }, ({ bareNameIn }) =>
      `${changing}, but no file of its language spells the owner '${owner}', while these spell '${name}': ${nameSome(bareNameIn)}. ` +
        `Correct the owner, or, when callers bind it to another name, declare the bare name '${name}'`)
    .with({ kind: "references-out-of-scope" }, ({ wave, references }) =>
      `${changing}, and these files, in neither ${taskId}'s file_list nor the deleted_files of a Task of Wave ${wave} or earlier, ` +
        `${describeDependence(reshape)}: ${references.join(", ")}. Add each to ${taskId}'s file_list (a Task it depends on cannot ` +
        `fit a ${form} that does not exist yet), or, for a file the change cannot break, waive it in that reshaped_types entry's ` +
        `waivers as {"path":"<file>","reason":"<why it still compiles and stays correct>"}`)
    .with({ kind: "waiver-not-referencing" }, ({ waived }) =>
      `${waiving} '${waived}' for '${declared}', but '${waived}' does not depend on that change of '${declared}' (or does not exist); remove the waiver`)
    .with({ kind: "waiver-moot" }, ({ waived }) =>
      `${waiving} '${waived}' for '${declared}', but '${waived}' is already in ${taskId}'s scope; remove the waiver`)
    .exhaustive();
}
