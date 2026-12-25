/**
 * The assignments of a simple command: `NAME=value`, `NAME+=value` and
 * `NAME[subscript]=value`, before the command's name (its environment prefix),
 * alone, or as an argument of `declare` and its like. Every reader that asks
 * where a command starts or what it binds asks here, so the recorder and the
 * guards name the same command.
 *
 * Pure. Reads a segment's text or its words; the walk that reads whole command
 * lines (core/shell-line-lexer) has its own rule for where a subscript opens.
 */

import { CONTINUE, halt, scanUnquoted } from "./shell-quoting";

/** One assignment as written. */
export type AssignmentWord = Readonly<{
  name: string;
  value: string;
  /** Is `value` all the name then holds? Not after `+=`, nor for one element of an array. */
  whole: boolean;
}>;

/** A name, and the operator right behind it or behind its subscript. */
const ASSIGNED_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const ASSIGNS = /^\+?=/;

/** An assignment's name, subscript and operator, as the source of a pattern
 *  for text that is searched and not read: its subscript holds no `]`. */
export const ASSIGNMENT_PATTERN = String.raw`[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=`;

/** The end of an assignment whose subscript a cut went through (`1]=x` of `a[0 ; 1]=x`). */
const SUBSCRIPT_END = /^[^=\]]*\]\+?=/;
/** The first word of an assignment whose subscript holds a blank (`a[0` of `a[0 1]=x`). */
const OPEN_SUBSCRIPT = /^[A-Za-z_][A-Za-z0-9_]*\[[^\]]*$/;

/** The index past the subscript that opens at `text[at]`, or null when it does not close. */
function pastSubscript(text: string, at: number): number | null {
  let depth = 0;
  const close = scanUnquoted<number>(text, at, (char, index) => {
    if (char === "[") depth++;
    if (char === "]") depth--;
    return depth === 0 ? halt(index) : CONTINUE;
  });
  return close === null ? null : close + 1;
}

/** The assignment `text` starts with, and where its value starts, or null. */
function assignmentHead(text: string): Readonly<{ name: string; valueStart: number; whole: boolean }> | null {
  const name = ASSIGNED_NAME.exec(text)?.[0];
  if (name === undefined) return null;
  const operatorAt = text[name.length] === "[" ? pastSubscript(text, name.length) : name.length;
  if (operatorAt === null) return null;
  const operator = ASSIGNS.exec(text.slice(operatorAt, operatorAt + 2))?.[0];
  if (operator === undefined) return null;
  return { name, valueStart: operatorAt + operator.length, whole: operator === "=" && operatorAt === name.length };
}

/** `word` read as an assignment, or null when it is none. */
export function assignmentWord(word: string): AssignmentWord | null {
  const head = assignmentHead(word);
  return head === null ? null : { name: head.name, value: word.slice(head.valueStart), whole: head.whole };
}

/** The assignments a simple command starts with, and the command after them. */
export function assignmentPrefix(segment: string): Readonly<{ assignments: readonly AssignmentWord[]; rest: string }> {
  const assignments: AssignmentWord[] = [];
  let rest = segment;
  for (let head = assignmentHead(rest); head !== null; head = assignmentHead(rest)) {
    const { name, valueStart, whole } = head;
    const valueEnd = scanUnquoted<number>(rest, valueStart, (char, index) =>
      /\s/.test(char) ? halt(index) : CONTINUE) ?? rest.length;
    assignments.push({ name, value: rest.slice(valueStart, valueEnd), whole });
    rest = rest.slice(valueEnd).trimStart();
  }
  return { assignments, rest };
}

/** The index after the assignment that starts at `words[at]`, or null when none
 *  does. A segment's cut may have gone through a subscript, whose end is then
 *  the first word. */
export function pastAssignment(words: readonly string[], at: number): number | null {
  const word = words[at] ?? "";
  if (assignmentWord(word) !== null || SUBSCRIPT_END.test(word)) return at + 1;
  if (!OPEN_SUBSCRIPT.test(word)) return null;
  const end = words.findIndex((later, index) => index > at && /^[^\]]*\]\+?=/.test(later));
  return end === -1 ? null : end + 1;
}
