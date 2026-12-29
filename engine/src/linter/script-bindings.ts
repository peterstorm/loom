/**
 * Where a script binds a plain name, and where that name is visible, read from
 * text: the first declarator of each `const` / `let` / `var`, and the
 * parameters of each function. Names bound by a destructuring pattern, by an
 * import and by a later declarator of one list are not seen.
 *
 * Pure: the text in, bindings out.
 */

import {
  blockEnd,
  closeOf,
  countBefore,
  expressionFrom,
  isWordChar,
  matchAt,
  nameBefore,
  scan,
  significantBefore,
  significantFrom,
  statementEnd,
  wordEndingAt,
  wordStart,
  type Extent,
  type ScriptText,
} from "./script-text";

export type Binding = Readonly<{
  name: string;
  at: number;
  /** The stretch the name is visible in. */
  scope: Extent;
  /** Where the statements that share the name's own function level sit: the
   *  offset of the enclosing `{` (-1 at the top level), or — for a parameter
   *  of an arrow that returns an expression — of that expression. */
  home: number;
}>;

const DECLARED = /(?<![\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const PARAMETER_NAME = /^\s*(?:(?:public|private|protected|readonly|override)\s+)*(?:\.\.\.)?([A-Za-z_$][\w$]*)/;
/** Words before a `(` that is a statement's head, never a parameter list: the block after it is no function's. */
export const STATEMENT_HEADS: ReadonlySet<string> = new Set(["if", "while", "for", "switch", "catch", "with", "await"]);
/** `of rows)` after a loop's name. */
const LOOPED_OVER = /\s+of\s+([A-Za-z_$][\w$]*)\s*\)/y;

/** The offset where a function's body starts after the parameter list closing at `close`, or null when no function follows it. */
export function functionBody(text: ScriptText, close: number): number | null {
  const { code } = text;
  const opensBody = (at: number): boolean => {
    const before = significantBefore(code, at);
    return code[at] === "{" && (isWordChar(code[before]) || ">]})".includes(code.charAt(before)));
  };
  // Angle brackets are no brackets to `scan`: a comma or a `{` between type arguments does not end the return type.
  let typeArguments = 0;
  const endsType = (at: number): boolean => {
    if (code[at] === "<") typeArguments += 1;
    if (code[at] === ">" && code[at - 1] !== "=") typeArguments -= 1;
    return typeArguments <= 0 && (code.startsWith("=>", at) || code[at] === "," || opensBody(at));
  };
  const next = significantFrom(code, close + 1);
  const at = code[next] === ":" ? scan(text, next + 1, endsType) : next;
  if (code.startsWith("=>", at)) return expressionFrom(text, at + 2);
  return code[at] === "{" ? at : null;
}

/** The end of a function's body starting at `body`: its block, or the expression an arrow returns. */
const bodyEnd = (text: ScriptText, body: number): number =>
  text.code[body] === "{" ? closeOf(text, body) : scan(text, body, (at) => text.code[at] === ",");

/** The parameters between the brackets of the list opening at `open`. */
function listedParameters(text: ScriptText, open: number, body: number): readonly Binding[] {
  const { code, partner } = text;
  const scope = { start: open, end: bodyEnd(text, body) };
  const bindings: Binding[] = [];
  let from = open + 1;
  while (from < partner[open]) {
    const name = PARAMETER_NAME.exec(code.slice(from, partner[open]));
    if (name !== null) bindings.push({ name: name[1], at: from + name[0].length - name[1].length, scope, home: body });
    from = scan(text, from, (at) => code[at] === ",") + 1;
  }
  return bindings;
}

/** The parameters of every function that lists them in parentheses. */
const parameterBindings = (text: ScriptText): readonly Binding[] =>
  [...text.code.matchAll(/\(/g)].flatMap(({ index: open }) => {
    if (text.partner[open] === -1 || STATEMENT_HEADS.has(wordEndingAt(text.code, significantBefore(text.code, open)))) return [];
    const body = functionBody(text, text.partner[open]);
    return body === null ? [] : listedParameters(text, open, body);
  });

/** Every parameter an arrow takes without parentheses. */
const bareParameterBindings = (text: ScriptText): readonly Binding[] =>
  [...text.code.matchAll(/=>/g)].flatMap(({ index: arrow }): readonly Binding[] => {
    const found = nameBefore(text.code, arrow);
    if (found === null) return [];
    const body = expressionFrom(text, arrow + 2);
    return [{ ...found, scope: { start: found.at, end: bodyEnd(text, body) }, home: body }];
  });

/** Every first declarator that binds a plain name; a loop's own name is visible in its loop. */
const declaredBindings = (text: ScriptText): readonly Binding[] =>
  [...text.code.matchAll(DECLARED)].map((found): Binding => {
    const at = found.index + found[0].length - found[1].length;
    const head = significantBefore(text.code, found.index);
    const end = text.code[head] === "(" ? statementEnd(text, closeOf(text, head) + 1) : blockEnd(text, at);
    return { name: found[1], at, scope: { start: at, end }, home: text.block[at] };
  });

/** Every binding of the file, in the order their scopes open. */
export const bindingsOf = (text: ScriptText): readonly Binding[] =>
  [...declaredBindings(text), ...parameterBindings(text), ...bareParameterBindings(text)]
    .sort((left, right) => left.scope.start - right.scope.start);

/**
 * The innermost of one name's `bindings` that `at` can see. They come in the
 * order their scopes open, so it is the last one opened by `at` and still open
 * there: a name bound in every function of a file is found without asking each.
 */
export function bindingAt(bindings: readonly Binding[], at: number): Binding | undefined {
  let index = countBefore(bindings, at + 1, ({ scope }) => scope.start) - 1;
  while (index >= 0 && at >= bindings[index].scope.end) index -= 1;
  return bindings[index];
}

/** The plain name of the collection this binding is one element of, and the method that hands it over: a loop's name (no
 *  method), or the first parameter of a callback handed to one (`rows.map((row) => …)`). Null for any other. */
export function collectionOf({ code }: ScriptText, { name, at }: Binding): Readonly<{ name: string; method: string | null }> | null {
  const looped = matchAt(LOOPED_OVER, code, at + name.length);
  if (looped !== null) return { name: looped[1], method: null };
  const list = significantBefore(code, at);
  const outer = significantBefore(code, list);
  const call = code[outer] === "(" ? outer : list;
  if (code[call] !== "(") return null;
  const method = significantBefore(code, call);
  const dot = isWordChar(code[method]) ? significantBefore(code, wordStart(code, method)) : -1;
  const collection = code[dot] === "." ? nameBefore(code, dot) : null;
  return collection === null ? null : { name: collection.name, method: wordEndingAt(code, method) };
}
