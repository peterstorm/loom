/**
 * The source-text rule of New-Test Observation (ADR-0112): what a diff's added
 * lines declare and assert, and which JVM annotations define a test.
 *
 * A test file that existed at the Task's baseline has testcases the engine
 * never observed (no run of the baseline bytes exists, and a TestRun fact
 * records per-file counts, not testcase identities), so its new tests are read
 * from the declarations the diff adds (`countNewTests`). For the JVM that
 * reading takes every JUnit Platform and jqwik test-defining annotation
 * (`JVM_TEST_ANNOTATIONS`) plus every annotation the repository
 * meta-annotates with one of them (`testDefiningJvmAnnotations`). The stub
 * guard (`countAssertions`) and the created-file derivation the run rule reads
 * (`createdDiffFiles`) project the same added lines.
 *
 * Pure: the diff and the annotation sources arrive as text.
 */

import {
  appliesCSharpProperty,
  assertsInCSharp,
  CSHARP_CHECK_METHOD,
  CSHARP_CODE,
  csharpCodeLine,
  csharpTestDeclarations,
  type CSharpLexicalState,
} from "./csharp-test-source";
import {
  assertsInPester,
  pesterTestDeclarations,
  POWERSHELL_CODE,
  powershellCodeLine,
  type PowerShellLexicalState,
} from "./powershell-test-source";

// --- JVM test-defining annotations ---

/**
 * Every annotation a JUnit Platform engine discovers a test by, by simple
 * name. JUnit Jupiter: `@Test`, `@ParameterizedTest`, `@RepeatedTest`,
 * `@TestFactory`, `@TestTemplate`. JUnit 4 and TestNG: `@Test`, `@Theory`.
 * jqwik: `@Property`, `@Example`. JUnit Pioneer: `@CartesianTest`,
 * `@RetryingTest`. Jazzer: `@FuzzTest`. ArchUnit: `@ArchTest`. The JUnit
 * Platform's own `@Testable`, which an engine puts on its test annotations so
 * tools find them.
 */
export const JVM_TEST_ANNOTATIONS: ReadonlySet<string> = Object.freeze(new Set([
  "Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate",
  "Theory",
  "Property", "Example",
  "CartesianTest", "RetryingTest",
  "FuzzTest",
  "ArchTest",
  "Testable",
]));

/** One JVM source file that may declare annotation types. */
export type JvmAnnotationSource = Readonly<{ path: string; content: string }>;

/**
 * Java source with every comment removed and every string, text block and
 * character literal emptied, so no annotation is read out of prose or data.
 * Structure (`@`, parentheses, braces, semicolons) is kept.
 */
function projectJavaSource(content: string): string {
  let code = "";
  let index = 0;
  while (index < content.length) {
    if (content.startsWith("//", index)) {
      const end = content.indexOf("\n", index);
      index = end === -1 ? content.length : end;
      continue;
    }
    if (content.startsWith("/*", index)) {
      const end = content.indexOf("*/", index + 2);
      index = end === -1 ? content.length : end + 2;
      code += " ";
      continue;
    }
    const quote = content.startsWith('"""', index) ? '"""' : content[index] === '"' || content[index] === "'" ? content[index] : null;
    if (quote === null) {
      code += content[index];
      index += 1;
      continue;
    }
    index += quote.length;
    while (index < content.length && !content.startsWith(quote, index)) index += content[index] === "\\" ? 2 : 1;
    index += quote.length;
    code += `${quote[0]}${quote[0]}`;
  }
  return code;
}

const ANNOTATION = /@\s*((?:[A-Za-z_$][\w$]*\s*\.\s*)*)([A-Za-z_$][\w$]*)/g;

/** The simple names of the annotations in a projected code fragment, `@interface` excluded. */
export function annotationNamesIn(code: string): readonly string[] {
  return [...code.matchAll(ANNOTATION)].map((match) => match[2]).filter((name) => name !== "interface");
}

type AnnotationDeclaration = Readonly<{ name: string; metaAnnotations: readonly string[] }>;

const DECLARATION_TAIL = /@\s*interface\s+([A-Za-z_$][\w$]*)\s*$/;

/**
 * Every annotation type a Java source declares, with the annotations applied
 * to it. A declaration's header runs from the last `;`, `{` or `}` outside
 * parentheses (an array value such as `@Target({...})` holds braces) to the
 * `{` that opens its body, so nested annotation types are found too.
 */
function annotationDeclarations(content: string): readonly AnnotationDeclaration[] {
  const code = projectJavaSource(content);
  const declarations: AnnotationDeclaration[] = [];
  let depth = 0;
  let headerStart = 0;
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (char === ";" || char === "{" || char === "}")) {
      const header = code.slice(headerStart, index);
      const declared = char === "{" ? DECLARATION_TAIL.exec(header) : null;
      if (declared !== null) {
        declarations.push(Object.freeze({
          name: declared[1],
          metaAnnotations: Object.freeze(annotationNamesIn(header.slice(0, declared.index))),
        }));
      }
      headerStart = index + 1;
    }
  }
  return declarations;
}

/**
 * The JVM test-defining annotations, by simple name: `JVM_TEST_ANNOTATIONS`
 * and every annotation type `sources` declare that is meta-annotated,
 * directly or through other such types, with one of them (the JUnit Platform
 * finds a test through any depth of meta-annotation). Names are simple, so a
 * declaration in any package counts for every use of its name.
 */
export function testDefiningJvmAnnotations(sources: readonly JvmAnnotationSource[]): ReadonlySet<string> {
  const declarations = sources.flatMap(({ content }) => annotationDeclarations(content));
  const resolved = new Set(JVM_TEST_ANNOTATIONS);
  let grew = true;
  while (grew) {
    grew = false;
    for (const { name, metaAnnotations } of declarations) {
      if (resolved.has(name) || !metaAnnotations.some((meta) => resolved.has(meta))) continue;
      resolved.add(name);
      grew = true;
    }
  }
  return Object.freeze(resolved);
}

// --- Added diff lines ---

export interface TestCount {
  readonly java: number;
  readonly ts: number;
  readonly python: number;
  readonly rust: number;
  readonly lua: number;
  readonly csharp: number;
  readonly powershell: number;
  readonly total: number;
}

/** One added postimage line, projected to executable code. `followsAdded`
 *  holds when the postimage line directly before it, in the same diff entry
 *  and hunk, was itself added; a context line or a hunk header between them
 *  breaks that adjacency. */
type AddedExecutableLine = Readonly<{ path: string | null; code: string; followsAdded: boolean }>;

const isTestSourcePath = (path: string): boolean =>
  /(?:^|\/)(?:tests?|__tests__|spec)\//.test(path) ||
  /(?:Test|Tests|Spec)\.java$/.test(path) ||
  /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(path) ||
  /\.(?:test|spec)\.[jt]sx?$/.test(path) ||
  /(?:^|\/)[^/]+_(?:spec|test)\.lua$/.test(path) ||
  // A .NET test project is a directory named for it, as Acme.Core.Tests.
  /(?:^|\/)[^/]*\.\w*Tests?\/(?:.*\/)?[^/]+\.cs$/.test(path) ||
  /Tests?\.cs$/.test(path) ||
  /\.tests?\.ps1$/i.test(path) ||
  /\.rs$/.test(path);

/**
 * A path is evidence only when Git emitted a header boundary for it.
 *
 * `+++ b/` is not a content marker: a source line whose text is
 * `++ b/x.test.ts` is rendered as `+++ b/x.test.ts`, indistinguishable from a
 * real header. The parser below therefore accepts the ordered `---`/`+++`
 * header pair only while a `diff --git` entry is in its prelude. The first hunk
 * marker closes that prelude permanently, and malformed/quoted paths are parsed
 * or rejected before any added line can become evidence. Without this, two
 * lines in any non-test file fabricated `new_tests_written: true` for a Task.
 */
const isAttributedPath = (path: string | null): path is string => path !== null;

type GitPatchPath = Readonly<{ kind: "file"; path: string }> | Readonly<{ kind: "null" }>;

type DiffEntryScanState =
  | Readonly<{ kind: "outside" }>
  | Readonly<{ kind: "prelude-old" }>
  | Readonly<{ kind: "prelude-new"; created: boolean }>
  | Readonly<{ kind: "prelude-hunk"; path: string | null; created: boolean }>
  | Readonly<{ kind: "hunk"; path: string | null; lexical: AssertionLexicalState }>
  | Readonly<{ kind: "invalid" }>;

const GIT_ESCAPES: Readonly<Record<string, number>> = Object.freeze({
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  "\\": 0x5c,
  '"': 0x22,
});

/** Decode Git's C-quoted path token to UTF-8, rejecting every unknown escape. */
function decodeGitQuotedPath(token: string): string | null {
  if (token.length < 2 || token[0] !== '"' || token[token.length - 1] !== '"') return null;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 1; index < token.length - 1; index += 1) {
    const char = token[index];
    if (char !== "\\") {
      const point = token.codePointAt(index);
      if (point === undefined) return null;
      bytes.push(...encoder.encode(String.fromCodePoint(point)));
      if (point > 0xffff) index += 1;
      continue;
    }
    const escaped = token[++index];
    if (escaped === undefined || index >= token.length - 1) return null;
    if (/[0-7]/.test(escaped)) {
      const octal = token.slice(index).match(/^[0-7]{1,3}/)?.[0];
      if (octal === undefined) return null;
      const byte = Number.parseInt(octal, 8);
      if (byte > 0xff) return null;
      bytes.push(byte);
      index += octal.length - 1;
      continue;
    }
    const byte = GIT_ESCAPES[escaped];
    if (byte === undefined) return null;
    bytes.push(byte);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

/** Parse one complete `---`/`+++` path payload; no best-effort normalization. */
function parseGitPatchPath(raw: string, prefix: "a/" | "b/"): GitPatchPath | null {
  if (raw === "/dev/null") return Object.freeze({ kind: "null" });
  const quoted = raw.startsWith('"');
  if (!quoted && raw.includes("\t") && (!raw.endsWith("\t") || raw.slice(0, -1).includes("\t"))) return null;
  let token = raw;
  if (!quoted && raw.endsWith("\t")) token = raw.slice(0, -1);
  const decoded = quoted ? decodeGitQuotedPath(token) : token;
  if (decoded === null || !decoded.startsWith(prefix) || decoded.length === prefix.length) return null;
  return Object.freeze({ kind: "file", path: decoded.slice(prefix.length) });
}

const isHunkHeader = (line: string): boolean =>
  /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?: .*)?$/.test(line);

const languageOfTestSource = (path: string | null): "java" | "ts" | "python" | "rust" | "lua" | "csharp" | "powershell" | "unknown" | null => {
  if (path === null) return null; // Lexical projection only; never evidence.
  if (!isTestSourcePath(path)) return "unknown";
  if (path.endsWith(".java")) return "java";
  if (/\.[jt]sx?$/.test(path)) return "ts";
  if (path.endsWith(".py")) return "python";
  if (path.endsWith(".rs")) return "rust";
  if (path.endsWith(".lua")) return "lua";
  if (path.endsWith(".cs")) return "csharp";
  if (/\.psm?1$/i.test(path)) return "powershell";
  return "unknown";
};

const matchingParenthesis = (code: string, open: number): number | null => {
  let depth = 1;
  for (let index = open + 1; index < code.length; index += 1) {
    if (code[index] === "(") depth += 1;
    if (code[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
};

/** What one projected line says about a runner invocation. `awaiting-title` is
 *  a call whose open parenthesis ends the line (`test(` with the title on the
 *  next line, as a formatter prints a long title): the line alone proves
 *  nothing, so the next non-blank added line of the same file decides it. */
type TypeScriptTestCallLine = "call" | "awaiting-title" | "none";

const typeScriptTestCallOf = (code: string): TypeScriptTestCallLine => {
  // `.skip` and `.todo` declare a test that does not run, so they are no evidence.
  const calls = /(?:^|\s)(?:it|test)(?:\.(?:each|for|concurrent|sequential|only|fails|prop))*\s*\(/g;
  let awaitingTitle = false;
  for (const match of code.matchAll(calls)) {
    const start = match.index ?? 0;
    const prefix = code.slice(0, start).trimEnd();
    // A declaration named `test` has the same local token shape as a call once
    // strings/comments are projected away. Its preceding `function` keyword is
    // the grammar distinction that prevents helper declarations becoming test
    // evidence.
    if (/\bfunction\s*\*?\s*$/.test(prefix)) continue;
    const open = start + match[0].lastIndexOf("(");
    const close = matchingParenthesis(code, open);
    // Evidence requires a complete call expression on this projected line.
    // A method declaration either opens its body after the parameters or adds
    // a return-type annotation (`test(): void {}` / interface overload `;`).
    // Runner callback blocks are nested inside the invocation's parentheses.
    if (close === null) {
      // Multiline runner callbacks commonly close on a later added line. Their
      // title literal is projected away, leaving a leading comma; an unfinished
      // method signature has no argument separator and proves no test call.
      const rest = code.slice(open + 1).trim();
      if (rest.startsWith(",")) return "call";
      if (rest === "") awaitingTitle = true;
      continue;
    }
    const suffix = code.slice(close + 1).trimStart();
    if (suffix.startsWith("{") || suffix.startsWith(":")) continue;
    return "call";
  }
  return awaitingTitle ? "awaiting-title" : "none";
};

/** A runner call left open by an earlier added line, waiting for its title. */
type RunnerCallCarry =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "awaiting-title"; path: string }>;

const IDLE_RUNNER_CALL: RunnerCallCarry = Object.freeze({ kind: "idle" });

/**
 * One added line of a TypeScript test source: how many runner calls it
 * completes, and what it leaves open for the next line (pure).
 *
 * An open call is a runner invocation when the next non-blank added line of
 * the same file, with no context line or hunk header between, opens with the
 * separator a projected title literal leaves behind. Blank lines (including
 * comment-only lines, projected empty) keep it waiting; any other line decides
 * it. A method signature continues with a parameter (`a: string,`) and an
 * unrelated line with anything else, so neither becomes evidence.
 */
const stepTypeScriptRunnerCalls = (
  carry: RunnerCallCarry,
  path: string,
  line: AddedExecutableLine,
): Readonly<{ calls: number; carry: RunnerCallCarry }> => {
  const pending = carry.kind === "awaiting-title" && carry.path === path && line.followsAdded;
  if (pending && line.code.trim() === "") return { calls: 0, carry };
  const completed = pending && line.code.trimStart().startsWith(",") ? 1 : 0;
  const call = typeScriptTestCallOf(line.code);
  return {
    calls: completed + (call === "call" ? 1 : 0),
    carry: call === "awaiting-title" ? Object.freeze({ kind: "awaiting-title", path }) : IDLE_RUNNER_CALL,
  };
};

/** Whether projected Java code applies an annotation `names` holds. */
const appliesAnnotationIn = (code: string, names: ReadonlySet<string>): boolean =>
  annotationNamesIn(code).some((name) => names.has(name));

/**
 * A Rust test attribute: `#[test]` and every path ending in `test`
 * (`#[tokio::test]`, `#[async_std::test]`, `#[test_log::test]`), and the
 * test-defining attribute macros of rstest, test-case, quickcheck and
 * wasm-bindgen-test. `#[cfg(test)]` declares none.
 */
const RUST_TEST_ATTRIBUTE =
  /#\[\s*(?:[A-Za-z_]\w*\s*::\s*)*(?:test|rstest|test_case|quickcheck|wasm_bindgen_test)\b/;

/** A Lua function declaration (`function eq(`, `function M.truthy(`) names a function; it neither declares a test nor asserts. */
const LUA_FUNCTION_DECLARATION = /\bfunction\s+[\w.:]+\s*\(/g;
/** A busted or plenary runner call, `it(` or its aliases `test(` and `spec(`; `pending(` declares a test that does not run. */
const LUA_RUNNER_CALL = /(?<![\w.:])(?:it|test|spec)\s*\(/g;
/** A mini.test case, `T["name"] = function(`: its title projected away, it reads `T[] = function(`. */
const LUA_MINI_TEST_CASE = /\w(?:\s*\[\s*\])+\s*=\s*function\s*\(/g;
/** A luaunit test function, global (`function test_x(`) or on a suite (`function TestSuite:testX(`); a `local` one is never collected. */
const LUA_LUAUNIT_TEST = /(?<!\blocal\s+)\bfunction\s+(?:Test\w*[.:])?[Tt]est\w*\s*\(/g;

/** Projected Lua code with each function declaration's name dropped, so a helper named `it` or `eq` reads as an anonymous function. */
const withoutLuaFunctionNames = (code: string): string => code.replace(LUA_FUNCTION_DECLARATION, "function(");

const matchCount = (code: string, pattern: RegExp): number => code.match(pattern)?.length ?? 0;

/** The Lua test declarations on one projected line: runner calls, mini.test cases and luaunit test functions. */
const luaTestDeclarations = (code: string): number =>
  matchCount(withoutLuaFunctionNames(code), LUA_RUNNER_CALL) +
  matchCount(code, LUA_MINI_TEST_CASE) +
  matchCount(code, LUA_LUAUNIT_TEST);

const NO_FILES: ReadonlySet<string> = Object.freeze(new Set<string>());

/** The added lines of every file but those in `excluded`; a line of an unattributable entry is kept, as every count drops it anyway. */
const linesOutside = (diffContent: string, excluded: ReadonlySet<string>): readonly AddedExecutableLine[] => {
  const { lines } = executableAddedLines(diffContent);
  return excluded.size === 0 ? lines : lines.filter(({ path }) => path === null || !excluded.has(path));
};

/**
 * Heuristically count added executable test declarations in a diff string
 * (pure): the source-text rule for new tests (ADR-0112). A Java line counts
 * when it applies an annotation `jvmTestAnnotations` names, by default every
 * built-in JUnit Platform and jqwik one; the caller widens it with the
 * repository's own meta-annotations (`testDefiningJvmAnnotations`). The added
 * lines of a file in `decidedByRun` are not read: a run decided it (ADR-0118).
 */
export function countNewTests(
  diffContent: string,
  jvmTestAnnotations: ReadonlySet<string> = JVM_TEST_ANNOTATIONS,
  decidedByRun: ReadonlySet<string> = NO_FILES,
): TestCount {
  const lines = linesOutside(diffContent, decidedByRun);
  let java = 0;
  let ts = 0;
  let python = 0;
  let rust = 0;
  let lua = 0;
  let csharp = 0;
  let powershell = 0;
  let runnerCall = IDLE_RUNNER_CALL;

  for (const line of lines) {
    const { path, code } = line;
    const language = languageOfTestSource(path);
    const step = isAttributedPath(path) && language === "ts"
      ? stepTypeScriptRunnerCalls(runnerCall, path, line)
      : { calls: 0, carry: IDLE_RUNNER_CALL };
    runnerCall = step.carry;
    ts += step.calls;
    if (!isAttributedPath(path)) continue;
    if (language === "java" && appliesAnnotationIn(code, jvmTestAnnotations)) java++;
    // Python test classes are only collection containers; executable evidence
    // is a test_* function or method. Counting the class declaration itself
    // accepts an empty helper-only class that pytest collects as zero tests.
    if (language === "python" && /\bdef\s+test_/.test(code)) python++;
    if (language === "rust" && RUST_TEST_ATTRIBUTE.test(code)) rust++;
    if (language === "lua") lua += luaTestDeclarations(code);
    if (language === "csharp") csharp += csharpTestDeclarations(code);
    if (language === "powershell") powershell += pesterTestDeclarations(code);
  }

  return {
    java, ts, python, rust, lua, csharp, powershell,
    total: java + ts + python + rust + lua + csharp + powershell,
  };
}

/** The simple names of every annotation an added Java test-source line applies, outside `decidedByRun` (pure). */
export function addedJvmAnnotationNames(diffContent: string, decidedByRun: ReadonlySet<string> = NO_FILES): ReadonlySet<string> {
  return new Set(linesOutside(diffContent, decidedByRun)
    .filter(({ path }) => languageOfTestSource(path) === "java")
    .flatMap(({ code }) => annotationNamesIn(code)));
}

declare const CREATED_FILE: unique symbol;

/**
 * A file a diff creates: its entry's old side is `/dev/null`, so the diff's
 * old side holds no testcase of it. Minted only by `createdDiffFiles`, so a
 * path read from anywhere else cannot be passed where a created file is owed.
 */
export type CreatedFile = string & { readonly [CREATED_FILE]: true };

/** The files a diff creates, in diff order (pure). */
export function createdDiffFiles(diffContent: string): readonly CreatedFile[] {
  return executableAddedLines(diffContent).createdFiles;
}

declare const MODIFIED_FILE: unique symbol;

/**
 * A file a diff changes in place: its entry's old and new sides are both
 * files, and it has a hunk. Minted only by `modifiedDiffFiles`, so a path read
 * from anywhere else cannot be passed where a modified file is owed (ADR-0118).
 */
export type ModifiedFile = string & { readonly [MODIFIED_FILE]: true };

/** The files a diff changes in place, in diff order, each once (pure). */
export function modifiedDiffFiles(diffContent: string): readonly ModifiedFile[] {
  return Object.freeze([...new Set(executableAddedLines(diffContent).modifiedFiles)]);
}

type AssertionQuote = "'" | '"' | "`" | "'''" | '"""' | null;
type JsxAttributeQuote = "'" | '"' | null;

type AssertionLexicalState = Readonly<{
  blockCommentDepth: number;
  quote: AssertionQuote;
  rustRawStringHashes: number | null;
  jsxDepth: number;
  jsxInTag: boolean;
  jsxTagClosing: boolean;
  jsxAttributeQuote: JsxAttributeQuote;
  jsxExpressionDepth: number;
  jsxExpressionOwnerDepth: number;
  /** The level (count of `=`) of the Lua long bracket (`[==[ … ]==]`, a long string or a `--[[` long comment) still open. */
  luaLongBracketLevel: number | null;
  csharp: CSharpLexicalState;
  powershell: PowerShellLexicalState;
}>;

const INITIAL_ASSERTION_STATE: AssertionLexicalState = Object.freeze({
  blockCommentDepth: 0,
  quote: null,
  rustRawStringHashes: null,
  jsxDepth: 0,
  jsxInTag: false,
  jsxTagClosing: false,
  jsxAttributeQuote: null,
  jsxExpressionDepth: 0,
  jsxExpressionOwnerDepth: 0,
  luaLongBracketLevel: null,
  csharp: CSHARP_CODE,
  powershell: POWERSHELL_CODE,
});

const isTripleQuote = (quote: AssertionQuote): quote is "'''" | '"""' =>
  quote === "'''" || quote === '"""';

const isEscapedAt = (line: string, index: number): boolean => {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
};

const nonWhitespaceBefore = (line: string, index: number): string | null => {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (!/\s/.test(line[cursor])) return line[cursor];
  }
  return null;
};

const nonWhitespaceAfter = (line: string, index: number): string | null => {
  for (let cursor = index + 1; cursor < line.length; cursor += 1) {
    if (!/\s/.test(line[cursor])) return line[cursor];
  }
  return null;
};

/** Find the closing `>` of a TS generic list, ignoring nested generics and quoted type literals. */
const matchingGenericClose = (line: string, index: number): number | null => {
  let depth = 1;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let cursor = index + 1; cursor < line.length; cursor += 1) {
    const char = line[cursor];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
    } else if (char === "<") {
      depth += 1;
    } else if (char === ">" && line[cursor - 1] !== "=") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return null;
};

/** Detect a TSX generic-arrow prefix without treating it as a root JSX tag. */
const beginsTsxGenericParameters = (line: string, index: number): boolean => {
  const close = matchingGenericClose(line, index);
  const candidate = line.slice(index + 1, close ?? undefined);
  if (!/^[A-Za-z_$][\w$]*(?:\s+extends\b|\s*=|\s*,)/.test(candidate)) return false;
  return close === null || nonWhitespaceAfter(line, close) === "(";
};

/** A root TSX tag can only begin where an expression may begin, never at an operator's `>`. */
const beginsRootJsxTag = (line: string, index: number, projectedCode: string): boolean => {
  if (line[index] !== "<" || beginsTsxGenericParameters(line, index)) return false;
  const next = nonWhitespaceAfter(line, index);
  if (next === null || !/[A-Za-z_$>]/.test(next)) return false;
  const previous = nonWhitespaceBefore(line, index);
  return previous === null || /[=([{,:;!?]|>/.test(previous) ||
    /(?:^|\W)(?:return|yield)\s*$/.test(projectedCode.trimEnd());
};

const followsControlFlowCondition = (code: string): boolean => {
  const trimmed = code.trimEnd();
  if (!trimmed.endsWith(")")) return false;
  let depth = 0;
  for (let cursor = trimmed.length - 1; cursor >= 0; cursor -= 1) {
    const char = trimmed[cursor];
    if (char === ")") depth += 1;
    else if (char === "(") {
      depth -= 1;
      if (depth === 0) {
        return /(?:^|\W)(?:if|while|for)\s*$/.test(trimmed.slice(0, cursor));
      }
    }
  }
  return false;
};

const canBeginRegexLiteral = (code: string): boolean => {
  const trimmed = code.trimEnd();
  if (trimmed === "" || /[([{,:;=!?&|+*%^~<>}\-]$/.test(trimmed)) return true;
  if (followsControlFlowCondition(trimmed)) return true;
  return /(?:^|\s)(?:return|case|throw|else|do|yield|await|typeof|instanceof|in|of|delete|void|new)$/.test(trimmed);
};

const beginsRustRawString = (line: string, index: number): Readonly<{ length: number; hashes: number }> | null => {
  if (index > 0 && /[A-Za-z0-9_]/.test(line[index - 1])) return null;
  const match = /^(?:br|rb|r)(#*)"/.exec(line.slice(index));
  return match === null ? null : Object.freeze({ length: match[0].length, hashes: match[1].length });
};

/** The `=` count of a Lua long bracket opening (`[[`, `[==[`) at `index`, or null. */
const luaLongBracketOpening = (line: string, index: number): number | null => {
  const match = /^\[(=*)\[/.exec(line.slice(index));
  return match === null ? null : match[1].length;
};

/**
 * Project one Lua line: `--` line comments, `--[==[ … ]==]` long comments and
 * `[==[ … ]==]` long strings (both may span lines) and short strings are
 * dropped. Lua has no C-style block or `//` comment, backtick or triple quote,
 * so the C-family rules of `assertionCodeLine` would misread `a // b` (floor
 * division).
 */
function luaCodeLine(
  line: string,
  initial: AssertionLexicalState,
): Readonly<{ code: string; state: AssertionLexicalState }> {
  let longBracketLevel = initial.luaLongBracketLevel;
  let quote = initial.quote;
  let escaped = false;
  let code = "";

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (longBracketLevel !== null) {
      const closing = `]${"=".repeat(longBracketLevel)}]`;
      const end = line.indexOf(closing, index);
      if (end === -1) break;
      longBracketLevel = null;
      index = end + closing.length - 1;
      continue;
    }
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "-" && line[index + 1] === "-") {
      const level = luaLongBracketOpening(line, index + 2);
      if (level === null) break;
      longBracketLevel = level;
      index += 2 + level + 1;
      continue;
    }
    const level = luaLongBracketOpening(line, index);
    if (level !== null) {
      longBracketLevel = level;
      index += level + 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    code += char;
  }
  // A short string ends at the physical line unless a trailing `\` continues it.
  if (quote !== null && !escaped) quote = null;
  return Object.freeze({ code, state: Object.freeze({ ...initial, quote, luaLongBracketLevel: longBracketLevel }) });
}

/** Project executable code while retaining language lexical and TSX structure across lines. */
function assertionCodeLine(
  line: string,
  initial: AssertionLexicalState,
  path: string | null,
): Readonly<{ code: string; state: AssertionLexicalState }> {
  const language = languageOfTestSource(path);
  if (language === "lua") return luaCodeLine(line, initial);
  if (language === "csharp") {
    const { code, state } = csharpCodeLine(line, initial.csharp);
    return Object.freeze({ code, state: Object.freeze({ ...initial, csharp: state }) });
  }
  if (language === "powershell") {
    const { code, state } = powershellCodeLine(line, initial.powershell);
    return Object.freeze({ code, state: Object.freeze({ ...initial, powershell: state }) });
  }
  let blockCommentDepth = initial.blockCommentDepth;
  let quote = initial.quote;
  let rustRawStringHashes = initial.rustRawStringHashes;
  let regexLiteral = false;
  let regexCharacterClass = false;
  let jsxDepth = initial.jsxDepth;
  let jsxInTag = initial.jsxInTag;
  let jsxTagClosing = initial.jsxTagClosing;
  let jsxAttributeQuote = initial.jsxAttributeQuote;
  let jsxExpressionDepth = initial.jsxExpressionDepth;
  let jsxExpressionOwnerDepth = initial.jsxExpressionOwnerDepth;
  let escaped = false;
  let code = "";
  const isTsx = path !== null && /\.[jt]sx$/.test(path);

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];
    const inJsxStructure = isTsx && jsxDepth > 0 &&
      (jsxExpressionDepth === 0 || jsxDepth > jsxExpressionOwnerDepth);

    if (inJsxStructure) {
      if (jsxInTag) {
        if (jsxAttributeQuote !== null) {
          if (char === jsxAttributeQuote) jsxAttributeQuote = null;
          continue;
        }
        if (char === "'" || char === '"') {
          jsxAttributeQuote = char;
          continue;
        }
        if (char === "{") {
          jsxExpressionDepth = 1;
          jsxExpressionOwnerDepth = jsxDepth;
          code += char;
          continue;
        }
        if (char === ">") {
          const selfClosing = nonWhitespaceBefore(line, index) === "/";
          if (jsxTagClosing || selfClosing) jsxDepth = Math.max(0, jsxDepth - 1);
          jsxInTag = false;
          jsxTagClosing = false;
        }
        continue;
      }
      if (char === "{") {
        jsxExpressionDepth = 1;
        jsxExpressionOwnerDepth = jsxDepth;
        code += char;
        continue;
      }
      if (char === "<") {
        jsxTagClosing = nonWhitespaceAfter(line, index) === "/";
        if (!jsxTagClosing) jsxDepth += 1;
        jsxInTag = true;
      }
      continue;
    }

    if (regexLiteral) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "[") {
        regexCharacterClass = true;
      } else if (char === "]") {
        regexCharacterClass = false;
      } else if (char === "/" && !regexCharacterClass) {
        regexLiteral = false;
      }
      continue;
    }
    if (rustRawStringHashes !== null) {
      const closing = `"${"#".repeat(rustRawStringHashes)}`;
      if (line.startsWith(closing, index)) {
        rustRawStringHashes = null;
        index += closing.length - 1;
      }
      continue;
    }
    if (blockCommentDepth > 0) {
      if (char === "/" && next === "*" && (language === "rust" || language === null)) {
        blockCommentDepth += 1;
        index += 1;
      } else if (char === "*" && next === "/") {
        blockCommentDepth -= 1;
        index += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (isTripleQuote(quote)) {
        if (line.startsWith(quote, index) && !isEscapedAt(line, index)) {
          quote = null;
          index += 2;
        }
      } else if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      blockCommentDepth = 1;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") break;
    if ((language === "ts" || language === null) && char === "/" && canBeginRegexLiteral(code)) {
      regexLiteral = true;
      regexCharacterClass = false;
      continue;
    }
    if (language === "python" && char === "#") break;
    if (language === null && char === "#" && next !== "[") break;
    const triple = line.slice(index, index + 3);
    if (triple === "'''" || triple === '"""') {
      quote = triple;
      index += 2;
      continue;
    }
    if (language === "rust" || language === null) {
      const rawString = beginsRustRawString(line, index);
      if (rawString !== null) {
        rustRawStringHashes = rawString.hashes;
        index += rawString.length - 1;
        continue;
      }
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (isTsx && beginsRootJsxTag(line, index, code)) {
      jsxDepth += 1;
      jsxInTag = true;
      jsxTagClosing = false;
      continue;
    }
    if (isTsx && jsxExpressionDepth > 0) {
      if (char === "{") jsxExpressionDepth += 1;
      if (char === "}") jsxExpressionDepth -= 1;
    }
    code += char;
  }
  // Rust ordinary and byte strings may cross physical lines. A trailing
  // backslash continues ordinary strings in JS/TS and Python; otherwise
  // non-Rust ordinary quotes terminate at the physical line.
  const continuedOrdinaryQuote = escaped &&
    (language === "ts" || language === "python" || language === null);
  if (quote === "'" && !continuedOrdinaryQuote) quote = null;
  if (quote === '"' && language !== "rust" && !continuedOrdinaryQuote) quote = null;
  const state = Object.freeze({
    ...initial,
    blockCommentDepth,
    quote,
    rustRawStringHashes,
    jsxDepth,
    jsxInTag,
    jsxTagClosing,
    jsxAttributeQuote,
    jsxExpressionDepth,
    jsxExpressionOwnerDepth,
  });
  return Object.freeze({ code, state });
}

/** Project path-bound added executable code from complete-postimage patch bytes.
 *
 *  `unattributableFiles` counts diff entries whose header pair could not be
 *  parsed — malformed patch paths, and Git's C-quoted paths whose decoded
 *  bytes are not valid UTF-8. Their added lines are dropped from every count
 *  (fail-closed: nothing is fabricated), and the count lets consumers
 *  distinguish "no test declarations found" from "test evidence could not be
 *  projected" instead of publishing the first as a lie about the second. */
function executableAddedLines(diffContent: string): Readonly<{
  lines: readonly AddedExecutableLine[];
  unattributableFiles: number;
  /** Attributable entries whose old side is `/dev/null`, in diff order. */
  createdFiles: readonly CreatedFile[];
  /** Attributable entries whose old and new sides are both files, in diff order. */
  modifiedFiles: readonly ModifiedFile[];
}> {
  let entry: DiffEntryScanState = Object.freeze({ kind: "outside" });
  const lines: AddedExecutableLine[] = [];
  const createdFiles: CreatedFile[] = [];
  const modifiedFiles: ModifiedFile[] = [];
  // Removed lines are not in the postimage, so they neither break nor make
  // adjacency between added lines.
  let previousWasAdded = false;
  let unattributableFiles = 0;
  const invalidate = (): DiffEntryScanState => {
    unattributableFiles += 1;
    return Object.freeze({ kind: "invalid" });
  };
  for (const diffLine of diffContent.split("\n")) {
    if (diffLine.startsWith("diff --git ")) {
      entry = Object.freeze({ kind: "prelude-old" });
      previousWasAdded = false;
      continue;
    }
    if (entry.kind === "outside" || entry.kind === "invalid") continue;

    if (entry.kind === "prelude-old") {
      if (diffLine.startsWith("--- ")) {
        const old = parseGitPatchPath(diffLine.slice(4), "a/");
        entry = old === null
          ? invalidate()
          : Object.freeze({ kind: "prelude-new", created: old.kind === "null" });
      } else if (diffLine.startsWith("+++ ") || diffLine.startsWith("@@")) {
        entry = invalidate();
      }
      continue;
    }

    if (entry.kind === "prelude-new") {
      if (!diffLine.startsWith("+++ ")) {
        entry = invalidate();
        continue;
      }
      const parsed = parseGitPatchPath(diffLine.slice(4), "b/");
      entry = parsed === null
        ? invalidate()
        : Object.freeze({ kind: "prelude-hunk", path: parsed.kind === "file" ? parsed.path : null, created: entry.created });
      continue;
    }

    if (entry.kind === "prelude-hunk") {
      if (!isHunkHeader(diffLine)) {
        entry = invalidate();
        continue;
      }
      if (entry.created && entry.path !== null) createdFiles.push(entry.path as CreatedFile);
      if (!entry.created && entry.path !== null) modifiedFiles.push(entry.path as ModifiedFile);
      entry = Object.freeze({ kind: "hunk", path: entry.path, lexical: INITIAL_ASSERTION_STATE });
      continue;
    }

    if (isHunkHeader(diffLine)) {
      previousWasAdded = false;
      continue;
    }
    // Lexical state follows the complete postimage: removed lines do not exist
    // there, and each file boundary above starts an independent token stream.
    const isSourceLine = diffLine.startsWith("+") || diffLine.startsWith(" ");
    if (!isSourceLine) continue;
    const parsed = assertionCodeLine(diffLine.slice(1), entry.lexical, entry.path);
    entry = Object.freeze({ ...entry, lexical: parsed.state });
    const added = diffLine.startsWith("+");
    if (added) {
      lines.push(Object.freeze({ path: entry.path, code: parsed.code, followsAdded: previousWasAdded }));
    }
    previousWasAdded = added;
  }
  return Object.freeze({
    lines: Object.freeze(lines),
    unattributableFiles,
    createdFiles: Object.freeze(createdFiles),
    modifiedFiles: Object.freeze(modifiedFiles),
  });
}

/** Modified files whose Git patch headers could not be parsed (malformed or
 *  undecodable paths), so their added lines reach no count. The count is
 *  bounded evidence ABOUT evidence: it names a projection gap without ever
 *  asserting what the dropped files did or did not contain. */
export function countUnattributableDiffFiles(diffContent: string): number {
  return executableAddedLines(diffContent).unattributableFiles;
}

/** A JUnit, AssertJ or Hamcrest check (`assert…(`), a Mockito or BDD
 *  verification (`verify…(`, `then(`), `fail(`, or a Java `assert` statement. */
const JAVA_ASSERTION = /\b(?:assert\w*|verify\w*|fail|then)\s*\(|\bassert\s+[^\s=(]/;
/** `expect(`/`expectTypeOf(`, chai's `.should`, and `assert(`/`assert.x(`, which covers node:assert and `fc.assert(`. */
const TYPESCRIPT_ASSERTION = /\bexpect(?:TypeOf)?\s*\(|\.should\b|\bassert(?:\.\w+)?\s*\(/;
const PYTHON_ASSERTION = /(assert\w*\(|assert [^=]|self\.assert|pytest\.raises)/;
/** Every assertion macro: `assert!`, `assert_eq!`, `assert_matches!`, proptest's `prop_assert…!`. */
const RUST_ASSERTION = /assert\w*!/;
/**
 * `assert(` and luassert's `assert.are.same(`/`assert.is_true(` (busted,
 * plenary), luaunit's `assert_equal(`, mini.test's `expect.equality(`, and the
 * Neovim-ecosystem helpers `eq(`, `neq(` and `truthy(`. A property runner such
 * as `property(n, gen, prop)` is not a check itself: its body's assertions are.
 */
const LUA_ASSERTION = /\b(?:assert[\w.:]*|expect[\w.:]*|eq|neq|truthy)\s*\(/;
/** The jqwik annotations whose method may return its check as a boolean. */
const JQWIK_CHECK_ANNOTATIONS: ReadonlySet<string> = Object.freeze(new Set(["Property", "Example"]));
const BOOLEAN_METHOD_DECLARATION = /\b(?:boolean|Boolean)\s+[A-Za-z_$][\w$]*\s*\(/;
const METHOD_DECLARATION = /\b[A-Za-z_$][\w$<>,[\]]*\s+[A-Za-z_$][\w$]*\s*\(/;

/** How a language whose property tests may return their check asserts: by a statement, or by a property method of a checked type. */
type ReturnedCheckRule = Readonly<{
  asserts: (code: string) => boolean;
  appliesProperty: (code: string) => boolean;
  checkMethod: RegExp;
}>;

const RETURNED_CHECK_RULES: Readonly<Record<"java" | "csharp", ReturnedCheckRule>> = Object.freeze({
  java: Object.freeze({
    asserts: (code: string) => JAVA_ASSERTION.test(code),
    appliesProperty: (code: string) => appliesAnnotationIn(code, JQWIK_CHECK_ANNOTATIONS),
    checkMethod: BOOLEAN_METHOD_DECLARATION,
  }),
  csharp: Object.freeze({ asserts: assertsInCSharp, appliesProperty: appliesCSharpProperty, checkMethod: CSHARP_CHECK_METHOD }),
});

/**
 * Count executable assertions in added diff lines (pure), at most one per
 * line. A jqwik `@Property` or `@Example` method declared to return `boolean`
 * is itself a check: jqwik fails the try that returns false. So is an FsCheck
 * `[Property]` method that returns `bool` or `Property`. Its declaration
 * counts once, on the annotation's line or the first declaration after it.
 */
export function countAssertions(diffContent: string): number {
  let count = 0;
  let propertyAnnotatedIn: string | null = null;

  for (const { path, code } of executableAddedLines(diffContent).lines) {
    if (!isAttributedPath(path)) continue;
    const language = languageOfTestSource(path);
    if (language === "java" || language === "csharp") {
      const rule = RETURNED_CHECK_RULES[language];
      // Annotated: inferring them through the loop's own assignment below is circular (TS7022).
      const property: boolean = rule.appliesProperty(code) || propertyAnnotatedIn === path;
      const returnsCheck: boolean = property && rule.checkMethod.test(code);
      propertyAnnotatedIn = property && !returnsCheck && !METHOD_DECLARATION.test(code) ? path : null;
      if (returnsCheck || rule.asserts(code)) count++;
      continue;
    }
    propertyAnnotatedIn = null;
    if (language === "ts" && TYPESCRIPT_ASSERTION.test(code)) count++;
    if (language === "python" && PYTHON_ASSERTION.test(code)) count++;
    if (language === "rust" && RUST_ASSERTION.test(code)) count++;
    if (language === "lua" && LUA_ASSERTION.test(withoutLuaFunctionNames(code))) count++;
    if (language === "powershell" && assertsInPester(code)) count++;
  }

  return count;
}
