/**
 * Whether a file's text is well-formed in the language its path names
 * (loom#376): what an operator Contract Revision asks before it freezes the
 * bytes it was given.
 *
 * Syntax only, by design. A revised types file may well leave its claimants'
 * code not compiling until they are revised too, so a failed compile proves
 * nothing about the frozen file. A syntax error does: no other file can put it
 * right.
 *
 * Type annotations in a JavaScript file are not reported: a Flow project writes
 * them, and its operator would have no way past a refusal.
 *
 * Pure: the caller supplies text it already read.
 */

import { match, P } from "ts-pattern";
import { isNonEmpty, type NonEmpty } from "../orchestration-contract";
import { parseModule, syntaxErrorsOf } from "./import-graph";
import { parseJava } from "./java-syntax";
import { ownerLanguageOf, type OwnerLanguage } from "./language";

/** A file its language's parser refuses, with every reason the parser gave. */
export type SourceSyntaxProblem = Readonly<{ path: string; language: OwnerLanguage; diagnostics: NonEmpty<string> }>;

/** The parser that reads `path`, or null for a language Loom has none for. A
 *  parser needs no source root and no runtime code, so it reads two kinds of
 *  file owner verification does not. */
const parserLanguageOf = (path: string): OwnerLanguage | null =>
  match(ownerLanguageOf(path))
    .returnType<OwnerLanguage | null>()
    .with({ kind: "supported" }, ({ language }) => language)
    .with({ kind: "unsupported", reason: "java-outside-source-root" }, () => "java")
    .with({ kind: "unsupported", reason: "declaration-file" }, () => "typescript")
    .with({ kind: "unsupported", reason: P.union("jvm-non-java", "other-extension") }, () => null)
    .exhaustive();

const javaDiagnostics = (text: string): readonly string[] => {
  const parsed = parseJava(text);
  return parsed.ok ? [] : parsed.error.diagnostics;
};

/** The file's syntax problem; null when it is well-formed, or in a language Loom has no parser for. */
export function sourceSyntaxProblem(path: string, text: string): SourceSyntaxProblem | null {
  const language = parserLanguageOf(path);
  if (language === null) return null;
  const diagnostics = language === "java" ? javaDiagnostics(text) : syntaxErrorsOf(parseModule(path, text));
  return isNonEmpty(diagnostics) ? Object.freeze({ path, language, diagnostics: Object.freeze(diagnostics) }) : null;
}

/** One line per file. Java's grammar is a package of its own, not the
 *  compiler, so its line says what to do when the compiler disagrees. */
export const renderSourceSyntaxProblem = ({ path, language, diagnostics }: SourceSyntaxProblem): string =>
  `'${path}' does not parse: ${diagnostics.join("; ")}` + (language === "java"
    ? " (if javac accepts it, write that place in a form Loom's Java grammar also reads: a \\u escape inside a string, a plain name outside one, a class import for a module import)"
    : "");
