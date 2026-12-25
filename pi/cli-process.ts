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

/** The environment a CLI worker starts in: the parent's, without what belongs to the session that starts it or bills another account. */
export function cliEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> {
  return Object.freeze(Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(?:PI_|LOOM_|CLAUDE_CODE_|CLAUDECODE$|ANTHROPIC_)/.test(name))));
}

export function runCliProcess(request: CliProcessRequest): Promise<CliProcessEnd> {
  const { signal, limits } = request;
  const unstarted = (end: Pick<CliProcessEnd, "spawnError" | "stopped">): CliProcessEnd =>
    Object.freeze({ stdout: "", stderr: "", exitCode: null, exitSignal: null, ...end });
  if (signal?.aborted === true) return Promise.resolve(unstarted({ spawnError: null, stopped: "aborted" }));
  return new Promise((resolve) => {
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: { ...request.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let partial = "";
    let answered = false;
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

    const settle = (end: Pick<CliProcessEnd, "exitCode" | "exitSignal" | "spawnError">): void => {
      for (const timer of [killTimer, quietTimer, firstAnswer, deadline]) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(Object.freeze({ stdout, stderr, stopped, ...end }));
    };
    const readLine = (line: string): void => {
      if (line.trim() === "" || !request.onLine(line) || answered) return;
      answered = true;
      clearTimeout(firstAnswer);
    };

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      lines.forEach(readLine);
      clearTimeout(quietTimer);
      if (answered) quietTimer = setTimeout(() => stop("silent"), limits.silenceMs);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => settle({ exitCode: null, exitSignal: null, spawnError: error.message }));
    child.on("close", (exitCode, exitSignal) => {
      // What the program left behind in its group must not outlive it.
      signalGroup(child, "SIGKILL");
      readLine(partial);
      settle({ exitCode, exitSignal, spawnError: null });
    });
    // A program that ends without reading its input breaks the pipe; its exit says what went wrong.
    child.stdin.on("error", () => undefined);
    child.stdin.end(request.input ?? "");
  });
}
