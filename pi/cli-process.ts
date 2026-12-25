/**
 * Runs one headless CLI worker process to its end: its own process group, its
 * output line by line, and the ways it can be stopped (imperative shell).
 *
 * Both CLI backends retry a full or failing server in silence, so a run that
 * will never answer looks like one that is thinking. The caller says which line
 * shows that the model has begun (`onLine` returns true); a run that shows none
 * within `firstAnswerMs` is stopped as `unanswered`, which is the backend's
 * failure. A run that goes quiet later is stopped as `silent`.
 */

import { spawn, type ChildProcess } from "node:child_process";

/** Why this module stopped the process itself. */
export type CliStop = "aborted" | "unanswered" | "silent" | "deadline";

export type CliLimits = Readonly<{ firstAnswerMs: number; silenceMs: number; totalMs: number }>;

/** A child of Pi has no limit at all; these only end a run that is no longer doing anything. */
export const CLI_LIMITS: CliLimits = Object.freeze({ firstAnswerMs: 180_000, silenceMs: 600_000, totalMs: 3_600_000 });

export type CliProcessEnd = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exitSignal: string | null;
  /** The program could not be started. */
  spawnError: string | null;
  stopped: CliStop | null;
}>;

export type CliProcessRequest = Readonly<{
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Written to the program's input, which is closed after it. */
  input?: string;
  signal?: AbortSignal;
  limits: CliLimits;
  /** One complete line of output; whether it shows that the model has begun to answer. */
  onLine: (line: string) => boolean;
}>;

/** How long a process group gets to end itself before it is killed. */
const KILL_GRACE_MS = 2_000;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // The group is gone already.
  }
}

/**
 * The environment a CLI worker starts in: the parent's, without what belongs to
 * the session that starts it, and without any key that could be billed in place
 * of the operator's plan.
 */
export function cliEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> {
  return Object.freeze(Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(?:PI_|LOOM_|CLAUDE_CODE_|CLAUDECODE$|ANTHROPIC_|GEMINI_API_KEY$|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_GENAI_)/.test(name))));
}

/** The running workers. Pi stops them itself when it shuts down; one it had no time for must not run on, on the operator's plan, with nobody to stop it. */
const running = new Set<ChildProcess>();
const killRunning = (): void => running.forEach((child) => signalGroup(child, "SIGKILL"));

function startWorker({ command, args, cwd, env, input = "" }: CliProcessRequest) {
  const child = spawn(command, [...args], { cwd, env: { ...env }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  if (running.size === 0) process.on("exit", killRunning);
  running.add(child);
  // A program that ends without reading its input breaks the pipe; its exit says what went wrong.
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  return child;
}

function forgetWorker(child: ChildProcess): void {
  running.delete(child);
  if (running.size === 0) process.off("exit", killRunning);
}

type RunGuard = Readonly<{
  /** Output arrived; `answered` once the model has begun. */
  heard: (answered: boolean) => void;
  /** Why the guard stopped the process, or null when it did not. Ends the guard. */
  release: () => CliStop | null;
}>;

/** Stops the process on the caller's abort and at each limit, once: a request first, then by force. */
function guardRun(child: ChildProcess, { signal, limits }: CliProcessRequest): RunGuard {
  let stopped: CliStop | null = null;
  let killTimer: NodeJS.Timeout | undefined;
  let quietTimer: NodeJS.Timeout | undefined;
  const stop = (reason: CliStop): void => {
    if (stopped !== null) return;
    stopped = reason;
    signalGroup(child, "SIGTERM");
    killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
  };
  const onAbort = (): void => stop("aborted");
  const firstAnswer = setTimeout(() => stop("unanswered"), limits.firstAnswerMs);
  const deadline = setTimeout(() => stop("deadline"), limits.totalMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  return Object.freeze({
    heard: (answered) => {
      if (!answered) return;
      clearTimeout(firstAnswer);
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => stop("silent"), limits.silenceMs);
    },
    release: () => {
      for (const timer of [killTimer, quietTimer, firstAnswer, deadline]) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      return stopped;
    },
  });
}

/** Cuts text that arrives in pieces into its non-empty lines. */
function lineReader(onLine: (line: string) => void): Readonly<{ add: (chunk: string) => void; end: () => void }> {
  let partial = "";
  const read = (line: string): void => { if (line.trim() !== "") onLine(line); };
  return Object.freeze({
    add: (chunk) => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      lines.forEach(read);
    },
    end: () => read(partial),
  });
}

export function runCliProcess(request: CliProcessRequest): Promise<CliProcessEnd> {
  if (request.signal?.aborted === true) {
    return Promise.resolve(Object.freeze({ stdout: "", stderr: "", exitCode: null, exitSignal: null, spawnError: null, stopped: "aborted" }));
  }
  return new Promise((resolve) => {
    const child = startWorker(request);
    const guard = guardRun(child, request);
    let stdout = "";
    let stderr = "";
    let answered = false;
    let pipeTimer: NodeJS.Timeout | undefined;
    const lines = lineReader((line) => { answered = request.onLine(line) || answered; });
    const settle = (end: Pick<CliProcessEnd, "exitCode" | "exitSignal" | "spawnError">): void => {
      clearTimeout(pipeTimer);
      forgetWorker(child);
      resolve(Object.freeze({ stdout, stderr, stopped: guard.release(), ...end }));
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      lines.add(chunk);
      guard.heard(answered);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => settle({ exitCode: null, exitSignal: null, spawnError: error.message }));
    child.on("exit", () => {
      // What the program left behind in its group must not outlive it. What left the group too may hold the pipes open for ever.
      signalGroup(child, "SIGKILL");
      pipeTimer = setTimeout(() => [child.stdout, child.stderr].forEach((pipe) => pipe.destroy()), KILL_GRACE_MS);
    });
    child.on("close", (exitCode, exitSignal) => {
      lines.end();
      settle({ exitCode, exitSignal, spawnError: null });
    });
  });
}
