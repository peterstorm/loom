/**
 * Lint wave-gate helper — full-tier multi-file validation at phase boundaries.
 *
 * Reads the task graph to find `files_modified` for current wave tasks, keeps
 * the paths the Wave actually changed (`waveLintPaths`, core/wave-lint-scope),
 * runs `lintFiles(paths, "full")` over them, and aggregates results.
 *
 * Satisfies:
 * - FR-020: Execute all rules (declarative + programmatic) at wave-gate boundaries
 * - US7: Two-Tier Execution Model — at wave boundaries, run full-tier linting
 *
 * Usage: bun cli.ts helper lint-wave-gate [--wave N]
 */

import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HookHandler, HookResult, Task } from "../../types";
import { TASK_GRAPH_PATH, DEFAULT_RULES_DIR, projectRulesDir } from "../../config";
import { StateManager } from "../../state-manager";
import { lintFiles as lintFilesBatch, formatOutput, formatBlockMessage } from "../../linter/index";
import type { LintResult, LintOutput } from "../../linter/index";
import { canonicalRepositoryPaths, inspectRepositoryPath } from "../../utils/repository-path";
import { repositoryRootOrWorkingDirectory, visibleLeavesAt } from "../../utils/git";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { sha256Bytes } from "../../core/digest";
import { lintRuntimeSkew, renderLintRuntimeSkew, type LintRuleDigests } from "../../core/lint-runtime-skew";
import { lintRuleSourceFiles } from "../../linter/rule-sources";
import { waveLintScope, type WaveWrite } from "../../core/wave-lint-scope";
import type { ArtifactSnapshot } from "../../core/artifact-baseline";
import {
  captureDeclaredArtifactBaseline,
  captureDeclaredArtifactBaselineAtRevision,
} from "../../utils/declared-artifact-snapshot";

// --- Testable helper logic (pure transformations and filesystem adapters) ---

export { parseWaveArg } from "./wave-args";
import { parseWaveArg } from "./wave-args";

/**
 * Collects and deduplicates file paths from tasks' files_modified arrays.
 * Returns a sorted, deduplicated list of file paths.
 */
export function collectModifiedFiles(tasks: readonly Task[]): readonly string[] {
  const files = new Set<string>();
  for (const task of tasks) {
    if (task.files_modified) {
      for (const f of task.files_modified) {
        files.add(f);
      }
    }
  }
  return [...files].sort();
}

function snapshotsByArtifact(
  entries: readonly Readonly<{ artifact: string; snapshot: ArtifactSnapshot }>[],
): ReadonlyMap<string, ArtifactSnapshot> {
  return new Map(entries.map(({ artifact, snapshot }) => [artifact, snapshot] as const));
}

/** The bytes one Task's paths held at its `start_sha`. A recorded revision
 *  that cannot be read fails closed with the Task named: it is the Task's own
 *  population baseline, so an unreadable one is a damaged run, not a reason
 *  to guess either way. */
function startShaSnapshots(root: ResolvedBaseDirectory, task: Task, paths: readonly string[]): ReadonlyMap<string, ArtifactSnapshot> {
  if (task.start_sha === undefined) return new Map();
  try {
    return snapshotsByArtifact(captureDeclaredArtifactBaselineAtRevision(root, task.start_sha, paths));
  } catch (error) {
    throw new Error(
      `cannot read Task ${task.id}'s start_sha ${task.start_sha} to scope full-tier lint: ` +
      (error instanceof Error ? error.message : String(error)),
    );
  }
}

/** Observe each Task's writes against the baselines it recorded before it
 *  ran: its population `artifact_baseline` entry for exactly that path, and
 *  the path's bytes at its `start_sha`. Paths are canonicalized first, so a
 *  path outside the repository is refused before any byte is read. */
function observeWaveWrites(root: ResolvedBaseDirectory, tasks: readonly Task[]): readonly WaveWrite[] {
  return tasks.flatMap((task) => {
    const paths = [...new Set(canonicalRepositoryPaths(root, task.files_modified ?? [], "task.files_modified"))];
    if (paths.length === 0) return [];
    const current = snapshotsByArtifact(captureDeclaredArtifactBaseline(root, paths));
    const population = snapshotsByArtifact(task.artifact_baseline ?? []);
    const atStart = startShaSnapshots(root, task, paths);
    return paths.map((path): WaveWrite => {
      const now = current.get(path);
      if (now === undefined) throw new Error(`no current snapshot of ${path}`);
      const baselines = [population.get(path), atStart.get(path)].filter((snapshot) => snapshot !== undefined);
      return Object.freeze({ path, current: now, baselines: Object.freeze(baselines) });
    });
  });
}

/** The Wave's full-tier lint scope: its written paths, less each one every
 *  writing Task proves byte-for-byte unchanged against its own baselines.
 *  `runFullTierWaveLint` is the one caller that lints, so the helper, the
 *  Wave Gate start preflight and the completion suite cannot disagree. */
export function waveLintPaths(root: ResolvedBaseDirectory, tasks: readonly Task[]): readonly string[] {
  return waveLintScope(observeWaveWrites(root, tasks));
}

/** Repository-relative files at or below one directory, Git-visible only. */
export type ListDirectoryLeaves = (root: string, directory: string) => readonly string[];

const gitVisibleLeaves: ListDirectoryLeaves = (root, directory) => {
  const listed = visibleLeavesAt(root, directory);
  if (!listed.ok) throw new Error(listed.error);
  return listed.paths;
};

/** Canonical, repository-confined filesystem targets for the lint shell.
 *  `files_modified` may name a declared directory artifact; it lints as its
 *  Git-visible regular files (ignored files and symlink leaves carry no source
 *  of this Task to lint). A named path must otherwise be a regular file. The
 *  root is resolved once, by the caller, and a named path is re-spelled onto
 *  it before it is compared with it (ADR-0116, "Comparing supplied paths"). */
export function resolveLintTargets(
  root: ResolvedBaseDirectory,
  files: readonly string[],
  listLeaves: ListDirectoryLeaves = gitVisibleLeaves,
): readonly string[] {
  const targets = new Set<string>();
  for (const path of canonicalRepositoryPaths(root, files, "task.files_modified")) {
    const target = inspectRepositoryPath(root, path, "lint target");
    if (!target.exists) continue;
    const stat = lstatSync(target.absolute);
    if (stat.isFile()) {
      targets.add(target.absolute);
    } else if (stat.isDirectory()) {
      for (const leaf of listLeaves(root, path)) {
        const inspected = inspectRepositoryPath(root, leaf, "lint target", { allowLeafSymlink: true });
        if (inspected.exists && lstatSync(inspected.absolute).isFile()) targets.add(inspected.absolute);
      }
    } else {
      throw new Error(`lint target must be a regular file or directory: ${path}`);
    }
  }
  return [...targets].sort();
}

/**
 * Result of linting a single file in the wave-gate context.
 */
export interface FileLintResult {
  readonly file: string;
  readonly result: LintResult;
  readonly output: LintOutput;
}

/**
 * Aggregates file lint results into a single HookResult.
 * - All pass → { kind: "allow" }
 * - Any violations or errors → { kind: "block", message: aggregated }
 */
export function aggregateResults(results: readonly FileLintResult[]): HookResult {
  if (results.length === 0) {
    return { kind: "allow" };
  }

  const failures: string[] = [];

  for (const r of results) {
    if (r.result.kind === "violations" || r.result.kind === "error") {
      const blockMsg = formatBlockMessage(r.output);
      if (blockMsg) {
        failures.push(blockMsg);
      } else {
        // Defensive: if formatting fails to produce a message for a failure, still block
        failures.push(`❌ ${r.file}: lint ${r.result.kind} (formatting produced empty message)`);
      }
    }
  }

  if (failures.length === 0) {
    return { kind: "allow" };
  }

  const header = `🚫 WAVE-GATE LINT: ${failures.length} file(s) failed full-tier linting`;
  const message = header + "\n\n" + failures.join("\n\n");
  return { kind: "block", message };
}

/**
 * Runs full-tier lint on each file path and collects results.
 * Production loads rules once for the whole batch; an injected per-file
 * lintFn (tests) replaces only how each LintResult is obtained.
 */
export function lintFiles(
  files: readonly string[],
  defaultRulesDir: string,
  projectRulesDir: string | null,
  lintFn?: (filePath: string, tier: "full", defaultDir: string, projectDir: string | null) => LintResult
): readonly FileLintResult[] {
  const resultFor = lintFn
    ? (file: string): LintResult => lintFn(file, "full", defaultRulesDir, projectRulesDir)
    : batchResultLookup(lintFilesBatch(files, "full", defaultRulesDir, projectRulesDir));
  return files.map((file) => {
    const result = resultFor(file);
    return { file, result, output: formatOutput(result, file) };
  });
}

function batchResultLookup(results: ReadonlyMap<string, LintResult>): (file: string) => LintResult {
  return (file) => results.get(file) ?? { kind: "error", message: "File not in results map" };
}

// --- Imperative shell (I/O at edges) ---

/** The root of the runtime Loom is loaded from: the checkout whose rules every lint executes. */
const LINT_RUNTIME_ROOT = dirname(DEFAULT_RULES_DIR);

/**
 * The digests of one tree's lint rules — exactly the files the linter loads
 * (`linter/rule-sources`), read as the loader reads them, symlinks followed —
 * or `null` when the tree is not a Loom checkout.
 */
export function observeLintRuleDigests(root: string): LintRuleDigests | null {
  const files = lintRuleSourceFiles(root);
  if (files === null) return null;
  return new Map(files.map((file) => [file.split("\\").join("/"), sha256Bytes(readFileSync(join(root, file)))] as const));
}

/**
 * The skew sentence a lint refusal of `repositoryRoot` should carry, or `null`
 * when the lint ran the branch's own rules. Never throws: a tree that cannot be
 * read is reported, because a silent "no skew" is exactly the trap D6 names.
 */
export function lintRuntimeSkewNote(repositoryRoot: string, runtimeRoot: string = LINT_RUNTIME_ROOT): string | null {
  try {
    const runtime = observeLintRuleDigests(runtimeRoot);
    if (runtime === null) return `Lint runtime skew could not be checked: the loaded runtime at ${runtimeRoot} carries no engine/src/linter.`;
    return renderLintRuntimeSkew(lintRuntimeSkew(runtimeRoot, runtime, observeLintRuleDigests(repositoryRoot)));
  } catch (error) {
    return `Lint runtime skew could not be checked: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** A rule refusal, led by the skew sentence when the rules were not the branch's.
 *  It leads so that a bounded copy of a long refusal still carries it. */
function withRuntimeSkewNote(result: HookResult, root: string, runtimeRoot: string): HookResult {
  if (result.kind !== "block") return result;
  const note = lintRuntimeSkewNote(root, runtimeRoot);
  return note === null ? result : { ...result, message: `⚠ ${note}\n\n${result.message}` };
}

/** Fail closed: every unexpected engine error blocks the gate with one message shape. */
function engineError(error: unknown): HookResult {
  return {
    kind: "block",
    message: `🚫 WAVE-GATE LINT ENGINE ERROR: ${error instanceof Error ? error.message : String(error)}`,
  };
}

/** Execute full-tier lint for one already-authorized Wave task set. Never
 *  throws: every failure becomes the engine-error block. */
export function runFullTierWaveLint(tasks: readonly Task[], runtimeRoot: string = LINT_RUNTIME_ROOT): HookResult {
  try {
    const root = repositoryRootOrWorkingDirectory();
    const existingFiles = resolveLintTargets(root, waveLintPaths(root, tasks));
    if (existingFiles.length === 0) return { kind: "allow" };
    return withRuntimeSkewNote(aggregateResults(lintFiles(existingFiles, DEFAULT_RULES_DIR, projectRulesDir(root))), root, runtimeRoot);
  } catch (error) {
    return engineError(error);
  }
}

/** Load the protected graph and select the Wave to lint: `--wave`, else the
 *  current Wave, else Wave 1. Never throws: an unreadable graph is the
 *  read-failure block and any other failure the engine-error block. */
function selectLintWave(args: string[]):
  | Readonly<{ ok: true; wave: number; tasks: readonly Task[] }>
  | Readonly<{ ok: false; result: HookResult }> {
  try {
    const mgr = StateManager.fromPath(TASK_GRAPH_PATH);
    if (!mgr) {
      return {
        ok: false,
        result: { kind: "block", message: `🚫 WAVE-GATE LINT: Cannot read task graph at ${TASK_GRAPH_PATH}` },
      };
    }
    const state = mgr.load();
    const wave = parseWaveArg(args) ?? state.current_wave ?? 1;
    return { ok: true, wave, tasks: state.tasks.filter((t) => t.wave === wave) };
  } catch (error: unknown) {
    return { ok: false, result: engineError(error) };
  }
}

const handler: HookHandler = async (_stdin, args) => {
  const selected = selectLintWave(args);
  if (!selected.ok) return selected.result;
  const { wave, tasks } = selected;

  if (collectModifiedFiles(tasks).length === 0) {
    process.stderr.write(`lint-wave-gate: wave ${wave} — no modified files to lint.\n`);
    return { kind: "allow" };
  }

  process.stderr.write(`lint-wave-gate: wave ${wave} — running full-tier lint...\n`);
  const result = runFullTierWaveLint(tasks);
  if (result.kind === "allow") process.stderr.write(`lint-wave-gate: wave ${wave} passed full-tier lint.\n`);
  return result;
};

export default handler;
