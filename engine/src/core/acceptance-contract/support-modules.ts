/**
 * Acceptance Support Modules (ADR-0109): the modules an acceptance file
 * imports, directly or through one another, by a relative specifier that
 * resolves inside the file's own directory, when that directory lies under a
 * test directory. A shared world builder under __tests__/acceptance/support is
 * one. Production code never lives under a test directory, so an import of it
 * is never a support module, and naming a seam there never counts as the
 * acceptance file naming it.
 *
 * Pure: `textOf` answers a module's text, or null when it cannot be read. The
 * core passes the shell's observations, and the shell passes a reader, so
 * both walk the same modules.
 */

import { posix } from "node:path";

/** A module's text by repository-relative path, or null when it cannot be read. */
export type ModuleText = (path: string) => string | null;

/** A path segment that marks a test directory. */
const TEST_DIRECTORY = /(^|\/)(test|tests|__tests__|spec|specs)(\/|$)/;

/** The directory an acceptance file's support modules live under: its own,
 *  when that lies under a test directory, and null otherwise. */
function supportRootOf(acceptancePath: string): string | null {
  const directory = posix.dirname(posix.normalize(acceptancePath));
  return TEST_DIRECTORY.test(directory) ? directory : null;
}

/** `text` with its comments blanked and its string literals kept, scanned
 *  left to right so a `//` inside a string is not a comment. */
const withoutComments = (text: string): string => text.replace(
  /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
  (_match, literal: string | undefined) => literal ?? " ",
);

/** `… from "./x"`, `import("./x")` and `import "./x"`, relative specifiers only. */
const RELATIVE_IMPORT =
  /\bfrom\s*(['"])(\.\.?\/[^'"\n]*)\1|\bimport\s*\(\s*(['"])(\.\.?\/[^'"\n]*)\3\s*\)|\bimport\s+(['"])(\.\.?\/[^'"\n]*)\5/g;

/** Every relative module specifier the code of `text` imports, in source order. */
function relativeSpecifiers(text: string): readonly string[] {
  return [...withoutComments(text).matchAll(RELATIVE_IMPORT)].flatMap((found) => {
    const specifier = found[2] ?? found[4] ?? found[6];
    return specifier === undefined ? [] : [specifier];
  });
}

/** The source an emitted extension is compiled from, in resolution order. */
const SOURCES_OF_EMITTED: ReadonlyMap<string, readonly string[]> = new Map([
  [".js", [".ts", ".tsx", ".js"]],
  [".jsx", [".tsx", ".jsx"]],
  [".mjs", [".mts", ".mjs"]],
  [".cjs", [".cts", ".cjs"]],
]);
const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts"]);
const EXTENSIONLESS_CANDIDATES = [".ts", ".tsx", ".js", "/index.ts", "/index.tsx", "/index.js"] as const;

/** The files an import target may name, in the order a TypeScript resolver tries them. */
function candidatesOf(target: string): readonly string[] {
  const extension = posix.extname(target);
  const emitted = SOURCES_OF_EMITTED.get(extension);
  if (emitted !== undefined) return emitted.map((source) => target.slice(0, -extension.length) + source);
  if (SOURCE_EXTENSIONS.has(extension)) return [target];
  return EXTENSIONLESS_CANDIDATES.map((suffix) => target + suffix);
}

/**
 * Each support module of `acceptancePath`, in breadth-first discovery order,
 * without repeats and never the acceptance file itself. An import resolves to
 * its first readable candidate; one that resolves to nothing, or outside the
 * support root, is not followed.
 */
export function acceptanceSupportModules(acceptancePath: string, textOf: ModuleText): readonly string[] {
  const root = supportRootOf(acceptancePath);
  if (root === null) return Object.freeze([]);
  const start = posix.normalize(acceptancePath);
  const seen = new Set([start]);
  const order = [start];
  // `order` grows while it is iterated: a for-of over an array visits the
  // entries pushed during the loop, which makes this the breadth-first walk.
  for (const from of order) {
    const text = textOf(from);
    if (text === null) continue;
    for (const specifier of relativeSpecifiers(text)) {
      const target = posix.normalize(posix.join(posix.dirname(from), specifier));
      if (!target.startsWith(`${root}/`)) continue;
      const module = candidatesOf(target).find((candidate) => textOf(candidate) !== null);
      if (module === undefined || seen.has(module)) continue;
      seen.add(module);
      order.push(module);
    }
  }
  return Object.freeze(order.slice(1));
}
