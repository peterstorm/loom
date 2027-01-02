/**
 * Imperative shell collector for implementation-brief local code context
 * (loom#625): discovers nearby sibling modules, imported modules, and
 * out-of-scope callers with bounded, no-follow, fail-open file reads, then
 * delegates selection to `deriveBriefCodeContext` in `core/brief-code-context.ts`
 * (rendering happens in `core/implementation-brief.ts`).
 */

import { readdirSync, type Dirent } from "node:fs";
import { join, posix } from "node:path";
import {
  deriveBriefCodeContext,
  EMPTY_BRIEF_CODE_CONTEXT,
  isBriefContextSource,
  type BriefCodeContext,
} from "../core/brief-code-context";
import { compareStrings } from "../core/ordering";
import { directoryOf } from "../core/owner-verification/repo-path";
import { moduleImportedNames } from "../core/owner-verification/import-graph";
import { resolutionCandidates } from "../core/owner-verification/specifier-resolution";
import { isRepoRelativePlanPath, normalizePlanPath } from "../core/plan-path-match";
import { frozenRedThenGreenEra } from "../core/proof-obligations";
import { ENGINE_DEFAULT_TEST_FILES, testFileClassOf } from "../core/test-file-classification";
import type { FrozenVerificationManifest } from "../core/verification-manifest";
import type { Task } from "../types";
import { runGit } from "../utils/git-execution-policy";
import { resolveBaseDirectory } from "../utils/no-follow-fs";
import { readRepositoryLeafNoFollow } from "./repository-leaf";

const MAX_READ_BYTES = 128 * 1024;
const MAX_DIRECTORY_FILES = 60;
const MAX_CALLER_CANDIDATES = 120;

const readTextBounded = (realRoot: string, relPath: string): string | null => {
  const read = readRepositoryLeafNoFollow(realRoot, relPath);
  // unread-failure: local code context enrichment is best-effort and skips missing, symlinked, oversized, or unreadable files
  if (!read.ok || read.value.kind !== "file" || read.value.bytes.byteLength > MAX_READ_BYTES) return null;
  return read.value.bytes.toString("utf8");
};

const listDirEntries = (realRoot: string, relDir: string, include: (entry: Dirent, relPath: string) => boolean): readonly string[] => {
  const full = relDir === "" ? realRoot : join(realRoot, relDir);
  try {
    return readdirSync(full, { withFileTypes: true })
      .flatMap((entry) => {
        const relPath = relDir === "" ? entry.name : posix.join(relDir, entry.name);
        return include(entry, relPath) ? [relPath] : [];
      })
      .sort(compareStrings);
  } catch {
    // unread-failure: directory may not exist yet for a newly created package/layer
    return [];
  }
};

const listSourceFilesInDir = (realRoot: string, relDir: string): readonly string[] =>
  listDirEntries(realRoot, relDir, (entry, relPath) => entry.isFile() && isBriefContextSource(relPath));

const listSubdirs = (realRoot: string, relDir: string): readonly string[] =>
  listDirEntries(realRoot, relDir, (entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules");

/** Stem to search with `git grep`: file stem, or containing directory name for barrel `index.*` files. */
const callerStemOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf("/") + 1).replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, "");
  if (base !== "index") return base;
  const dir = directoryOf(path);
  return dir === "" ? "" : dir.slice(dir.lastIndexOf("/") + 1);
};

function grepCallerCandidates(realRoot: string, stems: readonly string[], taskSet: ReadonlySet<string>): readonly string[] {
  const args = ["grep", "-l", "-F", ...stems.flatMap((stem) => ["-e", stem]), "--", "*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];
  try {
    const out = runGit(args, { output: "text", cwd: realRoot });
    return out
      .split("\n")
      .map((line) => normalizePlanPath(line.trim()))
      .filter((path) => path !== "" && !taskSet.has(path) && isBriefContextSource(path))
      .sort(compareStrings)
      .slice(0, MAX_CALLER_CANDIDATES);
  } catch {
    // unread-failure: git grep exits 1 when no caller matches or when outside a Git index; treat as zero callers
    return [];
  }
}

/**
 * Find out-of-scope tracked TS/JS files mentioning any Task implementation
 * stem (or containing directory name for barrel `index.*` files) via `git grep`
 * (capped at `MAX_CALLER_CANDIDATES`, fail-open). Root-level `index.*` files
 * have no directory stem and are skipped.
 */
function candidateCallerPaths(realRoot: string, taskImplFiles: readonly string[], taskSet: ReadonlySet<string>): readonly string[] {
  const stems = [...new Set(taskImplFiles.map(callerStemOf).filter((stem) => stem !== ""))];
  return stems.length === 0 ? [] : grepCallerCandidates(realRoot, stems, taskSet);
}

function loadTaskAndImportedFiles(
  taskImplFiles: readonly string[],
  files: Map<string, string>,
  load: (relPath: string) => boolean,
): void {
  for (const implPath of taskImplFiles) {
    load(implPath);
    const text = files.get(implPath);
    if (text === undefined) continue;
    for (const specifier of moduleImportedNames(implPath, text).keys()) {
      resolutionCandidates(implPath, specifier, []).filter(isBriefContextSource).some(load);
    }
  }
}

/** Two-pass directory scan: read all exact task directories first, then deduplicated sibling subdirectories with remaining budget. */
function loadNearbyDirectoryFiles(
  realRoot: string,
  taskImplFiles: readonly string[],
  files: Map<string, string>,
  load: (relPath: string) => void,
): void {
  const exactDirs = [...new Set(taskImplFiles.map(directoryOf))].sort(compareStrings);
  const exactDirSet = new Set(exactDirs);
  const parents = [...new Set(exactDirs.flatMap((dir) => (dir === "" ? [] : [directoryOf(dir)])))].sort(compareStrings);
  const siblingSubdirs = parents.flatMap((parent) =>
    listSubdirs(realRoot, parent).filter((sub) => !exactDirSet.has(sub)));
  const unread = [...exactDirs, ...siblingSubdirs]
    .flatMap((dir) => listSourceFilesInDir(realRoot, dir))
    .filter((path) => !files.has(path));
  for (const path of unread.slice(0, MAX_DIRECTORY_FILES)) load(path);
}

/**
 * Collect bounded local code context for `task` under `projectRoot`.
 * Fail-open: unreadable files or missing directories yield partial/empty context
 * rather than refusing the brief.
 */
export function observeBriefCodeContext(
  projectRoot: string,
  task: Pick<Task, "file_list">,
  manifest: FrozenVerificationManifest | undefined,
): BriefCodeContext {
  const taskFiles = [...new Set((task.file_list ?? []).map(normalizePlanPath).filter(isRepoRelativePlanPath))];
  const era = frozenRedThenGreenEra(manifest);
  const testFiles = era.kind === "owed-if-new-tests" ? era.testFiles : ENGINE_DEFAULT_TEST_FILES;
  const isTestFile = (path: string): boolean => testFileClassOf(path, testFiles) !== "implementation";

  const taskImplFiles = taskFiles.filter((path) => isBriefContextSource(path) && !isTestFile(path));
  if (taskImplFiles.length === 0) return EMPTY_BRIEF_CODE_CONTEXT;

  let realRoot: string;
  try {
    realRoot = resolveBaseDirectory(projectRoot);
  } catch {
    // unread-failure: project root may not exist on disk in pure/synthetic brief previews
    return EMPTY_BRIEF_CODE_CONTEXT;
  }

  const taskSet = new Set(taskFiles);
  const files = new Map<string, string>();
  const load = (relPath: string): boolean => {
    if (!files.has(relPath)) {
      const text = readTextBounded(realRoot, relPath);
      if (text !== null) files.set(relPath, text);
    }
    return files.has(relPath);
  };

  loadTaskAndImportedFiles(taskImplFiles, files, load);
  loadNearbyDirectoryFiles(realRoot, taskImplFiles, files, load);
  for (const callerPath of candidateCallerPaths(realRoot, taskImplFiles, taskSet)) load(callerPath);

  return deriveBriefCodeContext({ taskFiles, files, isTestFile });
}
