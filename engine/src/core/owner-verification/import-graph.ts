/**
 * A module's import edges (AD-5), parsed with the TypeScript compiler API.
 * One of the two INV-1 seams allowed to import `typescript`; it parses
 * already-read text only: no `ts.sys`, no Program, no language service.
 *
 * - `import` edges: static `import … from`, side-effect `import "…"`,
 *   `import x = require("…")`, and string-literal `import("…")` / `require("…")`
 *   calls anywhere in the file.
 * - `reexport` edges: `export … from "…"` in every form.
 * - `typeOnly`: the edge is erased at runtime and never loads its module:
 *   `import type`, `export type … from`, `import type x = require(…)`, and an
 *   import or export whose every named specifier is `type` (with no default
 *   or namespace binding). Coverage ignores such edges.
 *
 * Comments, plain strings, templates with substitutions, computed specifiers
 * and member calls such as `module.require("…")` are never edges. Each
 * (kind, specifier) appears once, in first-seen source order, and is
 * type-only only when every occurrence is.
 *
 * `importedNames` reads the same edges for the names they take (loom#295).
 * `specifierLiterals` reads them unmerged, one per occurrence, with
 * the delimiter each specifier literal is written with (ADR-0138).
 *
 * `parseModule` is the one parse both INV-1 seams share (this module and
 * `mutation-plan.ts`): the script kind comes from the path's extension, so a
 * `.tsx` or `.jsx` module is parsed with JSX, and `syntaxErrorsOf` reads the
 * parser's diagnostics back.
 */

import ts from "typescript";

export type EdgeKind = "import" | "reexport";

/** One module edge: how it is written, what it names, and whether it is erased at runtime. */
export type Edge = Readonly<{ kind: EdgeKind; specifier: string; typeOnly: boolean }>;

/** A module's edges, in first-seen source order. */
export type ModuleEdges = readonly Edge[];

/** The one path-to-script-kind rule: JSX for `.tsx`/`.jsx`, JavaScript for `.js`/`.mjs`/`.cjs`, TypeScript otherwise. */
const scriptKindOf = (path: string): ts.ScriptKind =>
  path.endsWith(".tsx") ? ts.ScriptKind.TSX
  : path.endsWith(".jsx") ? ts.ScriptKind.JSX
  : path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs") ? ts.ScriptKind.JS
  : ts.ScriptKind.TS;

/** Parses already-read module text with the script kind its path names, parent pointers set. */
export const parseModule = (path: string, text: string): ts.SourceFile =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));

/**
 * Every syntax error the parser reported, as `line:column message`; `[]` for
 * clean text. A TypeScript that exposes no parse diagnostics cannot prove any
 * text clean, so that is reported as an error too.
 */
export const syntaxErrorsOf = (source: ts.SourceFile): readonly string[] => {
  // The parser's own diagnostics are not in the public typings, so they are
  // read as unknown and proven an array before use.
  const diagnostics: unknown = "parseDiagnostics" in source ? source.parseDiagnostics : undefined;
  if (!Array.isArray(diagnostics)) return ["this TypeScript exposes no parse diagnostics, so no file can be proven well-formed"];
  return diagnostics.map((diagnostic: ts.Diagnostic) => {
    const { line, character } = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    return `${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
  });
};

const everySpecifierTypeOnly = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): boolean =>
  elements.length > 0 && elements.every((element) => element.isTypeOnly);

/** Whether an import declaration binds types only: `import type`, or only `type` specifiers and no default binding. */
const importIsTypeOnly = (clause: ts.ImportClause | undefined): boolean => {
  if (clause === undefined) return false;
  // `phaseModifier` exists from TypeScript 5.9; engine/package.json declares
  // `typescript` a runtime dependency at ^5.9.0, so it is always present here.
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  const bindings = clause.namedBindings;
  return clause.name === undefined && bindings !== undefined && ts.isNamedImports(bindings) && everySpecifierTypeOnly(bindings.elements);
};

/** Whether a re-export carries types only: `export type … from`, or only `type` specifiers. */
const exportIsTypeOnly = (node: ts.ExportDeclaration): boolean =>
  node.isTypeOnly || (node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && everySpecifierTypeOnly(node.exportClause.elements));

/** The name of an edge that can reach every export of its module. */
const WHOLE_MODULE: readonly string[] = ["*"];

/** The names in braces, each as the module they come from exports it. */
const exportedNames = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): readonly string[] =>
  elements.map(({ propertyName, name }) => (propertyName ?? name).text);

const namesOfBindings = (bindings: ts.NamedImportBindings | undefined): readonly string[] => {
  if (bindings === undefined) return [];
  return ts.isNamedImports(bindings) ? exportedNames(bindings.elements) : WHOLE_MODULE;
};

const namesOfImport = (clause: ts.ImportClause | undefined): readonly string[] =>
  [...(clause?.name === undefined ? [] : ["default"]), ...namesOfBindings(clause?.namedBindings)];

const namesOfExport = ({ exportClause }: ts.ExportDeclaration): readonly string[] =>
  exportClause !== undefined && ts.isNamedExports(exportClause) ? exportedNames(exportClause.elements) : WHOLE_MODULE;

/** One edge occurrence: the edge, the names it takes of its module, and the literal that names that module. */
type EdgeAt = Readonly<{ edge: Edge; names: readonly string[]; literal: ts.StringLiteralLike }>;

/** The edge a node contributes, with its specifier literal; null when it is no module edge. */
const edgeOf = (node: ts.Node): EdgeAt | null => {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    const literal = node.moduleSpecifier;
    return { edge: { kind: "import", specifier: literal.text, typeOnly: importIsTypeOnly(node.importClause) }, names: namesOfImport(node.importClause), literal };
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
    const literal = node.moduleSpecifier;
    return { edge: { kind: "reexport", specifier: literal.text, typeOnly: exportIsTypeOnly(node) }, names: namesOfExport(node), literal };
  }
  if (
    ts.isImportEqualsDeclaration(node)
    && ts.isExternalModuleReference(node.moduleReference)
    && ts.isStringLiteral(node.moduleReference.expression)
  ) {
    const literal = node.moduleReference.expression;
    return { edge: { kind: "import", specifier: literal.text, typeOnly: node.isTypeOnly }, names: WHOLE_MODULE, literal };
  }
  if (ts.isCallExpression(node) && node.arguments.length >= 1) {
    const first = node.arguments[0];
    const isModuleCall = node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require");
    if (isModuleCall && ts.isStringLiteralLike(first)) return { edge: { kind: "import", specifier: first.text, typeOnly: false }, names: WHOLE_MODULE, literal: first };
  }
  return null;
};

/** Every edge occurrence of a module, in source order, unmerged. */
function edgesAt(source: ts.SourceFile): readonly EdgeAt[] {
  const edges: EdgeAt[] = [];
  const visit = (node: ts.Node): void => {
    const found = edgeOf(node);
    if (found !== null) edges.push(found);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edges;
}

/** Each (kind, specifier) once, in first-seen order; a runtime occurrence makes the edge runtime. */
const mergeEdges = (edges: readonly Edge[]): ModuleEdges => {
  const merged = new Map<string, Edge>();
  for (const edge of edges) {
    const key = `${edge.kind}\0${edge.specifier}`;
    const seen = merged.get(key);
    merged.set(key, seen === undefined ? edge : { ...seen, typeOnly: seen.typeOnly && edge.typeOnly });
  }
  return [...merged.values()];
};

export const moduleEdges = (path: string, text: string): ModuleEdges => mergeEdges(edgesAt(parseModule(path, text)).map(({ edge }) => edge));

/** Add `names` to what `taken` holds under `key`: each name once, in first-seen order. */
export function addNames(taken: Map<string, readonly string[]>, key: string, names: readonly string[]): void {
  taken.set(key, [...new Set([...(taken.get(key) ?? []), ...names])]);
}

/**
 * What a parsed module takes of each specifier its edges name, both in
 * first-seen order: a name as the other module exports it, `default`, or `*`
 * where any export can be reached (a namespace, `export *`, `import()`,
 * `require()`). An import that binds nothing takes no name. A name written as
 * a string literal may hold any text.
 */
export function importedNames(source: ts.SourceFile): ReadonlyMap<string, readonly string[]> {
  const taken = new Map<string, readonly string[]>();
  for (const { edge: { specifier }, names } of edgesAt(source)) addNames(taken, specifier, names);
  return taken;
}

/** What a module takes of each specifier its edges name, parsed from raw text. */
export const moduleImportedNames = (path: string, text: string): ReadonlyMap<string, readonly string[]> =>
  importedNames(parseModule(path, text));

/** The character a specifier literal opens with: a quote, or a backtick for a template in `import()` or `require()`. */
export type SpecifierDelimiter = "\"" | "'" | "`";

/** One specifier as written: the module it names and the delimiter of its literal. */
export type SpecifierLiteral = Readonly<{ specifier: string; delimiter: SpecifierDelimiter }>;

const delimiterOf = (literal: ts.StringLiteralLike): SpecifierDelimiter => {
  const opening = literal.getText().charAt(0);
  return opening === "'" || opening === "`" ? opening : "\"";
};

/**
 * Every specifier of a module's edges, one per occurrence in source order
 * (nothing is merged, unlike `moduleEdges`), with the delimiter its literal
 * is written with: what a skeleton copies its quote character from.
 */
export const specifierLiterals = (path: string, text: string): readonly SpecifierLiteral[] =>
  edgesAt(parseModule(path, text)).map(({ edge, literal }) => Object.freeze({ specifier: edge.specifier, delimiter: delimiterOf(literal) }));
