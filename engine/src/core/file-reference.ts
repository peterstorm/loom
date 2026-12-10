/**
 * File References: whether one repository file references another. The one
 * lexical rule behind two admission rules: a test pins a declared file it
 * references (`pinningTestProblems`, loom#300), and a file that references a
 * Declared Deletion travels with it (`removalProblems`, loom#365).
 *
 * A file references a target when it names it by repository path or imports
 * it. The rule reads the referencing file's text only; it never resolves a
 * module graph, so it is total and fast over a whole repository:
 *
 * - **Path spelled.** The target's repository-relative path, its path relative
 *   to the referencing file's directory (../verify.sh), or, for a file below
 *   the target's own directory, its quoted basename (join(__dirname, "..",
 *   "verify.sh")). A path inside a longer path never matches.
 * - **TS/JS import.** A relative `from` (type-only imports and re-exports
 *   included), `import()`, `require()`, bare `import` or
 *   `vi.mock`/`jest.mock` specifier that resolves against the referencing
 *   file's directory to the target, with or without its extension (a `.js`
 *   specifier names the `.ts` source), or to its directory when the target is
 *   an `index`. An `@/` or `~/` alias matches the path it ends, and a
 *   `baseUrl` path (src/core/plan) the path it spells. A package specifier
 *   (zod, @scope/pkg) names no repository file.
 * - **JVM.** The class's fully qualified name (an import or a qualified use),
 *   a wildcard (`*`, Scala's `_`) or selector (Scala's `{A, B}`) import of its
 *   package, or its simple name in a file of the same package. The class is
 *   the one a `.java`, `.kt`, `.scala` or `.groovy` file under a java/,
 *   kotlin/, scala/ or groovy/ source root names: its stem, in the package its
 *   directories spell.
 * - **Rust.** A `::` path ending in the file's module path under `src/`, or a
 *   `mod <name>;` in a file beside it.
 *
 * Not resolved: `tsconfig` `paths` aliases other than `@/` and `~/`; a JVM
 * file outside a language-named source root, or whose package its directories
 * do not spell; a Kotlin or Scala top-level declaration other than the one the
 * file's stem names; and any other language's module system. Precedence between
 * candidates is not modelled: ./config references both config.ts and
 * config/index.ts.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { posix } from "node:path";

/**
 * One repository file as a scan reads it: its repository path, its text, and
 * the import specifiers the text spells, extracted once by `scanFile` so a
 * file is not re-read for every target it is judged against.
 */
export type ScannedFile = Readonly<{ path: string; text: string; specifiers: readonly string[] }>;

const BEFORE_PATH = /[A-Za-z0-9_\-./]/;
const AFTER_PATH = /[A-Za-z0-9_\-/]/;
const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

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

const stripJsExtension = (path: string): string => {
  const extension = JS_EXTENSIONS.find((ext) => path.endsWith(ext));
  return extension === undefined ? path : path.slice(0, -extension.length);
};

const isJsLike = (path: string): boolean => JS_EXTENSIONS.some((ext) => path.endsWith(ext));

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

/** A repository file as `referencesFile` reads it. */
export const scanFile = (path: string, text: string): ScannedFile => Object.freeze({
  path,
  text,
  specifiers: Object.freeze(SPECIFIER_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]))),
});

function specifierResolvesTo(filePath: string, specifier: string, target: string): boolean {
  const targetStem = stripJsExtension(target);
  const indexDirectory = posix.basename(targetStem) === "index" ? posix.dirname(targetStem) : null;
  const matches = (resolved: string): boolean =>
    resolved === target ||
    (isJsLike(target) && stripJsExtension(resolved) === targetStem) ||
    (indexDirectory !== null && resolved === indexDirectory);
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return matches(posix.normalize(posix.join(posix.dirname(filePath), specifier)));
  }
  const aliased = /^[@~]\//.exec(specifier);
  if (aliased !== null) {
    const rest = stripJsExtension(specifier.slice(2));
    return rest !== "" && (targetStem === rest || targetStem.endsWith(`/${rest}`) ||
      (indexDirectory !== null && (indexDirectory === rest || indexDirectory.endsWith(`/${rest}`))));
  }
  return specifier.includes("/") && !specifier.startsWith("@") && matches(specifier);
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
  if (file.specifiers.some((specifier) => specifierResolvesTo(file.path, specifier, target))) return true;
  if (JVM_CLASS_FILE.test(target)) return jvmReferences(file, target);
  if (target.endsWith(".rs")) return rustReferences(file, target);
  return false;
}
