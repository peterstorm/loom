/**
 * Whether one test file references a declared file: the cheap scan behind
 * the pinning-test rule (`pinningTestProblems`, loom#300).
 *
 * A test pins a file when it names it by repository path or imports it. The
 * scan reads the test's text only; it never resolves a module graph, so it is
 * total and fast over a whole repository's tests:
 *
 * - **Path spelled.** The repository-relative path, the path relative to the
 *   test's directory (../verify.sh), or, for a test below the declared
 *   file's own directory, its quoted basename (join(__dirname, "..",
 *   "verify.sh")). A path inside a longer path never matches.
 * - **TS/JS import.** A relative `from`, `import()`, `require()`, bare
 *   `import` or `vi.mock`/`jest.mock` specifier that resolves to the file,
 *   with or without its extension, or to its directory when it is an `index`.
 *   An `@/` or `~/` alias matches the path it ends.
 * - **Java.** The class's fully qualified name (an import or a qualified use),
 *   or its simple name in a test of the same package.
 * - **Rust.** A `::` path ending in the file's module path under `src/`, or a
 *   `mod <name>;` in a test beside it.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { posix } from "node:path";

/** One test file as the scan reads it: its repository path and its text. */
export type ScannedTest = Readonly<{ path: string; text: string }>;

const BEFORE_PATH = /[A-Za-z0-9_\-./]/;
const AFTER_PATH = /[A-Za-z0-9_\-/]/;
const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

/** Every index at which `needle` occurs in `text` as a whole path, not inside a longer one. */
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

function spellsPath(test: ScannedTest, declared: string): boolean {
  if (spellsWholePath(test.text, declared)) return true;
  const testDirectory = posix.dirname(test.path);
  const relative = posix.relative(testDirectory, declared);
  const relativeSpelling = relative.startsWith("../") ? relative : `./${relative}`;
  if (spellsWholePath(test.text, relativeSpelling)) return true;
  const declaredDirectory = posix.dirname(declared);
  const below = declaredDirectory !== "." &&
    (testDirectory === declaredDirectory || testDirectory.startsWith(`${declaredDirectory}/`));
  const base = posix.basename(declared);
  return below && ["\"", "'", "`"].some((quote) => test.text.includes(`${quote}${base}${quote}`));
}

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["']([^"'\n]+)["']/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\bimport\s+["']([^"'\n]+)["']/g,
  /\b(?:vi|jest)\.(?:mock|doMock|unmock|importActual|requireActual)\s*\(\s*["']([^"'\n]+)["']/g,
];

function specifiers(text: string): readonly string[] {
  return SPECIFIER_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]));
}

function specifierResolvesTo(testPath: string, specifier: string, declared: string): boolean {
  const declaredStem = stripJsExtension(declared);
  const indexDirectory = posix.basename(declaredStem) === "index" ? posix.dirname(declaredStem) : null;
  const matches = (resolved: string): boolean =>
    resolved === declared ||
    (isJsLike(declared) && stripJsExtension(resolved) === declaredStem) ||
    (indexDirectory !== null && resolved === indexDirectory);
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return matches(posix.normalize(posix.join(posix.dirname(testPath), specifier)));
  }
  const aliased = /^[@~]\//.exec(specifier);
  if (aliased !== null) {
    const rest = stripJsExtension(specifier.slice(2));
    return rest !== "" && (declaredStem === rest || declaredStem.endsWith(`/${rest}`) ||
      (indexDirectory !== null && (indexDirectory === rest || indexDirectory.endsWith(`/${rest}`))));
  }
  return matches(specifier);
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function javaReferences(test: ScannedTest, declared: string): boolean {
  const located = /(?:^|\/)java\/(.+)\.java$/.exec(declared);
  if (located === null) return false;
  const segments = located[1].split("/");
  const className = segments[segments.length - 1];
  const packageName = segments.slice(0, -1).join(".");
  const qualified = segments.join(".");
  if (new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(qualified)}(?![A-Za-z0-9_])`).test(test.text)) return true;
  if (packageName !== "" && new RegExp(`\\bimport\\s+${escapeRegExp(packageName)}\\.\\*\\s*;`).test(test.text)) return true;
  const testPackage = /^\s*package\s+([A-Za-z0-9_.]+)\s*;/m.exec(test.text)?.[1] ?? "";
  return testPackage === packageName && new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(className)}(?![A-Za-z0-9_])`).test(test.text);
}

function rustReferences(test: ScannedTest, declared: string): boolean {
  const located = /(?:^|\/)src\/(.+)\.rs$/.exec(declared);
  if (located === null) return false;
  const raw = located[1].split("/");
  const modulePath = raw[raw.length - 1] === "mod" ? raw.slice(0, -1) : raw;
  if (modulePath.length === 0 || (modulePath.length === 1 && (modulePath[0] === "lib" || modulePath[0] === "main"))) return false;
  const path = modulePath.map(escapeRegExp).join("::");
  if (new RegExp(`\\b[A-Za-z_][A-Za-z0-9_]*::${path}(?![A-Za-z0-9_])`).test(test.text)) return true;
  const name = modulePath[modulePath.length - 1];
  return posix.dirname(test.path) === posix.dirname(declared) &&
    new RegExp(`\\bmod\\s+${escapeRegExp(name)}\\s*;`).test(test.text);
}

/** Whether `test` references the repository file at `declared` (see the module header). */
export function testReferencesPath(test: ScannedTest, declared: string): boolean {
  if (test.path === declared) return false;
  if (spellsPath(test, declared)) return true;
  if (specifiers(test.text).some((specifier) => specifierResolvesTo(test.path, specifier, declared))) return true;
  if (declared.endsWith(".java")) return javaReferences(test, declared);
  if (declared.endsWith(".rs")) return rustReferences(test, declared);
  return false;
}
