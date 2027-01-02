/**
 * Imperative shell collector for implementation-brief local code context
 * (loom#625): discovers nearby sibling modules, imported modules, and
 * out-of-scope callers with bounded, fail-open file reads, then delegates all
 * selection and rendering to the pure core (`core/brief-code-context.ts`).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import {
  deriveBriefCodeContext,
  EMPTY_BRIEF_CODE_CONTEXT,
  isBriefContextSource,
  type BriefCodeContext,
} from "../core/brief-code-context";
import { directoryOf } from "../core/owner-verification/repo-path";
import { moduleImportedNames } from "../core/owner-verification/import-graph";
import { resolutionCandidates } from "../core/owner-verification/specifier-resolution";
import { isRepoRelativePlanPath, normalizePlanPath } from "../core/plan-path-match";
import { testFileClassOf } from "../core/test-file-classification";
import { frozenRedThenGreenEra } from "../core/proof-obligations";
import type { FrozenVerificationManifest } from "../core/verification-manifest";
import type { Task } from "../types";
import { runGit } from "../utils/git-execution-policy";

const MAX_READ_BYTES = 128 * 1024;
const MAX_DIRECTORY_FILES = 60;
const MAX_CALLER_CANDIDATES = 120;
const DEFAULT_TEST_PATTERN = /(?:\.test|\.spec)\.[cm]?[jt]sx?$/i;

const readTextBounded = (projectRoot: string, relPath: string): string | null => {
  const full = join(projectRoot, relPath);
  try {
    const stat = statSync(full);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null;
    return readFileSync(full, "utf8");
  } catch {
    // unread-failure: local code context enrichment is best-effort and never blocks brief rendering
    return null;
  }
};

const listSourceFilesInDir = (projectRoot: string, relDir: string): readonly string[] => {
  const full = relDir === "" ? projectRoot : join(projectRoot, relDir);
  try {
    const entries = readdirSync(full, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => (relDir === "" ? entry.name : posix.join(relDir, entry.name)))
      .filter(isBriefContextSource)
      .sort();
  } catch {
    // unread-failure: directory may not exist yet for a newly created package/layer
    return [];
  }
};

const listSubdirs = (projectRoot: string, relDir: string): readonly string[] => {
  const full = relDir === "" ? projectRoot : join(projectRoot, relDir);
  try {
    return readdirSync(full, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => (relDir === "" ? entry.name : posix.join(relDir, entry.name)))
      .sort();
  } catch {
    // unread-failure: parent directory may not exist or be unreadable
    return [];
  }
};

const stemOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, "");
};

/** Find tracked repository files that mention any Task implementation stem, via git grep (bounded, fail-open). */
function candidateCallerPaths(projectRoot: string, taskImplFiles: readonly string[], taskSet: ReadonlySet<string>): readonly string[] {
  const stems = [...new Set(taskImplFiles.map(stemOf).filter((stem) => stem !== "" && stem !== "index"))];
  if (stems.length === 0) return [];
  const args = ["grep", "-l", "-F", ...stems.flatMap((stem) => ["-e", stem]), "--", "*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];
  try {
    const out = runGit(args, { output: "text", cwd: projectRoot });
    return out
      .split("\n")
      .map((line) => normalizePlanPath(line.trim()))
      .filter((path) => path !== "" && !taskSet.has(path) && isBriefContextSource(path))
      .sort()
      .slice(0, MAX_CALLER_CANDIDATES);
  } catch {
    // unread-failure: git grep exits 1 when no caller matches or when outside a Git index; treat as zero callers
    return [];
  }
}

function loadTaskAndImportedFiles(
  taskImplFiles: readonly string[],
  files: Map<string, string>,
  load: (relPath: string) => void,
): void {
  for (const implPath of taskImplFiles) {
    load(implPath);
    const text = files.get(implPath);
    if (text === undefined) continue;
    for (const specifier of moduleImportedNames(implPath, text).keys()) {
      for (const candidate of resolutionCandidates(implPath, specifier, [])) {
        if (!isBriefContextSource(candidate)) continue;
        load(candidate);
        if (files.has(candidate)) break;
      }
    }
  }
}

function loadNearbyDirectoryFiles(
  projectRoot: string,
  taskImplFiles: readonly string[],
  files: Map<string, string>,
  load: (relPath: string) => void,
): void {
  const exactDirs = [...new Set(taskImplFiles.map(directoryOf))].sort();
  let dirReads = 0;
  const loadDir = (dir: string): void => {
    for (const path of listSourceFilesInDir(projectRoot, dir)) {
      if (dirReads >= MAX_DIRECTORY_FILES) break;
      if (!files.has(path)) {
        load(path);
        dirReads += 1;
      }
    }
  };
  for (const dir of exactDirs) {
    loadDir(dir);
    const parent = dir === "" ? null : directoryOf(dir);
    if (parent !== null && parent !== dir && dirReads < MAX_DIRECTORY_FILES) {
      for (const sub of listSubdirs(projectRoot, parent)) {
        if (sub === dir || dirReads >= MAX_DIRECTORY_FILES) continue;
        loadDir(sub);
      }
    }
  }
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
  const isTestFile = era.kind === "owed-if-new-tests"
    ? (path: string): boolean => testFileClassOf(path, era.testFiles) !== "implementation"
    : (path: string): boolean => DEFAULT_TEST_PATTERN.test(path);

  const taskImplFiles = taskFiles.filter((path) => isBriefContextSource(path) && !isTestFile(path));
  if (taskImplFiles.length === 0) return EMPTY_BRIEF_CODE_CONTEXT;

  const taskSet = new Set(taskFiles);
  const files = new Map<string, string>();
  const load = (relPath: string): void => {
    if (files.has(relPath)) return;
    const text = readTextBounded(projectRoot, relPath);
    if (text !== null) files.set(relPath, text);
  };

  loadTaskAndImportedFiles(taskImplFiles, files, load);
  loadNearbyDirectoryFiles(projectRoot, taskImplFiles, files, load);
  for (const callerPath of candidateCallerPaths(projectRoot, taskImplFiles, taskSet)) load(callerPath);

  return deriveBriefCodeContext({ taskFiles, files, isTestFile });
}
