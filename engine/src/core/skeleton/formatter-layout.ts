/**
 * The project formatter's layout for TypeScript (ADR-0153), read from the
 * configuration files at the repository root: Biome's `biome.json` or
 * `biome.jsonc` first, else the first Prettier configuration in Prettier's own
 * search order. Every default is the formatter's own, so the layout is the
 * one the formatter prints with.
 *
 * A configuration Loom cannot reproduce exactly yields the `unformatted`
 * layout, never a guess: a Biome `extends`, a Biome or Prettier override that
 * may set formatting, a Prettier configuration written as YAML, TOML or code,
 * a shared Prettier configuration named by a string, an `.editorconfig` that
 * could supply an option the configuration leaves unset, a disabled formatter,
 * or a file that is unreadable, fails to parse or sets an option of the wrong
 * type. No configuration at all is `unformatted` too.
 *
 * Pure: the shell reads `FORMATTER_CONFIG_FILES` and hands over what it found.
 */

import { parseJsoncText } from "../jsonc-text";
import { isRecord } from "../plain-record";
import type { Columns, FormatterLayout, IndentUnit, SkeletonLayout, StringQuote, TrailingCommas } from "./types";

/** Biome's configuration files, the one it prefers first. */
const BIOME_FILES = ["biome.json", "biome.jsonc"] as const;

/** Prettier's configuration files at one directory, in the order Prettier searches them. */
const PRETTIER_FILES = [
  "package.json",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yaml",
  ".prettierrc.yml",
  ".prettierrc.json5",
  ".prettierrc.js",
  ".prettierrc.ts",
  ".prettierrc.mjs",
  ".prettierrc.mts",
  ".prettierrc.cjs",
  ".prettierrc.cts",
  "prettier.config.js",
  "prettier.config.ts",
  "prettier.config.mjs",
  "prettier.config.mts",
  "prettier.config.cjs",
  "prettier.config.cts",
  ".prettierrc.toml",
] as const;

type PrettierFile = (typeof PRETTIER_FILES)[number];

/** The Prettier files read as JSON (`.prettierrc` may hold JSON or YAML; YAML does not parse and is declined). */
const PRETTIER_JSON_FILES: ReadonlySet<PrettierFile> = new Set([".prettierrc", ".prettierrc.json", ".prettierrc.json5"]);

const EDITORCONFIG = ".editorconfig";

/** Every repository-root file the layout depends on. */
export const FORMATTER_CONFIG_FILES = [...BIOME_FILES, ...PRETTIER_FILES, EDITORCONFIG] as const;

export type FormatterConfigFile = (typeof FORMATTER_CONFIG_FILES)[number];

/** A configuration file the shell found: its text, or that it could not be read. */
export type FormatterConfigText = Readonly<{ kind: "text"; text: string }> | Readonly<{ kind: "unreadable" }>;

/** The files present at the repository root; a file not in the map is absent. */
export type FormatterConfigFiles = ReadonlyMap<FormatterConfigFile, FormatterConfigText>;

const UNFORMATTED: SkeletonLayout = Object.freeze({ kind: "unformatted" });

/** `value` as `Columns` when it is a whole number of at least one column; the one place the brand is minted. */
export const columnsOf = (value: number): Columns | null =>
  Number.isInteger(value) && value >= 1 ? (value as Columns) : null;

/** The layout with its widths as `Columns`; `unformatted` when a width is below one column. */
function formatted(layout: Readonly<{
  lineWidth: number;
  indent: Readonly<{ kind: IndentUnit["kind"]; width: number }>;
  quote: StringQuote;
  semicolons: boolean;
  trailingCommas: TrailingCommas;
  bracketSpacing: boolean;
}>): SkeletonLayout {
  const lineWidth = columnsOf(layout.lineWidth);
  const indentWidth = columnsOf(layout.indent.width);
  if (lineWidth === null || indentWidth === null) return UNFORMATTED;
  const value: FormatterLayout = Object.freeze({
    ...layout,
    lineWidth,
    indent: Object.freeze({ kind: layout.indent.kind, width: indentWidth }),
  });
  return Object.freeze({ kind: "formatted", layout: value });
}

/** The parsed JSON(C) value of a readable file; undefined when it is unreadable or does not parse. */
function jsonOf(file: FormatterConfigText): unknown {
  if (file.kind === "unreadable") return undefined;
  const parsed = parseJsoncText(file.text);
  return parsed.ok ? parsed.value : undefined;
}

// ---------------------------------------------------------------------------
// Configuration sections
// ---------------------------------------------------------------------------

type Guard<T> = (value: unknown) => value is T;

/** Each option a section is read for, and the guard its value must pass. */
type SectionSpec = Readonly<Record<string, Guard<unknown>>>;

/** A section read by its spec: each option the file sets, with its guarded type. */
type Section<S extends SectionSpec> = { readonly [K in keyof S]?: S[K] extends Guard<infer T> ? T : never };

const isBoolean: Guard<boolean> = (value): value is boolean => typeof value === "boolean";
const isWhole: Guard<number> = (value): value is number => Number.isInteger(value);
const isList: Guard<readonly unknown[]> = (value): value is readonly unknown[] => Array.isArray(value);
const isPresent: Guard<unknown> = (_value): _value is unknown => true;
const oneOf = <T extends string>(...values: readonly T[]): Guard<T> =>
  (value): value is T => typeof value === "string" && values.some((allowed) => allowed === value);
const isTrailingCommas: Guard<TrailingCommas> = oneOf("all", "es5", "none");

/**
 * The options of one configuration section (an object, or absent), each the
 * value its guard accepts; an option written as null is unset, as the
 * formatters read it. Null when the section, or any option it sets, has the
 * wrong type: the formatter would refuse that configuration.
 */
function sectionOf<S extends SectionSpec>(raw: unknown, spec: S): Section<S> | null {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) return null;
  const set = Object.entries(spec).flatMap(([option, accepts]) => {
    const value = raw[option];
    return value === undefined || value === null ? [] : [{ option, value, accepted: accepts(value) }];
  });
  if (set.some(({ accepted }) => !accepted)) return null;
  // Every option kept passed the guard its spec names, which is what `Section<S>` states.
  return Object.fromEntries(set.map(({ option, value }) => [option, value])) as Section<S>;
}

// ---------------------------------------------------------------------------
// Biome
// ---------------------------------------------------------------------------

/** The layout options Biome reads both at `formatter` and at `javascript.formatter` (the latter wins). */
const BIOME_SHARED = {
  enabled: isBoolean,
  indentStyle: oneOf("tab", "space"),
  indentWidth: isWhole,
  indentSize: isWhole,
  lineWidth: isWhole,
  bracketSpacing: isBoolean,
} as const;

const BIOME_ROOT = { extends: isPresent, overrides: isPresent, formatter: isPresent, javascript: isPresent } as const;
const BIOME_FORMATTER = { ...BIOME_SHARED, useEditorconfig: isBoolean } as const;
const BIOME_JAVASCRIPT = { formatter: isPresent } as const;
const BIOME_JAVASCRIPT_FORMATTER = {
  ...BIOME_SHARED,
  quoteStyle: oneOf("single", "double"),
  semicolons: oneOf("always", "asNeeded"),
  trailingCommas: isTrailingCommas,
  trailingComma: isTrailingCommas,
} as const;

/** Whether the overrides may change how some file is formatted: one that sets formatting, or a value that is no list of objects. */
const overridesFormatting = (overrides: unknown): boolean =>
  overrides !== undefined
  && (!Array.isArray(overrides) || overrides.some((override) => !isRecord(override) || "formatter" in override || "javascript" in override));

function biomeLayout(file: FormatterConfigText, editorconfigPresent: boolean): SkeletonLayout {
  const raw = jsonOf(file);
  const config = isRecord(raw) ? sectionOf(raw, BIOME_ROOT) : null;
  if (config === null || config.extends !== undefined || overridesFormatting(config.overrides)) return UNFORMATTED;
  const general = sectionOf(config.formatter, BIOME_FORMATTER);
  const javascript = sectionOf(config.javascript, BIOME_JAVASCRIPT);
  const js = javascript === null ? null : sectionOf(javascript.formatter, BIOME_JAVASCRIPT_FORMATTER);
  if (general === null || js === null || general.enabled === false || js.enabled === false) return UNFORMATTED;
  const indentStyle = js.indentStyle ?? general.indentStyle;
  const indentWidth = js.indentWidth ?? js.indentSize ?? general.indentWidth ?? general.indentSize;
  const lineWidth = js.lineWidth ?? general.lineWidth;
  const editorconfigApplies = editorconfigPresent && general.useEditorconfig !== false;
  if (editorconfigApplies && (indentStyle === undefined || indentWidth === undefined || lineWidth === undefined)) return UNFORMATTED;
  return formatted({
    lineWidth: lineWidth ?? 80,
    indent: { kind: indentStyle ?? "tab", width: indentWidth ?? 2 },
    quote: js.quoteStyle === "single" ? "'" : "\"",
    semicolons: js.semicolons !== "asNeeded",
    trailingCommas: js.trailingCommas ?? js.trailingComma ?? "all",
    bracketSpacing: js.bracketSpacing ?? general.bracketSpacing ?? true,
  });
}

// ---------------------------------------------------------------------------
// Prettier
// ---------------------------------------------------------------------------

const PRETTIER_OPTIONS = {
  printWidth: isWhole,
  tabWidth: isWhole,
  useTabs: isBoolean,
  semi: isBoolean,
  singleQuote: isBoolean,
  trailingComma: isTrailingCommas,
  bracketSpacing: isBoolean,
  overrides: isList,
} as const;

function prettierLayout(raw: unknown, editorconfigPresent: boolean): SkeletonLayout {
  const options = isRecord(raw) ? sectionOf(raw, PRETTIER_OPTIONS) : null;
  if (options === null || (options.overrides ?? []).length > 0) return UNFORMATTED;
  const { printWidth, tabWidth, useTabs } = options;
  if (editorconfigPresent && (printWidth === undefined || tabWidth === undefined || useTabs === undefined)) return UNFORMATTED;
  return formatted({
    lineWidth: printWidth ?? 80,
    indent: { kind: useTabs === true ? "tab" : "space", width: tabWidth ?? 2 },
    quote: options.singleQuote === true ? "'" : "\"",
    semicolons: options.semi ?? true,
    trailingCommas: options.trailingComma ?? "all",
    bracketSpacing: options.bracketSpacing ?? true,
  });
}

/** The first Prettier configuration in search order: its options' layout, or null when none is present. */
function firstPrettierLayout(files: FormatterConfigFiles, editorconfigPresent: boolean): SkeletonLayout | null {
  for (const path of PRETTIER_FILES) {
    const file = files.get(path);
    if (file === undefined) continue;
    if (path !== "package.json") return PRETTIER_JSON_FILES.has(path) ? prettierLayout(jsonOf(file), editorconfigPresent) : UNFORMATTED;
    // A package.json configures Prettier only through its "prettier" key.
    const manifest = jsonOf(file);
    if (!isRecord(manifest)) return UNFORMATTED;
    if (manifest.prettier !== undefined) return prettierLayout(manifest.prettier, editorconfigPresent);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The layout a TypeScript skeleton is printed in, from the repository-root configuration files. Pure and total. */
export function skeletonLayoutOf(files: FormatterConfigFiles): SkeletonLayout {
  const editorconfigPresent = files.has(EDITORCONFIG);
  const biome = BIOME_FILES.map((path) => files.get(path)).find((file) => file !== undefined);
  if (biome !== undefined) return biomeLayout(biome, editorconfigPresent);
  return firstPrettierLayout(files, editorconfigPresent) ?? UNFORMATTED;
}
