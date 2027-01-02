/**
 * Imperative shell for advisory type diagnostics: find the touched file's
 * TypeScript project, run the project's own `tsc` incrementally under a
 * deadline, and judge the result with the pure core (core/type-diagnostics.ts).
 *
 * Both harness adapters reach `typeDiagnosticsAdvisory` through
 * handlers/type-diagnostics-edit.ts — the Claude Code PostToolUse hook and
 * Pi's post-edit flow — so they cannot drift.
 *
 * Cost model: `tsc --incremental --noEmit` keeps a build-info cache per
 * tsconfig under the cache directory. A cold run builds the whole program
 * (tens of seconds on a large repository); a warm run re-checks only what
 * changed. When a run misses the deadline it is NOT killed: it keeps running
 * detached, writes the cache, and later edits get the fast path.
 *
 * One run per tsconfig at a time, through the run slot
 * (handlers/type-diagnostics-run-slot.ts). A check holds the slot from
 * acquisition until it finishes. If it misses the deadline, the slot passes
 * to its detached compiler. Stored memory is read and written only while the
 * slot is held: a busy check returns before touching it.
 *
 * Everything here fails open: this is advisory context, never a gate.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** Project located by any per-language compiler diagnostic adapter. */
export type DiagnosticProject = Readonly<{
  adapterId: string;
  /** Unique canonical project marker path (tsconfig.json, Cargo.toml, pom.xml, build.gradle(.kts)). */
  projectKey: string;
  projectDir: string;
  compilerLabel: string;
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
export type DiagnosticRun = Readonly<{
  project: DiagnosticProject;
  buildInfo: string;
  output: string;
  deadlineMs: number;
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
export type CompilerDiagnosticAdapter = Readonly<{
  id: string;
  matchesFile: (file: string) => boolean;
  locateProject: (file: string, env: Readonly<Record<string, string | undefined>>) => DomainResult<DiagnosticProject, string>;
  run: (run: DiagnosticRun) => Promise<CompilerRun>;
}>;

export type TypeDiagnosticsOptions = Readonly<{
  cacheDir?: string;
  deadlineMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  /** Override for the TypeScript compiler port; the project's real tsc by default. */
  runCheck?: RunTypeCheck;
  /** Custom language adapters (replaces DEFAULT_DIAGNOSTIC_ADAPTERS when set). */
  adapters?: readonly CompilerDiagnosticAdapter[];
  /** Epoch-ms clock; `Date.now` by default. */
  now?: () => number;
}>;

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

/** Where one tsconfig's build info, run slot, memory and run outputs live: absolute, because tsc runs in another directory than the engine. */
export function typeCheckCachePaths(cacheDir: string, tsconfig: string): TypeCheckCachePaths {
  const key = createHash("sha256").update(tsconfig).digest("hex").slice(0, 16);
  const directory = resolve(cacheDir);
  const at = (suffix: string) => join(directory, `${key}.${suffix}`);
  return { cacheDir: directory, buildInfo: at("tsbuildinfo"), slot: at("slot"), memory: at("memory.json"), outputFor: (runId) => at(`${runId}.out`) };
}

const isExecutable = (path: string): boolean => {
  // unread-failure: accessSync throws when a candidate path is absent or non-executable
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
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
  parseExit: (exit: TscExit, text: string) => FinishedTypeCheck;
}>): Promise<CompilerRun> {
  try {
    const outputFd = openSync(spec.output, "w");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.executable, [...spec.args], { cwd: spec.cwd, stdio: ["ignore", outputFd, outputFd], detached: true });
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

/** Locate a Rust Cargo project and its `cargo` executable. */
export function locateCargoProject(
  file: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DomainResult<DiagnosticProject, string> {
  const found = nearestMarker(file, ["Cargo.toml"]);
  if (found === null) return { ok: false, error: `no Cargo.toml above ${file}` };
  const cargo = (env.CARGO && isExecutable(env.CARGO) ? env.CARGO : null) ?? findExecutableOnPath("cargo", env);
  if (cargo === null) return { ok: false, error: `no cargo executable available for ${found.dir}` };
  const manifestPath = join(found.dir, found.marker);
  return {
    ok: true,
    value: {
      adapterId: "cargo-check",
      projectKey: manifestPath,
      projectDir: found.dir,
      compilerLabel: "cargo check",
      executable: cargo,
      args: ["check", "--message-format=json", "--quiet", "--manifest-path", manifestPath],
      cwd: found.dir,
    },
  };
}

/** Locate a JVM Maven or Gradle project and its wrapper or system build tool. */
export function locateJvmProject(
  file: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DomainResult<DiagnosticProject, string> {
  const found = nearestMarker(file, ["pom.xml", "build.gradle.kts", "build.gradle"]);
  if (found === null) return { ok: false, error: `no pom.xml or build.gradle above ${file}` };
  const markerPath = join(found.dir, found.marker);
  if (found.marker === "pom.xml") {
    const wrapper = nearestMarker(file, ["mvnw"]);
    const wrapperPath = wrapper === null ? null : join(wrapper.dir, "mvnw");
    const executable = (wrapperPath !== null && isExecutable(wrapperPath) ? wrapperPath : null) ?? findExecutableOnPath("mvn", env);
    if (executable === null) return { ok: false, error: `no mvnw or mvn executable available for ${found.dir}` };
    return {
      ok: true,
      value: {
        adapterId: "jvm-maven",
        projectKey: markerPath,
        projectDir: found.dir,
        compilerLabel: "mvn test-compile",
        executable,
        args: ["-B", "-q", "test-compile"],
        cwd: found.dir,
      },
    };
  }
  const wrapper = nearestMarker(file, ["gradlew"]);
  const wrapperPath = wrapper === null ? null : join(wrapper.dir, "gradlew");
  const executable = (wrapperPath !== null && isExecutable(wrapperPath) ? wrapperPath : null) ?? findExecutableOnPath("gradle", env);
  if (executable === null) return { ok: false, error: `no gradlew or gradle executable available for ${found.dir}` };
  return {
    ok: true,
    value: {
      adapterId: "jvm-gradle",
      projectKey: markerPath,
      projectDir: found.dir,
      compilerLabel: "gradle compileJava",
      executable,
      args: ["-q", "compileJava", "compileTestJava", "--console=plain"],
      cwd: found.dir,
    },
  };
}

function typescriptAdapter(runCheck: RunTypeCheck): CompilerDiagnosticAdapter {
  return {
    id: "typescript",
    matchesFile: isTypeScriptSource,
    locateProject: (file) => {
      const located = locateTypeCheckProject(file);
      if (!located.ok) return located;
      const { tsconfig, projectDir, tscPath } = located.value;
      return {
        ok: true,
        value: {
          adapterId: "typescript",
          projectKey: tsconfig,
          projectDir,
          compilerLabel: "tsc",
          executable: tscPath,
          args: [],
          cwd: COMPILER_DIR,
        },
      };
    },
    run: (run) => runCheck({
      project: { tsconfig: run.project.projectKey, projectDir: run.project.projectDir, tscPath: run.project.executable },
      buildInfo: run.buildInfo,
      output: run.output,
      deadlineMs: run.deadlineMs,
    }),
  };
}

/** Rust `cargo check --message-format=json` adapter (loom#622). */
export const cargoCheckAdapter: CompilerDiagnosticAdapter = Object.freeze({
  id: "cargo-check",
  matchesFile: isRustSource,
  locateProject: locateCargoProject,
  run: (run) => runCompilerProcess({
    executable: run.project.executable,
    args: run.project.args,
    cwd: run.project.cwd,
    output: run.output,
    deadlineMs: run.deadlineMs,
    compilerLabel: run.project.compilerLabel,
    parseExit: (exit, text) => outcomeOfCargoExit(exit, text, run.project.projectDir),
  }),
});

/** JVM Maven / Gradle compiler diagnostic adapter (loom#622). */
export const jvmCompileAdapter: CompilerDiagnosticAdapter = Object.freeze({
  id: "jvm-compile",
  matchesFile: isJavaSource,
  locateProject: locateJvmProject,
  run: (run) => runCompilerProcess({
    executable: run.project.executable,
    args: run.project.args,
    cwd: run.project.cwd,
    output: run.output,
    deadlineMs: run.deadlineMs,
    compilerLabel: run.project.compilerLabel,
    parseExit: (exit, text) => outcomeOfJavacExit(exit, text, run.project.projectDir, run.project.compilerLabel),
  }),
});

/** Default per-language compiler diagnostic adapters: TypeScript, Rust, and JVM. */
export const DEFAULT_DIAGNOSTIC_ADAPTERS: readonly CompilerDiagnosticAdapter[] = Object.freeze([
  typescriptAdapter(runTsc),
  cargoCheckAdapter,
  jvmCompileAdapter,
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
    : [typescriptAdapter(options.runCheck), cargoCheckAdapter, jvmCompileAdapter]);
  const adapter = adapters.find((candidate) => candidate.matchesFile(file));
  if (adapter === undefined) return NO_ADVISORY;
  const clock = options.now ?? Date.now;

  try {
    if (!existsSync(file)) return NO_ADVISORY;
    const touchedFile = realpathSync(file);
    const located = adapter.locateProject(touchedFile, env);
    if (!located.ok) return NO_ADVISORY;
    const project = located.value;

    const paths = typeCheckCachePaths(options.cacheDir ?? typeDiagnosticsCacheDir(env), project.projectKey);
    const deadlineMs = options.deadlineMs ?? TYPE_DIAGNOSTICS_DEADLINE_MS;
    const checked = await runInSlot(
      paths,
      clock,
      (output) => adapter.run({ project, buildInfo: paths.buildInfo, output, deadlineMs }),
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
