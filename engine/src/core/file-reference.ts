/**
 * File References: whether one repository file references another. The one
 * rule behind two admission rules: a test pins a declared file it references
 * (`pinningTestProblems`, loom#300), and a file that references a Declared
 * Deletion travels with it (`removalProblems`, loom#365).
 *
 * A file references a target when it names it by repository path or imports
 * it. The rule reads the referencing file's text and the repository's file
 * list (the `ReferenceCorpus`); it never compiles, so it is total and fast
 * over a whole repository:
 *
 * - **Path spelled.** The target's repository-relative path, or its path
 *   relative to the referencing file's directory (../verify.sh), as a whole
 *   path: never inside a longer one.
 * - **Quoted basename (the one heuristic).** A file below the target's own
 *   directory that quotes the target's basename (join(__dirname, "..",
 *   "verify.sh")). It is the only match not resolved to one file: a sibling
 *   naming a file by its basename is a real reference pattern, and the price
 *   is that two same-named files of one directory tree both match.
 * - **TS/JS import.** A `from` (type-only imports and re-exports included),
 *   `import()`, `require()`, bare `import` or `vi.mock`/`jest.mock` specifier
 *   that resolves to the target, and to no other file (`ReferenceCorpus`).
 * - **JVM.** The class's fully qualified name (an import or a qualified use),
 *   a wildcard (`*`, Scala's `_`) or selector (Scala's `{A, B}`) import of its
 *   package, or its simple name in a file of the same package. The class is
 *   the one a `.java`, `.kt`, `.scala` or `.groovy` file under a java/,
 *   kotlin/, scala/ or groovy/ source root names: its stem, in the package its
 *   directories spell.
 * - **Rust.** A `::` path ending in the file's module path under `src/`, or a
 *   `mod <name>;` in a file beside it.
 *
 * An import resolves to at most one file, as TypeScript would resolve it
 * (`specifier-resolution.ts`, the resolver sibling coverage walks with):
 *
 * - A relative specifier against the referencing file's directory: the path
 *   itself, then its extensions (a `.js`, `.jsx`, `.mjs` or `.cjs` specifier
 *   naming its `.ts`, `.tsx`, `.mts` or `.cts` source first), then its
 *   directory's `index` file. ./config names config.ts when it exists, and
 *   config/index.ts only when it does not.
 * - A non-relative specifier through the module mapping of the nearest
 *   `tsconfig.json` or `jsconfig.json` (`moduleMappingOf`: `paths`, then
 *   `baseUrl`, its `extends` chain followed through the corpus), when that
 *   config reads cleanly and its mapping covers the specifier.
 * - Otherwise an `@/` or `~/` alias, or a bare specifier with a `/` that is
 *   not a scoped package (src/core/plan), by its suffix: the one file it names
 *   below some directory of the repository, when exactly one directory
 *   resolves it. When several do, it names none: no match is better than a
 *   guess that forces a Task to hold a file it will not change.
 * - Any other specifier is a package and names no repository file.
 *
 * Not resolved: a config chain through a file the corpus does not read (a
 * package base under node_modules, an `extends` target not named
 * `tsconfig*.json` or `jsconfig*.json`) or one that does not parse, which falls
 * back to the suffix rule, and an import that rule finds no file for is told to
 * the operator (`unreadImportNotices`); rootDirs, moduleSuffixes, a
 * package.json's exports, imports or main; a
 * binary file as an import's target, which only its spelled path reaches; a
 * JVM file outside a language-named source root, or whose package its
 * directories do not spell; a Kotlin or Scala top-level declaration other
 * than the one the file's stem names; and any other language's module system.
 *
 * Pure module: no I/O, no clock, no randomness. A corpus memoizes the module
 * mapping of each directory and each suffix it resolved, so a scan over a
 * whole repository reads each config once.
 */

import { posix } from "node:path";
import { match } from "ts-pattern";
import { parseJsoncText } from "./jsonc-text";
import { directoryOf, normalizeRepoPath } from "./owner-verification/repo-path";
import { aliasMatches, extensionLadder, isRelativeSpecifier, resolveSpecifier } from "./owner-verification/specifier-resolution";
import { moduleMappingOf, type AliasConfigError, type ModuleMapping } from "./owner-verification/tsconfig-paths";
import type { ModuleRead, ReadModule } from "./owner-verification/types";

/**
 * The repository as an import resolves against it: the files a specifier can
 * name, and the configs that map its non-relative specifiers. `resolve` is the
 * one file a specifier written in `from` names, or null when it names none, or
 * when the files leave more than one it could mean. `unreadMapping` is why the
 * config that governs `from` could not be read, or null when it was, or when
 * none governs.
 */
export type ReferenceCorpus = Readonly<{
  resolve: (from: string, specifier: string) => string | null;
  unreadMapping: (from: string) => string | null;
}>;

/** An import that names no file Loom could find, in a file whose governing config could not be read: it may be an alias of one. */
export type UnreadImport = Readonly<{ reason: string; path: string; specifier: string }>;

/**
 * One repository file as a scan reads it: its repository path, its text, and
 * the repository files its imports resolve to, resolved once by `scanFile` so
 * a file is not re-read for every target it is judged against. `unread` holds
 * the imports that a config Loom could not read may have resolved.
 */
export type ScannedFile = Readonly<{ path: string; text: string; imports: ReadonlySet<string>; unread: readonly UnreadImport[] }>;

const ABSENT: ModuleRead = Object.freeze({ kind: "absent" });

/** Whether a repository file is a module config a corpus reads: a `tsconfig*.json` or `jsconfig*.json`. */
export const isModuleConfig = (path: string): boolean => /^(?:ts|js)config(?:\.[^/]+)?\.json$/.test(posix.basename(path));

/** An `@/` or `~/` alias names its rest below some directory; a bare specifier with a `/` that is no scoped package names itself; any other names nothing by suffix. */
function suffixOf(specifier: string): string | null {
  const aliased = /^[@~]\//.test(specifier);
  if (!aliased && (!specifier.includes("/") || specifier.startsWith("@"))) return null;
  const suffix = normalizeRepoPath(aliased ? specifier.slice(2) : specifier);
  return suffix === "" ? null : suffix;
}

/** A memoized lookup: the cached value for `key`, computed once. */
function memo<V>(cache: Map<string, V>, key: string, compute: () => V): V {
  if (cache.has(key)) return cache.get(key) as V;
  const value = compute();
  cache.set(key, value);
  return value;
}

/** What governs a directory's non-relative imports: no config, the module mapping of one, or one that could not be read. */
type GoverningMapping =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "mapping"; mapping: ModuleMapping }>
  | Readonly<{ kind: "unread"; reason: string }>;

const aliasConfigReason = (error: AliasConfigError): string =>
  match(error)
    .with({ kind: "unresolvable" }, ({ reason }) => reason)
    .with({ kind: "unreadable" }, ({ failure }) => failure.detail)
    .exhaustive();

/**
 * The corpus of the repository `files`, with the module configs among `texts`
 * (`isModuleConfig`; any other text is ignored, so a caller may hand it every
 * text it read).
 */
export function referenceCorpus(files: Iterable<string>, texts: ReadonlyMap<string, string>): ReferenceCorpus {
  const known: ReadonlySet<string> = new Set(files);
  const byBasename = new Map<string, string[]>();
  for (const file of known) memo(byBasename, posix.basename(file), () => []).push(file);
  const read: ReadModule = (path) => {
    const text = isModuleConfig(path) ? texts.get(path) : undefined;
    return text === undefined ? ABSENT : { kind: "text", text };
  };
  // Mutable only as caches: each directory's mapping and each suffix's resolution are computed once per corpus.
  const mappings = new Map<string, GoverningMapping>();
  const suffixes = new Map<string, string | null>();

  const governing = (from: string): GoverningMapping => memo(mappings, directoryOf(from), () => {
    const mapping = moduleMappingOf(from, read, parseJsoncText);
    if (!mapping.ok) return { kind: "unread", reason: aliasConfigReason(mapping.error) };
    return mapping.value === null ? { kind: "none" } : { kind: "mapping", mapping: mapping.value };
  });

  const unreadMapping = (from: string): string | null => {
    const found = governing(from);
    return found.kind === "unread" ? found.reason : null;
  };

  /** TypeScript's order: the best `paths` alias, then `baseUrl`. */
  const throughMapping = (mapping: ModuleMapping, from: string, specifier: string): string | null => {
    const viaPaths = resolveSpecifier(from, specifier, mapping.aliases, known);
    if (viaPaths !== null || mapping.baseUrl === null) return viaPaths;
    return resolveSpecifier(from, specifier, [{ pattern: "*", targets: [mapping.baseUrl === "" ? "*" : `${mapping.baseUrl}/*`] }], known);
  };

  /** The one file `suffix` names below some directory, when exactly one directory resolves it. */
  const bySuffix = (suffix: string): string | null => memo(suffixes, suffix, () => {
    const ladder = extensionLadder(suffix);
    const roots = new Set(ladder.flatMap((candidate) => (byBasename.get(posix.basename(candidate)) ?? [])
      .filter((file) => file === candidate || file.endsWith(`/${candidate}`))
      .map((file) => file.slice(0, file.length - candidate.length))));
    const [only, ...others] = [...roots];
    return only === undefined || others.length > 0 ? null : ladder.map((candidate) => `${only}${candidate}`).find((path) => known.has(path)) ?? null;
  });

  const resolve = (from: string, specifier: string): string | null => {
    if (isRelativeSpecifier(specifier)) return resolveSpecifier(from, specifier, [], known);
    if (specifier.startsWith("/")) return null;
    const found = governing(from);
    if (found.kind === "mapping" && (found.mapping.baseUrl !== null || aliasMatches(specifier, found.mapping.aliases))) {
      return throughMapping(found.mapping, from, specifier);
    }
    const suffix = suffixOf(specifier);
    return suffix === null ? null : bySuffix(suffix);
  };
  return Object.freeze({ resolve, unreadMapping });
}

const BEFORE_PATH = /[A-Za-z0-9_\-./]/;
const AFTER_PATH = /[A-Za-z0-9_\-/]/;

/** Whether `needle` occurs somewhere in `text` as a whole path, not inside a longer one. */
function spellsWholePath(text: string, needle: string): boolean {
  if (needle === "") return false;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? "" : text[at - 1];
    const after = text[at + needle.length] ?? "";
    const next = text[at + needle.length + 1] ?? "";
    const boundedBefore = before === "" || !BEFORE_PATH.test(before);
    const boundedAfter = after === "" || (!AFTER_PATH.test(after) && !(after === "." && /[A-Za-z0-9]/.test(next)));
    if (boundedBefore && boundedAfter) return true;
  }
  return false;
}

function spellsPath(file: ScannedFile, target: string): boolean {
  if (spellsWholePath(file.text, target)) return true;
  const fileDirectory = posix.dirname(file.path);
  const relative = posix.relative(fileDirectory, target);
  const relativeSpelling = relative.startsWith("../") ? relative : `./${relative}`;
  if (spellsWholePath(file.text, relativeSpelling)) return true;
  const targetDirectory = posix.dirname(target);
  const below = targetDirectory !== "." &&
    (fileDirectory === targetDirectory || fileDirectory.startsWith(`${targetDirectory}/`));
  const base = posix.basename(target);
  return below && ["\"", "'", "`"].some((quote) => file.text.includes(`${quote}${base}${quote}`));
}

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["']([^"'\n]+)["']/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\bimport\s+["']([^"'\n]+)["']/g,
  /\b(?:vi|jest)\.(?:mock|doMock|unmock|importActual|requireActual)\s*\(\s*["']([^"'\n]+)["']/g,
];

/** A file whose imports a `tsconfig.json` or `jsconfig.json` governs; any other text that reads like an import only quotes one. */
const GOVERNED_FILE = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/;

/** Whether only a module mapping can say which file `specifier` names: it is no path, and no module of Node's own. */
const needsMapping = (specifier: string): boolean => !isRelativeSpecifier(specifier) && !/^(?:\/|node:)/.test(specifier);

/** A repository file as `referencesFile` reads it: its imports resolved against `corpus` once. */
export function scanFile(corpus: ReferenceCorpus, path: string, text: string): ScannedFile {
  const specifiers = [...new Set(SPECIFIER_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)].map((found) => found[1])))];
  const targets = specifiers.map((specifier) => ({ specifier, file: corpus.resolve(path, specifier) }));
  const imports = new Set(targets.flatMap(({ file }) => file === null ? [] : [file]));
  const open = GOVERNED_FILE.test(path) ? targets.filter(({ specifier, file }) => file === null && needsMapping(specifier)) : [];
  const reason = open.length === 0 ? null : corpus.unreadMapping(path);
  const unread = reason === null ? [] : open.map(({ specifier }) => Object.freeze({ reason, path, specifier }));
  return Object.freeze({ path, text, imports, unread: Object.freeze(unread) });
}

/** How many imports a notice names before it only counts the rest. */
const NAMED_IMPORTS = 3;

/**
 * What the operator is told of imports no config could be read for: a line for
 * each cause, each import once. The scan refuses nothing for them. A config
 * that extends a package gives this too, and most such imports are packages;
 * but one that is an alias was not counted, and nothing else would say so.
 */
export function unreadImportNotices(unread: readonly UnreadImport[]): readonly string[] {
  return [...new Set(unread.map(({ reason }) => reason))].map((reason) => {
    const imports = [...new Set(unread.filter((one) => one.reason === reason).map(({ path, specifier }) => `\`${specifier}\` in ${path}`))];
    const more = imports.length - NAMED_IMPORTS;
    return `Imports not resolved: ${reason}, so Loom cannot tell which file ${imports.slice(0, NAMED_IMPORTS).join(", ")}` +
      `${more > 0 ? ` and ${more} more` : ""} ${imports.length === 1 ? "names" : "name"}. If one is an alias of a file this plan changes or ` +
      "deletes, Loom did not count it as a reference: check that yourself.";
  });
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const JVM_CLASS_FILE = /(?:^|\/)(?:java|kotlin|scala|groovy)\/(.+)\.(?:java|kt|scala|groovy)$/;

/** `name` as a whole dotted name: not inside a longer identifier or qualified name. */
const spellsDottedName = (text: string, name: string): boolean =>
  new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(name)}(?![A-Za-z0-9_])`).test(text);

/** Whether `file` references the JVM class `target` names (see the module header). */
function jvmReferences(file: ScannedFile, target: string): boolean {
  const located = JVM_CLASS_FILE.exec(target);
  if (located === null) return false;
  const segments = located[1].split("/");
  const className = segments[segments.length - 1];
  const packageName = segments.slice(0, -1).join(".");
  if (spellsDottedName(file.text, segments.join("."))) return true;
  if (packageName !== "") {
    const pkg = escapeRegExp(packageName);
    if (new RegExp(`\\bimport\\s+${pkg}\\.[*_](?![A-Za-z0-9_])`).test(file.text)) return true;
    const selector = new RegExp(`\\bimport\\s+${pkg}\\.\\{([^}]*)\\}`).exec(file.text);
    if (selector !== null && spellsDottedName(selector[1], className)) return true;
  }
  const filePackage = /^\s*package\s+([A-Za-z0-9_.]+)\s*;?\s*$/m.exec(file.text)?.[1] ?? "";
  return filePackage === packageName && spellsDottedName(file.text, className);
}

function rustReferences(file: ScannedFile, target: string): boolean {
  const located = /(?:^|\/)src\/(.+)\.rs$/.exec(target);
  if (located === null) return false;
  const raw = located[1].split("/");
  const modulePath = raw[raw.length - 1] === "mod" ? raw.slice(0, -1) : raw;
  if (modulePath.length === 0 || (modulePath.length === 1 && (modulePath[0] === "lib" || modulePath[0] === "main"))) return false;
  const path = modulePath.map(escapeRegExp).join("::");
  if (new RegExp(`\\b[A-Za-z_][A-Za-z0-9_]*::${path}(?![A-Za-z0-9_])`).test(file.text)) return true;
  const name = modulePath[modulePath.length - 1];
  return posix.dirname(file.path) === posix.dirname(target) &&
    new RegExp(`\\bmod\\s+${escapeRegExp(name)}\\s*;`).test(file.text);
}

/** Whether `file` references the repository file at `target` (see the module header); a file never references itself. */
export function referencesFile(file: ScannedFile, target: string): boolean {
  if (file.path === target) return false;
  if (spellsPath(file, target)) return true;
  if (file.imports.has(target)) return true;
  if (JVM_CLASS_FILE.test(target)) return jvmReferences(file, target);
  if (target.endsWith(".rs")) return rustReferences(file, target);
  return false;
}
