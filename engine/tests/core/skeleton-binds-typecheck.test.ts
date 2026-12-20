/**
 * What a TypeScript skeleton can bind, proved by the compiler (loom#274,
 * ADR-0108): each function shape below that `resolveBindings` accepts yields a
 * skeleton that typechecks against its frozen types file under the strictest
 * project gates, and each shape it refuses (an alias that declares type
 * parameters itself, a type-predicate signature) is refused because the
 * skeleton written anyway does not compile.
 *
 * Tests are exempt from INV-1, so this file may build a full Program; the
 * engine's readers stay parse-only.
 */
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { generateSkeleton } from "../../src/core/skeleton/generate";
import { skeletonLanguageOf } from "../../src/core/skeleton/language";
import { resolveBindings } from "../../src/core/skeleton/resolve";
import { readTsTypesSurface } from "../../src/core/skeleton/ts-surface";
import type { ResolvedExport, SkeletonLayout, TsImportStyle, TsSkeletonTarget, TsTypesSurface } from "../../src/core/skeleton/types";
import { binding, formattedLayout, identifier, unwrap } from "../fixtures/skeleton-builders";

const TYPES = "src/order/order-contract.ts";
const SKELETON = "src/order/pricing.ts";
const ROOT = "/virtual";

const TYPES_TEXT = `export type Grant = "client_credentials" | "on-behalf-of";
export type Failure<G extends Grant> = Readonly<{ grant: G; code: string }>;
export type AppFault = Readonly<{ kind: "grant-missing" }>;
export type DelegatedFault = Readonly<{ kind: "reauthorization-required" }>;
export type Fault = Readonly<{ kind: "a" }> | Readonly<{ kind: "b" }>;
export type ReasonOf = { readonly a: "x"; readonly b: "y" };

export type ParseOrderFn = (raw: string, strict?: boolean) => number;
export type NowFn = () => number;
export type ClassifyFn = {
  (failure: Failure<"client_credentials">): AppFault;
  (failure: Failure<"on-behalf-of">, retry: number): DelegatedFault;
};
export type RefusalOfFn = <F extends Fault>(fault: F) => Readonly<{ reason: ReasonOf[F["kind"]] }>;
export type IdentityFn = <T>(value: T) => T;
export type AssertGrantFn = (value: unknown) => asserts value is Grant;
export type Mapper<T> = (value: T) => T;
export type IsGrantFn = (value: unknown) => value is Grant;
`;

const STRICTEST: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  types: [],
};

const surface = (): TsTypesSurface => unwrap(readTsTypesSurface(TYPES, TYPES_TEXT));

const target = (): TsSkeletonTarget => {
  const supported = skeletonLanguageOf(SKELETON);
  if (supported.kind !== "supported" || supported.language !== "typescript") throw new Error(`${SKELETON} is no TypeScript target`);
  return supported;
};

const skeletonOf = (
  exports: NonEmpty<ResolvedExport>,
  importStyle: TsImportStyle | null = null,
  layout: SkeletonLayout = { kind: "unformatted" },
): string =>
  generateSkeleton({ language: "typescript", target: target(), surface: surface(), contract: "CT-1", exports, importStyle, layout }).bytes;

/** Every diagnostic the compiler reports for the skeleton against the types file, as `TS<code>: <message>`. */
const diagnosticsOf = (skeletonText: string): readonly string[] => {
  const files = new Map([[`${ROOT}/${TYPES}`, TYPES_TEXT], [`${ROOT}/${SKELETON}`, skeletonText]]);
  const host = ts.createCompilerHost(STRICTEST);
  const libSourceFile = host.getSourceFile.bind(host);
  host.getCurrentDirectory = () => ROOT;
  host.fileExists = (name) => files.has(name) || ts.sys.fileExists(name);
  host.readFile = (name) => files.get(name) ?? ts.sys.readFile(name);
  host.directoryExists = (name) => [...files.keys()].some((file) => file.startsWith(`${name}/`)) || ts.sys.directoryExists(name);
  host.realpath = (name) => name;
  host.getSourceFile = (name, version) => {
    const text = files.get(name);
    return text === undefined ? libSourceFile(name, version) : ts.createSourceFile(name, text, version, true);
  };
  const program = ts.createProgram([...files.keys()], STRICTEST, host);
  return ts.getPreEmitDiagnostics(program).map((diagnostic) =>
    `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
};

describe("a resolvable TypeScript alias yields a skeleton the compiler accepts (loom#274)", () => {
  it("FR-003: plain, zero-arity, overloaded, generic-signature and assertion aliases resolve, and their skeleton typechecks under the strictest gates", () => {
    const [resolved] = unwrap(resolveBindings(surface(), [binding(SKELETON, "CT-1",
      ["parseOrder", "ParseOrderFn"],
      ["now", "NowFn"],
      ["classify", "ClassifyFn"],
      ["refusalOf", "RefusalOfFn"],
      ["identity", "IdentityFn"],
      ["assertGrant", "AssertGrantFn"],
    )]));
    if (resolved === undefined) throw new Error("expected one resolved binding");
    const skeleton = skeletonOf(resolved.exports);
    expect(skeleton).toContain("export const classify: ClassifyFn = () => {");
    expect(skeleton).toContain("export const refusalOf: RefusalOfFn = () => {");
    expect(diagnosticsOf(skeleton)).toEqual([]);
  });

  it("ADR-0138: a single-quoted skeleton typechecks the same, in each specifier style that resolves here", () => {
    const [resolved] = unwrap(resolveBindings(surface(), [binding(SKELETON, "CT-1", ["parseOrder", "ParseOrderFn"], ["now", "NowFn"])]));
    if (resolved === undefined) throw new Error("expected one resolved binding");
    for (const specifier of ["extensionless", ".js"] as const) {
      const skeleton = skeletonOf(resolved.exports, { specifier, quote: "'" });
      expect(skeleton).toContain("throw new Error('unimplemented: now');");
      expect(skeleton).not.toContain("\"");
      expect(diagnosticsOf(skeleton)).toEqual([]);
    }
  });

  it("ADR-0153: a skeleton laid out by a narrow formatter (wrapped import, broken declarations and throws, tabs, no semicolons) typechecks the same", () => {
    const [resolved] = unwrap(resolveBindings(surface(), [binding(SKELETON, "CT-1", ["parseOrder", "ParseOrderFn"], ["classify", "ClassifyFn"], ["assertGrant", "AssertGrantFn"])]));
    if (resolved === undefined) throw new Error("expected one resolved binding");
    const narrow = formattedLayout({
      lineWidth: 24,
      indent: { kind: "tab", width: 4 },
      quote: "'",
      semicolons: false,
      trailingCommas: "all",
      bracketSpacing: false,
    });
    const skeleton = skeletonOf(resolved.exports, { specifier: ".js", quote: "\"" }, narrow);
    expect(skeleton).toContain("import type {\n\tAssertGrantFn,\n");
    expect(skeleton).toContain("export const classify: ClassifyFn =\n\t() => {\n\t\tthrow new Error(\n\t\t\t'unimplemented: classify',\n\t\t)\n\t}\n");
    expect(diagnosticsOf(skeleton)).toEqual([]);
  });

  it("FR-003: an alias that declares type parameters itself stays refused, because the skeleton's bare annotation cannot name it", () => {
    expect(resolveBindings(surface(), [binding(SKELETON, "CT-1", ["map", "Mapper"])])).toEqual({
      ok: false,
      error: [{ kind: "generic-alias", alias: "Mapper", path: SKELETON, typesFile: TYPES }],
    });
    // The control: written anyway, that skeleton does not compile (TS2314).
    const forced = skeletonOf([{ name: identifier("map"), alias: identifier("Mapper"), parameterCount: 1 }]);
    expect(diagnosticsOf(forced).some((line) => line.startsWith("TS2314:"))).toBe(true);
  });

  it("FR-003: an alias with a type-predicate signature is refused, because the throwing arrow is no type predicate", () => {
    expect(resolveBindings(surface(), [binding(SKELETON, "CT-1", ["isGrant", "IsGrantFn"])])).toEqual({
      ok: false,
      error: [{ kind: "predicate-alias", alias: "IsGrantFn", path: SKELETON, typesFile: TYPES }],
    });
    // The control: written anyway, that skeleton does not compile (TS2322).
    const forced = skeletonOf([{ name: identifier("isGrant"), alias: identifier("IsGrantFn"), parameterCount: 1 }]);
    expect(diagnosticsOf(forced).some((line) => line.startsWith("TS2322:"))).toBe(true);
  });
});
