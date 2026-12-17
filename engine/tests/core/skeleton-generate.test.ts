/**
 * Canonical skeleton bytes (AD-8, FR-006..FR-010, AS-011, AS-017): the exact
 * TypeScript and Java bytes, the specifier rule, and the laws — determinism,
 * idempotency, exactly the bound exports — checked both on the bytes and by
 * reading the generated file back through the same surface readers the
 * conformance judge uses.
 */
import { createHash } from "node:crypto";
import fc from "fast-check";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { parseIdentifier } from "../../src/core/skeleton/bindings";
import { generateSkeleton, stringLiteral } from "../../src/core/skeleton/generate";
import { readJavaImplementationSurface, readJavaTypesSurface } from "../../src/core/skeleton/java-surface";
import { skeletonLanguageOf } from "../../src/core/skeleton/language";
import { readTsImplementationSurface, readTsTypesSurface } from "../../src/core/skeleton/ts-surface";
import type {
  GeneratedSkeleton,
  JavaSkeletonTarget,
  JavaTypesSurface,
  ResolvedExport,
  SkeletonLayout,
  SpecifierStyle,
  StringQuote,
  TsSkeletonTarget,
  TsTypesSurface,
} from "../../src/core/skeleton/types";
import { BIOME_RECLAW, formattedLayout, identifier, unwrap, type LayoutOptions } from "../fixtures/skeleton-builders";

const TS_TYPES = "src/order/order-contract.ts";
const JAVA_TYPES = "src/main/java/com/acme/order/OrderContract.java";
const HEADER_TAIL = "Make these signatures work; keep each name and its type.";

const TS_TYPES_TEXT = `export type Order = Readonly<{ id: string }>;
export type ParseOrderFn = (raw: string) => Order;
export type PriceOrderFn = (order: Order, quantity: number) => number;
export type NowFn = () => number;
`;

const JAVA_TYPES_TEXT = `package com.acme.order;

public interface OrderContract {
    interface PriceOrderFn { long apply(Order order, int quantity); }
    interface ParseOrderFn { Order parse(String raw); }
    interface NowFn { long now(); }
    record Order(String id) {}
}
`;

const ARITY: Readonly<Record<string, number>> = { ParseOrderFn: 1, PriceOrderFn: 2, NowFn: 0 };

const exportsOf = (...pairs: readonly (readonly [string, string])[]): NonEmpty<ResolvedExport> => {
  const [first, ...rest] = pairs.map(([name, alias]): ResolvedExport => ({
    name: identifier(name),
    alias: identifier(alias),
    parameterCount: ARITY[alias] ?? 0,
  }));
  if (first === undefined) throw new Error("fixture needs at least one export");
  return [first, ...rest];
};

const tsSurface = (path = TS_TYPES, text = TS_TYPES_TEXT): TsTypesSurface => unwrap(readTsTypesSurface(path, text));
const javaSurface = (path = JAVA_TYPES, text = JAVA_TYPES_TEXT): JavaTypesSurface => unwrap(readJavaTypesSurface(path, text));

const tsTarget = (path: string): TsSkeletonTarget => {
  const target = skeletonLanguageOf(path);
  if (target.kind !== "supported" || target.language !== "typescript") throw new Error(`${path} is no TypeScript target`);
  return target;
};

const javaTarget = (path: string): JavaSkeletonTarget => {
  const target = skeletonLanguageOf(path);
  if (target.kind !== "supported" || target.language !== "java") throw new Error(`${path} is no Java target`);
  return target;
};

const UNFORMATTED: SkeletonLayout = { kind: "unformatted" };

/** A skeleton in `specifierStyle` (null: no acceptance import) and, with a style, `quote`, laid out in `layout`. */
const generateTs = (
  path: string,
  exports: NonEmpty<ResolvedExport>,
  specifierStyle: SpecifierStyle | null = null,
  surface: TsTypesSurface = tsSurface(),
  quote: StringQuote = "\"",
  layout: SkeletonLayout = UNFORMATTED,
): GeneratedSkeleton => generateSkeleton({
  language: "typescript",
  target: tsTarget(path),
  surface,
  contract: "CT-1",
  exports,
  importStyle: specifierStyle === null ? null : { specifier: specifierStyle, quote },
  layout,
});

const generateJava = (path: string, exports: NonEmpty<ResolvedExport>, surface: JavaTypesSurface = javaSurface()): GeneratedSkeleton =>
  generateSkeleton({ language: "java", target: javaTarget(path), surface, contract: "CT-2", exports });

const sha256 = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf-8")).digest("hex");

const tsMember = (name: string, alias: string): string =>
  `export const ${name}: ${alias} = () => {\n  throw new Error("unimplemented: ${name}");\n};\n`;

describe("generateSkeleton — TypeScript bytes", () => {
  it("FR-006: header, one sorted unique type import, then one throwing export per binding in plan order", () => {
    const skeleton = generateTs("src/order/pricing.ts", exportsOf(["priceOrder", "PriceOrderFn"], ["now", "NowFn"], ["parseOrder", "ParseOrderFn"], ["quote", "PriceOrderFn"]));
    const bytes = [
      `// Skeleton written by Loom from ${TS_TYPES} (CT-1). ${HEADER_TAIL}\n`,
      `import type { NowFn, ParseOrderFn, PriceOrderFn } from "./order-contract";\n`,
      "\n",
      tsMember("priceOrder", "PriceOrderFn"),
      "\n",
      tsMember("now", "NowFn"),
      "\n",
      tsMember("parseOrder", "ParseOrderFn"),
      "\n",
      tsMember("quote", "PriceOrderFn"),
    ].join("");
    expect(skeleton).toEqual({ path: "src/order/pricing.ts", language: "typescript", bytes, sha256: sha256(bytes) });
  });

  const specifiers: readonly [string, SpecifierStyle | null, string, string][] = [
    ["same directory, no acceptance import", null, "src/order/pricing.ts", "./order-contract"],
    ["same directory, extensionless", "extensionless", "src/order/pricing.ts", "./order-contract"],
    ["same directory, .js", ".js", "src/order/pricing.ts", "./order-contract.js"],
    ["same directory, .ts", ".ts", "src/order/pricing.ts", "./order-contract.ts"],
    ["deeper directory", null, "src/order/deep/er/pricing.ts", "../../order-contract"],
    ["sibling directory, .js", ".js", "src/api/checkout.tsx", "../order/order-contract.js"],
    ["repository root", null, "pricing.ts", "./src/order/order-contract"],
    ["another top-level tree", ".ts", "web/app/pricing.mts", "../../src/order/order-contract.ts"],
  ];

  for (const [label, style, path, specifier] of specifiers) {
    it(`FR-006: the specifier is relative to the skeleton's directory (${label})`, () => {
      expect(generateTs(path, exportsOf(["now", "NowFn"]), style).bytes).toContain(`import type { NowFn } from "${specifier}";\n`);
    });
  }

  it("FR-006: a .js-style specifier names a module types file by its runtime extension", () => {
    expect(generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), ".js", tsSurface("src/order/order-contract.mts")).bytes)
      .toContain(`from "./order-contract.mjs";\n`);
    expect(generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), ".js", tsSurface("src/order/order-contract.cts")).bytes)
      .toContain(`from "./order-contract.cjs";\n`);
    expect(generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), "extensionless", tsSurface("src/order/order-contract.mts")).bytes)
      .toContain(`from "./order-contract";\n`);
  });

  it("FR-006: the generated file reads back as exactly the bound exports, each annotated with its alias imported from the types file and carrying its marker", () => {
    const { path, bytes } = generateTs("src/api/checkout.ts", exportsOf(["priceOrder", "PriceOrderFn"], ["parseOrder", "ParseOrderFn"]), ".js");
    const surface = unwrap(readTsImplementationSurface(path, bytes));
    expect(surface.exports).toEqual([
      { name: "priceOrder", declaration: "const", annotation: "PriceOrderFn", annotationSource: "../order/order-contract.js", initializerStrings: ["unimplemented: priceOrder"] },
      { name: "parseOrder", declaration: "const", annotation: "ParseOrderFn", annotationSource: "../order/order-contract.js", initializerStrings: ["unimplemented: parseOrder"] },
    ]);
    expect(surface.localDeclarations).toEqual([]);
    expect(surface.localUnions).toEqual([]);
  });
});

describe("generateSkeleton — Java bytes", () => {
  const PRICING = "src/main/java/com/acme/order/pricing/Pricing.java";

  it("FR-007: package, sorted unique nested-type imports, a final class with a private constructor and one typed lambda per binding", () => {
    const skeleton = generateJava(PRICING, exportsOf(["priceOrder", "PriceOrderFn"], ["now", "NowFn"], ["quote", "PriceOrderFn"]));
    const bytes = `// Skeleton written by Loom from ${JAVA_TYPES} (CT-2). ${HEADER_TAIL}
package com.acme.order.pricing;

import com.acme.order.OrderContract.NowFn;
import com.acme.order.OrderContract.PriceOrderFn;

public final class Pricing {
    private Pricing() {}

    public static final PriceOrderFn priceOrder = (p0, p1) -> {
        throw new UnsupportedOperationException("unimplemented: priceOrder");
    };

    public static final NowFn now = () -> {
        throw new UnsupportedOperationException("unimplemented: now");
    };

    public static final PriceOrderFn quote = (p0, p1) -> {
        throw new UnsupportedOperationException("unimplemented: quote");
    };
}
`;
    expect(skeleton).toEqual({ path: PRICING, language: "java", bytes, sha256: sha256(bytes) });
  });

  it("FR-007: a target in the default package carries no package line", () => {
    const { bytes } = generateJava("src/main/java/Pricing.java", exportsOf(["parseOrder", "ParseOrderFn"]));
    expect(bytes).toBe(`// Skeleton written by Loom from ${JAVA_TYPES} (CT-2). ${HEADER_TAIL}

import com.acme.order.OrderContract.ParseOrderFn;

public final class Pricing {
    private Pricing() {}

    public static final ParseOrderFn parseOrder = (p0) -> {
        throw new UnsupportedOperationException("unimplemented: parseOrder");
    };
}
`);
  });

  it("FR-007: a types holder in the default package cannot be imported, so each member is typed by the holder-qualified alias", () => {
    const surface = javaSurface("src/main/java/OrderContract.java", JAVA_TYPES_TEXT.replace("package com.acme.order;\n\n", ""));
    const { bytes } = generateJava("src/main/java/Pricing.java", exportsOf(["now", "NowFn"]), surface);
    expect(bytes).toBe(`// Skeleton written by Loom from src/main/java/OrderContract.java (CT-2). ${HEADER_TAIL}

public final class Pricing {
    private Pricing() {}

    public static final OrderContract.NowFn now = () -> {
        throw new UnsupportedOperationException("unimplemented: now");
    };
}
`);
  });

  it("FR-007: the generated file reads back as one public static final field per binding, typed by its alias, with its marker", () => {
    const { path, bytes } = generateJava(PRICING, exportsOf(["priceOrder", "PriceOrderFn"], ["parseOrder", "ParseOrderFn"]));
    const surface = unwrap(readJavaImplementationSurface(path, bytes));
    expect(surface.package).toBe("com.acme.order.pricing");
    expect(surface.imports).toEqual(["com.acme.order.OrderContract.ParseOrderFn", "com.acme.order.OrderContract.PriceOrderFn"]);
    expect(surface.fields.map(({ name, modifiers, typeToken, initializerStrings }) => ({ name, modifiers: [...modifiers].sort(), typeToken, initializerStrings }))).toEqual([
      { name: "priceOrder", modifiers: ["final", "public", "static"], typeToken: "PriceOrderFn", initializerStrings: ["unimplemented: priceOrder"] },
      { name: "parseOrder", modifiers: ["final", "public", "static"], typeToken: "ParseOrderFn", initializerStrings: ["unimplemented: parseOrder"] },
    ]);
    expect(surface.localTypes.map(({ name, kind }) => ({ name, kind }))).toEqual([{ name: "Pricing", kind: "class" }]);
  });
});

// ---------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------

const ALIASES = Object.keys(ARITY);

/** One to six distinct, valid export names, each bound to a declared alias. */
const exportsArb = fc.uniqueArray(
  fc.tuple(fc.stringMatching(/^[a-z][A-Za-z0-9]{0,8}$/), fc.constantFrom(...ALIASES)),
  { minLength: 1, maxLength: 6, selector: ([name]) => name },
).filter((pairs) => pairs.every(([name]) => parseIdentifier(name).ok));

const tsPathArb = fc.tuple(
  fc.array(fc.constantFrom("src", "order", "api", "web", "deep"), { maxLength: 4 }),
  fc.constantFrom("pricing.ts", "checkout.tsx", "quote.mts", "legacy.cts"),
).map(([dirs, file]) => [...dirs, file].join("/"));

const javaPathArb = fc.tuple(
  fc.constantFrom("", "billing/"),
  fc.array(fc.constantFrom("com", "acme", "order", "pricing"), { maxLength: 4 }),
  fc.constantFrom("Pricing", "Invoices", "Quotes"),
).map(([module, packages, className]) => `${module}src/main/java/${[...packages, `${className}.java`].join("/")}`);

const styleArb = fc.constantFrom<SpecifierStyle | null>(null, "extensionless", ".js", ".ts");

describe("generateSkeleton — laws", () => {
  it("AS-011: 100 TypeScript generations over the same frozen types and bindings are byte-identical", () => {
    const exports = exportsOf(["priceOrder", "PriceOrderFn"], ["parseOrder", "ParseOrderFn"]);
    const outputs = Array.from({ length: 100 }, () => generateTs("src/order/pricing.ts", exports, ".js", tsSurface()));
    expect(new Set(outputs.map(({ bytes }) => bytes)).size).toBe(1);
    expect(new Set(outputs.map(({ sha256: digest }) => digest)).size).toBe(1);
  });

  it("AS-017: 100 Java generations over the same frozen types and bindings are byte-identical; a re-run over an untouched skeleton changes 0 bytes", () => {
    const exports = exportsOf(["priceOrder", "PriceOrderFn"], ["now", "NowFn"]);
    const outputs = Array.from({ length: 100 }, () => generateJava("src/main/java/com/acme/order/pricing/Pricing.java", exports, javaSurface()));
    expect(new Set(outputs.map(({ bytes }) => bytes)).size).toBe(1);
    const [written] = outputs;
    expect(generateJava("src/main/java/com/acme/order/pricing/Pricing.java", exports, javaSurface())).toEqual(written);
  });

  it("FR-009: TypeScript bytes are a pure function of target, surface, contract, exports and style", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, styleArb, (path, pairs, style) => {
      const first = generateTs(path, exportsOf(...pairs), style, tsSurface());
      const second = generateTs(path, exportsOf(...pairs), style, tsSurface());
      expect(second).toEqual(first);
      expect(first.sha256).toBe(sha256(first.bytes));
    }));
  });

  it("FR-010: regenerating from an untouched skeleton's inputs reproduces its bytes, for both languages", () => {
    fc.assert(fc.property(tsPathArb, javaPathArb, exportsArb, styleArb, (tsPath, javaPath, pairs, style) => {
      const ts = generateTs(tsPath, exportsOf(...pairs), style);
      expect(generateTs(tsPath, exportsOf(...pairs), style).bytes).toBe(ts.bytes);
      const java = generateJava(javaPath, exportsOf(...pairs));
      expect(generateJava(javaPath, exportsOf(...pairs)).bytes).toBe(java.bytes);
    }));
  });

  it("FR-008: a TypeScript skeleton reads back as exactly the bound names, typed by exactly the bound aliases, importing nothing else", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, styleArb, (path, pairs, style) => {
      const { bytes } = generateTs(path, exportsOf(...pairs), style);
      const surface = unwrap(readTsImplementationSurface(path, bytes));
      expect(surface.exports.map(({ name, annotation }) => [name, annotation])).toEqual(pairs);
      expect(surface.localDeclarations).toEqual([]);
      const importLines = bytes.split("\n").filter((line) => line.startsWith("import"));
      expect(importLines).toHaveLength(1);
      const imported = /\{ (.*) \}/.exec(importLines[0] ?? "")?.[1]?.split(", ");
      expect(imported).toEqual([...new Set(pairs.map(([, alias]) => alias))].sort());
    }));
  });

  it("FR-008: a Java skeleton reads back as exactly the bound fields, typed by exactly the bound aliases, importing nothing else", () => {
    fc.assert(fc.property(javaPathArb, exportsArb, (path, pairs) => {
      const { bytes } = generateJava(path, exportsOf(...pairs));
      const surface = unwrap(readJavaImplementationSurface(path, bytes));
      expect(surface.fields.map(({ name, typeToken }) => [name, typeToken])).toEqual(pairs);
      expect(surface.imports).toEqual([...new Set(pairs.map(([, alias]) => `com.acme.order.OrderContract.${alias}`))].sort());
      expect(surface.localTypes).toHaveLength(1);
    }));
  });

  it("FR-009: canonical bytes use LF only, end in exactly one newline and carry no timestamp", () => {
    fc.assert(fc.property(tsPathArb, javaPathArb, exportsArb, (tsPath, javaPath, pairs) => {
      for (const { bytes } of [generateTs(tsPath, exportsOf(...pairs)), generateJava(javaPath, exportsOf(...pairs))]) {
        expect(bytes).not.toContain("\r");
        expect(bytes.endsWith("\n")).toBe(true);
        expect(bytes.endsWith("\n\n")).toBe(false);
        expect(bytes).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      }
    }));
  });
});

const quoteArb = fc.constantFrom<StringQuote>("\"", "'");

/** Every string literal of a TypeScript text: the delimiter it opens with, and the value it reads as. */
const stringLiteralsOf = (path: string, text: string): readonly Readonly<{ delimiter: string; value: string }>[] => {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const literals: { delimiter: string; value: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node)) literals.push({ delimiter: node.getText(source).charAt(0), value: node.text });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return literals;
};

describe("generateSkeleton — the acceptance tests' quote (ADR-0138)", () => {
  it("ADR-0138: a single-quote import style writes the specifier and every message with single quotes", () => {
    const skeleton = generateTs("src/order/pricing.ts", exportsOf(["priceOrder", "PriceOrderFn"], ["now", "NowFn"]), ".js", tsSurface(), "'");
    expect(skeleton.bytes).toBe([
      `// Skeleton written by Loom from ${TS_TYPES} (CT-1). ${HEADER_TAIL}`,
      "import type { NowFn, PriceOrderFn } from './order-contract.js';",
      "",
      "export const priceOrder: PriceOrderFn = () => {",
      "  throw new Error('unimplemented: priceOrder');",
      "};",
      "",
      "export const now: NowFn = () => {",
      "  throw new Error('unimplemented: now');",
      "};",
      "",
    ].join("\n"));
    expect(skeleton.sha256).toBe(sha256(skeleton.bytes));
  });

  it("ADR-0138: with no acceptance import, and in a double-quote style, the bytes are the ones written before ADR-0138", () => {
    const exports = exportsOf(["priceOrder", "PriceOrderFn"]);
    const legacy = `// Skeleton written by Loom from ${TS_TYPES} (CT-1). ${HEADER_TAIL}\nimport type { PriceOrderFn } from "./order-contract";\n\n${tsMember("priceOrder", "PriceOrderFn")}`;
    expect(generateTs("src/order/pricing.ts", exports).bytes).toBe(legacy);
    expect(generateTs("src/order/pricing.ts", exports, "extensionless", tsSurface(), "\"").bytes).toBe(legacy);
  });

  it("ADR-0138: for every quote, every string literal of a TypeScript skeleton is delimited by it and reads back as the double-quoted skeleton's value", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, fc.constantFrom<SpecifierStyle>("extensionless", ".js", ".ts"), quoteArb, (path, pairs, style, quote) => {
      const quoted = generateTs(path, exportsOf(...pairs), style, tsSurface(), quote);
      const doubled = generateTs(path, exportsOf(...pairs), style, tsSurface(), "\"");
      const literals = stringLiteralsOf(path, quoted.bytes);
      expect(literals.map(({ delimiter }) => delimiter)).toEqual(literals.map(() => quote));
      expect(literals.map(({ value }) => value)).toEqual(stringLiteralsOf(path, doubled.bytes).map(({ value }) => value));
      expect(literals).toHaveLength(1 + pairs.length);
    }));
  });

  it("ADR-0138: TypeScript bytes stay a pure function of the input, the quote included", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, styleArb, quoteArb, (path, pairs, style, quote) => {
      const first = generateTs(path, exportsOf(...pairs), style, tsSurface(), quote);
      expect(generateTs(path, exportsOf(...pairs), style, tsSurface(), quote)).toEqual(first);
      expect(first.sha256).toBe(sha256(first.bytes));
    }));
  });

  it("ADR-0138: a Java skeleton has no quote to copy: its one string literal is always double-quoted", () => {
    const { bytes } = generateJava("src/main/java/com/acme/order/pricing/Pricing.java", exportsOf(["now", "NowFn"]));
    expect(bytes).toContain("throw new UnsupportedOperationException(\"unimplemented: now\");");
  });
});

// ---------------------------------------------------------------------------
// The project formatter's layout (ADR-0153)
// ---------------------------------------------------------------------------

const BROKER_TYPES = "packages/broker-api/src/broker-api-contract.ts";
const BROKER_TYPES_TEXT = ["EncodeCallRequestFn", "EncodeOutcomeFn", "ParseCallRequestFn", "ParseOutcomeFn"]
  .map((alias) => `export type ${alias} = (raw: string) => number;\n`).join("");

const layoutArb = fc.record({
  lineWidth: fc.integer({ min: 1, max: 160 }),
  indent: fc.record({ kind: fc.constantFrom<"space" | "tab">("space", "tab"), width: fc.integer({ min: 1, max: 8 }) }),
  quote: quoteArb,
  semicolons: fc.boolean(),
  trailingCommas: fc.constantFrom<LayoutOptions["trailingCommas"]>("all", "es5", "none"),
  bracketSpacing: fc.boolean(),
});

/** `options` with every field `changes` names replaced. */
const layoutWith = (changes: Partial<LayoutOptions>): SkeletonLayout => formattedLayout({ ...BIOME_RECLAW, ...changes });

/** The columns `line` spans, a tab counting as `tabColumns`. */
const widthOf = (line: string, tabColumns: number): number =>
  [...line].reduce((columns, character) => columns + (character === "\t" ? tabColumns : 1), 0);

/** Lines no formatter can break further: the header comment, a one-alias import, every line of a wrapped import,
 *  a declaration broken after `=`, a lone message, and each opening and closing line of a broken form. */
const UNBREAKABLE = [
  /^\/\/ Skeleton written by Loom/,
  /^import type \{ ?[A-Za-z0-9_]+ ?\} from /,
  /^import type \{$/,
  /^\s+[A-Za-z0-9_]+,?$/,
  /^\} from /,
  /^export const [A-Za-z0-9_]+: [A-Za-z0-9_]+ =$/,
  /^\s*\(\) => \{$/,
  /^\s*throw new Error\($/,
  /^\s*["'].*["'],?$/,
  /^\s*[})];?$/,
];

describe("generateSkeleton — the project formatter's layout (ADR-0153)", () => {
  it("ADR-0153: reclaw's wire.ts: four aliases past 100 columns are imported one per line with a trailing comma, every literal single-quoted", () => {
    const skeleton = generateTs(
      "packages/broker-api/src/wire.ts",
      exportsOf(["parseCallRequest", "ParseCallRequestFn"], ["encodeCallRequest", "EncodeCallRequestFn"], ["parseOutcome", "ParseOutcomeFn"], ["encodeOutcome", "EncodeOutcomeFn"]),
      ".js",
      tsSurface(BROKER_TYPES, BROKER_TYPES_TEXT),
      "'",
      formattedLayout(BIOME_RECLAW),
    );
    expect(skeleton.bytes).toBe([
      `// Skeleton written by Loom from ${BROKER_TYPES} (CT-1). ${HEADER_TAIL}`,
      "import type {",
      "  EncodeCallRequestFn,",
      "  EncodeOutcomeFn,",
      "  ParseCallRequestFn,",
      "  ParseOutcomeFn,",
      "} from './broker-api-contract.js';",
      "",
      "export const parseCallRequest: ParseCallRequestFn = () => {",
      "  throw new Error('unimplemented: parseCallRequest');",
      "};",
      "",
      "export const encodeCallRequest: EncodeCallRequestFn = () => {",
      "  throw new Error('unimplemented: encodeCallRequest');",
      "};",
      "",
      "export const parseOutcome: ParseOutcomeFn = () => {",
      "  throw new Error('unimplemented: parseOutcome');",
      "};",
      "",
      "export const encodeOutcome: EncodeOutcomeFn = () => {",
      "  throw new Error('unimplemented: encodeOutcome');",
      "};",
      "",
    ].join("\n"));
    expect(skeleton.sha256).toBe(sha256(skeleton.bytes));
  });

  it("ADR-0153: the configured quote replaces the default when no acceptance test imports the types file", () => {
    const { bytes } = generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), null, tsSurface(), "\"", formattedLayout(BIOME_RECLAW));
    expect(bytes).toContain("import type { NowFn } from './order-contract';\n");
    expect(bytes).toContain("  throw new Error('unimplemented: now');\n");
    expect(bytes).not.toContain("\"");
  });

  it("ADR-0153: the configured quote replaces the acceptance tests' quote too", () => {
    const { bytes } = generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), ".js", tsSurface(), "'", layoutWith({ quote: "\"" }));
    expect(bytes).toContain("import type { NowFn } from \"./order-contract.js\";\n");
    expect(bytes).not.toContain("'");
  });

  it("ADR-0153: a literal holding more of the configured quote than of the other takes the other, as both formatters choose", () => {
    const surface = tsSurface("src/it's/order-contract.ts");
    const { bytes } = generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), null, surface, "\"", formattedLayout(BIOME_RECLAW));
    expect(bytes).toContain("from \"../it's/order-contract\";\n");
    expect(bytes).toContain("throw new Error('unimplemented: now');");
  });

  it("ADR-0153: an import that exactly fits the width stays on one line; one column narrower, it is wrapped", () => {
    const exports = exportsOf(["now", "NowFn"], ["parseOrder", "ParseOrderFn"]);
    const flat = "import type { NowFn, ParseOrderFn } from './order-contract';";
    const at = (lineWidth: number): string => generateTs("src/order/pricing.ts", exports, null, tsSurface(), "\"", layoutWith({ lineWidth })).bytes;
    expect(at(flat.length)).toContain(`\n${flat}\n`);
    expect(at(flat.length - 1)).toContain("\nimport type {\n  NowFn,\n  ParseOrderFn,\n} from './order-contract';\n");
  });

  it("ADR-0153: an import of one alias is never wrapped, however narrow the width", () => {
    const { bytes } = generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), null, tsSurface(), "\"", layoutWith({ lineWidth: 10 }));
    expect(bytes).toContain("\nimport type { NowFn } from './order-contract';\n");
  });

  it("ADR-0153: a declaration that does not fit is broken after `=`, its body one level deeper", () => {
    const surface = tsSurface(TS_TYPES, `${TS_TYPES_TEXT}export type ComputeTheOrderPriceFn = () => number;\n`);
    const head = "export const price: ComputeTheOrderPriceFn = () => {";
    const at = (lineWidth: number): string =>
      generateTs("src/order/pricing.ts", exportsOf(["price", "ComputeTheOrderPriceFn"]), null, surface, "\"", layoutWith({ lineWidth })).bytes;
    expect(at(head.length)).toContain(`\n${head}\n  throw new Error('unimplemented: price');\n};\n`);
    expect(at(head.length - 1))
      .toContain("\nexport const price: ComputeTheOrderPriceFn =\n  () => {\n    throw new Error('unimplemented: price');\n  };\n");
  });

  it("ADR-0153: a throw that does not fit puts its message on its own line, with a trailing comma only under `all`", () => {
    const flat = "  throw new Error('unimplemented: now');";
    const at = (changes: Partial<LayoutOptions>): string =>
      generateTs("pricing.ts", exportsOf(["now", "NowFn"]), null, tsSurface(), "\"", layoutWith({ lineWidth: flat.length - 1, ...changes })).bytes;
    expect(at({})).toContain("\nexport const now: NowFn = () => {\n  throw new Error(\n    'unimplemented: now',\n  );\n};\n");
    expect(at({ trailingCommas: "es5" })).toContain("\n  throw new Error(\n    'unimplemented: now'\n  );\n");
    expect(at({ trailingCommas: "none" })).toContain("\n  throw new Error(\n    'unimplemented: now'\n  );\n");
    expect(generateTs("pricing.ts", exportsOf(["now", "NowFn"]), null, tsSurface(), "\"", layoutWith({ lineWidth: flat.length })).bytes)
      .toContain(`\n${flat}\n`);
  });

  it("ADR-0153: a wrapped import ends without a comma only under `none`", () => {
    const exports = exportsOf(["now", "NowFn"], ["parseOrder", "ParseOrderFn"]);
    const at = (trailingCommas: LayoutOptions["trailingCommas"]): string =>
      generateTs("src/order/pricing.ts", exports, null, tsSurface(), "\"", layoutWith({ lineWidth: 20, trailingCommas })).bytes;
    expect(at("es5")).toContain("\n  ParseOrderFn,\n} from");
    expect(at("none")).toContain("\n  ParseOrderFn\n} from");
  });

  it("ADR-0153: tabs indent, and a tab counts as the indent width when a line is measured", () => {
    const tab = { kind: "tab", width: 4 } as const;
    const flat = "\tthrow new Error('unimplemented: parseOrder');";
    const width = flat.length - 1 + tab.width;
    const at = (lineWidth: number): string =>
      generateTs("pricing.ts", exportsOf(["parseOrder", "ParseOrderFn"]), null, tsSurface(), "\"", layoutWith({ indent: tab, lineWidth })).bytes;
    expect(at(width)).toContain(`\n${flat}\n`);
    expect(at(width - 1)).toContain("\n\tthrow new Error(\n\t\t'unimplemented: parseOrder',\n\t);\n");
  });

  it("ADR-0153: without semicolons and bracket spacing, no statement ends in `;` and the import braces hug their aliases", () => {
    const { bytes } = generateTs("src/order/pricing.ts", exportsOf(["now", "NowFn"]), null, tsSurface(), "\"", layoutWith({ semicolons: false, bracketSpacing: false }));
    expect(bytes).toBe([
      `// Skeleton written by Loom from ${TS_TYPES} (CT-1). ${HEADER_TAIL}`,
      "import type {NowFn} from './order-contract'",
      "",
      "export const now: NowFn = () => {",
      "  throw new Error('unimplemented: now')",
      "}",
      "",
    ].join("\n"));
  });

  it("ADR-0153: the formatted printer at an unbounded width, two spaces, semicolons and the acceptance tests' quote prints the unformatted bytes", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, styleArb, quoteArb, (path, pairs, style, quote) => {
      const wide = layoutWith({ lineWidth: 1_000_000, indent: { kind: "space", width: 2 }, quote: style === null ? "\"" : quote, semicolons: true, bracketSpacing: true });
      expect(generateTs(path, exportsOf(...pairs), style, tsSurface(), quote, wide).bytes)
        .toBe(generateTs(path, exportsOf(...pairs), style, tsSurface(), quote).bytes);
    }));
  });

  it("ADR-0153: under any layout every line fits the width, unless no formatter could break it further", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, styleArb, layoutArb, (path, pairs, style, options) => {
      const { bytes } = generateTs(path, exportsOf(...pairs), style, tsSurface(), "\"", formattedLayout(options));
      const overlong = bytes.split("\n").filter((line) => widthOf(line, options.indent.width) > options.lineWidth);
      expect(overlong.filter((line) => !UNBREAKABLE.some((shape) => shape.test(line)))).toEqual([]);
    }));
  });

  it("ADR-0153 / FR-008: under any layout the skeleton reads back as exactly the bound exports, each imported from the types file", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, layoutArb, (path, pairs, options) => {
      const unformatted = unwrap(readTsImplementationSurface(path, generateTs(path, exportsOf(...pairs), ".js").bytes));
      const { bytes } = generateTs(path, exportsOf(...pairs), ".js", tsSurface(), "\"", formattedLayout(options));
      const surface = unwrap(readTsImplementationSurface(path, bytes));
      expect(surface.exports).toEqual(unformatted.exports);
      expect(surface.localDeclarations).toEqual([]);
      expect(bytes.endsWith("\n") && !bytes.endsWith("\n\n") && !bytes.includes("\r")).toBe(true);
    }));
  });

  it("ADR-0153 / FR-009: TypeScript bytes stay a pure function of the input, the layout included", () => {
    fc.assert(fc.property(tsPathArb, exportsArb, styleArb, layoutArb, (path, pairs, style, options) => {
      const first = generateTs(path, exportsOf(...pairs), style, tsSurface(), "'", formattedLayout(options));
      expect(generateTs(path, exportsOf(...pairs), style, tsSurface(), "'", formattedLayout(options))).toEqual(first);
      expect(first.sha256).toBe(sha256(first.bytes));
    }));
  });
});

const awkwardCharacterArb = fc.constantFrom("a", "'", "\"", "\\", "\n", "\r", "\u2028", "\u2029", "`", "$", "{", "é", "\u{1F600}", "\t", "\0");

describe("stringLiteral", () => {
  it("ADR-0138: round trip: any value, in either quote, parses as one string literal that reads back as the value", () => {
    const valueArb = fc.oneof(fc.string(), fc.string({ unit: awkwardCharacterArb }), fc.string({ unit: "binary" }));
    fc.assert(fc.property(valueArb, quoteArb, (value, quote) => {
      const literal = stringLiteral(value, quote);
      const source = ts.createSourceFile("literal.ts", `const value = ${literal};\n`, ts.ScriptTarget.Latest, true);
      const [statement] = source.statements;
      const initializer = statement !== undefined && ts.isVariableStatement(statement)
        ? statement.declarationList.declarations[0]?.initializer
        : undefined;
      expect(initializer !== undefined && ts.isStringLiteral(initializer)).toBe(true);
      if (initializer === undefined || !ts.isStringLiteral(initializer)) return;
      expect(initializer.text).toBe(value);
      expect(literal.startsWith(quote) && literal.endsWith(quote)).toBe(true);
      expect(literal).not.toMatch(/[\n\r\u2028\u2029]/);
    }));
  });

  it("ADR-0138: a value with no quote, backslash or line terminator is written verbatim between the quotes", () => {
    expect(stringLiteral("../order/order-contract.js", "'")).toBe("'../order/order-contract.js'");
    expect(stringLiteral("unimplemented: now", "\"")).toBe("\"unimplemented: now\"");
    expect(stringLiteral("it's", "'")).toBe("'it\\'s'");
    expect(stringLiteral("it's", "\"")).toBe("\"it's\"");
  });
});
