/**
 * Which files of a change import each other (loom#295): what the parts of a
 * split review are cut along (`review-parts.ts`, ADR-0217), and what a reviewer
 * of one part is shown of the others (`crossing-imports.ts`, ADR-0219).
 *
 * It holds no reader of its own. A TypeScript or JavaScript file's imports are
 * its module edges (`import-graph.ts`), resolved among the change's files
 * through the `paths` and `baseUrl` of the nearest tsconfig.json or
 * jsconfig.json. A Java file imports another by naming it (`java-reach.ts`). A
 * type-only import counts too: it is erased at runtime, but one file still
 * relies on the other.
 *
 * Pure and total: files arrive through a read port. What cannot be read is
 * never taken for a file without imports, nor is a non-relative import that
 * names no file of the repository and is not shown to come from outside it
 * (`outside-packages.ts`): such a file is returned in `unknown`.
 */

import { parseJsoncText } from "./jsonc-text";
import { success } from "./orchestration-contract/identity";
import { namesOutside, outsidePackagesOf, type OutsidePackages } from "./outside-packages";
import { importedNames, parseModule, syntaxErrorsOf } from "./owner-verification/import-graph";
import { javaClassesNamed } from "./owner-verification/java-reach";
import { ownerLanguageOf, type JavaFamilyPath } from "./owner-verification/language";
import { directoryOf } from "./owner-verification/repo-path";
import { isRelativeSpecifier, resolutionCandidates, resolveSpecifier } from "./owner-verification/specifier-resolution";
import { importAliasesIn } from "./owner-verification/tsconfig-paths";
import type { ReadModule } from "./owner-verification/types";
import { remembered } from "./remembered";

/** One file of a change that imports another of it. */
export type FileImport = Readonly<{ from: string; to: string }>;

/**
 * An import and what it takes: names as the imported file exports them,
 * `default`, or `*` for the whole module. Empty where only the file itself is
 * named: by an import that binds nothing, or in Java, where the file is the class.
 */
export type NamedImport = FileImport & Readonly<{ names: readonly string[] }>;

/** A file whose imports are not all known: no reader reads files of its kind, or its reader could not read or place them all. */
export type UnknownImports =
  | Readonly<{ kind: "no-reader"; path: string }>
  | Readonly<{ kind: "not-read"; path: string; why: string }>;

/** The imports among a change's files, each pair once, and the files that may have more. */
export type ChangeImports = Readonly<{ between: readonly NamedImport[]; unknown: readonly UnknownImports[] }>;

/** What one file names: the other files with what it takes of each, and why there may be more of them; null when these are all. */
type Named = Readonly<{ files: ReadonlyMap<string, readonly string[]>; missing: string | null }>;

/** What the modules of a change resolve their imports against. The files of one directory share its aliases and its packages. */
type Repository = Readonly<{
  present: ReadonlySet<string>;
  holds: (path: string) => boolean;
  aliasesIn: (directory: string) => ReturnType<typeof importAliasesIn>;
  packagesAbove: (directory: string) => OutsidePackages;
}>;

const unparsed = (diagnostics: readonly string[]): Named => ({ files: new Map(), missing: `it does not parse: ${diagnostics.join("; ")}` });

/** That the names in `unplaced` may be files of the repository, or null when there are none. */
function whyUnplaced([first, ...more]: readonly string[], { unread }: OutsidePackages): string | null {
  if (first === undefined) return null;
  const others = more.length === 0 ? "" : ` and ${more.length} more name${more.length === 1 ? "" : "s"}`;
  return `Loom cannot tell what it imports as "${first}"${others}${unread.length === 0 ? "" : `: ${unread.join(", ")}`}`;
}

function namedByModule(path: string, text: string, { present, holds, aliasesIn, packagesAbove }: Repository): Named {
  const errors = syntaxErrorsOf(parseModule(path, text));
  if (errors.length > 0) return unparsed(errors);
  const directory = directoryOf(path);
  const taken = importedNames(path, text);
  const byName = [...taken.keys()].filter((specifier) => !isRelativeSpecifier(specifier));
  const aliases = byName.length === 0 ? success([]) : aliasesIn(directory);
  const known = aliases.ok ? aliases.value : [];
  const files = new Map<string, readonly string[]>();
  for (const [specifier, names] of taken) {
    const file = resolveSpecifier(path, specifier, known, present);
    if (file !== null) files.set(file, [...new Set([...(files.get(file) ?? []), ...names])]);
  }
  if (!aliases.ok) {
    const { error } = aliases;
    return { files, missing: `its import aliases are unknown: ${error.kind === "unreadable" ? error.failure.detail : error.reason}` };
  }
  const packages = packagesAbove(directory);
  const unplaced = byName.filter((specifier) => !namesOutside(specifier, packages) && !resolutionCandidates(path, specifier, known).some(holds));
  return { files, missing: whyUnplaced(unplaced, packages) };
}

function namedByJava(file: JavaFamilyPath, text: string, classes: readonly JavaFamilyPath[]): Named {
  const named = javaClassesNamed(file, text, classes);
  return named.ok ? { files: new Map([...named.value].map((path) => [path, []])), missing: null } : unparsed(named.error.diagnostics);
}

/** The imports among `paths`, in their order. A deleted file imports nothing, and nothing imports it. */
export function importsAmong(paths: readonly string[], read: ReadModule): ChangeImports {
  const sources = paths.flatMap((path) => {
    const file = read(path);
    return file.kind === "absent" ? [] : [{ path, file, language: ownerLanguageOf(path) }];
  });
  const classes = sources.flatMap(({ path, language }) =>
    language.kind === "supported" && language.language === "java" ? [{ path, identity: language.identity }] : []);
  const repository: Repository = {
    present: new Set(sources.map(({ path }) => path)),
    holds: remembered((path) => read(path).kind !== "absent"),
    aliasesIn: remembered((directory) => importAliasesIn(directory, read, parseJsoncText)),
    packagesAbove: remembered((directory) => outsidePackagesOf(directory, read)),
  };
  const between: NamedImport[] = [];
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
      : namedByModule(path, file.text, repository);
    for (const [to, names] of files) if (to !== path) between.push({ from: path, to, names });
    if (missing !== null) unknown.push({ kind: "not-read", path, why: missing });
  }
  return { between, unknown };
}
