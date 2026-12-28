/**
 * Lint wave-gate helper — full-tier multi-file validation at phase boundaries.
 *
 * Reads the task graph to find `files_modified` for current wave tasks, drops
 * the paths every writing Task proves unchanged (`waveLintPaths`,
 * core/wave-lint-scope; an unbaselined path is linted), reports the dropped
 * paths on stderr, runs `lintFiles(paths, "full")` over the rest, and
 * aggregates results.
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
import { requireGraphProject } from "../../orchestration/graph-project";
import { visibleLeavesAt } from "../../utils/git";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { sha256Bytes } from "../../core/digest";
import { lintRuntimeSkew, renderLintRuntimeSkew, type LintRuleDigests } from "../../core/lint-runtime-skew";
import { lintRuleSourceFiles } from "../../linter/rule-sources";
import { waveLintScope, type TaskWaveWrites, type WaveLintScope } from "../../core/wave-lint-scope";
import { parseTaskBaselineField, type ArtifactBaseline } from "../../core/artifact-baseline";
import {
  captureDeclaredArtifactBaseline,
  captureDeclaredArtifactBaselineAtRevision,
} from "../../utils/declared-artifact-snapshot";

// --- Testable helper logic (pure transformations and filesystem adapters) ---

export { parseWaveArg } from "./wave-args";
import { parseWaveArg } from "./wave-args";

type DeclaredBaseline = ArtifactBaseline<"declared-artifact">;

/** The bytes one Task's written paths held at its `start_sha`, or
 *  `undefined` when it recorded none (an empty `start_sha` is none, as
 *  `task-rescope`, `task-mutation-check` and `task-owner-check` read it). A
 *  recorded revision that cannot be read fails closed with the Task named: it
 *  is the Task's own population baseline, so an unreadable one is a damaged
 *  run, not a reason to guess either way. */
function startShaBaseline(root: ResolvedBaseDirectory, task: Task, paths: readonly string[]): DeclaredBaseline | undefined {
  if (task.start_sha === undefined || task.start_sha === "") return undefined;
  try {
    return captureDeclaredArtifactBaselineAtRevision(root, task.start_sha, paths);
  } catch (error) {
    throw new Error(
      `cannot read Task ${task.id}'s start_sha ${task.start_sha} to scope full-tier lint: ` +
      (error instanceof Error ? error.message : String(error)),
    );
  }
}

/** The Task's population `artifact_baseline`, re-parsed under the digest
 *  scheme that field owns (a comparison never trusts the wire record). One
 *  that does not parse fails closed with the Task named. */
function populationBaseline(task: Task): DeclaredBaseline | undefined {
  const parsed = parseTaskBaselineField(task, "artifact_baseline", `Task ${task.id} artifact_baseline`);
  if (parsed === undefined) return undefined;
  if (!parsed.ok) throw new Error(`cannot scope full-tier lint: ${parsed.errors.join("; ")}`);
  return parsed.value;
}

/** Observe one Task's writes: canonicalize its `files_modified` (a path
 *  outside the repository is refused before any byte is read), capture their
 *  current bytes and their bytes at its `start_sha`, and parse its population
 *  baseline. Which baselines count is the core's rule (`core/wave-lint-scope`). */
function observeTaskWaveWrites(root: ResolvedBaseDirectory, task: Task): readonly TaskWaveWrites[] {
  const paths = canonicalRepositoryPaths(root, task.files_modified ?? [], "task.files_modified");
  if (paths.length === 0) return [];
  return [Object.freeze({
    current: captureDeclaredArtifactBaseline(root, paths),
    population: populationBaseline(task),
    atStart: startShaBaseline(root, task, paths),
  })];
}

/** The Wave's full-tier lint scope: its written paths, less each one every
 *  writing Task proves byte-for-byte unchanged against its own baselines
 *  (reported as `dropped`). `runFullTierWaveLint` and `lintSelectedWave` are
 *  the only callers that lint, so the helper, the Wave Gate start preflight
 *  and the completion suite cannot disagree. */
export function waveLintPaths(root: ResolvedBaseDirectory, tasks: readonly Task[]): WaveLintScope {
  return waveLintScope(tasks.flatMap((task) => observeTaskWaveWrites(root, task)));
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
 *  of this Task to lint). A named path that is itself a symlink lints as
 *  nothing for the same reason, and is never followed (ADR-0141). A named
 *  path must otherwise be a regular file. The root is resolved once, by the
 *  caller, and a named path is re-spelled onto it before it is compared with
 *  it (ADR-0116, "Comparing supplied paths"). */
export function resolveLintTargets(
  root: ResolvedBaseDirectory,
  files: readonly string[],
  listLeaves: ListDirectoryLeaves = gitVisibleLeaves,
): readonly string[] {
  const targets = new Set<string>();
  for (const path of canonicalRepositoryPaths(root, files, "task.files_modified")) {
    const target = inspectRepositoryPath(root, path, "lint target", { allowLeafSymlink: true });
    if (!target.exists) continue;
    const stat = lstatSync(target.absolute);
    if (stat.isSymbolicLink()) continue;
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

/** Full-tier lint of resolved targets, and the skew sentence when a file did not pass and the rules were not the branch's. */
export type FullTierLint = Readonly<{ results: readonly FileLintResult[]; skew: string | null }>;

/** The one full-tier lint of a repository's files: the Wave Gate and a Task's settlement (ADR-0164) each render its answer. */
export function lintFullTier(root: ResolvedBaseDirectory, targets: readonly string[], runtimeRoot: string = LINT_RUNTIME_ROOT): FullTierLint {
  const results = lintFiles(targets, DEFAULT_RULES_DIR, projectRulesDir(root));
  const skew = results.every(({ result }) => result.kind === "pass") ? null : lintRuntimeSkewNote(root, runtimeRoot);
  return Object.freeze({ results, skew });
}

/** Fail closed: every unexpected engine error blocks the gate with one message shape. */
function engineError(error: unknown): HookResult {
  return {
    kind: "block",
    message: `🚫 WAVE-GATE LINT ENGINE ERROR: ${error instanceof Error ? error.message : String(error)}`,
  };
}

/** Where the lint shell writes its operator notes (stderr in production). */
export type WaveLintReport = (line: string) => void;

const toStderr: WaveLintReport = (line) => {
  process.stderr.write(line);
};

/** The one note naming the written paths full-tier lint skipped because
 *  every writing Task proves them restored, or `null` when it skipped none. */
export function restoredPathsNote(label: string, dropped: readonly string[]): string | null {
  if (dropped.length === 0) return null;
  return `lint-wave-gate: ${label} — skipped ${dropped.length} path(s) restored to their baseline: ${dropped.join(", ")}\n`;
}

/** A Wave's lint scope resolved once: the repository root, the scope, and
 *  the filesystem targets its linted paths resolve to (a deleted path
 *  resolves to none). */
type ResolvedWaveLint = Readonly<{ root: ResolvedBaseDirectory; scope: WaveLintScope; targets: readonly string[] }>;

/** Resolve the scope and report the paths it dropped. Never throws: a
 *  failure is the engine-error block. */
function resolveWaveLint(
  tasks: readonly Task[],
  root: ResolvedBaseDirectory,
  label: string,
  report: WaveLintReport,
): Readonly<{ ok: true; value: ResolvedWaveLint }> | Readonly<{ ok: false; result: HookResult }> {
  try {
    const scope = waveLintPaths(root, tasks);
    const note = restoredPathsNote(label, scope.dropped);
    if (note !== null) report(note);
    return { ok: true, value: Object.freeze({ root, scope, targets: resolveLintTargets(root, scope.linted) }) };
  } catch (error) {
    return { ok: false, result: engineError(error) };
  }
}

/** Lint the resolved targets. The skew sentence leads, so that a bounded copy of a long refusal still carries it. Never throws. */
function lintResolved({ root, targets }: ResolvedWaveLint, runtimeRoot: string): HookResult {
  if (targets.length === 0) return { kind: "allow" };
  try {
    const { results, skew } = lintFullTier(root, targets, runtimeRoot);
    const result = aggregateResults(results);
    return result.kind !== "block" || skew === null ? result : { ...result, message: `⚠ ${skew}\n\n${result.message}` };
  } catch (error) {
    return engineError(error);
  }
}

/** How a note names a task set: its Wave when the set has exactly one. */
function waveLabel(tasks: readonly Task[]): string {
  const waves = new Set(tasks.map(({ wave }) => wave));
  return waves.size === 1 ? `wave ${[...waves][0]}` : "the Wave";
}

/** Execute full-tier lint for one already-authorized Wave task set: the Wave
 *  Gate start preflight, the gate's completion and the completion suite.
 *  `root` is the root of the project of the graph that holds `tasks`; it has
 *  no default, because the process's own repository may be another one
 *  (loom#484). The paths it skips go to `report` (stderr). Never throws: every
 *  failure becomes the engine-error block. */
export function runFullTierWaveLint(
  tasks: readonly Task[],
  root: ResolvedBaseDirectory,
  runtimeRoot: string = LINT_RUNTIME_ROOT,
  report: WaveLintReport = toStderr,
): HookResult {
  const resolved = resolveWaveLint(tasks, root, waveLabel(tasks), report);
  return resolved.ok ? lintResolved(resolved.value, runtimeRoot) : resolved.result;
}

/** `helper lint-wave-gate` over one selected Wave: the scope of
 *  `runFullTierWaveLint`, with progress notes. "No files to lint" is decided
 *  on the resolved scope, so a Wave whose every write is restored (or
 *  deleted) never claims to have run the lint. Never throws. */
export function lintSelectedWave(
  wave: number,
  tasks: readonly Task[],
  root: ResolvedBaseDirectory,
  report: WaveLintReport = toStderr,
  runtimeRoot: string = LINT_RUNTIME_ROOT,
): HookResult {
  const label = `wave ${wave}`;
  const resolved = resolveWaveLint(tasks, root, label, report);
  if (!resolved.ok) return resolved.result;
  const { scope, targets } = resolved.value;
  if (targets.length === 0) {
    report(scope.linted.length + scope.dropped.length === 0
      ? `lint-wave-gate: ${label} — no modified files to lint.\n`
      : `lint-wave-gate: ${label} — no files to lint: every written path is restored to its baseline or no longer exists.\n`);
    return { kind: "allow" };
  }
  report(`lint-wave-gate: ${label} — running full-tier lint over ${targets.length} file(s)...\n`);
  const result = lintResolved(resolved.value, runtimeRoot);
  if (result.kind === "allow") report(`lint-wave-gate: ${label} passed full-tier lint.\n`);
  return result;
}

/** Load the protected graph, observe its project and select the Wave to lint:
 *  `--wave`, else the current Wave, else Wave 1. Never throws: an unreadable
 *  graph is the read-failure block and any other failure, an unknown project
 *  included, the engine-error block. */
function selectLintWave(args: string[]):
  | Readonly<{ ok: true; wave: number; tasks: readonly Task[]; root: ResolvedBaseDirectory }>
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
    const { root } = requireGraphProject(mgr.getPath());
    return { ok: true, wave, tasks: state.tasks.filter((t) => t.wave === wave), root };
  } catch (error: unknown) {
    return { ok: false, result: engineError(error) };
  }
}

const handler: HookHandler = async (_stdin, args) => {
  const selected = selectLintWave(args);
  return selected.ok ? lintSelectedWave(selected.wave, selected.tasks, selected.root) : selected.result;
};

export default handler;
