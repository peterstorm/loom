/** Looks at what this machine has for a run on a CLI backend (imperative shell for `core/cli-machine.ts`). */

import { closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { match } from "ts-pattern";
import {
  classifyAgyMcpConfig,
  MAX_AGY_CONFIG_BYTES,
  parseAgyPluginsManifest,
  type AgyGlobalManifestPath,
} from "../core/agy-global-mcp";
import type { CliMachine } from "../core/backend-availability";
import { compareStrings } from "../core/ordering";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { programPath } from "./cli-login";
import { describeCause } from "./describe-cause";
import { lstatOrNull } from "./path-presence";

/**
 * Global `agy` customization files that still run beside Loom's isolated
 * (`inheritCustomizations: false`, `inheritMcp: false`) workers (ADR-0232).
 *
 * Measured on `agy` 1.6.1: non-MCP global customizations — global plugins
 * without `mcp_config.json`, `~/.gemini/config/hooks.json`, global rules,
 * skills, agents, workflows, `AGENTS.md` and `GEMINI.md` — neither fire nor
 * reach Loom's agents. Global MCP servers (`~/.gemini/config/mcp_config.json`
 * and any plugin's `mcp_config.json`) still spawn processes at language-server
 * startup, so Loom refuses `agy` while any global MCP configuration exists or
 * cannot be proved absent.
 */
const GLOBAL_MCP_CONFIG_PATH = ".gemini/config/mcp_config.json";
const GLOBAL_PLUGINS_DIR_PATH = ".gemini/config/plugins";
const GLOBAL_PLUGINS_MANIFEST_PATH = ".gemini/config/plugins.json";
const MAX_MANIFEST_DEPTH = 16;
const MAX_MANIFEST_COUNT = 64;

type InspectionOutcome = DomainResult<readonly string[], string>;
type BoundedFileRead =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "non-file" }>
  | Readonly<{ kind: "oversize" }>
  | Readonly<{ kind: "text"; content: string }>;

const foundNone: InspectionOutcome = success(Object.freeze([]));
const foundOne = (label: string): InspectionOutcome => success(Object.freeze([label]));

/** Display label relative to `home` when inside it, else the absolute path. */
function displayLabel(home: string, target: string): string {
  const rel = relative(home, target);
  const insideHome = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  return insideHome ? rel : target;
}

/** Lower one validated `AgyGlobalManifestPath` to an absolute filesystem path. */
function lowerManifestPath(home: string, parsed: AgyGlobalManifestPath): string {
  return match(parsed)
    .with({ kind: "home" }, ({ relativeSegments }) =>
      relativeSegments.length === 0 ? home : join(home, ...relativeSegments))
    .with({ kind: "absolute" }, ({ path }) => path)
    .exhaustive();
}

/**
 * Open and read one regular file without following a final symlink (`O_NOFOLLOW`)
 * and without trusting `stat.size` alone (closes TOCTOU and 0-size virtual-file streams).
 */
function readBoundedRegularFile(path: string): BoundedFileRead {
  if (typeof fsConstants.O_NOFOLLOW !== "number" || fsConstants.O_NOFOLLOW === 0) {
    throw new Error("O_NOFOLLOW is unavailable on this platform");
  }
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    if (code === "ELOOP" || code === "EISDIR") return { kind: "non-file" };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: "non-file" };
    if (stat.size > MAX_AGY_CONFIG_BYTES) return { kind: "oversize" };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(16_384);
    while (total <= MAX_AGY_CONFIG_BYTES) {
      const limit = Math.min(chunk.length, MAX_AGY_CONFIG_BYTES + 1 - total);
      const read = readSync(fd, chunk, 0, limit, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_AGY_CONFIG_BYTES) return { kind: "oversize" };
      chunks.push(Buffer.from(chunk.subarray(0, read)));
    }
    return { kind: "text", content: Buffer.concat(chunks, total).toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

/** Inspect one `mcp_config.json`: absent or empty is clean; servers or a non-file blocks; corrupt JSON fails the check. */
function inspectMcpConfigFile(home: string, path: string): InspectionOutcome {
  const label = displayLabel(home, path);
  return match(readBoundedRegularFile(path))
    .returnType<InspectionOutcome>()
    .with({ kind: "absent" }, () => foundNone)
    .with({ kind: "non-file" }, () => foundOne(label))
    .with({ kind: "oversize" }, () => failure(`${label} exceeds the ${MAX_AGY_CONFIG_BYTES}-byte configuration read limit`))
    .with({ kind: "text" }, ({ content }) => match(classifyAgyMcpConfig(content))
      .returnType<InspectionOutcome>()
      .with({ kind: "empty" }, () => foundNone)
      .with({ kind: "servers" }, () => foundOne(label))
      .with({ kind: "unreadable" }, ({ reason }) => failure(`${label} could not be parsed: ${reason}`))
      .exhaustive())
    .exhaustive();
}

/** Inspect one nested `include_only` subpath under a plugins directory, failing closed on any symlink along it. */
function inspectIncludedSubpath(home: string, dirPath: string, segments: readonly string[]): InspectionOutcome {
  if (segments.length <= 1) return foundNone;
  let current = dirPath;
  for (const segment of segments) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null) return foundNone;
    if (stat.isSymbolicLink()) return foundOne(displayLabel(home, current));
    if (!stat.isDirectory()) return foundNone;
  }
  return inspectMcpConfigFile(home, join(current, "mcp_config.json"));
}

/** Inspect one plugins directory (directly, one level deep, plus any nested `include_only` subpaths). */
function inspectPluginsDir(home: string, dirPath: string, includeOnly: readonly (readonly string[])[] = []): InspectionOutcome {
  const dirLabel = displayLabel(home, dirPath);
  const stat = lstatOrNull(dirPath);
  if (stat === null) return foundNone;
  if (!stat.isDirectory()) return foundOne(dirLabel);

  const findings: string[] = [];
  const directMcp = inspectMcpConfigFile(home, join(dirPath, "mcp_config.json"));
  if (!directMcp.ok) return directMcp;
  findings.push(...directMcp.value);

  const entries = readdirSync(dirPath).sort(compareStrings);
  for (const name of entries) {
    const child = join(dirPath, name);
    const childStat = lstatOrNull(child);
    // An entry that disappeared between readdir and lstat (e.g. a concurrent install's staging folder) is absent.
    if (childStat === null) continue;
    if (childStat.isSymbolicLink()) {
      findings.push(displayLabel(home, child));
      continue;
    }
    if (!childStat.isDirectory()) continue;
    const mcp = inspectMcpConfigFile(home, join(child, "mcp_config.json"));
    if (!mcp.ok) return mcp;
    findings.push(...mcp.value);
  }
  for (const segments of includeOnly) {
    const nested = inspectIncludedSubpath(home, dirPath, segments);
    if (!nested.ok) return nested;
    findings.push(...nested.value);
  }
  return success(Object.freeze(findings));
}

/** Inspect `plugins.json` and any inherited manifests for plugins declaring MCP servers. */
function inspectPluginsManifest(
  home: string,
  manifestPath: string,
  ancestors: ReadonlySet<string>,
  budget: { remaining: number },
  depth: number,
): InspectionOutcome {
  const label = displayLabel(home, manifestPath);
  if (depth > MAX_MANIFEST_DEPTH) return failure(`${label} exceeds maximum manifest inheritance depth (${MAX_MANIFEST_DEPTH})`);
  if (budget.remaining <= 0) return failure(`${label} exceeds maximum plugins manifest fan-out (${MAX_MANIFEST_COUNT})`);

  const content = match(readBoundedRegularFile(manifestPath))
    .returnType<DomainResult<string, InspectionOutcome>>()
    .with({ kind: "absent" }, () => failure(depth === 0 ? foundNone : failure(`inherited plugins manifest is missing: ${label}`)))
    .with({ kind: "non-file" }, () => failure(foundOne(label)))
    .with({ kind: "oversize" }, () => failure(failure(`${label} exceeds the ${MAX_AGY_CONFIG_BYTES}-byte configuration read limit`)))
    .with({ kind: "text" }, ({ content: text }) => success(text))
    .exhaustive();
  if (!content.ok) return content.error;

  const canonical = realpathSync.native(manifestPath);
  if (ancestors.has(canonical)) return failure(`plugins manifest cycle detected at ${label}`);
  budget.remaining -= 1;
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(canonical);

  const parsed = parseAgyPluginsManifest(content.value);
  if (!parsed.ok) return failure(`${label} could not be parsed: ${parsed.error}`);

  const findings: string[] = [];
  for (const inherited of parsed.value.inherits) {
    const nextPath = lowerManifestPath(home, inherited.path);
    const sub = inspectPluginsManifest(home, nextPath, nextAncestors, budget, depth + 1);
    if (!sub.ok) return sub;
    findings.push(...sub.value);
  }
  for (const entry of parsed.value.entries) {
    const entryDir = lowerManifestPath(home, entry.path);
    const sub = inspectPluginsDir(home, entryDir, entry.includeOnly);
    if (!sub.ok) return sub;
    findings.push(...sub.value);
  }
  return success(Object.freeze(findings));
}

/** Which global customizations of the operator's own `agy` would still run beside Loom's isolated workers (ADR-0232). */
export function observeAgyCustomizations(env: NodeJS.ProcessEnv): CliMachine["agyCustomizations"] {
  const root = resolve(env.HOME === undefined || env.HOME === "" ? homedir() : env.HOME);
  try {
    const checks: readonly InspectionOutcome[] = [
      inspectMcpConfigFile(root, resolve(root, GLOBAL_MCP_CONFIG_PATH)),
      inspectPluginsDir(root, resolve(root, GLOBAL_PLUGINS_DIR_PATH)),
      inspectPluginsManifest(root, resolve(root, GLOBAL_PLUGINS_MANIFEST_PATH), new Set(), { remaining: MAX_MANIFEST_COUNT }, 0),
    ];
    const findings: string[] = [];
    for (const check of checks) {
      if (!check.ok) return check;
      for (const item of check.value) {
        if (!findings.includes(item)) findings.push(item);
      }
    }
    return success(Object.freeze(findings));
  } catch (cause) {
    return failure(describeCause(cause));
  }
}

export const observeCliMachine = (env: NodeJS.ProcessEnv): CliMachine => Object.freeze({
  node: programPath("node", env) !== null,
  bun: programPath("bun", env) !== null,
  agyCustomizations: observeAgyCustomizations(env),
});
