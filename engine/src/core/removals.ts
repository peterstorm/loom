/**
 * Removals: what a Task takes out of the repository travels with the files
 * that reference it (loom#346, loom#365, loom#373, ADR-0133, ADR-0143, ADR-0145).
 *
 * A Task that deletes a function, removes a union member or deletes a file
 * breaks every kept file that still names it. When none of those files is in
 * a `file_list` the Task's run reaches, the Task cannot change them: its own
 * proof compiles red outside its scope (alert-bridge stateless-noc, Waves 9
 * and 10), or the break surfaces only at the Wave Gate (reclaw-enterprise
 * Wave 4, where two Tasks deleted about 120 files whose kept importers no Task
 * owned).
 *
 * A Removal is one of three, declared in two fields:
 *
 * - a **symbol** (`removed_symbols` entry `{symbol, path, waivers}`): an
 *   identifier its defining file declares; a rename removes the old name;
 * - a **literal** (`removed_symbols` entry `{literal, path, waivers}`): a
 *   string-literal member that is not an identifier (`"output-read"`), which
 *   every use spells quoted;
 * - a **file** (a `deleted_files` path, the Declared Deletion of
 *   `declared-deletions.ts`): the file leaves the repository.
 *
 * One rule judges all three (`removalProblems`): every other file that
 * references the removal is in scope, which is the Task's `file_list`, the
 * `file_list` of a pending Task it depends on (directly or transitively; a
 * dependency that already ran cannot change its files, loom#373), or a
 * Declared Deletion of a Task in the Task's Wave or an earlier one, since a
 * file that leaves the repository by then cannot be left broken; a later
 * Wave's deletion leaves it broken through every Wave between, so it answers
 * nothing (`judgedRemovals`). A named removal may also waive a reference the
 * change cannot break, with a reason. A file removal has no waiver: its
 * references are resolved, not spelled.
 *
 * What references a removal:
 *
 * - a symbol: a file of the defining file's Reference Family that spells it as
 *   a whole identifier (`spellsSymbol`);
 * - a literal: a file of that family that spells it between quotes;
 * - a file: any repository text file that references it (`referencesFile`: its
 *   path spelled, an import that resolves to it and to no other file, against
 *   the corpus of the texts read, a Java or Rust module name).
 *
 * A file that describes a run is never a reference: an engine-owned path (the
 * engine's state, Run Directories, completion reports) or an Orchestration
 * Record (the specs, plans and retrospectives a run writes). It describes the
 * change rather than depending on it.
 *
 * A named declaration is checked too: the defining file must exist and spell
 * the name, so a misspelt symbol is refused instead of scanning for nothing.
 *
 * The shell reads what `removalReadScope` names (`removalQuestion`); this
 * module decides everything over the texts it read.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match, P } from "ts-pattern";
import { engineOwnedPathClass } from "./engine-owned-paths";
import { referenceCorpus, referencesFile, scanFile, type ScannedFile, type UnreadImport } from "./file-reference";
import { isRecord, isTrimmedText, surplusKeyOf } from "./plain-record";
import { isOrchestrationRecordPath } from "./orchestration-records";
import { parseReviewPath } from "./review-path";
import { NOTHING_NEEDED, type RepositoryQuestion } from "./repository-view";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";

/** A file that spells a removed name but that the change cannot break, and why. */
export type ReferenceWaiver = Readonly<{ path: string; reason: string }>;

/** A name a Task removes from its defining file `path`, with the references it waives. */
export type NamedRemoval =
  | Readonly<{ kind: "symbol"; symbol: string; path: string; waivers: readonly ReferenceWaiver[] }>
  | Readonly<{ kind: "literal"; literal: string; path: string; waivers: readonly ReferenceWaiver[] }>;

/** A Declared Deletion, read as a removal: the file at `path` leaves the repository. */
export type FileRemoval = Readonly<{ kind: "file"; path: string }>;

/** What a Task takes out of the repository that another file may still reference. */
export type Removal = NamedRemoval | FileRemoval;

export type RemovedSymbolsParse =
  | Readonly<{ ok: true; value: readonly NamedRemoval[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

/**
 * An ASCII identifier: the shape a removed symbol must have. Non-ASCII
 * identifiers (legal in Java, Kotlin, Scala and JavaScript) are not
 * supported; such a name is refused at parse, never scanned for.
 */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const IDENTIFIER_CHARACTER = /[A-Za-z0-9_$]/u;
/** A removed literal's text: trimmed, one line, and no quote or backslash, so its quoted spellings are exact. */
const LITERAL_TEXT = /^[^\s'"`\\](?:[^'"`\\\r\n]*[^\s'"`\\])?$/u;
const QUOTES = ["'", "\"", "`"] as const;
const SYMBOL_KEYS = ["symbol", "path", "waivers"] as const;
const LITERAL_KEYS = ["literal", "path", "waivers"] as const;
const WAIVER_KEYS = ["path", "reason"] as const;
const ENTRY_SHAPES = "{symbol, path, waivers} or {literal, path, waivers}";

/** Whether `value` is one ASCII identifier, the shape a declared name must have. */
export const isIdentifier = (value: unknown): value is string => typeof value === "string" && IDENTIFIER.test(value);

/** One declaration's waivers, each `{path, reason}`, none for the defining file itself (`role` says what that file is), no path twice. */
export function parseWaivers(
  raw: unknown,
  at: string,
  defining: Readonly<{ path: string; role: string }>,
): Readonly<{ waivers: readonly ReferenceWaiver[]; errors: readonly string[] }> {
  if (!Array.isArray(raw)) {
    return { waivers: [], errors: [`${at}.waivers must be an array of {path, reason} (use [] when no reference is waived)`] };
  }
  const errors: string[] = [];
  const waivers: ReferenceWaiver[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const where = `${at}.waivers[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${where} must be an object {path, reason}, got ${JSON.stringify(entry)}`);
      continue;
    }
    const surplus = surplusKeyOf(entry, WAIVER_KEYS);
    if (surplus !== undefined) {
      errors.push(`${where} carries exactly path and reason; found '${surplus}'`);
      continue;
    }
    const path = parseReviewPath(entry.path, `${where}.path`);
    if (!path.ok) {
      errors.push(...(nonEmpty(path.errors) ?? [`${where}.path is not a repository path`]));
      continue;
    }
    if (!isTrimmedText(entry.reason)) {
      errors.push(`${where}.reason must be a non-empty trimmed sentence saying why the change cannot break the file`);
      continue;
    }
    if (path.value === defining.path) {
      errors.push(`${where}.path '${path.value}' is ${defining.role}; it is in the Task's own file_list, so remove the waiver`);
      continue;
    }
    if (waivers.some((waiver) => waiver.path === path.value)) {
      errors.push(`${at}.waivers repeats '${path.value}'`);
      continue;
    }
    waivers.push(Object.freeze({ path: path.value, reason: entry.reason }));
  }
  return { waivers: Object.freeze(waivers), errors };
}

/** The removed name of one entry, or every reason it is not one. */
type NameParse =
  | Readonly<{ ok: true; name: Readonly<{ kind: "symbol"; symbol: string }> | Readonly<{ kind: "literal"; literal: string }> }>
  | Readonly<{ ok: false; errors: readonly string[] }>;

function parseName(entry: Readonly<Record<string, unknown>>, at: string): NameParse {
  if (!("literal" in entry)) {
    return isIdentifier(entry.symbol)
      ? { ok: true, name: { kind: "symbol", symbol: entry.symbol } }
      : { ok: false, errors: [`${at}.symbol must be one identifier (the name callers spell; for a rename, the old name), got ${JSON.stringify(entry.symbol)}`] };
  }
  const literal = entry.literal;
  if (isIdentifier(literal)) {
    return {
      ok: false,
      errors: [`${at}.literal '${literal}' is an identifier, which a use may spell unquoted; declare it as {"symbol": "${literal}", ...}, which finds its quoted spellings too`],
    };
  }
  return typeof literal === "string" && LITERAL_TEXT.test(literal)
    ? { ok: true, name: { kind: "literal", literal } }
    : { ok: false, errors: [`${at}.literal must be the string-literal member's text, trimmed, on one line, with no quote or backslash, got ${JSON.stringify(literal)}`] };
}

/** The name a removal takes out, as the operator reads it. */
const nameOf = (removal: NamedRemoval): string =>
  (removal.kind === "symbol" ? `'${removal.symbol}'` : `the string literal "${removal.literal}"`);

/** The name a removal takes out of its file; none for a file removal, which takes the whole file. */
const removedName = (removal: Removal): string | null =>
  match(removal)
    .with({ kind: "symbol" }, ({ symbol }) => symbol)
    .with({ kind: "literal" }, ({ literal }) => literal)
    .with({ kind: "file" }, () => null)
    .exhaustive();

/** Whether two removals take the same thing out: the same file, or the same kind of name from the same defining file. */
export const sameRemoval = (left: Removal, right: Removal): boolean =>
  left.kind === right.kind && left.path === right.path && removedName(left) === removedName(right);

/**
 * Parse a Task's `removed_symbols`: required (an omission is refused, never
 * read as none), each entry exactly `{symbol, path, waivers}` with `symbol` an
 * identifier, or exactly `{literal, path, waivers}` with `literal` a
 * string-literal member that is not one; `path` one of the Task's own
 * declared files; and no name twice in one file. Every error names the Task
 * through `label`.
 */
export function parseRemovedSymbols(raw: unknown, label: string, fileList: readonly string[]): RemovedSymbolsParse {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf(`${label}: missing required 'removed_symbols' (use [] when the Task removes or renames no symbol)`) };
  }
  if (!Array.isArray(raw)) return { ok: false, errors: nonEmptyOf(`${label}: 'removed_symbols' must be an array of ${ENTRY_SHAPES}`) };
  const errors: string[] = [];
  const removals: NamedRemoval[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const at = `${label}: removed_symbols[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object ${ENTRY_SHAPES}, got ${JSON.stringify(entry)}`);
      continue;
    }
    const keys = "literal" in entry ? LITERAL_KEYS : SYMBOL_KEYS;
    const surplus = surplusKeyOf(entry, keys);
    if (surplus !== undefined) {
      errors.push(`${at} carries exactly ${keys[0]}, path and waivers; found '${surplus}'`);
      continue;
    }
    const name = parseName(entry, at);
    const noun = keys[0];
    const path = parseReviewPath(entry.path, `${at}.path`);
    const waivers = parseWaivers(entry.waivers, at, { path: path.ok ? path.value : "", role: `the file the ${noun} leaves` });
    const entryErrors = [
      ...(name.ok ? [] : name.errors),
      ...(path.ok ? [] : nonEmpty(path.errors) ?? [`${at}.path is not a repository path`]),
      ...(path.ok && !fileList.includes(path.value)
        ? [`${at}.path '${path.value}' is not in this Task's file_list; a Task removes a ${noun} only from a file it declares`]
        : []),
      ...waivers.errors,
    ];
    if (entryErrors.length > 0 || !name.ok || !path.ok) {
      errors.push(...entryErrors);
      continue;
    }
    const removal: NamedRemoval = Object.freeze({ ...name.name, path: path.value, waivers: waivers.waivers });
    if (removals.some((declared) => sameRemoval(declared, removal))) {
      errors.push(`${label}: removed_symbols repeats ${nameOf(removal)} in '${path.value}'`);
      continue;
    }
    removals.push(removal);
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: Object.freeze(removals) } : { ok: false, errors: defects };
}

/** A Task's Declared Deletions as removals, in their declared order. */
export const fileRemovals = (deleted: readonly string[]): readonly FileRemoval[] =>
  Object.freeze(deleted.map((path) => Object.freeze({ kind: "file" as const, path })));

/**
 * The files that can spell a name a file defines: one language family.
 * TypeScript, JavaScript and the component files that import them are one
 * family; the JVM languages call each other and are one; any other file's
 * family is its extension. A document or ADR is never in a source file's
 * family, so a name it mentions is never a reference to a named removal.
 */
export type ReferenceFamily = NamedFamily | `extension:${string}`;

type NamedFamily = "ecmascript" | "jvm";

const FAMILIES: ReadonlyArray<readonly [NamedFamily, readonly string[]]> = Object.freeze([
  ["ecmascript", [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"]],
  ["jvm", [".java", ".kt", ".kts", ".scala", ".groovy"]],
]);

/** A path's extension: its basename's text from the last dot, when that dot is not the basename's first character. */
function extensionOf(path: string): string {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const dot = basename.lastIndexOf(".");
  return dot > 0 ? basename.slice(dot) : "";
}

/** The Reference Family of a repository path. */
export function referenceFamilyOf(path: string): ReferenceFamily {
  const extension = extensionOf(path);
  const family = FAMILIES.find(([, extensions]) => extensions.includes(extension));
  return family === undefined ? `extension:${extension}` : family[0];
}

/** Whether `text` spells `symbol` as a whole identifier, not inside a longer one. */
export function spellsSymbol(text: string, symbol: string): boolean {
  for (let at = text.indexOf(symbol); at >= 0; at = text.indexOf(symbol, at + 1)) {
    const before = at === 0 ? "" : text.charAt(at - 1);
    const after = text.charAt(at + symbol.length);
    if (!IDENTIFIER_CHARACTER.test(before) && !IDENTIFIER_CHARACTER.test(after)) return true;
  }
  return false;
}

/** Whether `text` spells the named removal: a symbol as a whole identifier, a literal between matching quotes. */
const spellsName = (text: string, removal: NamedRemoval): boolean =>
  (removal.kind === "symbol"
    ? spellsSymbol(text, removal.symbol)
    : QUOTES.some((quote) => text.includes(`${quote}${removal.literal}${quote}`)));

/**
 * Whether a Task can still change its files. `pending`: it has yet to run, or
 * runs again (waiting, in flight, or owed a retry or a remediation). `ran`:
 * its status records that it ran (implemented, completed, failed), so its
 * bytes are final until a reopening makes it pending again (loom#373).
 */
export type TaskProgress = "pending" | "ran";

/** What the rule reads of one Task. */
export type RemovalTaskView = Readonly<{
  id: string;
  /** The Task's Wave: a file it deletes is gone for a holder of its Wave or a later one, never an earlier one. */
  wave: number;
  /** As a dependency, its `file_list` answers a holder's removal only while it is pending: a Task that ran cannot change it. */
  progress: TaskProgress;
  dependsOn: readonly string[];
  fileList: readonly string[];
  removals: readonly Removal[];
}>;

/**
 * Which repository files the shell reads for a roster's removals: the files of
 * the named Reference Families (none when the set is empty), or, once a file
 * is removed, every text file, since any of them can name it.
 */
export type RemovalReadScope =
  | Readonly<{ kind: "families"; families: ReadonlySet<ReferenceFamily> }>
  | Readonly<{ kind: "every-text-file" }>;

const EVERY_TEXT_FILE: RemovalReadScope = Object.freeze({ kind: "every-text-file" });

/** The read a roster's removals owe: every text file when one removes a file, otherwise the defining files' families. */
export function removalReadScope(roster: readonly Pick<RemovalTaskView, "removals">[]): RemovalReadScope {
  const removals = roster.flatMap(({ removals: declared }) => declared);
  if (removals.some(({ kind }) => kind === "file")) return EVERY_TEXT_FILE;
  return Object.freeze({ kind: "families", families: new Set(removals.map(({ path }) => referenceFamilyOf(path))) });
}

/** `scope` with the families of `paths` read too: what the types and functions a roster reshapes add to its Removals' read. */
export const readScopeWith = (scope: RemovalReadScope, paths: readonly string[]): RemovalReadScope =>
  scope.kind === "every-text-file" ? scope
    : Object.freeze({ kind: "families", families: new Set([...scope.families, ...paths.map(referenceFamilyOf)]) });

/** Whether a read of `scope` reads nothing: no family named and no file removed. */
export const readsNothing = (scope: RemovalReadScope): boolean => scope.kind === "families" && scope.families.size === 0;

/** Whether a read of scope `read` holds every file a read of scope `needed` would. */
export const readScopeCovers = (read: RemovalReadScope, needed: RemovalReadScope): boolean =>
  read.kind === "every-text-file" || (needed.kind === "families" && [...needed.families].every((family) => read.families.has(family)));

/** Whether `path` describes a run rather than the product: engine-owned (state, a Run Directory, a report) or an Orchestration Record. */
const describesRun = (path: string): boolean => engineOwnedPathClass(path) !== null || isOrchestrationRecordPath(path);

/** Whether the shell reads the repository file `path` for `scope`: in scope, and nothing that describes a run. */
export const isRemovalSource = (scope: RemovalReadScope, path: string): boolean =>
  !describesRun(path) && (scope.kind === "every-text-file" || scope.families.has(referenceFamilyOf(path)));

declare const IN_SCOPE: unique symbol;

/**
 * A read scope and every repository text file in it, path → text, and no
 * other (`removalSources`). That coverage is the contract `removalProblems`
 * relies on: a defining file is always of a family the scope names, so one
 * absent here is absent from the repository. The texts may hold more families
 * than one removal's; the rule keeps only its own.
 */
export type RemovalSources = Readonly<{ scope: RemovalReadScope; texts: ReadonlyMap<string, string>; [IN_SCOPE]: true }>;

/** The sources of `scope` among the `texts` read for it, which may hold files that only another rule needed. */
export function removalSources(scope: RemovalReadScope, texts: ReadonlyMap<string, string>): RemovalSources {
  const inScope: ReadonlyMap<string, string> = new Map([...texts].filter(([path]) => isRemovalSource(scope, path)));
  return Object.freeze({ scope, texts: inScope }) as RemovalSources;
}

/** The sources of `scope`. It needs the text of each file the scope names, and nothing when it names none. */
export const removalQuestion = (scope: RemovalReadScope): RepositoryQuestion<RemovalSources> => ({
  need: readsNothing(scope) ? NOTHING_NEEDED : { kind: "files", reads: (path) => isRemovalSource(scope, path), presence: [] },
  answer: ({ texts }) => removalSources(scope, texts),
});

export type RemovalProblem =
  | Readonly<{ kind: "defining-file-absent"; taskId: string; removal: NamedRemoval }>
  | Readonly<{ kind: "name-not-in-defining-file"; taskId: string; removal: NamedRemoval }>
  | Readonly<{ kind: "references-out-of-scope"; taskId: string; wave: number; removal: Removal; references: NonEmpty<string> }>
  | Readonly<{ kind: "waiver-not-referencing"; taskId: string; removal: NamedRemoval; waived: string }>
  | Readonly<{ kind: "waiver-moot"; taskId: string; removal: NamedRemoval; waived: string }>;

/** The Tasks `holder` depends on, directly or transitively; a cycle (refused elsewhere) ends the walk. */
function dependencyClosure(byId: ReadonlyMap<string, RemovalTaskView>, holder: RemovalTaskView): readonly RemovalTaskView[] {
  const seen = new Set<string>([holder.id]);
  const pending = [...holder.dependsOn];
  const closure: RemovalTaskView[] = [];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const task = byId.get(id);
    if (task === undefined || seen.has(id)) continue;
    seen.add(id);
    closure.push(task);
    pending.push(...task.dependsOn);
  }
  return closure;
}

/**
 * What the rule reads: the texts by path and, when a roster removes a file,
 * every text scanned once, its imports resolved against the corpus of those
 * same files.
 */
type ScannedSources = Readonly<{ texts: ReadonlyMap<string, string>; scanned: readonly ScannedFile[] }>;

/** Mutable only as a cache: one read of the repository is scanned once, however many rosters are judged against it. */
const scans = new WeakMap<RemovalSources, readonly ScannedFile[]>();

/** Every text of `sources` scanned when `roster` removes a file; a named removal is judged by its text alone. */
function scannedFor(roster: readonly RemovalTaskView[], sources: RemovalSources): readonly ScannedFile[] {
  if (!roster.some(({ removals }) => removals.some(({ kind }) => kind === "file"))) return [];
  const known = scans.get(sources);
  if (known !== undefined) return known;
  const corpus = referenceCorpus(sources.texts.keys(), sources.texts);
  const scanned = Object.freeze([...sources.texts].map(([path, text]) => scanFile(corpus, path, text)));
  scans.set(sources, scanned);
  return scanned;
}

/** The other files of `definingPath`'s Reference Family whose text `refers` to what it defines, sorted. */
export const familyReferences = (texts: ReadonlyMap<string, string>, definingPath: string, refers: (text: string) => boolean): readonly string[] =>
  [...texts]
    .filter(([path, text]) => path !== definingPath && referenceFamilyOf(path) === referenceFamilyOf(definingPath) && refers(text))
    .map(([path]) => path)
    .sort();

/** The other repository files that reference `removal`, sorted. */
function referencesOf(removal: Removal, sources: ScannedSources): readonly string[] {
  return removal.kind === "file"
    ? sources.scanned.filter((file) => referencesFile(file, removal.path)).map(({ path }) => path).sort()
    : familyReferences(sources.texts, removal.path, (text) => spellsName(text, removal));
}

/** A named removal's declaration problems: its defining file must exist and spell the name. */
function declarationProblems(taskId: string, removal: NamedRemoval, texts: ReadonlyMap<string, string>): readonly RemovalProblem[] {
  const defining = texts.get(removal.path);
  if (defining === undefined) return [{ kind: "defining-file-absent", taskId, removal }];
  return spellsName(defining, removal) ? [] : [{ kind: "name-not-in-defining-file", taskId, removal }];
}

/**
 * One removal of a roster, its holder's Task and Wave, and the scope its
 * references must fall in: the holder's `file_list`, the `file_list` of every
 * pending dependency (transitively, through dependencies that ran), and every
 * Declared Deletion of a Task in the holder's Wave or an earlier one. A
 * dependency that ran cannot change its files again, so it answers nothing. A
 * same-Wave deletion integrates at that Wave's gate and an earlier one is gone
 * before the holder runs; a later Wave's deletion leaves the file broken
 * through every Wave between.
 */
export type JudgedRemoval = Readonly<{ taskId: string; wave: number; removal: Removal; scope: ReadonlySet<string> }>;

/** The files gone for a Task of `wave`: a later Wave's deletion leaves a file broken through every Wave between. */
export const deletedByWave = (deletions: ReadonlyArray<Readonly<{ path: string; wave: number }>>, wave: number): readonly string[] =>
  deletions.filter((deletion) => deletion.wave <= wave).map(({ path }) => path);

/** A waiver that answers nothing: its file is no reference, or is in scope already. */
export type WaiverDefect = Readonly<{ kind: "waiver-not-referencing" | "waiver-moot"; waived: string }>;

/** What is wrong with `references` against a scope and its waivers: those neither holds, and every waiver that answers nothing, in waiver order. */
export function judgeReferences(
  references: readonly string[],
  scope: ReadonlySet<string>,
  waivers: readonly ReferenceWaiver[],
): Readonly<{ unreached: NonEmpty<string> | null; defects: readonly WaiverDefect[] }> {
  const waived = new Set(waivers.map(({ path }) => path));
  return {
    unreached: nonEmpty(references.filter((reference) => !scope.has(reference) && !waived.has(reference))),
    defects: [...waived].flatMap((path): readonly WaiverDefect[] => {
      if (!references.includes(path)) return [{ kind: "waiver-not-referencing", waived: path }];
      return scope.has(path) ? [{ kind: "waiver-moot", waived: path }] : [];
    }),
  };
}

/** One removal's problems against the holder's scope: its declaration, its unreached references, its waivers. */
function problemsOf(judged: JudgedRemoval, sources: ScannedSources): readonly RemovalProblem[] {
  const { taskId, wave, removal, scope } = judged;
  const outOfScope = (unreached: NonEmpty<string> | null): readonly RemovalProblem[] =>
    (unreached === null ? [] : [{ kind: "references-out-of-scope", taskId, wave, removal, references: unreached }]);
  if (removal.kind === "file") return outOfScope(judgeReferences(referencesOf(removal, sources), scope, []).unreached);
  const declaration = declarationProblems(taskId, removal, sources.texts);
  if (declaration.length > 0) return declaration;
  const { unreached, defects } = judgeReferences(referencesOf(removal, sources), scope, removal.waivers);
  return [...outOfScope(unreached), ...defects.map(({ kind, waived }) => ({ kind, taskId, removal, waived }))];
}

/** Every removal of a roster with its scope, in roster order, then removal order. */
export function judgedRemovals(roster: readonly RemovalTaskView[]): readonly JudgedRemoval[] {
  const byId = new Map(roster.map((task) => [task.id, task] as const));
  const deletions = roster.flatMap(({ wave, removals }) =>
    removals.flatMap((removal) => (removal.kind === "file" ? [{ path: removal.path, wave }] : [])));
  return Object.freeze(roster.filter(({ removals }) => removals.length > 0).flatMap((holder) => {
    // The walk passes through a dependency that ran, so a pending Task beyond it still answers.
    const answering = dependencyClosure(byId, holder).filter(({ progress }) => progress === "pending");
    const scope: ReadonlySet<string> = new Set([
      ...[holder, ...answering].flatMap(({ fileList }) => fileList),
      ...deletedByWave(deletions, holder.wave),
    ]);
    return holder.removals.map((removal) => Object.freeze({ taskId: holder.id, wave: holder.wave, removal, scope }));
  }));
}

/**
 * Every Removal problem of a roster, in roster order, then removal order (a
 * Task's named removals before its deletions), then waiver order. Empty means
 * every named removal names what its defining file spells, and every other
 * file that references any removal is in its scope (`judgedRemovals`) or
 * waived.
 */
export function removalProblems(roster: readonly RemovalTaskView[], sources: RemovalSources): readonly RemovalProblem[] {
  const read: ScannedSources = { texts: sources.texts, scanned: scannedFor(roster, sources) };
  return Object.freeze(judgedRemovals(roster).flatMap((removal) => problemsOf(removal, read)));
}

/** The imports, among the files a roster's deletions were judged against, that a config Loom could not read may resolve. */
export const unreadRemovalImports = (roster: readonly RemovalTaskView[], sources: RemovalSources): readonly UnreadImport[] =>
  scannedFor(roster, sources).flatMap(({ unread }) => unread);

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** One problem in the operator's and decompose agent's words, naming the remedy. */
export function renderRemovalProblem(problem: RemovalProblem): string {
  return match(problem)
    .with({ kind: "defining-file-absent" }, ({ taskId, removal }) =>
      `Task ${taskId} removes ${nameOf(removal)} from '${removal.path}', but '${removal.path}' does not exist; a Task removes a ` +
        `${removal.kind} only from a file the repository holds, so name the file that defines it or drop the entry`)
    .with({ kind: "name-not-in-defining-file" }, ({ taskId, removal }) =>
      `Task ${taskId} removes ${nameOf(removal)} from '${removal.path}', but '${removal.path}' does not spell ${nameOf(removal)}; ` +
        (removal.kind === "symbol"
          ? "name the symbol as callers spell it (for a rename, the old name) and the file that defines it"
          : "name the literal's text as its uses quote it and the file that defines it"))
    .with({ kind: "references-out-of-scope", removal: { kind: "file" } }, ({ taskId, wave, removal, references }) =>
      `Task ${taskId} deletes '${removal.path}', but ${references.join(", ")} ` +
        `${plural(references.length, "references", "reference")} it and ${plural(references.length, "is", "are")} in no file_list of ` +
        `${taskId} or a pending Task it depends on, and deleted by no Task of Wave ${wave} or earlier: the Task would leave ` +
        `${plural(references.length, "that file", "those files")} broken outside its scope. Add each to ${taskId}'s file_list ` +
        `(or to a pending Task ${taskId} depends on), or, when it goes too, declare it deleted in the deleted_files of a Task of ` +
        `Wave ${wave} or earlier that lists it`)
    .with({ kind: "references-out-of-scope", removal: { kind: P.union("symbol", "literal") } }, ({ taskId, removal, references }) =>
      `Task ${taskId} removes ${nameOf(removal)} from '${removal.path}', but ${references.join(", ")} ` +
        `${plural(references.length, "spells", "spell")} it and ${plural(references.length, "is", "are")} in no file_list of ` +
        `${taskId} or a Task it depends on: the Task would leave ${plural(references.length, "that caller", "those callers")} ` +
        `broken outside its scope. Add each to ${taskId}'s file_list (or to a Task ${taskId} depends on), or, for a file ` +
        `the change cannot break, waive it in that removed_symbols entry's waivers as {"path":"<file>","reason":"<why it stays correct>"}`)
    .with({ kind: "waiver-not-referencing" }, ({ taskId, removal, waived }) =>
      `Task ${taskId} waives '${waived}' for ${nameOf(removal)}, but '${waived}' does not spell ${nameOf(removal)} in the defining ` +
        "file's language (or does not exist); remove the waiver")
    .with({ kind: "waiver-moot" }, ({ taskId, removal, waived }) =>
      `Task ${taskId} waives '${waived}' for ${nameOf(removal)}, but '${waived}' is already in ${taskId}'s scope; remove the waiver`)
    .exhaustive();
}
