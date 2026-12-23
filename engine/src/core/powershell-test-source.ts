/**
 * What one line of a PowerShell test source says: its executable code, the
 * Pester tests it declares and the assertions it makes. The PowerShell half
 * of the source-text rule in `new-test-source-text.ts`, which owns the diff.
 *
 * Pure: a line and the lexical state before it arrive as values.
 */

type PowerShellQuote = "'" | '"';

/** What is still open at the end of a line. Every PowerShell string may span lines. */
export type PowerShellLexicalState =
  | Readonly<{ kind: "code" }>
  | Readonly<{ kind: "block-comment" }>
  | Readonly<{ kind: "string"; quote: PowerShellQuote }>
  /** `@"` or `@'` ending a line, closed only by `"@` or `'@` that begins one. */
  | Readonly<{ kind: "here-string"; quote: PowerShellQuote }>;

export const POWERSHELL_CODE: PowerShellLexicalState = Object.freeze({ kind: "code" });

/** The rest of a string through its closing quote: a doubled quote is text, and in `"…"` a backtick escapes. */
const STRING_REST: Readonly<Record<PowerShellQuote, RegExp>> = Object.freeze({
  "'": /^(?:[^']|'')*'(?!')/,
  '"': /^(?:[^"`]|`.|"")*"(?!")/,
});

/** The index after the end of the open comment or string, or null when it does not end on this line. */
function openTokenEnd(line: string, from: number, state: Exclude<PowerShellLexicalState, { kind: "code" }>): number | null {
  if (state.kind === "block-comment") {
    const end = line.indexOf("#>", from);
    return end === -1 ? null : end + 2;
  }
  if (state.kind === "here-string") return from === 0 && line.startsWith(`${state.quote}@`) ? 2 : null;
  const match = STRING_REST[state.quote].exec(line.slice(from));
  return match === null ? null : from + match[0].length;
}

/** The comment or string that opens at `index`, and how many characters open it. */
function openingToken(line: string, index: number): Readonly<{ state: PowerShellLexicalState; length: number }> | null {
  if (line.startsWith("<#", index)) return { state: Object.freeze({ kind: "block-comment" }), length: 2 };
  const hereString = /^@(['"])\s*$/.exec(line.slice(index));
  if (hereString !== null) {
    return { state: Object.freeze({ kind: "here-string", quote: hereString[1] as PowerShellQuote }), length: hereString[0].length };
  }
  const char = line[index];
  return char === "'" || char === '"' ? { state: Object.freeze({ kind: "string", quote: char }), length: 1 } : null;
}

/** A number sign opens a comment only where a token may begin; inside a word (a#b) it is text. */
const beginsLineComment = (line: string, index: number): boolean =>
  line[index] === "#" && (index === 0 || /[\s;(){}[\]|&,=]/.test(line[index - 1]));

/** Project one PowerShell line: comments and the contents of every string are dropped, an expandable string's expressions included. */
export function powershellCodeLine(
  line: string,
  initial: PowerShellLexicalState,
): Readonly<{ code: string; state: PowerShellLexicalState }> {
  let state = initial;
  let code = "";
  let index = 0;
  while (index < line.length) {
    if (state.kind !== "code") {
      const end = openTokenEnd(line, index, state);
      if (end === null) break;
      state = POWERSHELL_CODE;
      index = end;
      continue;
    }
    if (beginsLineComment(line, index)) break;
    const opening = openingToken(line, index);
    if (opening !== null) {
      state = opening.state;
      index += opening.length;
      continue;
    }
    // Outside a string a backtick escapes the next character, so `` `" `` opens no string.
    if (line[index] === "`") {
      index += 2;
      continue;
    }
    code += line[index];
    index += 1;
  }
  return Object.freeze({ code, state });
}

/** Pester's `It` where a command may begin, with its arguments up to the test's script block; `It = 1` is a hashtable key. */
const PESTER_IT = /(?:^|[;{(|])\s*It(?=\s|$)(?!\s*=)([^{;|]*)/gi;
/** `-Skip` and `-Pending` declare a test that does not run; `-Skip:$condition` may. */
const NOT_RUN = /\s-(?:Skip|Pending)(?![\w:])/i;

/** The Pester tests declared on one projected line. */
export const pesterTestDeclarations = (code: string): number =>
  [...code.matchAll(PESTER_IT)].filter(([, parameters]) => !NOT_RUN.test(parameters)).length;

/** Pester's Should in its three forms (Should -Be, version 6's Should-Be, version 3's Should Be) and any Assert command, as Assert-MockCalled. */
const PESTER_ASSERTION = /(?:^|[;{(|])\s*(?:Should(?:-\w|\s+-?\w)|Assert-\w)/i;

export const assertsInPester = (code: string): boolean => PESTER_ASSERTION.test(code);
