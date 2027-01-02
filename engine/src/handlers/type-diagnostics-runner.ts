/**
 * Imperative shell for advisory type diagnostics: dispatch the touched file to
 * the matching language compiler adapter in DEFAULT_DIAGNOSTIC_ADAPTERS
 * (TypeScript `tsc`, Rust `cargo check`, JVM Maven/Gradle, or custom adapters),
 * run the compiler incrementally under a deadline, and judge the result with
 * the pure core (core/type-diagnostics.ts).
 *
 * Both harness adapters reach `typeDiagnosticsAdvisory` through
 * handlers/type-diagnostics-edit.ts — the Claude Code PostToolUse hook and
 * Pi's post-edit flow — so they cannot drift.
 *
 * Cost model: each compiler keeps its own incremental cache (TypeScript
 * `.tsbuildinfo` under the cache directory, Cargo build directory, Maven/Gradle
 * build directories). A cold run builds the whole project; a warm run re-checks
 * only what changed. When a run misses the deadline it is NOT killed: it keeps
 * running detached, warms the cache, and later edits get the fast path.
 *
 * One run per project manifest key (`tsconfig.json`, `Cargo.toml`, `pom.xml`,
 * `build.gradle(.kts)`) at a time, through the run slot
 * (handlers/type-diagnostics-run-slot.ts). A check holds the slot from
 * acquisition until it finishes. If it misses the deadline, the slot passes
 * to its detached compiler. Stored memory is read and written only while the
 * slot is held: a busy check returns before touching it.
 *
 * Everything here fails open: this is advisory context, never a gate.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { DomainResult } from "../core/orchestration-contract/identity";
import {
  couldNotRun,
  isJavaSource,
  isRustSource,
  isTypeScriptSource,
  judgeTypeCheck,
  NO_ADVISORY,
  outcomeOfCargoExit,
  outcomeOfJavacExit,
  outcomeOfTscExit,
  parseTypeCheckMemory,
  type FinishedTypeCheck,
  type TscExit,
  type TypeAdvisory,
  type TypeCheckMemory,
  type TypeCheckOutcome,
} from "../core/type-diagnostics";
import { TYPE_DIAGNOSTICS_DEADLINE_MS, typeDiagnosticsCacheDir } from "../config";
import { acquireRunSlot, handSlotTo, releaseRunSlot, type RunSlotPaths } from "./type-diagnostics-run-slot";

export type TypeCheckProject = Readonly<{ tsconfig: string; projectDir: string; tscPath: string }>;

/** Runner-visible metadata for any project located by a compiler diagnostic adapter. */
export type DiagnosticProject = Readonly<{
  /** Unique canonical project marker path (tsconfig.json, Cargo.toml, pom.xml, build.gradle(.kts)). */
  projectKey: string;
  /** Directory used to resolve relative compiler paths and display relative paths to the model. */
  projectDir: string;
  /** Human-readable compiler label for operator timeout/failure notes. */
  compilerLabel: string;
}>;

/** Process-backed project located by the built-in Cargo or JVM adapters. */
export type CommandDiagnosticProject = DiagnosticProject & Readonly<{
  adapterId: string;
  executable: string;
  args: readonly string[];
  cwd: string;
}>;

/** One check of one project, as the shell hands it to the TypeScript compiler port. */
export type TypeCheckRun = Readonly<{
  project: TypeCheckProject;
  buildInfo: string;
  /** This run's own output file. */
  output: string;
  deadlineMs: number;
}>;

/** One check of one project, as the shell hands it to any language diagnostic adapter. */
export type DiagnosticRun<P extends DiagnosticProject = DiagnosticProject> = Readonly<{
  project: P;
  cacheDir: string;
  output: string;
  deadlineMs: number;
  env: Readonly<Record<string, string | undefined>>;
}>;

/**
 * What the compiler port reports. A run either finished within the deadline
 * (completed or failed), or missed it and is still running DETACHED as `pid`.
 * The shell then hands that pid the run slot. One value carries both the
 * outcome and the hand-off, so the two cannot disagree.
 */
export type CompilerRun =
  | FinishedTypeCheck
  | Readonly<{ kind: "detached"; pid: number; afterMs: number }>;

/** The TypeScript compiler port. Never throws: every failure is a `failed` result. */
export type RunTypeCheck = (run: TypeCheckRun) => Promise<CompilerRun>;

/** Per-language compiler diagnostic adapter (loom#622). */
export type CompilerDiagnosticAdapter<P extends DiagnosticProject = DiagnosticProject> = Readonly<{
  id: string;
  matchesFile: (file: string) => boolean;
  locateProject: (file: string, env: Readonly<Record<string, string | undefined>>) => DomainResult<P, string>;
  run: (run: DiagnosticRun<P>) => Promise<CompilerRun>;
}>;

type CommonTypeDiagnosticsOptions = Readonly<{
  cacheDir?: string;
  deadlineMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  /** Epoch-ms clock; `Date.now` by default. */
  now?: () => number;
}>;

export type TypeDiagnosticsOptions = CommonTypeDiagnosticsOptions & (
  | Readonly<{
      /** Override for the TypeScript compiler port; the project's real tsc by default. Mutually exclusive with `adapters`. */
      runCheck?: RunTypeCheck;
      adapters?: never;
    }>
  | Readonly<{
      /** Custom language adapters (replaces DEFAULT_DIAGNOSTIC_ADAPTERS). Mutually exclusive with `runCheck`. */
      adapters: readonly CompilerDiagnosticAdapter[];
      runCheck?: never;
    }>
);

function* ancestors(start: string): Generator<string> {
  for (let dir = start; ; dir = dirname(dir)) {
    yield dir;
    if (dirname(dir) === dir) return;
  }
}

/** The TypeScript compiler installed for the project at `projectDir`: the nearest above it, or null. */
export function compilerAbove(projectDir: string): string | null {
  for (const dir of ancestors(projectDir)) {
    const tscPath = join(dir, "node_modules", "typescript", "lib", "tsc.js");
    if (existsSync(tscPath)) return tscPath;
  }
  return null;
}

/** Nearest tsconfig.json above the file, and the TypeScript compiler that project installed. */
export function locateTypeCheckProject(file: string): DomainResult<TypeCheckProject, string> {
  let projectDir: string | undefined;
  for (const dir of ancestors(dirname(file))) {
    if (existsSync(join(dir, "tsconfig.json"))) { projectDir = dir; break; }
  }
  if (projectDir === undefined) return { ok: false, error: `no tsconfig.json above ${file}` };

  const tscPath = compilerAbove(projectDir);
  return tscPath === null
    ? { ok: false, error: `no node_modules/typescript installed for ${projectDir}` }
    : { ok: true, value: { tsconfig: join(projectDir, "tsconfig.json"), projectDir, tscPath } };
}

export type TypeCheckCachePaths = RunSlotPaths & Readonly<{
  buildInfo: string;
  memory: string;
  outputFor: (runId: string) => string;
}>;

/** Where one project's build info, run slot, memory and run outputs live: absolute, keyed by project manifest path (`tsconfig.json`, `Cargo.toml`, `pom.xml`, `build.gradle(.kts)`). */
export function typeCheckCachePaths(cacheDir: string, projectKey: string): TypeCheckCachePaths {
  const key = createHash("sha256").update(projectKey).digest("hex").slice(0, 16);
  const directory = resolve(cacheDir);
  const at = (suffix: string) => join(directory, `${key}.${suffix}`);
  return { cacheDir: directory, buildInfo: at("tsbuildinfo"), slot: at("slot"), memory: at("memory.json"), outputFor: (runId) => at(`${runId}.out`) };
}

const isExecutable = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    // unread-failure: statSync/accessSync throw when a candidate path is absent, not a regular file, or non-executable
    return false;
  }
};

/** Resolve an executable on `env.PATH`, or null if absent. */
function findExecutableOnPath(name: string, env: Readonly<Record<string, string | undefined>>): string | null {
  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Nearest ancestor of `file` containing any filename in `markers`. */
function nearestMarker(file: string, markers: readonly string[]): Readonly<{ dir: string; marker: string }> | null {
  for (const dir of ancestors(dirname(file))) {
    for (const marker of markers) {
      if (existsSync(join(dir, marker))) return { dir, marker };
    }
  }
  return null;
}

// ── Detached compiler process runner ───────────────────────────────────

/**
 * Where tsc runs: never in the project, whose bunfig.toml and `.env` bun would
 * load there (ADR-0229). The config is named by its absolute path, and tsc looks
 * up everything else from the config, so only the paths of its diagnostics are
 * relative to this directory.
 */
const COMPILER_DIR = "/";

async function runCompilerProcess(spec: Readonly<{
  executable: string;
  args: readonly string[];
  cwd: string;
  output: string;
  deadlineMs: number;
  compilerLabel: string;
  env?: Readonly<Record<string, string | undefined>>;
  parseExit: (exit: TscExit, text: string) => FinishedTypeCheck;
}>): Promise<CompilerRun> {
  try {
    const outputFd = openSync(spec.output, "w");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.executable, [...spec.args], {
        cwd: spec.cwd,
        stdio: ["ignore", outputFd, outputFd],
        detached: true,
        ...(spec.env === undefined ? {} : { env: { ...spec.env } }),
      });
    } finally {
      closeSync(outputFd);
    }

    type Ended = { kind: "exited"; code: number | null; signal: string | null } | { kind: "spawn-error"; message: string } | { kind: "deadline" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race<Ended>([
      new Promise((settle) => child.once("exit", (code, signal) => settle({ kind: "exited", code, signal }))),
      new Promise((settle) => child.once("error", (error) => settle({ kind: "spawn-error", message: error.message }))),
      new Promise((settle) => { timer = setTimeout(() => settle({ kind: "deadline" }), spec.deadlineMs); }),
    ]);
    clearTimeout(timer);

    if (ended.kind === "deadline" && child.pid !== undefined) {
      // Let the build finish on its own: it writes the incremental cache.
      child.unref();
      return { kind: "detached", pid: child.pid, afterMs: spec.deadlineMs };
    }
    if (ended.kind === "deadline") return { kind: "failed", reason: `${spec.compilerLabel} did not start within ${spec.deadlineMs}ms` };
    if (ended.kind === "spawn-error") return { kind: "failed", reason: ended.message };
    return spec.parseExit({ code: ended.code, signal: ended.signal }, readFileSync(spec.output, "utf-8"));
  } catch (error: unknown) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The project's own tsc, run once under a deadline. Never throws. */
export const runTsc: RunTypeCheck = (run) =>
  runCompilerProcess({
    executable: process.execPath,
    args: [run.project.tscPath, "--noEmit", "-p", run.project.tsconfig, "--incremental", "--tsBuildInfoFile", run.buildInfo, "--pretty", "false"],
    cwd: COMPILER_DIR,
    output: run.output,
    deadlineMs: run.deadlineMs,
    compilerLabel: "tsc",
    parseExit: (exit, text) => outcomeOfTscExit(exit, text, COMPILER_DIR),
  });

const CARGO_WORKSPACE_HEADER = /^\s*\[workspace\]/m;

/** Find an enclosing Cargo workspace root above `crateDir`, or `crateDir` itself for a standalone crate. */
function cargoWorkspaceRoot(crateDir: string): string {
  for (const dir of ancestors(crateDir)) {
    const manifest = join(dir, "Cargo.toml");
    if (!existsSync(manifest)) continue;
    try {
      if (CARGO_WORKSPACE_HEADER.test(readFileSync(manifest, "utf-8"))) return dir;
    } catch {
      // unread-failure: an unreadable ancestor Cargo.toml cannot prove workspace membership
      continue;
    }
  }
  return crateDir;
}

/** Locate a Rust Cargo project (resolving any enclosing Cargo workspace root) and its `cargo` executable. */
export function locateCargoProject(
  file: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DomainResult<CommandDiagnosticProject, string> {
  const found = nearestMarker(file, ["Cargo.toml"]);
  if (found === null) return { ok: false, error: `no Cargo.toml above ${file}` };
  const cargo = (env.CARGO && isExecutable(env.CARGO) ? env.CARGO : null) ?? findExecutableOnPath("cargo", env);
  if (cargo === null) return { ok: false, error: `no cargo executable available for ${found.dir}` };
  const manifestPath = join(found.dir, found.marker);
  const workspaceDir = cargoWorkspaceRoot(found.dir);
  return {
    ok: true,
    value: {
      adapterId: "cargo-check",
      // Scope memory and run slots to the checked member manifest so sibling crates never overwrite each other's baseline.
      projectKey: manifestPath,
      projectDir: workspaceDir,
      compilerLabel: "cargo check",
      executable: cargo,
      args: ["check", "--message-format=json", "--quiet", "--manifest-path", manifestPath],
      cwd: workspaceDir,
    },
  };
}

type JvmToolConfig = Readonly<{
  wrapper: string;
  tool: string;
  adapterId: string;
  compilerLabel: string;
  args: readonly string[];
}>;

const JVM_TOOLS: Readonly<Record<"maven" | "gradle", JvmToolConfig>> = Object.freeze({
  maven: {
    wrapper: "mvnw",
    tool: "mvn",
    adapterId: "jvm-maven",
    compilerLabel: "mvn test-compile",
    args: ["-B", "-q", "test-compile"],
  },
  gradle: {
    wrapper: "gradlew",
    tool: "gradle",
    adapterId: "jvm-gradle",
    compilerLabel: "gradle compileJava",
    args: ["-q", "compileJava", "compileTestJava", "--console=plain"],
  },
});

/** Locate a JVM Maven or Gradle project and its wrapper or system build tool. */
export function locateJvmProject(
  file: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DomainResult<CommandDiagnosticProject, string> {
  const found = nearestMarker(file, ["pom.xml", "build.gradle.kts", "build.gradle"]);
  if (found === null) return { ok: false, error: `no pom.xml or build.gradle above ${file}` };
  const cfg = found.marker === "pom.xml" ? JVM_TOOLS.maven : JVM_TOOLS.gradle;
  const wrapper = nearestMarker(file, [cfg.wrapper]);
  const wrapperPath = wrapper === null ? null : join(wrapper.dir, cfg.wrapper);
  const executable = (wrapperPath !== null && isExecutable(wrapperPath) ? wrapperPath : null) ?? findExecutableOnPath(cfg.tool, env);
  if (executable === null) return { ok: false, error: `no ${cfg.wrapper} or ${cfg.tool} executable available for ${found.dir}` };
  return {
    ok: true,
    value: {
      adapterId: cfg.adapterId,
      projectKey: join(found.dir, found.marker),
      projectDir: found.dir,
      compilerLabel: cfg.compilerLabel,
      executable,
      args: cfg.args,
      cwd: found.dir,
    },
  };
}

function runCommandDiagnosticProject(
  run: DiagnosticRun<CommandDiagnosticProject>,
  parseExit: (exit: TscExit, text: string) => FinishedTypeCheck,
): Promise<CompilerRun> {
  return runCompilerProcess({
    executable: run.project.executable,
    args: run.project.args,
    cwd: run.project.cwd,
    output: run.output,
    deadlineMs: run.deadlineMs,
    compilerLabel: run.project.compilerLabel,
    env: run.env,
    parseExit,
  });
}

type TypeScriptDiagnosticProject = DiagnosticProject & Readonly<{ tsProject: TypeCheckProject }>;

function typescriptAdapter(runCheck: RunTypeCheck): CompilerDiagnosticAdapter<TypeScriptDiagnosticProject> {
  return {
    id: "typescript",
    matchesFile: isTypeScriptSource,
    locateProject: (file) => {
      const located = locateTypeCheckProject(file);
      if (!located.ok) return located;
      const tsProject = located.value;
      return {
        ok: true,
        value: {
          projectKey: tsProject.tsconfig,
          projectDir: tsProject.projectDir,
          compilerLabel: "tsc",
          tsProject,
        },
      };
    },
    run: (run) => runCheck({
      project: run.project.tsProject,
      buildInfo: typeCheckCachePaths(run.cacheDir, run.project.projectKey).buildInfo,
      output: run.output,
      deadlineMs: run.deadlineMs,
    }),
  };
}

/** Rust `cargo check --message-format=json` adapter (loom#622). */
export const cargoCheckAdapter: CompilerDiagnosticAdapter<CommandDiagnosticProject> = Object.freeze({
  id: "cargo-check",
  matchesFile: isRustSource,
  locateProject: locateCargoProject,
  run: (run) => runCommandDiagnosticProject(run, (exit, text) => outcomeOfCargoExit(exit, text, run.project.projectDir)),
});

/** JVM Maven / Gradle compiler diagnostic adapter (loom#622). */
export const jvmCompileAdapter: CompilerDiagnosticAdapter<CommandDiagnosticProject> = Object.freeze({
  id: "jvm-compile",
  matchesFile: isJavaSource,
  locateProject: locateJvmProject,
  run: (run) => runCommandDiagnosticProject(run, (exit, text) => outcomeOfJavacExit(exit, text, run.project.projectDir, run.project.compilerLabel)),
});

/** Run a typed adapter without leaking its private project payload type to the shell. */
function eraseAdapter<P extends DiagnosticProject>(adapter: CompilerDiagnosticAdapter<P>): CompilerDiagnosticAdapter {
  const locatedByKey = new Map<string, P>();
  return {
    id: adapter.id,
    matchesFile: adapter.matchesFile,
    locateProject: (file, env) => {
      const located = adapter.locateProject(file, env);
      if (!located.ok) return located;
      locatedByKey.set(located.value.projectKey, located.value);
      return {
        ok: true,
        value: {
          projectKey: located.value.projectKey,
          projectDir: located.value.projectDir,
          compilerLabel: located.value.compilerLabel,
        },
      };
    },
    run: (run) => {
      const typedProject = locatedByKey.get(run.project.projectKey);
      if (typedProject === undefined) {
        return Promise.resolve({ kind: "failed", reason: `${adapter.id} received an unlocated project ${run.project.projectKey}` });
      }
      return adapter.run({ ...run, project: typedProject });
    },
  };
}

/** Default per-language compiler diagnostic adapters: TypeScript, Rust, and JVM. */
export const DEFAULT_DIAGNOSTIC_ADAPTERS: readonly CompilerDiagnosticAdapter[] = Object.freeze([
  eraseAdapter(typescriptAdapter(runTsc)),
  eraseAdapter(cargoCheckAdapter),
  eraseAdapter(jvmCompileAdapter),
]);

const QUESTION_DEADLINE_MS = 5 * 60_000;

/**
 * What the project's own tsc prints about its config, checking nothing.
 * Throws when it cannot answer. The answer goes to a file, as `runTsc`'s
 * does: tsc ends with `process.exit`, and Bun then drops whatever a pipe has
 * not taken yet, which cuts a long listing short with exit 0. What it says on
 * stderr goes to a second file: a warning is no part of the answer.
 */
export async function askTsc({ tscPath, tsconfig }: TypeCheckProject, question: "--listFilesOnly" | "--showConfig"): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "loom-tsc-answer-"));
  const paths = { answer: join(directory, "stdout"), complaint: join(directory, "stderr") };
  const answerFd = openSync(paths.answer, "wx", 0o600);
  const complaintFd = openSync(paths.complaint, "wx", 0o600);
  try {
    const child = spawn(process.execPath, [tscPath, question, "-p", tsconfig],
      { cwd: COMPILER_DIR, stdio: ["ignore", answerFd, complaintFd], timeout: QUESTION_DEADLINE_MS });
    const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((settle, refuse) => {
      child.once("error", refuse);
      child.once("exit", (exitCode, exitSignal) => settle({ code: exitCode, signal: exitSignal }));
    });
    const answer = readFileSync(paths.answer, "utf-8");
    if (code === 0) return answer;
    const said = `${answer.slice(0, 2_000)}\n${readFileSync(paths.complaint, "utf-8").slice(0, 2_000)}`.trim();
    throw new Error(`tsc ${question} ended with code ${String(code)} and signal ${String(signal)}: ${said}`);
  } finally {
    closeSync(answerFd);
    closeSync(complaintFd);
    rmSync(directory, { recursive: true, force: true });
  }
}

async function runInSlot<T>(
  paths: TypeCheckCachePaths,
  now: () => number,
  execute: (output: string) => Promise<CompilerRun>,
  judge: (outcome: TypeCheckOutcome) => T,
): Promise<Readonly<{ kind: "judged"; value: T }> | Readonly<{ kind: "busy" }>> {
  mkdirSync(paths.cacheDir, { recursive: true });
  const startedAt = now();
  const output = paths.outputFor(randomUUID());
  if (acquireRunSlot(paths, { pid: process.pid, startedAt, output }).kind === "busy") return { kind: "busy" };
  let handedOff = false;
  try {
    const run = await execute(output);
    if (run.kind !== "detached") return { kind: "judged", value: judge(run) };
    handSlotTo(paths, { pid: run.pid, startedAt, output });
    handedOff = true;
    return { kind: "judged", value: judge({ kind: "timed-out", afterMs: run.afterMs }) };
  } finally {
    if (!handedOff) releaseRunSlot(paths, output);
  }
}

/**
 * Run one TypeScript check while holding the project's run slot, and judge its
 * outcome before the slot is let go. A run that missed its deadline keeps the
 * slot: its detached compiler still writes the build info. `busy` when another
 * run holds the slot.
 */
export async function checkInRunSlot<T>(
  { project, paths, deadlineMs, runCheck, now }: Readonly<{
    project: TypeCheckProject;
    paths: TypeCheckCachePaths;
    deadlineMs: number;
    runCheck: RunTypeCheck;
    now: () => number;
  }>,
  judge: (outcome: TypeCheckOutcome) => T,
): Promise<Readonly<{ kind: "judged"; value: T }> | Readonly<{ kind: "busy" }>> {
  return runInSlot(paths, now, (output) => runCheck({ project, buildInfo: paths.buildInfo, output, deadlineMs }), judge);
}

// ── Memory ─────────────────────────────────────────────────────────────

function loadMemory(path: string): TypeCheckMemory | null {
  try {
    return parseTypeCheckMemory(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    // unread-failure: missing or corrupt type-diagnostics memory is treated as a cold baseline
    return null;
  }
}

function storeMemory(path: string, memory: TypeCheckMemory): void {
  const staged = `${path}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(memory));
  renameSync(staged, path);
}

/** Store memory without letting a bookkeeping failure cost the model its advisory. */
function withStoredMemory(advisory: TypeAdvisory, path: string, memory: TypeCheckMemory): TypeAdvisory {
  try {
    storeMemory(path, memory);
    return advisory;
  } catch (error: unknown) {
    const note = `Loom type diagnostics could not save its memory: ${error instanceof Error ? error.message : String(error)}`;
    return { forModel: advisory.forModel, forOperator: advisory.forOperator === null ? note : `${advisory.forOperator}\n${note}` };
  }
}

// ── One edit ───────────────────────────────────────────────────────────

/**
 * The advisory for one landed edit of an absolute file path. Returns no
 * advisory for files the check does not cover, projects it cannot check, a
 * project whose check is already running, or when switched off with
 * LOOM_TYPE_DIAGNOSTICS=off. Never throws: an unexpected failure becomes an
 * operator note.
 */
export async function typeDiagnosticsAdvisory(file: string, options: TypeDiagnosticsOptions = {}): Promise<TypeAdvisory> {
  const env = options.env ?? process.env;
  if (env.LOOM_TYPE_DIAGNOSTICS === "off") return NO_ADVISORY;
  const adapters = options.adapters ?? (options.runCheck === undefined
    ? DEFAULT_DIAGNOSTIC_ADAPTERS
    : [eraseAdapter(typescriptAdapter(options.runCheck)), eraseAdapter(cargoCheckAdapter), eraseAdapter(jvmCompileAdapter)]);
  const adapter = adapters.find((candidate) => candidate.matchesFile(file));
  if (adapter === undefined) return NO_ADVISORY;
  const clock = options.now ?? Date.now;

  try {
    if (!existsSync(file)) return NO_ADVISORY;
    const touchedFile = realpathSync(file);
    const located = adapter.locateProject(touchedFile, env);
    if (!located.ok) return NO_ADVISORY;
    const project = located.value;

    const cacheDir = options.cacheDir ?? typeDiagnosticsCacheDir(env);
    const paths = typeCheckCachePaths(cacheDir, project.projectKey);
    const deadlineMs = options.deadlineMs ?? TYPE_DIAGNOSTICS_DEADLINE_MS;
    const checked = await runInSlot(
      paths,
      clock,
      (output) => adapter.run({ project, cacheDir: paths.cacheDir, output, deadlineMs, env }),
      (outcome) => {
        const judged = judgeTypeCheck({
          touchedFile,
          projectDir: project.projectDir,
          outcome,
          memory: loadMemory(paths.memory),
          now: clock(),
          compilerLabel: project.compilerLabel,
        });
        return judged.memoryUpdate.kind === "replace"
          ? withStoredMemory(judged.advisory, paths.memory, judged.memoryUpdate.memory)
          : judged.advisory;
      },
    );
    return checked.kind === "busy" ? NO_ADVISORY : checked.value;
  } catch (error: unknown) {
    return couldNotRun(error);
  }
}
