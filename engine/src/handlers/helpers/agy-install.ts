/**
 * `helper agy-install` — generate and install (or safely remove) Loom's
 * Antigravity CLI (`agy`) plugin (ADR-0233).
 *
 * Default destination: `~/.gemini/config/plugins/loom` (`--global`).
 * Optional workspace destination: `--workspace <dir>` (`<dir>/.agents/plugins/loom`).
 *
 * Hardened against symlink escapes (checks every path component below
 * `anchorRoot` when supplied, which the CLI always sets to the home or
 * workspace root), non-generated directories (verifies `.loom-generated`
 * via `O_NOFOLLOW | O_NONBLOCK` and `generator === "loom"`), path traversal,
 * and partial writes (sibling staging with rename-and-rollback).
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseDeclaredSkills } from "../../core/agent-skills";
import { MAX_AGY_CONFIG_BYTES } from "../../core/agy-global-mcp";
import {
  AGY_GENERATED_MARKER,
  AGY_PLUGIN_NAME,
  generateAgyPluginFiles,
  type AgySourceAgent,
  type AgySourceSkill,
} from "../../core/agy-plugin";
import type { PreloadedSkill } from "../../core/harness-resources";
import { parseAgentName, type LoomAgentName } from "../../core/model-profiles";
import { isRecord } from "../../core/plain-record";
import type { HookHandler, HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { LOOM_PACKAGE_ROOT } from "../../utils/loom-package-root";
import { argumentValues, hasFlag, unconsumedValueArguments } from "./cli-args";

const USAGE =
  "Usage: helper agy-install [--global | --workspace <dir>] [--uninstall] [--package-root <dir>]";
const VALUE_FLAGS = new Set(["--workspace", "--package-root"]);
const SWITCH_FLAGS = new Set(["--global", "--uninstall"]);
const SAFE_SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/u;

export function agyGlobalPluginDir(home: string = process.env.HOME && process.env.HOME !== "" ? process.env.HOME : homedir()): string {
  return join(resolve(home), ".gemini", "config", "plugins", AGY_PLUGIN_NAME);
}

export function agyWorkspacePluginDir(workspace: string): string {
  return join(resolve(workspace), ".agents", "plugins", AGY_PLUGIN_NAME);
}

function readPackageVersion(packageRoot: string): string {
  const pkgPath = join(packageRoot, "package.json");
  const raw: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (typeof raw === "object" && raw !== null && "version" in raw && typeof raw.version === "string") {
    return raw.version;
  }
  return "1.0.0";
}

function resolveSkillFile(packageRoot: string, skillName: string): string | null {
  const skillPath = join(packageRoot, "skills", skillName, "SKILL.md");
  if (existsSync(skillPath)) return skillPath;
  const cmdPath = join(packageRoot, "commands", `${skillName}.md`);
  if (existsSync(cmdPath)) return cmdPath;
  return null;
}

function readPreloadedSkills(sourceAgent: string, packageRoot: string): readonly PreloadedSkill[] {
  const declared = parseDeclaredSkills(sourceAgent);
  if (declared.kind === "unreadable") throw new Error(declared.reason);
  if (declared.kind === "none") return [];
  return declared.names.map((name) => {
    const filePath = resolveSkillFile(packageRoot, name);
    if (filePath === null) throw new Error(`agent requires missing Loom skill '${name}'`);
    return Object.freeze({ name, content: readFileSync(filePath, "utf8") });
  });
}

/** Load one Loom source agent + its preloaded skills from `packageRoot`. */
export function loadAgySourceAgent(packageRoot: string, agent: LoomAgentName): AgySourceAgent {
  const content = readFileSync(join(packageRoot, "agents", `${agent}.md`), "utf8");
  return Object.freeze({
    name: agent,
    content,
    preloadedSkills: readPreloadedSkills(content, packageRoot),
  });
}

function loadSourceAgents(packageRoot: string): readonly AgySourceAgent[] {
  const agentsDir = join(packageRoot, "agents");
  const files = readdirSync(agentsDir).filter((name) => name.endsWith(".md")).sort();
  return files.map((file) => {
    const base = basename(file, ".md");
    const parsed = parseAgentName(base);
    if (!parsed.ok) throw new Error(`agents/${file}: ${parsed.error.message}`);
    return loadAgySourceAgent(packageRoot, parsed.value);
  });
}

function loadSourceCommands(packageRoot: string): readonly AgySourceSkill[] {
  const commandsDir = join(packageRoot, "commands");
  if (!existsSync(commandsDir)) return [];
  return readdirSync(commandsDir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((file) => {
      const name = basename(file, ".md");
      if (!SAFE_SKILL_NAME.test(name)) throw new Error(`commands/${file}: invalid command name`);
      return Object.freeze({ name, content: readFileSync(join(commandsDir, file), "utf8") });
    });
}

function loadSourceSkills(packageRoot: string): readonly AgySourceSkill[] {
  const skillsDir = join(packageRoot, "skills");
  if (!existsSync(skillsDir)) return [];
  const entries: AgySourceSkill[] = [];
  for (const name of readdirSync(skillsDir).sort()) {
    const skillFile = join(skillsDir, name, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    if (!SAFE_SKILL_NAME.test(name)) throw new Error(`skills/${name}: invalid skill name`);
    entries.push(Object.freeze({ name, content: readFileSync(skillFile, "utf8") }));
  }
  return entries;
}

/** Verify no path segment between `anchorRoot` and `targetDir` (exclusive of `targetDir`) is a symlink or non-dir. */
function assertSafeAncestors(anchorRoot: string, targetDir: string): string | null {
  const rel = relative(resolve(anchorRoot), resolve(targetDir));
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return `refusing to operate on ${targetDir} outside anchor ${anchorRoot}`;
  }
  const parts = rel.split(sep).filter(Boolean);
  let cursor = resolve(anchorRoot);
  for (const part of parts.slice(0, -1)) {
    cursor = join(cursor, part);
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return `refusing to traverse symlink or non-directory ancestor ${cursor}`;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return `cannot inspect ancestor ${cursor}: ${describeCause(error)}`;
    }
  }
  return null;
}

function readGeneratedMarkerNoFollow(markerPath: string): Readonly<{ ok: true }> | Readonly<{ ok: false; error: string }> {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) {
    return { ok: false, error: "O_NOFOLLOW is unavailable on this platform" };
  }
  let fd: number;
  try {
    fd = openSync(markerPath, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, error: `missing ${AGY_GENERATED_MARKER} marker` };
    if (code === "ELOOP" || code === "EISDIR") {
      return { ok: false, error: `${AGY_GENERATED_MARKER} must be a regular file, not a symlink or directory` };
    }
    return { ok: false, error: `cannot open ${AGY_GENERATED_MARKER}: ${describeCause(error)}` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_AGY_CONFIG_BYTES) {
      return { ok: false, error: `${AGY_GENERATED_MARKER} is not a bounded regular file` };
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, buf, offset, stat.size - offset, null);
      if (n === 0) break;
      offset += n;
    }
    const parsed: unknown = JSON.parse(buf.subarray(0, offset).toString("utf8"));
    return isRecord(parsed) && parsed.generator === "loom"
      ? { ok: true }
      : { ok: false, error: `${AGY_GENERATED_MARKER} was not written by loom` };
  } catch (error) {
    return { ok: false, error: `${AGY_GENERATED_MARKER} is unreadable: ${describeCause(error)}` };
  } finally {
    closeSync(fd);
  }
}

function targetEntryState(
  targetDir: string,
  anchorRoot?: string,
): "absent" | "safe-generated" | Readonly<{ error: string }> {
  if (anchorRoot !== undefined) {
    const badAncestor = assertSafeAncestors(anchorRoot, targetDir);
    if (badAncestor !== null) return { error: badAncestor };
  } else {
    const parentDir = dirname(resolve(targetDir));
    try {
      const parentStat = lstatSync(parentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return { error: `refusing to traverse symlink or non-directory parent ${parentDir}` };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { error: `cannot inspect parent ${parentDir}: ${describeCause(error)}` };
      }
    }
  }
  let stat;
  try {
    stat = lstatSync(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    return { error: `cannot inspect ${targetDir}: ${describeCause(error)}` };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { error: `refusing to overwrite non-directory or symlink at ${targetDir}` };
  }
  const marker = readGeneratedMarkerNoFollow(join(targetDir, AGY_GENERATED_MARKER));
  if (!marker.ok) return { error: `refusing to overwrite ${targetDir}: ${marker.error}` };
  return "safe-generated";
}

function writeStagedFiles(stagingDir: string, files: readonly { relativePath: string; content: string }[]): void {
  const rootAbs = resolve(stagingDir);
  mkdirSync(rootAbs, { recursive: true });
  for (const file of files) {
    const dest = resolve(rootAbs, file.relativePath);
    const rel = relative(rootAbs, dest);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`generated file escapes plugin root: ${file.relativePath}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.content, "utf8");
  }
}

function swapStagedPlugin(
  stagingDir: string,
  targetDir: string,
  backupDir: string,
  hadPrevious: boolean,
): void {
  if (hadPrevious) renameSync(targetDir, backupDir);
  try {
    renameSync(stagingDir, targetDir);
  } catch (swapError) {
    let rollbackNote = "";
    if (hadPrevious && existsSync(backupDir)) {
      try {
        renameSync(backupDir, targetDir);
      } catch (rollbackError) {
        rollbackNote = `; rollback also failed: ${describeCause(rollbackError)}`;
      }
    }
    throw new Error(`${describeCause(swapError)}${rollbackNote}`);
  }
}

export function installAgyPlugin(options: Readonly<{
  packageRoot: string;
  targetDir: string;
  includeGitignore: boolean;
  anchorRoot?: string;
}>): HookResult {
  const targetState = targetEntryState(options.targetDir, options.anchorRoot);
  if (typeof targetState === "object") return { kind: "error", message: targetState.error };
  const hadPrevious = targetState === "safe-generated";

  const generated = generateAgyPluginFiles({
    loomRoot: options.packageRoot,
    version: readPackageVersion(options.packageRoot),
    agents: loadSourceAgents(options.packageRoot),
    commands: loadSourceCommands(options.packageRoot),
    skills: loadSourceSkills(options.packageRoot),
    includeGitignore: options.includeGitignore,
  });
  if (!generated.ok) return { kind: "error", message: `agy-install failed: ${generated.error}` };

  const parentDir = dirname(options.targetDir);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = join(parentDir, `.${AGY_PLUGIN_NAME}.staging-${process.pid}-${randomUUID()}`);
  const backupDir = join(parentDir, `.${AGY_PLUGIN_NAME}.backup-${process.pid}-${randomUUID()}`);

  try {
    writeStagedFiles(stagingDir, generated.value);
    swapStagedPlugin(stagingDir, options.targetDir, backupDir, hadPrevious);
  } catch (error) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch (cleanupError) {
      process.stderr.write(`loom(agy-install): warning: could not remove staging ${stagingDir}: ${describeCause(cleanupError)}\n`);
    }
    return { kind: "error", message: `agy-install failed writing ${options.targetDir}: ${describeCause(error)}` };
  }

  if (hadPrevious) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch (cleanupError) {
      process.stderr.write(`loom(agy-install): warning: could not remove backup ${backupDir}: ${describeCause(cleanupError)}\n`);
    }
  }

  process.stdout.write(`Installed Loom Antigravity CLI plugin (${generated.value.length} files) to ${options.targetDir}\n`);
  return { kind: "passthrough" };
}

export function uninstallAgyPlugin(targetDir: string, anchorRoot?: string): HookResult {
  const targetState = targetEntryState(targetDir, anchorRoot);
  if (targetState === "absent") {
    process.stdout.write(`Loom Antigravity CLI plugin not present at ${targetDir}\n`);
    return { kind: "passthrough" };
  }
  if (typeof targetState === "object") return { kind: "error", message: targetState.error };
  rmSync(targetDir, { recursive: true, force: true });
  process.stdout.write(`Removed Loom Antigravity CLI plugin from ${targetDir}\n`);
  return { kind: "passthrough" };
}

function parseInstallArgs(args: readonly string[]): Readonly<{ ok: true; isGlobal: boolean; targetDir: string; anchorRoot: string; uninstall: boolean; packageRoot: string }> | Readonly<{ ok: false; message: string }> {
  const unconsumed = unconsumedValueArguments(args, VALUE_FLAGS).filter((token) => !SWITCH_FLAGS.has(token));
  if (unconsumed.length > 0) {
    return { ok: false, message: `${USAGE}\nUnknown argument(s): ${unconsumed.join(" ")}` };
  }
  const workspaces = argumentValues(args, "--workspace");
  if (workspaces === null) {
    return { ok: false, message: `${USAGE}\n--workspace requires a directory path` };
  }
  if (workspaces.length > 1) {
    return { ok: false, message: `${USAGE}\n--workspace may be given at most once` };
  }
  const packageRoots = argumentValues(args, "--package-root");
  if (packageRoots === null) {
    return { ok: false, message: `${USAGE}\n--package-root requires a directory path` };
  }
  if (packageRoots.length > 1) {
    return { ok: false, message: `${USAGE}\n--package-root may be given at most once` };
  }
  const workspace = workspaces[0] ?? null;
  const packageRootArg = packageRoots[0] ?? null;
  const hasGlobalFlag = hasFlag(args, "--global");
  if (hasGlobalFlag && workspace !== null) {
    return { ok: false, message: `${USAGE}\nSpecify either --global or --workspace, not both` };
  }
  const isGlobal = workspace === null;
  const home = process.env.HOME && process.env.HOME !== "" ? resolve(process.env.HOME) : resolve(homedir());
  const anchorRoot = workspace === null ? home : resolve(workspace);
  const targetDir = workspace === null ? agyGlobalPluginDir(home) : agyWorkspacePluginDir(anchorRoot);
  return {
    ok: true,
    isGlobal,
    targetDir,
    anchorRoot,
    uninstall: hasFlag(args, "--uninstall"),
    packageRoot: resolve(packageRootArg ?? LOOM_PACKAGE_ROOT),
  };
}

const handler: HookHandler = async (_stdin, args) => {
  const parsed = parseInstallArgs(args);
  if (!parsed.ok) return { kind: "error", message: parsed.message };
  if (parsed.uninstall) return uninstallAgyPlugin(parsed.targetDir, parsed.anchorRoot);
  return installAgyPlugin({
    packageRoot: parsed.packageRoot,
    targetDir: parsed.targetDir,
    includeGitignore: !parsed.isGlobal,
    anchorRoot: parsed.anchorRoot,
  });
};

export default handler;
