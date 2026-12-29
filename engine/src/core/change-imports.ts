/**
 * Which files of a change import each other (loom#295): what the parts of a
 * split review are cut along (`review-parts.ts`, ADR-0217), and what a reviewer
 * of one part is shown of the others (`crossing-imports.ts`, ADR-0219).
 *
 * It holds no reader of its own. A TypeScript or JavaScript file's imports are
 * its module edges (`import-graph.ts`), each resolved to the file of the
 * repository it names, through the `paths` and `baseUrl` of the nearest
 * tsconfig.json or jsconfig.json, and kept when that file is in the change. A
 * Java file imports another by naming it (`java-reach.ts`). A type-only import
 * counts too: it is erased at runtime, but one file still relies on the other.
 *
 * Pure and total: files arrive through a port. A file that cannot be read is
 * never taken for one without imports. Nor is a file with an import that names
 * no file of the repository, unless that is shown to come from outside it
 * (`outside-packages.ts`). Such a file is returned in `unknown`.
 */

import { parseJsoncText } from "./jsonc-text";
import { success } from "./orchestration-contract/identity";
import { namesOutside, outsidePackagesOf, type OutsidePackages } from "./outside-packages";
import { addNames, importedNames, parseModule, syntaxErrorsOf } from "./owner-verification/import-graph";
import { javaClassesNamed } from "./owner-verification/java-reach";
import { ownerLanguageOf, type JavaFamilyPath } from "./owner-verification/language";
import { directoryOf } from "./owner-verification/repo-path";
import { isRelativeSpecifier, resolutionCandidates } from "./owner-verification/specifier-resolution";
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

/** One file of the repository as its imports are read from it: its text, that it is not there, or why it cannot be read. */
export type ImportingFile =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unreadable"; failure: Readonly<{ detail: string }> }>;

/**
 * The repository the change is in, one path at a time. `holds` says whether a
 * file is there without reading it, and is true of one that cannot be read:
 * most files are asked for only that. The port is this module's own, so a
 * review that reads imports takes nothing from Owner Verification.
 */
export type ChangeFiles = Readonly<{ holds: (path: string) => boolean; read: (path: string) => ImportingFile }>;

/** `read` as the config and manifest readers take it. */
const moduleReader = (read: ChangeFiles["read"]): ReadModule => (path) => {
  const file = read(path);
  return file.kind === "unreadable"
    ? { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: file.failure.detail } }
    : file;
};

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

/** That the names in `unplaced` may be files of the repository, or null when there are none. A manifest could have told only of one that is not relative. */
function whyUnplaced(unplaced: readonly string[], { unread }: OutsidePackages): string | null {
  const [first, ...more] = unplaced;
  if (first === undefined) return null;
  const others = more.length === 0 ? "" : ` and ${more.length} more name${more.length === 1 ? "" : "s"}`;
  const manifests = unread.length === 0 || unplaced.every(isRelativeSpecifier) ? "" : `: ${unread.join(", ")}`;
  return `Loom cannot tell what it imports as ${JSON.stringify(first)}${others}${manifests}`;
}

function namedByModule(path: string, text: string, { present, holds, aliasesIn, packagesAbove }: Repository): Named {
  const source = parseModule(path, text);
  const errors = syntaxErrorsOf(source);
  if (errors.length > 0) return unparsed(errors);
  const directory = directoryOf(path);
  const taken = importedNames(source);
  const aliases = [...taken.keys()].every(isRelativeSpecifier) ? success([]) : aliasesIn(directory);
  const known = aliases.ok ? aliases.value : [];
  const files = new Map<string, readonly string[]>();
  const nowhere: string[] = [];
  for (const [specifier, names] of taken) {
    const file = resolutionCandidates(path, specifier, known).find(holds);
    if (file === undefined) nowhere.push(specifier);
    else if (present.has(file)) addNames(files, file, names);
  }
  if (!aliases.ok) {
    const { error } = aliases;
    return { files, missing: `its import aliases are unknown: ${error.kind === "unreadable" ? error.failure.detail : error.reason}` };
  }
  const packages = packagesAbove(directory);
  return { files, missing: whyUnplaced(nowhere.filter((specifier) => isRelativeSpecifier(specifier) || !namesOutside(specifier, packages)), packages) };
}

function namedByJava(file: JavaFamilyPath, text: string, classes: readonly JavaFamilyPath[]): Named {
  const named = javaClassesNamed(file, text, classes);
  return named.ok ? { files: new Map([...named.value].map((path) => [path, []])), missing: null } : unparsed(named.error.diagnostics);
}

/** The imports among `paths`, in their order. A deleted file imports nothing, and nothing imports it. */
export function importsAmong(paths: readonly string[], { holds, read }: ChangeFiles): ChangeImports {
  const sources = paths.filter(holds).map((path) => ({ path, language: ownerLanguageOf(path) }));
  const classes = sources.flatMap(({ path, language }) =>
    language.kind === "supported" && language.language === "java" ? [{ path, identity: language.identity }] : []);
  const readModule = moduleReader(read);
  const repository: Repository = {
    present: new Set(sources.map(({ path }) => path)),
    holds: remembered(holds),
    aliasesIn: remembered((directory) => importAliasesIn(directory, readModule, parseJsoncText)),
    packagesAbove: remembered((directory) => outsidePackagesOf(directory, readModule)),
  };
  const between: NamedImport[] = [];
  const unknown: UnknownImports[] = [];
  for (const { path, language } of sources) {
    if (language.kind === "unsupported") {
      unknown.push({ kind: "no-reader", path });
      continue;
    }
    const file = read(path);
    if (file.kind !== "text") {
      unknown.push({ kind: "not-read", path, why: file.kind === "unreadable" ? file.failure.detail : "it was removed while Loom read the change" });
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
