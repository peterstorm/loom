/**
 * Symbol Removals: a Task that removes or renames a symbol travels with the
 * files that reference it (loom#346).
 *
 * A Task that deletes a function or renames a type breaks every
 * file still spelling the old name. When none of those files is in the Task's
 * `file_list`, the Task cannot change them, so its own proof compiles red
 * outside its scope and an attempt is spent before an operator rescopes it
 * (alert-bridge stateless-noc, Waves 9 and 10).
 *
 * Decompose cannot find the callers without searching, so it declares what it
 * removes, typed: `removed_symbols` holds `{symbol, path, waivers}`, the name
 * the Task removes (a rename removes the old name) and the declared file that
 * defines it. Admission then refuses the roster unless every other file of the
 * defining file's Reference Family that spells the name is in the Task's
 * `file_list`, in the `file_list` of a Task it depends on (directly or
 * transitively), or waived as `{path, reason}`: a file the change cannot break,
 * such as one whose own local shares the name.
 *
 * A declaration is checked too: the defining file must exist and spell the
 * name, so a misspelt symbol is refused instead of scanning for nothing.
 *
 * The shell reads the repository's files of each Reference Family a removal
 * names (`symbolRemovalFamilies`); this module decides everything over the
 * texts it read.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { isRecord, isTrimmedText, surplusKeyOf } from "./plain-record";
import { parseReviewPath } from "./review-path";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";

/** A file that spells the removed name but that the change cannot break, and why. */
export type ReferenceWaiver = Readonly<{ path: string; reason: string }>;

/** One declared removal: `symbol` leaves `path` in this Task; `waivers` answer references it cannot break. */
export type SymbolRemoval = Readonly<{ symbol: string; path: string; waivers: readonly ReferenceWaiver[] }>;

export type SymbolRemovalParse =
  | Readonly<{ ok: true; value: readonly SymbolRemoval[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

/**
 * An ASCII identifier: the shape a removed name must have. Non-ASCII
 * identifiers (legal in Java, Kotlin, Scala and JavaScript) are not
 * supported; such a name is refused at parse, never scanned for.
 */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const IDENTIFIER_CHARACTER = /[A-Za-z0-9_$]/u;
const REMOVAL_KEYS = ["symbol", "path", "waivers"] as const;
const WAIVER_KEYS = ["path", "reason"] as const;

/** One removal's waivers, each `{path, reason}`, none for the defining file itself, no path twice. */
function parseWaivers(raw: unknown, at: string, definingPath: string): Readonly<{ waivers: readonly ReferenceWaiver[]; errors: readonly string[] }> {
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
    if (path.value === definingPath) {
      errors.push(`${where}.path '${path.value}' is the file the symbol leaves; it is in the Task's own file_list, so remove the waiver`);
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

/**
 * Parse a Task's `removed_symbols`: required (an omission is refused, never
 * read as none), each entry exactly `{symbol, path, waivers}` with `symbol` an
 * identifier, `path` one of the Task's own declared files, and no
 * `(path, symbol)` pair twice. Every error names the Task through `label`.
 */
export function parseSymbolRemovals(raw: unknown, label: string, fileList: readonly string[]): SymbolRemovalParse {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf(`${label}: missing required 'removed_symbols' (use [] when the Task removes or renames no symbol)`) };
  }
  if (!Array.isArray(raw)) return { ok: false, errors: nonEmptyOf(`${label}: 'removed_symbols' must be an array of {symbol, path, waivers}`) };
  const errors: string[] = [];
  const removals: SymbolRemoval[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const at = `${label}: removed_symbols[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object {symbol, path, waivers}, got ${JSON.stringify(entry)}`);
      continue;
    }
    const surplus = surplusKeyOf(entry, REMOVAL_KEYS);
    if (surplus !== undefined) {
      errors.push(`${at} carries exactly symbol, path and waivers; found '${surplus}'`);
      continue;
    }
    const symbol = typeof entry.symbol === "string" && IDENTIFIER.test(entry.symbol) ? entry.symbol : null;
    const path = parseReviewPath(entry.path, `${at}.path`);
    const waivers = parseWaivers(entry.waivers, at, path.ok ? path.value : "");
    const entryErrors = [
      ...(symbol === null
        ? [`${at}.symbol must be one identifier (the name callers spell; for a rename, the old name), got ${JSON.stringify(entry.symbol)}`]
        : []),
      ...(path.ok ? [] : nonEmpty(path.errors) ?? [`${at}.path is not a repository path`]),
      ...(path.ok && !fileList.includes(path.value)
        ? [`${at}.path '${path.value}' is not in this Task's file_list; a Task removes a symbol only from a file it declares`]
        : []),
      ...waivers.errors,
    ];
    if (entryErrors.length > 0 || symbol === null || !path.ok) {
      errors.push(...entryErrors);
      continue;
    }
    if (removals.some((removal) => removal.path === path.value && removal.symbol === symbol)) {
      errors.push(`${label}: removed_symbols repeats '${symbol}' in '${path.value}'`);
      continue;
    }
    removals.push(Object.freeze({ symbol, path: path.value, waivers: waivers.waivers }));
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: Object.freeze(removals) } : { ok: false, errors: defects };
}

/**
 * The files that can spell a symbol a file defines: one language family.
 * TypeScript, JavaScript and the component files that import them are one
 * family; the JVM languages call each other and are one; any other file's
 * family is its extension. A document or ADR is never in a source file's
 * family, so a name it mentions is never a reference.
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

/** What the rule reads of one decompose Task. */
export type RemovalTaskView = Readonly<{
  id: string;
  dependsOn: readonly string[];
  fileList: readonly string[];
  removals: readonly SymbolRemoval[];
}>;

/**
 * The shell's read: every repository file of each family `symbolRemovalFamilies`
 * names, path → text. That coverage is the contract `symbolRemovalProblems`
 * relies on: a defining file is always of a named family, so one absent here
 * is absent from the repository. The map may hold several families; the rule
 * keeps only each removal's own.
 */
export type RepositorySources = ReadonlyMap<string, string>;

/** The Reference Families the shell must read for a roster: the families of every defining file. */
export function symbolRemovalFamilies(roster: readonly Pick<RemovalTaskView, "removals">[]): ReadonlySet<ReferenceFamily> {
  return new Set(roster.flatMap(({ removals }) => removals.map(({ path }) => referenceFamilyOf(path))));
}

export type SymbolRemovalProblem =
  | Readonly<{ kind: "defining-file-absent"; taskId: string; symbol: string; path: string }>
  | Readonly<{ kind: "symbol-not-in-defining-file"; taskId: string; symbol: string; path: string }>
  | Readonly<{ kind: "references-out-of-scope"; taskId: string; symbol: string; path: string; references: NonEmpty<string> }>
  | Readonly<{ kind: "waiver-not-referencing"; taskId: string; symbol: string; path: string; waived: string }>
  | Readonly<{ kind: "waiver-moot"; taskId: string; symbol: string; path: string; waived: string }>;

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

/** The other files of `removal`'s family that spell its symbol, sorted. */
function referencesOf(removal: SymbolRemoval, sources: RepositorySources): readonly string[] {
  const family = referenceFamilyOf(removal.path);
  return [...sources]
    .filter(([path, text]) => path !== removal.path && referenceFamilyOf(path) === family && spellsSymbol(text, removal.symbol))
    .map(([path]) => path)
    .sort();
}

/**
 * Every Symbol Removal problem of a roster, in roster order, then removal
 * order, then waiver order. Empty means every declared removal names a symbol
 * its defining file spells, and every other file of its family that spells it
 * is in scope (the Task's or a dependency's `file_list`) or waived.
 */
export function symbolRemovalProblems(roster: readonly RemovalTaskView[], sources: RepositorySources): readonly SymbolRemovalProblem[] {
  const byId = new Map(roster.map((task) => [task.id, task] as const));
  return Object.freeze(roster.filter(({ removals }) => removals.length > 0).flatMap((holder) => {
    const scope = new Set([holder, ...dependencyClosure(byId, holder)].flatMap(({ fileList }) => fileList));
    return holder.removals.flatMap((removal): SymbolRemovalProblem[] => {
      const { symbol, path } = removal;
      const defining = sources.get(path);
      if (defining === undefined) return [{ kind: "defining-file-absent", taskId: holder.id, symbol, path }];
      if (!spellsSymbol(defining, symbol)) return [{ kind: "symbol-not-in-defining-file", taskId: holder.id, symbol, path }];
      const references = referencesOf(removal, sources);
      const waived = new Set(removal.waivers.map((waiver) => waiver.path));
      const unreached = nonEmpty(references.filter((reference) => !scope.has(reference) && !waived.has(reference)));
      const waiverProblems = removal.waivers.flatMap(({ path: waivedPath }): SymbolRemovalProblem[] => {
        if (!references.includes(waivedPath)) return [{ kind: "waiver-not-referencing", taskId: holder.id, symbol, path, waived: waivedPath }];
        return scope.has(waivedPath) ? [{ kind: "waiver-moot", taskId: holder.id, symbol, path, waived: waivedPath }] : [];
      });
      return [
        ...(unreached === null ? [] : [{ kind: "references-out-of-scope" as const, taskId: holder.id, symbol, path, references: unreached }]),
        ...waiverProblems,
      ];
    });
  }));
}

/** One problem in the operator's and decompose agent's words, naming the remedy. */
export function renderSymbolRemovalProblem(problem: SymbolRemovalProblem): string {
  return match(problem)
    .with({ kind: "defining-file-absent" }, ({ taskId, symbol, path }) =>
      `Task ${taskId} removes '${symbol}' from '${path}', but '${path}' does not exist; a Task removes a symbol only ` +
        "from a file the repository holds, so name the file that defines it or drop the entry")
    .with({ kind: "symbol-not-in-defining-file" }, ({ taskId, symbol, path }) =>
      `Task ${taskId} removes '${symbol}' from '${path}', but '${path}' does not spell '${symbol}'; name the symbol as ` +
        "callers spell it (for a rename, the old name) and the file that defines it")
    .with({ kind: "references-out-of-scope" }, ({ taskId, symbol, path, references }) =>
      `Task ${taskId} removes '${symbol}' from '${path}', but ${references.join(", ")} ` +
        `${references.length === 1 ? "spells" : "spell"} it and ${references.length === 1 ? "is" : "are"} in no file_list of ` +
        `${taskId} or a Task it depends on: the Task would leave ${references.length === 1 ? "that caller" : "those callers"} ` +
        `broken outside its scope. Add each to ${taskId}'s file_list (or to a Task ${taskId} depends on), or, for a file ` +
        `the change cannot break, waive it in that removed_symbols entry's waivers as {"path":"<file>","reason":"<why it stays correct>"}`)
    .with({ kind: "waiver-not-referencing" }, ({ taskId, symbol, waived }) =>
      `Task ${taskId} waives '${waived}' for '${symbol}', but '${waived}' does not spell '${symbol}' in the defining ` +
        "file's language (or does not exist); remove the waiver")
    .with({ kind: "waiver-moot" }, ({ taskId, symbol, waived }) =>
      `Task ${taskId} waives '${waived}' for '${symbol}', but '${waived}' is already in ${taskId}'s scope; remove the waiver`)
    .exhaustive();
}
