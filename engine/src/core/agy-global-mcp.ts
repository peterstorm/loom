/**
 * Pure parsers for global `agy` MCP and plugin-manifest files (ADR-0232).
 *
 * `agy` 1.6.1 isolates every non-MCP global customization (hooks, plugins'
 * hooks/rules/skills/agents, global rules/skills/agents/workflows, `AGENTS.md`,
 * `GEMINI.md`) when an agent declares `inheritCustomizations: false` and
 * `inheritMcp: false`. Global MCP servers (`~/.gemini/config/mcp_config.json`
 * and any `mcp_config.json` inside a global plugin) still spawn processes at
 * language-server startup, so Loom fails closed on those alone.
 *
 * Pure module: no I/O, no filesystem access. `utils/cli-machine.ts` reads the
 * files with `O_NOFOLLOW` + bounded reads and walks manifests; this module
 * parses and validates every config and path before the shell touches disk.
 */

import { assertUniqueJsonKeys } from "./jsonc-text";
import { failure, nonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { isRecord, isTrimmedText, type UnknownRecord } from "./plain-record";

/** Maximum file size read for a global `mcp_config.json` or `plugins.json` (1 MiB). */
export const MAX_AGY_CONFIG_BYTES = 1_048_576;

/** What one `mcp_config.json` declares. */
export type AgyMcpConfigReading =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "servers"; names: NonEmpty<string> }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

const EMPTY_MCP: AgyMcpConfigReading = Object.freeze({ kind: "empty" as const });

const unreadableMcp = (reason: string): AgyMcpConfigReading =>
  Object.freeze({ kind: "unreadable" as const, reason });

function parseStrictJsonObject(text: string): DomainResult<UnknownRecord, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Do not quote JSON.parse's message: mcp_config.json may contain API keys or Bearer tokens.
    return failure("invalid JSON");
  }
  const unique = assertUniqueJsonKeys(text);
  if (!unique.ok) return unique;
  if (!isRecord(parsed)) return failure("root value must be a JSON object");
  return success(parsed);
}

/**
 * Classify the text of one `mcp_config.json` file.
 *
 * Only an empty/whitespace file, `{}` or `{"mcpServers": {}}` proves no server
 * is configured. Any server entry, duplicate JSON key, unknown top-level key,
 * malformed JSON or wrong field type fails closed.
 */
export function classifyAgyMcpConfig(text: string): AgyMcpConfigReading {
  if (text.trim() === "") return EMPTY_MCP;
  const root = parseStrictJsonObject(text);
  if (!root.ok) return unreadableMcp(root.error);
  const keys = Object.keys(root.value);
  if (keys.length === 0) return EMPTY_MCP;
  const unknownKeys = keys.filter((key) => key !== "mcpServers");
  if (unknownKeys.length > 0) {
    return unreadableMcp(`unrecognized top-level key(s): ${unknownKeys.join(", ")}`);
  }
  const servers = root.value.mcpServers;
  if (!isRecord(servers)) return unreadableMcp("mcpServers must be a JSON object");
  const names = nonEmpty(Object.keys(servers).sort());
  return names === null
    ? EMPTY_MCP
    : Object.freeze({ kind: "servers" as const, names });
}

/**
 * One validated path in a global `plugins.json` manifest (parsed, never raw).
 *
 * Relative paths are rejected because `agy` can resolve them against the
 * active workspace root, which global availability checks cannot know. Paths
 * containing `..` segments or backslashes are rejected so lexical cleaning
 * never disagrees with OS symlink resolution.
 */
export type AgyGlobalManifestPath =
  | Readonly<{ kind: "home"; relativeSegments: readonly string[] }>
  | Readonly<{ kind: "absolute"; path: string }>;

/** One validated `inherits` entry in a global `plugins.json` manifest. */
export type AgyPluginManifestInherit = Readonly<{ path: AgyGlobalManifestPath }>;

/** One validated `entries` item in a global `plugins.json` manifest. */
export type AgyPluginManifestEntry = Readonly<{
  path: AgyGlobalManifestPath;
  includeOnly: readonly (readonly string[])[];
}>;

/** The validated targets of a global `plugins.json` manifest (`inherits` and `entries`). */
export type AgyPluginsManifest = Readonly<{
  inherits: readonly AgyPluginManifestInherit[];
  entries: readonly AgyPluginManifestEntry[];
}>;

const EMPTY_MANIFEST: AgyPluginsManifest = Object.freeze({
  inherits: Object.freeze([]),
  entries: Object.freeze([]),
});

const ALLOWED_MANIFEST_KEYS: ReadonlySet<string> = new Set(["inherits", "entries", "exclude"]);
const ALLOWED_ENTRY_KEYS: ReadonlySet<string> = new Set(["path", "include_only", "exclude"]);

function normalizeSafeSegments(raw: string, label: string): DomainResult<readonly string[], string> {
  if (raw.includes("\\")) return failure(`${label} must not contain backslashes`);
  const parts = raw.split("/");
  const segments: string[] = [];
  for (const part of parts) {
    if (part === "..") return failure(`${label} must not contain ".." segments`);
    if (part !== "" && part !== ".") segments.push(part);
  }
  return success(Object.freeze(segments));
}

/** Parse one `path` field in global `plugins.json` (`~`, `~/...`, or `/...` only; no `..` or `\`). */
export function parseGlobalManifestPath(raw: unknown, label: string): DomainResult<AgyGlobalManifestPath, string> {
  if (!isTrimmedText(raw)) return failure(`${label} must be a trimmed non-empty string`);
  if (raw === "~") return success(Object.freeze({ kind: "home" as const, relativeSegments: Object.freeze([]) }));
  if (raw.startsWith("~/")) {
    const segments = normalizeSafeSegments(raw.slice(2), label);
    if (!segments.ok) return segments;
    return success(Object.freeze({ kind: "home" as const, relativeSegments: segments.value }));
  }
  if (raw.startsWith("/")) {
    const segments = normalizeSafeSegments(raw.slice(1), label);
    if (!segments.ok) return segments;
    return success(Object.freeze({ kind: "absolute" as const, path: `/${segments.value.join("/")}` }));
  }
  return failure(`${label} must be an absolute or ~/ path (relative paths in global plugins.json can resolve against a workspace root)`);
}

/** Parse one `entries[].include_only` relative subpath into clean path segments. */
export function parseAgyIncludeSubpath(raw: unknown, label: string): DomainResult<readonly string[], string> {
  if (!isTrimmedText(raw)) return failure(`${label} must be a trimmed non-empty string`);
  if (raw.startsWith("/") || raw.startsWith("~")) {
    return failure(`${label} must be a relative subpath without a leading "/" or "~"`);
  }
  const segments = normalizeSafeSegments(raw, label);
  if (!segments.ok) return segments;
  if (segments.value.length === 0) return failure(`${label} must name at least one path segment`);
  return segments;
}

function parseTrimmedStringArray(raw: unknown, label: string): DomainResult<readonly string[], string> {
  if (raw === undefined) return success(Object.freeze([]));
  if (!Array.isArray(raw)) return failure(`${label} must be a JSON array`);
  const items: string[] = [];
  for (let index = 0; index < raw.length; index++) {
    const item: unknown = raw[index];
    if (!isTrimmedText(item)) return failure(`${label}[${index}] must be a trimmed non-empty string`);
    items.push(item);
  }
  return success(Object.freeze(items));
}

function parseIncludeOnlySubpaths(raw: unknown, label: string): DomainResult<readonly (readonly string[])[], string> {
  if (raw === undefined) return success(Object.freeze([]));
  if (!Array.isArray(raw)) return failure(`${label} must be a JSON array`);
  const items: (readonly string[])[] = [];
  for (let index = 0; index < raw.length; index++) {
    const parsed = parseAgyIncludeSubpath(raw[index], `${label}[${index}]`);
    if (!parsed.ok) return parsed;
    items.push(parsed.value);
  }
  return success(Object.freeze(items));
}

function validateEntryRecord(raw: unknown, label: string): DomainResult<UnknownRecord, string> {
  if (!isRecord(raw)) return failure(`${label} must be a JSON object`);
  const extra = Object.keys(raw).filter((key) => !ALLOWED_ENTRY_KEYS.has(key));
  if (extra.length > 0) return failure(`${label} has unrecognized key(s): ${extra.join(", ")}`);
  const exclude = parseTrimmedStringArray(raw.exclude, `${label}.exclude`);
  if (!exclude.ok) return exclude;
  return success(raw);
}

function parseInheritList(root: UnknownRecord): DomainResult<readonly AgyPluginManifestInherit[], string> {
  const raw = root.inherits;
  if (raw === undefined) return success(Object.freeze([]));
  if (!Array.isArray(raw)) return failure("inherits must be a JSON array");
  const items: AgyPluginManifestInherit[] = [];
  for (let index = 0; index < raw.length; index++) {
    const label = `inherits[${index}]`;
    const record = validateEntryRecord(raw[index], label);
    if (!record.ok) return record;
    const path = parseGlobalManifestPath(record.value.path, `${label}.path`);
    if (!path.ok) return path;
    // `inherits[].include_only` narrows inherited entries by name/suffix (never widens),
    // so validate its wire shape and inspect inherited entries conservatively.
    const includeOnly = parseTrimmedStringArray(record.value.include_only, `${label}.include_only`);
    if (!includeOnly.ok) return includeOnly;
    items.push(Object.freeze({ path: path.value }));
  }
  return success(Object.freeze(items));
}

function parseEntryList(root: UnknownRecord): DomainResult<readonly AgyPluginManifestEntry[], string> {
  const raw = root.entries;
  if (raw === undefined) return success(Object.freeze([]));
  if (!Array.isArray(raw)) return failure("entries must be a JSON array");
  const items: AgyPluginManifestEntry[] = [];
  for (let index = 0; index < raw.length; index++) {
    const label = `entries[${index}]`;
    const record = validateEntryRecord(raw[index], label);
    if (!record.ok) return record;
    const path = parseGlobalManifestPath(record.value.path, `${label}.path`);
    if (!path.ok) return path;
    const includeOnly = parseIncludeOnlySubpaths(record.value.include_only, `${label}.include_only`);
    if (!includeOnly.ok) return includeOnly;
    items.push(Object.freeze({ path: path.value, includeOnly: includeOnly.value }));
  }
  return success(Object.freeze(items));
}

/**
 * Parse the text of one global `plugins.json` manifest.
 *
 * Empty/whitespace or `{}` declares no plugins. Any malformed JSON, duplicate
 * JSON key, relative or traversal path, wrong field shape, or unrecognized
 * key fails closed so a manifest Loom cannot read never hides a global
 * plugin's MCP server.
 */
export function parseAgyPluginsManifest(text: string): DomainResult<AgyPluginsManifest, string> {
  if (text.trim() === "") return success(EMPTY_MANIFEST);
  const root = parseStrictJsonObject(text);
  if (!root.ok) return root;
  const extra = Object.keys(root.value).filter((key) => !ALLOWED_MANIFEST_KEYS.has(key));
  if (extra.length > 0) return failure(`unrecognized top-level key(s): ${extra.join(", ")}`);
  const topExclude = parseTrimmedStringArray(root.value.exclude, "exclude");
  if (!topExclude.ok) return topExclude;
  const inherits = parseInheritList(root.value);
  if (!inherits.ok) return inherits;
  const entries = parseEntryList(root.value);
  if (!entries.ok) return entries;
  return success(Object.freeze({ inherits: inherits.value, entries: entries.value }));
}
