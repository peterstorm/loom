/**
 * Which files of a change import each other (loom#295, ADR-0217): what the
 * parts of a split review are cut along (`review-parts.ts`).
 *
 * It holds no reader of its own. A TypeScript or JavaScript file's imports are
 * its module edges (`import-graph.ts`), resolved among the change's files
 * through the nearest tsconfig's `paths`. A Java file imports another by
 * naming it (`java-reach.ts`). A type-only import counts too: it is erased at
 * runtime, but one file still relies on the other.
 *
 * Pure and total: files arrive through a read port. What cannot be read is
 * never taken for a file without imports; it is returned in `unknown`.
 */

import { parseJsoncText } from "./jsonc-text";
import { moduleEdges, parseModule, syntaxErrorsOf } from "./owner-verification/import-graph";
import { javaReachedDue } from "./owner-verification/java-reach";
import { ownerLanguageOf, type JavaFamilyPath } from "./owner-verification/language";
import { directoryOf } from "./owner-verification/repo-path";
import { isRelativeSpecifier, resolveSpecifier } from "./owner-verification/specifier-resolution";
import { pathAliasesOf } from "./owner-verification/tsconfig-paths";
import type { ReadModule } from "./owner-verification/types";
import { remembered } from "./remembered";

/** One file of a change that imports another of it. */
export type FileImport = Readonly<{ from: string; to: string }>;

/** A file whose imports are not all known: no reader reads its language, or its reader could not read it. */
export type UnknownImports =
  | Readonly<{ kind: "no-reader"; path: string }>
  | Readonly<{ kind: "not-read"; path: string; why: string }>;

/** The imports among a change's files, each pair once, and the files that may have more. */
export type ChangeImports = Readonly<{ between: readonly FileImport[]; unknown: readonly UnknownImports[] }>;

/** What one file names: the other files, and why there may be more of them; null when these are all. */
type Named = Readonly<{ files: Iterable<string>; missing: string | null }>;

const unparsed = (diagnostics: readonly string[]): Named => ({ files: [], missing: `it does not parse: ${diagnostics.join("; ")}` });

function namedByModule(path: string, text: string, present: ReadonlySet<string>, aliasesIn: (directory: string) => ReturnType<typeof pathAliasesOf>): Named {
  const errors = syntaxErrorsOf(parseModule(path, text));
  if (errors.length > 0) return unparsed(errors);
  const specifiers = moduleEdges(path, text).map(({ specifier }) => specifier);
  const aliases = specifiers.every(isRelativeSpecifier) ? null : aliasesIn(directoryOf(path));
  const files = specifiers.flatMap((specifier) => resolveSpecifier(path, specifier, aliases?.ok ? aliases.value : [], present) ?? []);
  if (aliases === null || aliases.ok) return { files, missing: null };
  const { error } = aliases;
  return { files, missing: `its import aliases are unknown: ${error.kind === "unreadable" ? error.failure.detail : error.reason}` };
}

/** `file` stands where the reach rule reads a test: the rule asks which classes any one Java file names. */
function namedByJava(file: JavaFamilyPath, text: string, classes: readonly JavaFamilyPath[]): Named {
  const reached = javaReachedDue({ matrixTest: file, matrixTestText: text, due: classes });
  return reached.ok ? { files: reached.value, missing: null } : unparsed(reached.error.diagnostics);
}

/** The imports among `paths`, in their order. A deleted file imports nothing, and nothing imports it. */
export function importsAmong(paths: readonly string[], read: ReadModule): ChangeImports {
  const sources = paths.flatMap((path) => {
    const file = read(path);
    return file.kind === "absent" ? [] : [{ path, file, language: ownerLanguageOf(path) }];
  });
  const present = new Set(sources.map(({ path }) => path));
  const classes = sources.flatMap(({ path, language }) =>
    language.kind === "supported" && language.language === "java" ? [{ path, identity: language.identity }] : []);
  // The files of one directory share one tsconfig.
  const aliasesIn = remembered((directory) => pathAliasesOf(directory === "" ? "module.ts" : `${directory}/module.ts`, read, parseJsoncText));
  const between: FileImport[] = [];
  const unknown: UnknownImports[] = [];
  for (const { path, file, language } of sources) {
    if (language.kind === "unsupported") {
      unknown.push({ kind: "no-reader", path });
      continue;
    }
    if (file.kind === "unreadable") {
      unknown.push({ kind: "not-read", path, why: file.failure.detail });
      continue;
    }
    const { files, missing } = language.language === "java"
      ? namedByJava({ path, identity: language.identity }, file.text, classes)
      : namedByModule(path, file.text, present, aliasesIn);
    for (const to of new Set(files)) if (to !== path) between.push({ from: path, to });
    if (missing !== null) unknown.push({ kind: "not-read", path, why: missing });
  }
  return { between, unknown };
}
