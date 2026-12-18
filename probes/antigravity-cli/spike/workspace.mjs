#!/usr/bin/env node
// Prepare an Antigravity worker workspace so untrusted repo hooks/plugins/MCP
// servers and custom-agent/rules/skills/workflow/prompt customizations do not
// auto-load. `agy -p` discovers workspace .agents/... entries (plus alternate
// .agent/_agent/_agents directories), AGENTS.md and GEMINI.md without a trust
// prompt (probe recording 035, upstream #1400). A worker must run in a
// workspace where those entries are gone.
//
// Production path: a Loom-controlled worktree with these entries removed
// before launch. This helper is the spike's local implementation plus a tiny
// CLI for manual verification:
//   node workspace.mjs check <dir>
//   node workspace.mjs strip <dir>

import { lstatSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const AGY_CUSTOMIZATION_DIRECTORY_NAMES = Object.freeze([".agents", ".agent", "_agents", "_agent"]);
const AGY_SYMLINK_REFUSED_DIRECTORIES = Object.freeze([...AGY_CUSTOMIZATION_DIRECTORY_NAMES, ".gemini"]);
const UNTRUSTED_CUSTOMIZATION_ENTRIES = Object.freeze([
  "hooks.json",
  "plugins",
  "plugins.json",
  "mcp_config.json",
  "agents",
  "agents.json",
  "rules",
  "rules.json",
  "skills",
  "skills.json",
  "workflows",
  "workflows.json",
]);
const UNTRUSTED_WORKSPACE_PROMPT_FILES = Object.freeze(["AGENTS.md", "GEMINI.md"]);
const UNTRUSTED_WORKSPACE_CONFIG_FILE = ".gemini/config.json";

export const UNTRUSTED_WORKSPACE_HOOK_ENTRIES = Object.freeze(
  AGY_CUSTOMIZATION_DIRECTORY_NAMES.flatMap((directory) =>
    UNTRUSTED_CUSTOMIZATION_ENTRIES.map((entry) => `${directory}/${entry}`)),
);

function entryExists(root, relativePath) {
  const target = resolve(root, relativePath);
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function customizationDirectoryIsSymlink(root, directory) {
  try {
    return lstatSync(join(root, directory)).isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** Which untrusted workspace customization entries currently exist under `workspace`. */
export function findWorkspaceHookEntries(workspace) {
  const root = resolve(workspace);
  const found = UNTRUSTED_WORKSPACE_HOOK_ENTRIES.filter((entry) => entryExists(root, entry));
  const promptFiles = UNTRUSTED_WORKSPACE_PROMPT_FILES.filter((entry) => entryExists(root, entry));
  const configFile = entryExists(root, UNTRUSTED_WORKSPACE_CONFIG_FILE) ? [UNTRUSTED_WORKSPACE_CONFIG_FILE] : [];
  const symlinks = AGY_SYMLINK_REFUSED_DIRECTORIES
    .filter((directory) => customizationDirectoryIsSymlink(root, directory))
    .map((directory) => `${directory} (symlinked directory)`);
  return Object.freeze([...symlinks, ...found, ...promptFiles, ...configFile]);
}

/**
 * Remove untrusted workspace customization and prompt entries from
 * `workspace`. Refuses to walk through a symlinked customization directory so
 * a malicious checkout cannot make the strip delete files outside the
 * workspace.
 */
export function stripWorkspaceAgentHooks(workspace) {
  const root = resolve(workspace);
  for (const directory of AGY_SYMLINK_REFUSED_DIRECTORIES) {
    if (customizationDirectoryIsSymlink(root, directory)) {
      throw new Error(`refusing to strip a symlinked ${directory} directory: ${join(root, directory)}`);
    }
  }

  const entries = [
    ...UNTRUSTED_WORKSPACE_HOOK_ENTRIES,
    ...UNTRUSTED_WORKSPACE_PROMPT_FILES,
    UNTRUSTED_WORKSPACE_CONFIG_FILE,
  ];
  const removed = [];
  for (const relativePath of entries) {
    const target = resolve(root, relativePath);
    if (target === root || !target.startsWith(root + sep)) {
      throw new Error(`refusing to remove outside workspace: ${relativePath}`);
    }
    if (!entryExists(root, relativePath)) continue;
    rmSync(target, { recursive: true, force: true });
    removed.push(relativePath);
  }
  return Object.freeze(removed);
}

function usage() {
  return [
    "Usage: node workspace.mjs check <workspace>",
    "       node workspace.mjs strip <workspace>",
    "check exits 1 when untrusted agy customization entries are present.",
  ].join("\n");
}

function main(argv) {
  const [command, workspace] = argv;
  if ((command !== "check" && command !== "strip") || !workspace) {
    console.error(usage());
    return 2;
  }
  const root = resolve(workspace);
  if (command === "check") {
    const hookEntries = findWorkspaceHookEntries(root);
    console.log(JSON.stringify({ workspace: root, hookEntries }, null, 2));
    return hookEntries.length === 0 ? 0 : 1;
  }
  const before = findWorkspaceHookEntries(root);
  const removed = stripWorkspaceAgentHooks(root);
  const after = findWorkspaceHookEntries(root);
  console.log(JSON.stringify({ workspace: root, before, removed, after }, null, 2));
  return after.length === 0 ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
