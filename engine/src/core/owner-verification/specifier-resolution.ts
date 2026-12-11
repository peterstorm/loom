/**
 * Import specifier resolution: which repository file a TS/JS specifier names,
 * as TypeScript maps it. The one resolver behind two rules: sibling coverage
 * walks a matrix test's import graph with it (`coverage.ts`, ADR-0035), and a
 * File Reference resolves an import with it (`file-reference.ts`, ADR-0143).
 *
 * - A relative specifier resolves against the importing file's directory.
 * - A non-relative one resolves through the best `paths` alias (an exact
 *   pattern, then the longest wildcard prefix, then declared order), trying
 *   each of its targets in order.
 * - An absolute specifier, or one no alias matches, is external.
 *
 * Each resolved base path then tries the extension ladder (`extensionLadder`):
 * the path itself, then its extensions, then its directory's `index` file.
 * A specifier spelled with an emitted extension (`.js`, `.jsx`, `.mjs`,
 * `.cjs`) tries its TypeScript source (`.ts`/`.tsx`, `.tsx`, `.mts`, `.cts`)
 * first, as TypeScript does. The first candidate the known files hold is the
 * one file the specifier names.
 *
 * Pure: no I/O, and no compiler: path arithmetic over the known files only.
 */

import { directoryOf, normalizeRepoPath, within } from "./repo-path";
import type { PathAlias, PathAliases } from "./types";

/**
 * TypeScript sources first, then JavaScript ones: a project with allowJs
 * imports a `.js` module by an extensionless specifier, and TypeScript tries
 * them in this order, so a TypeScript file still wins over a JavaScript one.
 */
const DIRECT_EXTENSIONS: readonly string[] = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** A JavaScript extension names its TypeScript source, as TypeScript resolves it. */
const SOURCE_FOR_EMITTED: readonly (readonly [string, readonly string[]])[] = [
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
];
const INDEX_FILES: readonly string[] = ["index.ts", "index.tsx", "index.js", "index.jsx"];

/**
 * The files a resolved base path may name, in the order they are tried. A
 * specifier spelled with an emitted extension tries its TypeScript source
 * before the file it spells, as TypeScript does.
 */
export const extensionLadder = (base: string): readonly string[] => {
  if (base === "") return INDEX_FILES;
  const sources = SOURCE_FOR_EMITTED.flatMap(([emitted, sourceExtensions]) =>
    base.endsWith(emitted) ? sourceExtensions.map((source) => `${base.slice(0, -emitted.length)}${source}`) : []);
  const direct = DIRECT_EXTENSIONS.map((extension) => `${base}${extension}`);
  const indexes = INDEX_FILES.map((index) => `${base}/${index}`);
  return [...new Set([...sources, ...direct, ...indexes])];
};

/** Whether a specifier is relative to the importing file's directory. */
export const isRelativeSpecifier = (specifier: string): boolean =>
  specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");

type AliasMatch = Readonly<{ alias: PathAlias; captured: string; prefixLength: number }>;

const matchAlias = (specifier: string, alias: PathAlias): AliasMatch | null => {
  const star = alias.pattern.indexOf("*");
  if (star < 0) return alias.pattern === specifier ? { alias, captured: "", prefixLength: Number.POSITIVE_INFINITY } : null;
  const prefix = alias.pattern.slice(0, star);
  const suffix = alias.pattern.slice(star + 1);
  const fits = specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix);
  return fits ? { alias, captured: specifier.slice(prefix.length, specifier.length - suffix.length), prefixLength: prefix.length } : null;
};

/** TypeScript's `paths` choice: an exact pattern wins, then the longest wildcard prefix, then declared order. */
const bestAlias = (specifier: string, aliases: PathAliases): AliasMatch | null =>
  aliases.reduce<AliasMatch | null>((best, alias) => {
    const match = matchAlias(specifier, alias);
    return match !== null && (best === null || match.prefixLength > best.prefixLength) ? match : best;
  }, null);

/** Whether some alias's pattern matches a specifier, so that alias, and only it, decides what the specifier names. */
export const aliasMatches = (specifier: string, aliases: PathAliases): boolean => bestAlias(specifier, aliases) !== null;

const substitute = (target: string, captured: string): string => {
  const star = target.indexOf("*");
  return star < 0 ? target : `${target.slice(0, star)}${captured}${target.slice(star + 1)}`;
};

/** Every file a specifier may resolve to, in resolution order; empty for an external specifier. */
export const resolutionCandidates = (from: string, specifier: string, aliases: PathAliases): readonly string[] => {
  const bases = (): readonly (string | null)[] => {
    if (isRelativeSpecifier(specifier)) return [within(directoryOf(from), specifier)];
    if (specifier.startsWith("/")) return [];
    const match = bestAlias(specifier, aliases);
    return match === null ? [] : match.alias.targets.map((target) => normalizeRepoPath(substitute(target, match.captured)));
  };
  return [...new Set(bases().flatMap((base) => (base === null ? [] : extensionLadder(base))))];
};

/**
 * The repository file a specifier written in `from` names among the `known`
 * files, or null when it names none (external, escaping or unresolved).
 */
export const resolveSpecifier = (
  from: string,
  specifier: string,
  aliases: PathAliases,
  known: ReadonlySet<string>,
): string | null => resolutionCandidates(from, specifier, aliases).find((candidate) => known.has(candidate)) ?? null;
