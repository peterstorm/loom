/**
 * The project formatter's layout (ADR-0153): which repository-root
 * configuration governs, how each Biome and Prettier option maps onto the
 * layout with the formatter's own defaults, and every shape Loom declines
 * rather than guess. Properties: any layout written as a full Biome or
 * Prettier configuration reads back as itself, and the reading is total over
 * arbitrary file contents. The shell reader is exercised on a real directory.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  FORMATTER_CONFIG_FILES,
  columnsOf,
  skeletonLayoutOf,
  type FormatterConfigFile,
  type FormatterConfigText,
} from "../../src/core/skeleton/formatter-layout";
import type { SkeletonLayout } from "../../src/core/skeleton/types";
import { observeSkeletonLayout } from "../../src/orchestration/frozen-surface-observation";
import { BIOME_RECLAW, formattedLayout, type LayoutOptions } from "../fixtures/skeleton-builders";

const UNFORMATTED: SkeletonLayout = { kind: "unformatted" };

const text = (value: unknown): FormatterConfigText => ({ kind: "text", text: typeof value === "string" ? value : JSON.stringify(value) });

/** The layout the files read as; each value is a file's text, or a value written as JSON. */
const layoutOf = (files: Partial<Record<FormatterConfigFile, unknown>>): SkeletonLayout =>
  skeletonLayoutOf(new Map(Object.entries(files).map(([path, value]) => [path as FormatterConfigFile, text(value)])));

const RECLAW_BIOME = {
  $schema: "https://biomejs.dev/schemas/1.9.4/schema.json",
  organizeImports: { enabled: true },
  linter: { enabled: true, rules: { recommended: true } },
  formatter: { enabled: true, indentStyle: "space", indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { trailingCommas: "all", semicolons: "always", quoteStyle: "single" } },
  files: { ignore: ["**/node_modules"] },
};

const BIOME_DEFAULTS: LayoutOptions = {
  lineWidth: 80,
  indent: { kind: "tab", width: 2 },
  quote: "\"",
  semicolons: true,
  trailingCommas: "all",
  bracketSpacing: true,
};

const PRETTIER_DEFAULTS: LayoutOptions = { ...BIOME_DEFAULTS, indent: { kind: "space", width: 2 } };

/** `options` as a Biome configuration that sets every layout option. */
const biomeConfigOf = (options: LayoutOptions): unknown => ({
  formatter: { enabled: true, indentStyle: options.indent.kind, indentWidth: options.indent.width, lineWidth: options.lineWidth },
  javascript: {
    formatter: {
      quoteStyle: options.quote === "'" ? "single" : "double",
      semicolons: options.semicolons ? "always" : "asNeeded",
      trailingCommas: options.trailingCommas,
      bracketSpacing: options.bracketSpacing,
    },
  },
});

/** `options` as Prettier options that set every layout option. */
const prettierOptionsOf = (options: LayoutOptions): unknown => ({
  printWidth: options.lineWidth,
  tabWidth: options.indent.width,
  useTabs: options.indent.kind === "tab",
  semi: options.semicolons,
  singleQuote: options.quote === "'",
  trailingComma: options.trailingCommas,
  bracketSpacing: options.bracketSpacing,
});

const layoutArb: fc.Arbitrary<LayoutOptions> = fc.record({
  lineWidth: fc.integer({ min: 1, max: 320 }),
  indent: fc.record({ kind: fc.constantFrom<"space" | "tab">("space", "tab"), width: fc.integer({ min: 1, max: 24 }) }),
  quote: fc.constantFrom<"'" | "\"">("'", "\""),
  semicolons: fc.boolean(),
  trailingCommas: fc.constantFrom<LayoutOptions["trailingCommas"]>("all", "es5", "none"),
  bracketSpacing: fc.boolean(),
});

describe("skeletonLayoutOf — Biome", () => {
  it("ADR-0153: reclaw's biome.json reads as 100 columns, two spaces, single quotes, semicolons and trailing commas everywhere", () => {
    expect(layoutOf({ "biome.json": RECLAW_BIOME })).toEqual(formattedLayout(BIOME_RECLAW));
  });

  it("ADR-0153: an empty configuration is Biome's defaults: tabs of two, 80 columns, double quotes, semicolons, `all`, bracket spacing", () => {
    expect(layoutOf({ "biome.json": {} })).toEqual(formattedLayout(BIOME_DEFAULTS));
  });

  it("ADR-0153: `javascript.formatter` wins over `formatter`, and an option written as null is unset", () => {
    expect(layoutOf({
      "biome.json": {
        formatter: { indentStyle: "tab", indentWidth: 8, lineWidth: 120, bracketSpacing: true },
        javascript: { formatter: { indentStyle: "space", indentWidth: 4, lineWidth: null, bracketSpacing: false } },
      },
    })).toEqual(formattedLayout({ ...BIOME_DEFAULTS, lineWidth: 120, indent: { kind: "space", width: 4 }, bracketSpacing: false }));
  });

  it("ADR-0153: the deprecated `indentSize` and `trailingComma` spellings are read when the current ones are unset", () => {
    expect(layoutOf({ "biome.json": { formatter: { indentSize: 3 }, javascript: { formatter: { trailingComma: "es5" } } } }))
      .toEqual(formattedLayout({ ...BIOME_DEFAULTS, indent: { kind: "tab", width: 3 }, trailingCommas: "es5" }));
    expect(layoutOf({ "biome.json": { formatter: { indentSize: 3, indentWidth: 5 }, javascript: { formatter: { trailingComma: "es5", trailingCommas: "none" } } } }))
      .toEqual(formattedLayout({ ...BIOME_DEFAULTS, indent: { kind: "tab", width: 5 }, trailingCommas: "none" }));
  });

  it("ADR-0153: biome.jsonc is read with its comments and trailing commas; biome.json is preferred when both exist", () => {
    const jsonc = "{\n  // single quotes\n  \"javascript\": { \"formatter\": { \"quoteStyle\": \"single\", }, },\n}\n";
    expect(layoutOf({ "biome.jsonc": jsonc })).toEqual(formattedLayout({ ...BIOME_DEFAULTS, quote: "'" }));
    expect(layoutOf({ "biome.json": {}, "biome.jsonc": jsonc })).toEqual(formattedLayout(BIOME_DEFAULTS));
  });

  it("ADR-0153: Biome's configuration governs when a Prettier configuration exists too", () => {
    expect(layoutOf({ "biome.json": RECLAW_BIOME, ".prettierrc.json": { printWidth: 60 } })).toEqual(formattedLayout(BIOME_RECLAW));
  });

  it("ADR-0153: an override that only touches the linter changes nothing", () => {
    expect(layoutOf({ "biome.json": { ...RECLAW_BIOME, overrides: [{ include: ["tests/**"], linter: { enabled: false } }] } }))
      .toEqual(formattedLayout(BIOME_RECLAW));
  });

  const declined: readonly (readonly [string, unknown])[] = [
    ["a disabled formatter", { formatter: { enabled: false } }],
    ["a disabled JavaScript formatter", { javascript: { formatter: { enabled: false } } }],
    ["an extends list", { extends: ["./base.json"] }],
    ["an extends string", { extends: "//" }],
    ["an override that sets the formatter", { overrides: [{ include: ["src/**"], formatter: { lineWidth: 120 } }] }],
    ["an override that sets JavaScript options", { overrides: [{ include: ["src/**"], javascript: { formatter: { quoteStyle: "double" } } }] }],
    ["overrides that are no list", { overrides: { include: ["src/**"] } }],
    ["a line width of the wrong type", { formatter: { lineWidth: "100" } }],
    ["a line width below one column", { formatter: { lineWidth: 0 } }],
    ["a fractional indent width", { formatter: { indentWidth: 2.5 } }],
    ["an unknown quote style", { javascript: { formatter: { quoteStyle: "backtick" } } }],
    ["a formatter section that is no object", { formatter: true }],
    ["a configuration that is no object", [1, 2]],
  ];

  for (const [shape, config] of declined) {
    it(`ADR-0153: ${shape} is declined to the unformatted layout`, () => {
      expect(layoutOf({ "biome.json": config })).toEqual(UNFORMATTED);
    });
  }

  it("ADR-0153: an unreadable or unparseable biome.json is declined, never skipped for a Prettier configuration", () => {
    expect(skeletonLayoutOf(new Map([["biome.json", { kind: "unreadable" }], [".prettierrc.json", text({})]]))).toEqual(UNFORMATTED);
    expect(layoutOf({ "biome.json": "{ not json", ".prettierrc.json": {} })).toEqual(UNFORMATTED);
  });

  it("ADR-0153: an .editorconfig declines a configuration that leaves an indent or width option to it, unless Biome is told to ignore it", () => {
    const partial = { formatter: { indentStyle: "space", indentWidth: 2 } };
    expect(layoutOf({ "biome.json": partial, ".editorconfig": "root = true\n" })).toEqual(UNFORMATTED);
    expect(layoutOf({ "biome.json": RECLAW_BIOME, ".editorconfig": "root = true\n" })).toEqual(formattedLayout(BIOME_RECLAW));
    expect(layoutOf({ "biome.json": { formatter: { ...partial.formatter, useEditorconfig: false } }, ".editorconfig": "root = true\n" }))
      .toEqual(formattedLayout({ ...BIOME_DEFAULTS, indent: { kind: "space", width: 2 } }));
  });

  it("ADR-0153: any layout written as a full Biome configuration reads back as itself", () => {
    fc.assert(fc.property(layoutArb, (options) => {
      expect(layoutOf({ "biome.json": biomeConfigOf(options) })).toEqual(formattedLayout(options));
      expect(layoutOf({ "biome.json": biomeConfigOf(options), ".editorconfig": "" })).toEqual(formattedLayout(options));
    }));
  });
});

describe("skeletonLayoutOf — Prettier", () => {
  it("ADR-0153: .prettierrc.json options map onto the layout", () => {
    expect(layoutOf({ ".prettierrc.json": { printWidth: 100, singleQuote: true, semi: false, trailingComma: "es5", useTabs: true, tabWidth: 4, bracketSpacing: false } }))
      .toEqual(formattedLayout({ lineWidth: 100, indent: { kind: "tab", width: 4 }, quote: "'", semicolons: false, trailingCommas: "es5", bracketSpacing: false }));
  });

  it("ADR-0153: an empty configuration is Prettier 3's defaults: two spaces, 80 columns, double quotes, semicolons, `all`, bracket spacing", () => {
    expect(layoutOf({ ".prettierrc": "{}" })).toEqual(formattedLayout(PRETTIER_DEFAULTS));
  });

  it("ADR-0153: package.json's `prettier` object is read first; a package.json without the key falls through to the next file", () => {
    expect(layoutOf({ "package.json": { name: "x", prettier: { singleQuote: true } }, ".prettierrc.json": { printWidth: 60 } }))
      .toEqual(formattedLayout({ ...PRETTIER_DEFAULTS, quote: "'" }));
    expect(layoutOf({ "package.json": { name: "x" }, ".prettierrc.json": { printWidth: 60 } }))
      .toEqual(formattedLayout({ ...PRETTIER_DEFAULTS, lineWidth: 60 }));
  });

  it("ADR-0153: the first file in Prettier's search order governs", () => {
    expect(layoutOf({ ".prettierrc": { printWidth: 70 }, ".prettierrc.json": { printWidth: 60 } }))
      .toEqual(formattedLayout({ ...PRETTIER_DEFAULTS, lineWidth: 70 }));
    expect(layoutOf({ ".prettierrc.yaml": "printWidth: 70\n", ".prettierrc.json5": { printWidth: 60 } })).toEqual(UNFORMATTED);
  });

  it("ADR-0153: an empty overrides list changes nothing", () => {
    expect(layoutOf({ ".prettierrc.json": { singleQuote: true, overrides: [] } })).toEqual(formattedLayout({ ...PRETTIER_DEFAULTS, quote: "'" }));
  });

  const declined: readonly (readonly [string, Partial<Record<FormatterConfigFile, unknown>>])[] = [
    ["a YAML .prettierrc", { ".prettierrc": "singleQuote: true\n" }],
    ["a code configuration", { "prettier.config.js": "export default { singleQuote: true };\n" }],
    ["a TOML configuration", { ".prettierrc.toml": "singleQuote = true\n" }],
    ["a shared configuration named by package.json", { "package.json": { prettier: "@acme/prettier-config" } }],
    ["an unparseable package.json", { "package.json": "{", ".prettierrc.json": {} }],
    ["a non-empty overrides list", { ".prettierrc.json": { overrides: [{ files: "*.ts", options: { semi: false } }] } }],
    ["an option of the wrong type", { ".prettierrc.json": { printWidth: "wide" } }],
    ["a tab width below one column", { ".prettierrc.json": { tabWidth: 0 } }],
    ["an unknown trailing comma", { ".prettierrc.json": { trailingComma: "always" } }],
    ["an .editorconfig with the width left to it", { ".prettierrc.json": { tabWidth: 2, useTabs: false }, ".editorconfig": "[*]\nmax_line_length = 100\n" }],
  ];

  for (const [shape, files] of declined) {
    it(`ADR-0153: ${shape} is declined to the unformatted layout`, () => {
      expect(layoutOf(files)).toEqual(UNFORMATTED);
    });
  }

  it("ADR-0153: any layout written as full Prettier options reads back as itself, from each JSON source and beside an .editorconfig", () => {
    fc.assert(fc.property(layoutArb, (options) => {
      const expected = formattedLayout(options);
      expect(layoutOf({ ".prettierrc.json": prettierOptionsOf(options) })).toEqual(expected);
      expect(layoutOf({ ".prettierrc": prettierOptionsOf(options), ".editorconfig": "[*]\nindent_size = 8\n" })).toEqual(expected);
      expect(layoutOf({ "package.json": { prettier: prettierOptionsOf(options) } })).toEqual(expected);
    }));
  });
});

describe("skeletonLayoutOf — totality", () => {
  it("ADR-0153: no configuration is the unformatted layout", () => {
    expect(skeletonLayoutOf(new Map())).toEqual(UNFORMATTED);
    expect(layoutOf({ ".editorconfig": "root = true\n" })).toEqual(UNFORMATTED);
  });

  it("ADR-0153: any contents of any configuration files read as a layout, and a formatted layout's widths are whole columns of at least one", () => {
    const contentArb = fc.oneof(
      fc.string().map((value): FormatterConfigText => ({ kind: "text", text: value })),
      fc.jsonValue().map((value): FormatterConfigText => ({ kind: "text", text: JSON.stringify(value) })),
      fc.constant<FormatterConfigText>({ kind: "unreadable" }),
    );
    const filesArb = fc.uniqueArray(fc.tuple(fc.constantFrom(...FORMATTER_CONFIG_FILES), contentArb), { selector: ([path]) => path, maxLength: 6 });
    fc.assert(fc.property(filesArb, (files) => {
      const layout = skeletonLayoutOf(new Map(files));
      if (layout.kind === "unformatted") return;
      for (const width of [layout.layout.lineWidth, layout.layout.indent.width]) {
        expect(Number.isInteger(width) && width >= 1).toBe(true);
      }
    }));
  });

  it("ADR-0153: columnsOf mints only whole numbers of at least one column", () => {
    expect(columnsOf(1)).toBe(1);
    expect(columnsOf(320)).toBe(320);
    for (const refused of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(columnsOf(refused)).toBeNull();
  });
});

// The no-follow leaf reader needs POSIX anchored-filesystem operations, and Loom refuses win32.
describe.skipIf(process.platform === "win32")("observeSkeletonLayout — the repository root", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const repository = (): string => {
    const root = mkdtempSync(join(tmpdir(), "loom-formatter-layout-"));
    roots.push(root);
    return root;
  };

  it("ADR-0153: reads the root biome.json, and a repository with none is unformatted", () => {
    const root = repository();
    expect(observeSkeletonLayout(root)).toEqual(UNFORMATTED);
    writeFileSync(join(root, "biome.json"), JSON.stringify(RECLAW_BIOME));
    expect(observeSkeletonLayout(root)).toEqual(formattedLayout(BIOME_RECLAW));
  });

  it("ADR-0153: a configuration reached through a link, or one that is a directory, is declined rather than followed", () => {
    const root = repository();
    const elsewhere = repository();
    writeFileSync(join(elsewhere, "biome.json"), JSON.stringify(RECLAW_BIOME));
    symlinkSync(join(elsewhere, "biome.json"), join(root, "biome.json"));
    expect(observeSkeletonLayout(root)).toEqual(UNFORMATTED);
    const other = repository();
    mkdirSync(join(other, ".prettierrc.json"));
    expect(observeSkeletonLayout(other)).toEqual(UNFORMATTED);
  });
});
