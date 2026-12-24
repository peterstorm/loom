/**
 * Type Reshapes: a type whose shape a Task changes travels with the files that
 * depend on that shape (loom#375, ADR-0168).
 *
 * A Task that adds a case to a sealed type, a component to a record or a
 * method to an interface takes nothing out of the repository, so no Removal
 * names what it breaks. Yet an exhaustive switch, a constructor call or an
 * anonymous implementation elsewhere stops compiling, and where a module's
 * tests compile together one such file fails every run of the Wave
 * (alert-bridge website monitors: six Tasks, most of 24 plan edits).
 *
 * A Task declares each in `reshaped_types`, `{type, path, change, waivers}`.
 * What depends on the shape is a file of the defining file's Reference Family
 * that spells the type as a whole identifier and, by `change`:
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
 * Every one is in the Task's own `file_list`, declared deleted by a Task of
 * its Wave or an earlier one, or waived with a reason. A Task it depends on
 * answers nothing here, unlike for a Removal: a caller can stop using a name
 * before the name goes, but it cannot fit a shape that does not exist yet.
 *
 * The rule is judged at decompose admission (`reshapeProblems`) and again
 * before the Task's first attempt (`reshape-start.ts`), since earlier Waves
 * write files admission could not see. The reading is lexical: a file that
 * never spells the type (a switch over a value a call returned) is missed.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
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
export type TypeReshape = Readonly<{ type: string; path: string; change: ShapeChange; waivers: readonly ReferenceWaiver[] }>;

export type ReshapedTypesParse =
  | Readonly<{ ok: true; value: readonly TypeReshape[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

const KEYS = ["type", "path", "change", "waivers"] as const;
const ENTRY_SHAPE = "{type, path, change, waivers}";

const isShapeChange = (value: unknown): value is ShapeChange => (SHAPE_CHANGES as readonly unknown[]).includes(value);

/** One entry of `reshaped_types`, or every reason it is not one. */
function parseReshape(entry: unknown, at: string, fileList: readonly string[]): Readonly<{ ok: true; value: TypeReshape }> | Readonly<{ ok: false; errors: readonly string[] }> {
  if (!isRecord(entry)) return { ok: false, errors: [`${at} must be an object ${ENTRY_SHAPE}, got ${JSON.stringify(entry)}`] };
  const surplus = surplusKeyOf(entry, KEYS);
  if (surplus !== undefined) return { ok: false, errors: [`${at} carries exactly type, path, change and waivers; found '${surplus}'`] };
  const { type, change } = entry;
  const path = parseReviewPath(entry.path, `${at}.path`);
  const waivers = parseWaivers(entry.waivers, at, { path: path.ok ? path.value : "", role: "the file that defines the type" });
  const errors = [
    ...(isIdentifier(type) ? [] : [`${at}.type must be one identifier (the type's name as other files spell it), got ${JSON.stringify(type)}`]),
    ...(path.ok ? [] : nonEmpty(path.errors) ?? [`${at}.path is not a repository path`]),
    ...(path.ok && !fileList.includes(path.value)
      ? [`${at}.path '${path.value}' is not in this Task's file_list; a Task reshapes a type only in a file it declares`]
      : []),
    ...(isShapeChange(change) ? [] : [`${at}.change must be one of ${SHAPE_CHANGES.join(", ")}, got ${JSON.stringify(change)}`]),
    ...waivers.errors,
  ];
  return errors.length === 0 && isIdentifier(type) && path.ok && isShapeChange(change)
    ? { ok: true, value: Object.freeze({ type, path: path.value, change, waivers: waivers.waivers }) }
    : { ok: false, errors };
}

const sameReshape = (left: TypeReshape, right: TypeReshape): boolean =>
  left.type === right.type && left.path === right.path && left.change === right.change;

/**
 * Parse a Task's `reshaped_types`: required (an omission is refused, never
 * read as none), each entry exactly `{type, path, change, waivers}` with
 * `path` one of the Task's own declared files, and no change of one type
 * twice. Every error names the Task through `label`.
 */
export function parseReshapedTypes(raw: unknown, label: string, fileList: readonly string[]): ReshapedTypesParse {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf(`${label}: missing required 'reshaped_types' (use [] when the Task changes no existing type's shape)`) };
  }
  if (!Array.isArray(raw)) return { ok: false, errors: nonEmptyOf(`${label}: 'reshaped_types' must be an array of ${ENTRY_SHAPE}`) };
  const entries = (raw as readonly unknown[]).map((entry, index) => parseReshape(entry, `${label}: reshaped_types[${index}]`, fileList));
  const reshapes = entries.flatMap((entry) => (entry.ok ? [entry.value] : []));
  const defects = nonEmpty([
    ...entries.flatMap((entry) => (entry.ok ? [] : entry.errors)),
    ...reshapes
      .filter((reshape, index) => reshapes.findIndex((earlier) => sameReshape(earlier, reshape)) < index)
      .map(({ type, path, change }) => `${label}: reshaped_types repeats the ${change} change of '${type}' in '${path}'`),
  ]);
  return defects === null ? { ok: true, value: Object.freeze(reshapes) } : { ok: false, errors: defects };
}

export type StoredReshapedTypesParse =
  | Readonly<{ ok: true; value: NonEmpty<TypeReshape> | undefined }>
  | Readonly<{ ok: false; error: string }>;

/** Parse a stored Task's `reshaped_types`: absent is none; present, a non-empty list of what `parseReshapedTypes` admits. */
export function parseStoredReshapedTypes(raw: unknown, fileList: readonly string[], label: string): StoredReshapedTypesParse {
  if (raw === undefined) return { ok: true, value: undefined };
  const parsed = parseReshapedTypes(raw, label, fileList);
  if (!parsed.ok) return { ok: false, error: parsed.errors.join("; ") };
  const reshapes = nonEmpty([...parsed.value]);
  return reshapes === null
    ? { ok: false, error: `${label}: reshaped_types is omitted, not empty, when the Task reshapes no type` }
    : { ok: true, value: Object.freeze(reshapes) };
}

/** The types a Task reshapes; none when it carries no `reshaped_types`. */
export const reshapedTypes = (task: Readonly<{ reshaped_types?: readonly TypeReshape[] }>): readonly TypeReshape[] => task.reshaped_types ?? [];

/** The `reshaped_types` field a Task record carries: the reshapes when there are any, nothing otherwise. */
export const reshapedTypesField = (reshapes: readonly TypeReshape[]): Readonly<{ reshaped_types?: NonEmpty<TypeReshape> }> => {
  const present = nonEmpty([...reshapes]);
  return present === null ? {} : { reshaped_types: Object.freeze(present) };
};

/** Whether `reshape` waives the file `path`. */
export const waives = (reshape: TypeReshape, path: string): boolean => reshape.waivers.some((waiver) => waiver.path === path);

/**
 * `reshapes` for a Task that now lists `fileList` and waives `paths` for each
 * type: a type whose defining file it no longer lists is gone, a waiver
 * already there keeps its own reason, and no file it lists is waived, since
 * holding a file answers for it.
 */
export const rescopedReshapes = (
  reshapes: readonly TypeReshape[],
  fileList: readonly string[],
  { paths, reason }: Readonly<{ paths: readonly string[]; reason: string }>,
): readonly TypeReshape[] =>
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

/** Whether a file of the defining file's family depends on what `change` alters in the type. */
function dependsOnShape(text: string, { type, path, change }: TypeReshape): boolean {
  return spellsSymbol(text, type) && match(change)
    .with("case", () => COVERS_CASES.test(text))
    .with("construction", () => referenceFamilyOf(path) !== "jvm" || constructsOnJvm(text, type))
    .with("implementation", () => true)
    .exhaustive();
}

/** What the rule reads of one Task. */
export type ReshapeTaskView = Readonly<{
  id: string;
  wave: number;
  fileList: readonly string[];
  deletedFiles: readonly string[];
  reshapes: readonly TypeReshape[];
}>;

export type ReshapeProblem = Readonly<{ taskId: string; reshape: TypeReshape }> & (
  | Readonly<{ kind: "defining-file-absent" | "defining-file-deleted" | "type-not-in-defining-file" }>
  | Readonly<{ kind: "references-out-of-scope"; wave: number; references: NonEmpty<string> }>
  | Readonly<{ kind: WaiverDefect["kind"]; waived: string }>
);

/** The files that answer for `holder`: its own `file_list`, and those a Task of its Wave or an earlier one declares deleted. */
const scopeOf = (holder: ReshapeTaskView, roster: readonly ReshapeTaskView[]): ReadonlySet<string> =>
  new Set([...holder.fileList, ...deletedByWave(roster.flatMap(({ wave, deletedFiles }) => deletedFiles.map((path) => ({ path, wave }))), holder.wave)]);

/** The other files that depend on what `reshape` changes, against `scope` and the reshape's waivers. */
const judgeDependents = (reshape: TypeReshape, scope: ReadonlySet<string>, texts: ReadonlyMap<string, string>) =>
  judgeReferences(familyReferences(texts, reshape.path, (text) => dependsOnShape(text, reshape)), scope, reshape.waivers);

/** One reshape's problems: its declaration, then the files it leaves broken, then its waivers. */
function problemsOf(
  { id: taskId, wave, deletedFiles }: ReshapeTaskView,
  reshape: TypeReshape,
  scope: ReadonlySet<string>,
  texts: ReadonlyMap<string, string>,
): readonly ReshapeProblem[] {
  if (deletedFiles.includes(reshape.path)) return [{ kind: "defining-file-deleted", taskId, reshape }];
  const defining = texts.get(reshape.path);
  if (defining === undefined) return [{ kind: "defining-file-absent", taskId, reshape }];
  if (!spellsSymbol(defining, reshape.type)) return [{ kind: "type-not-in-defining-file", taskId, reshape }];
  const { unreached, defects } = judgeDependents(reshape, scope, texts);
  return [
    ...(unreached === null ? [] : [{ kind: "references-out-of-scope" as const, taskId, wave, reshape, references: unreached }]),
    ...defects.map(({ kind, waived }) => ({ kind, taskId, reshape, waived })),
  ];
}

/**
 * Every Type Reshape problem of a roster, in roster order, then declared
 * order, then waiver order. Empty means every reshaped type is where its Task
 * says, and every file that depends on its changed shape is in that Task's
 * `file_list`, deleted by its Wave, or waived.
 */
export function reshapeProblems(roster: readonly ReshapeTaskView[], sources: RemovalSources): readonly ReshapeProblem[] {
  const texts = textsInScope(sources);
  return Object.freeze(roster.filter(({ reshapes }) => reshapes.length > 0).flatMap((holder) => {
    const scope = scopeOf(holder, roster);
    return holder.reshapes.flatMap((reshape) => problemsOf(holder, reshape, scope, texts));
  }));
}

/** A reshaped type and the files that depend on its change which its Task neither holds nor waives. */
export type UnansweredReshape = Readonly<{ reshape: TypeReshape; references: NonEmpty<string> }>;

/**
 * What `holder` leaves unanswered in the repository as it is now. Only the
 * files count: a type that moved since its declaration is still spelled by the
 * files that depend on it, and a waiver that answers nothing breaks nobody. A
 * type an earlier Wave renamed is spelled by none, so nothing is found for it.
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
export const describeUnanswered = ({ reshape: { type, path, change }, references }: UnansweredReshape): string =>
  `${describeChange(change)} '${type}' in '${path}', and ${references.join(", ")} ${describeDependence(change)}`;

/** What the change does to the type, as a refusal says it. */
const describeChange = (change: ShapeChange): string =>
  match(change)
    .with("case", () => "adds a case to")
    .with("construction", () => "changes how to construct")
    .with("implementation", () => "adds a required member to")
    .exhaustive();

/** What a file does that makes it depend on the changed shape. */
const describeDependence = (change: ShapeChange): string =>
  match(change)
    .with("case", () => "may have to cover the new case")
    .with("construction", () => "may construct it the old way")
    .with("implementation", () => "may implement it without the new member")
    .exhaustive();

/** One problem in the operator's and decompose agent's words, naming the remedy. */
export function renderReshapeProblem(problem: ReshapeProblem): string {
  const { taskId, reshape: { type, path, change } } = problem;
  const waiving = `Task ${taskId} waives`;
  return match(problem)
    .with({ kind: "defining-file-absent" }, () =>
      `Task ${taskId} ${describeChange(change)} '${type}' in '${path}', but '${path}' does not exist; reshaped_types names a type ` +
        "the repository already holds, so name the file that defines it, or drop the entry for a type this Task creates")
    .with({ kind: "defining-file-deleted" }, () =>
      `Task ${taskId} ${describeChange(change)} '${type}' in '${path}', but deletes '${path}' too; drop one, or, for a type that ` +
        "moves, declare the deletion alone")
    .with({ kind: "type-not-in-defining-file" }, () =>
      `Task ${taskId} ${describeChange(change)} '${type}' in '${path}', but '${path}' does not spell '${type}'; name the type as ` +
        "other files spell it and the file that defines it")
    .with({ kind: "references-out-of-scope" }, ({ wave, references }) =>
      `Task ${taskId} ${describeChange(change)} '${type}' in '${path}', and these files, in neither ${taskId}'s file_list nor the ` +
        `deleted_files of a Task of Wave ${wave} or earlier, ${describeDependence(change)}: ${references.join(", ")}. Add each to ` +
        `${taskId}'s file_list (a Task it depends on cannot fit a shape that does not exist yet), or, for a file the change cannot ` +
        `break, waive it in that reshaped_types entry's waivers as {"path":"<file>","reason":"<why it still compiles and stays correct>"}`)
    .with({ kind: "waiver-not-referencing" }, ({ waived }) =>
      `${waiving} '${waived}' for '${type}', but '${waived}' does not depend on that change of '${type}' (or does not exist); remove the waiver`)
    .with({ kind: "waiver-moot" }, ({ waived }) =>
      `${waiving} '${waived}' for '${type}', but '${waived}' is already in ${taskId}'s scope; remove the waiver`)
    .exhaustive();
}
