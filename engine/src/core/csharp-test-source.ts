/**
 * What one line of a C# test source says: its executable code, the test
 * attributes it applies and the assertions it makes. The C# half of the
 * source-text rule in `new-test-source-text.ts`, which owns the diff.
 *
 * Pure: a line and the lexical state before it arrive as values.
 */

/** What is still open at the end of a line. A regular string or character literal never is. */
export type CSharpLexicalState =
  | Readonly<{ kind: "code" }>
  | Readonly<{ kind: "block-comment" }>
  | Readonly<{ kind: "verbatim-string" }>
  /** `"""…"""`, closed by as many quotes as opened it. */
  | Readonly<{ kind: "raw-string"; quotes: number }>;

export const CSHARP_CODE: CSharpLexicalState = Object.freeze({ kind: "code" });

/** The index after the end of the open comment or string, or null when it does not end on this line. */
function openTokenEnd(line: string, from: number, state: Exclude<CSharpLexicalState, { kind: "code" }>): number | null {
  if (state.kind === "block-comment") {
    const end = line.indexOf("*/", from);
    return end === -1 ? null : end + 2;
  }
  // `""` is a quote inside a verbatim string, so only an unpaired one closes it.
  const closing = state.kind === "verbatim-string" ? /^(?:[^"]|"")*"(?!")/ : new RegExp(`^.*?"{${state.quotes},}`);
  const match = closing.exec(line.slice(from));
  return match === null ? null : from + match[0].length;
}

/** A string or character literal that ends on its own line, closed or not. */
const SINGLE_LINE_LITERAL = /^(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)/;

/**
 * Project one C# line: comments, preprocessor directives and the contents of
 * every literal are dropped. An interpolated string is dropped whole, its
 * expressions included.
 */
export function csharpCodeLine(
  line: string,
  initial: CSharpLexicalState,
): Readonly<{ code: string; state: CSharpLexicalState }> {
  let state = initial;
  let code = "";
  let index = 0;
  if (state.kind === "code" && /^\s*#/.test(line)) return Object.freeze({ code, state });
  while (index < line.length) {
    if (state.kind !== "code") {
      const end = openTokenEnd(line, index, state);
      if (end === null) break;
      state = CSHARP_CODE;
      index = end;
      continue;
    }
    if (line.startsWith("//", index)) break;
    if (line.startsWith("/*", index)) {
      state = Object.freeze({ kind: "block-comment" });
      index += 2;
      continue;
    }
    const quotes = /^"+/.exec(line.slice(index))?.[0].length ?? 0;
    if (quotes > 0 && /@\$*$/.test(code)) {
      state = Object.freeze({ kind: "verbatim-string" });
      index += 1;
      continue;
    }
    if (quotes >= 3) {
      state = Object.freeze({ kind: "raw-string", quotes });
      index += quotes;
      continue;
    }
    const literal = SINGLE_LINE_LITERAL.exec(line.slice(index));
    if (literal !== null) {
      index += literal[0].length;
      continue;
    }
    code += line[index];
    index += 1;
  }
  return Object.freeze({ code, state });
}

/** The attributes of one section, split at the commas outside every bracket, and the index after its `]`. */
function attributeSection(code: string, open: number): Readonly<{ attributes: readonly string[]; end: number }> {
  const attributes: string[] = [];
  let depth = 0;
  let start = open + 1;
  let index = start;
  for (; index < code.length; index += 1) {
    const char = code[index];
    if (depth === 0 && (char === "," || char === "]")) {
      attributes.push(code.slice(start, index));
      start = index + 1;
      if (char === "]") break;
    } else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
  }
  // The section may continue on the next line.
  if (index === code.length) attributes.push(code.slice(start));
  return { attributes, end: index + 1 };
}

/** Every attribute one projected line applies. An attribute section opens a declaration, so an indexer (`rows[Test]`) is none. */
function appliedAttributes(code: string): readonly string[] {
  const applied: string[] = [];
  let opensDeclaration = true;
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    if (char === "[" && opensDeclaration) {
      const { attributes, end } = attributeSection(code, index);
      applied.push(...attributes);
      index = end;
      continue;
    }
    if (!/\s/.test(char)) opensDeclaration = /[{};]/.test(char);
    index += 1;
  }
  return applied;
}

/** An attribute's simple name, without its target (`method:`), its namespace or its Attribute suffix. */
const attributeName = (attribute: string): string =>
  /^\s*(?:\w+\s*:(?!:)\s*)?(?:\w+\s*(?:\.|::)\s*)*(\w+)/.exec(attribute)?.[1].replace(/(?<=\w)Attribute$/, "") ?? "";

/**
 * The attributes a .NET runner discovers a test by. xUnit: `[Fact]`,
 * `[Theory]` and, by its naming convention, the attributes derived from them
 * (`[SkippableFact]`). FsCheck: `[Property]`. NUnit: `[Test]`, `[TestCase]`,
 * `[TestCaseSource]`. MSTest: `[TestMethod]`, `[DataTestMethod]`.
 */
const TEST_ATTRIBUTE = /^(?:\w*Fact|\w*Theory|Property|Test|TestCase|TestCaseSource|TestMethod|DataTestMethod)$/;

/** The test attributes on one projected line; one with a `Skip` reason declares a test that does not run. */
export const csharpTestDeclarations = (code: string): number =>
  appliedAttributes(code).filter((attribute) =>
    TEST_ATTRIBUTE.test(attributeName(attribute)) && !/\bSkip\s*=/.test(attribute)).length;

/** Whether a projected line applies FsCheck's `[Property]`, whose method may return its check. */
export const appliesCSharpProperty = (code: string): boolean =>
  appliedAttributes(code).some((attribute) => attributeName(attribute) === "Property");

/** A method that returns a check: `bool`, FsCheck's `Property`, or a task of `bool`. */
export const CSHARP_CHECK_METHOD = /\b(?:bool|Property|(?:Value)?Task\s*<\s*bool\s*>)\s+[A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\(/;

const CSHARP_ASSERTIONS: readonly RegExp[] = Object.freeze([
  // xUnit, NUnit and MSTest: `Assert.Equal(`, `Assert.Throws<E>(`, `CollectionAssert.AreEqual(`. A skip checks nothing.
  /\b\w*Assert\s*\.\s*(?!(?:Skip\w*|Ignore|Inconclusive|Pass)\b)[A-Za-z]\w*\s*[<(]/,
  // FluentAssertions `.Should()`, Shouldly `.ShouldBe(`.
  /\.\s*Should\w*\s*[<(]/,
  // Moq: `.Verify(x => …)`. A bare `.Verify(` may be a signature check.
  /\.\s*(?:Verify\s*\(\s*\w+\s*=>|(?:VerifyAll|VerifyNoOtherCalls)\s*\()/,
  // NSubstitute.
  /\.\s*(?:Received|DidNotReceive)(?:WithAnyArgs)?\s*\(/,
  // FsCheck run by hand: `.QuickCheckThrowOnFailure(`, `Check.QuickThrowOnFailure(`.
  /\bQuick(?:Check)?ThrowOnFailure\s*\(/,
]);

export const assertsInCSharp = (code: string): boolean => CSHARP_ASSERTIONS.some((assertion) => assertion.test(code));
