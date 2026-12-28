/**
 * Runs one headless CLI worker process to its end: its own process group, its
 * output line by line, and the ways it can be stopped (imperative shell).
 *
 * Both CLI backends retry a full or failing server in silence, so a run that
 * will never answer looks like one that is thinking. The caller says what each
 * line shows (`onLine`); a run in which the model has not begun within
 * `firstAnswerMs` is stopped as `unanswered`, which is the backend's failure. A
 * run that goes quiet later is stopped as `silent`, also when it only says that it
 * tries again, and one that gave its result and stays is ended without a word,
 * since the result is what counts. A program that prints without end is stopped as
 * `overflow`, before what it printed is too much for this process.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { countDown } from "./run-clock";

/** Why this module stopped the process itself. */
export type CliStop = "aborted" | "unanswered" | "silent" | "deadline" | "overflow";

/** What one line of output shows: that the model is at work, that the run gave its result, or neither. */
export type CliLineShows = "nothing" | "answering" | "finished";

export type CliLimits = Readonly<{
  firstAnswerMs: number;
  silenceMs: number;
  totalMs: number;
  /** How long a program that gave its result gets to end by itself. */
  finishMs: number;
}>;

/** A child of the launcher has no limit at all; these only end a run that is no longer doing anything. */
export const CLI_LIMITS: CliLimits = Object.freeze({ firstAnswerMs: 180_000, silenceMs: 600_000, totalMs: 3_600_000, finishMs: 10_000 });

export type CliProcessEnd = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exitSignal: string | null;
  /** The program could not be started. */
  spawnError: string | null;
  /** Why it was stopped; null also for one that was ended after it gave its result. */
  stopped: CliStop | null;
}>;

export type CliProcessRequest = Readonly<{
  command: string;
  args: readonly string[];
  cwd: string;
  env: Environment;
  /** Written to the program's input, which is closed after it. */
  input?: string;
  signal?: AbortSignal;
  limits: CliLimits;
  /** How long the program has waited for the user so far, in milliseconds. No limit counts that time. */
  waitedMs?: () => number;
  /** Keep the program in this process's own group, for whoever ends this process to end both. */
  sharesGroup?: boolean;
  /** The program has work outside its group that only it can end: it is asked to and gets the time, also when this process ends first. */
  endsItsOwn?: boolean;
  /** How much of its output is kept, in characters. A program that prints more is stopped. */
  maxOutput?: number;
  /** One complete line of output. */
  onLine: (line: string) => CliLineShows;
}>;

/** How long a process group gets to end itself before it is killed. */
const KILL_GRACE_MS = 2_000;
/** The same for one that has work of its own to end first. */
const OWN_END_GRACE_MS = 10_000;

/** Far above what a run was ever seen to print, and half of what one string can hold. */
const MAX_OUTPUT = 256 * 1024 * 1024;

/** How much of each end of a long complaint is kept: one program names the cause first, another last. */
const KEPT_COMPLAINT = 128 * 1024;
const LEFT_OUT = "\n[…]\n";

/** `text` without its middle once that is long, so that adding to it again and again stays cheap. */
const withoutMiddle = (text: string): string =>
  text.length <= 4 * KEPT_COMPLAINT ? text : `${text.slice(0, KEPT_COMPLAINT)}${LEFT_OUT}${text.slice(-KEPT_COMPLAINT)}`;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined && process.platform !== "win32") {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // The group is gone already, or the program is in ours and leads none.
  }
  child.kill(signal);
}

type Environment = Readonly<Record<string, string | undefined>>;

const without = (env: Environment, names: RegExp): Environment =>
  Object.freeze(Object.fromEntries(Object.entries(env).filter(([name]) => !names.test(name))));

/**
 * The environment of a `claude` that stands in for a Pi child: the child's own,
 * which its commands need, without the Claude session around it and without any
 * key that could be billed in place of the operator's plan. What the operator
 * told `claude` not to do still holds.
 */
export const planEnvironment = (env: Environment): Environment =>
  without(env, /^(?:CLAUDE_CODE_(?!DISABLE_)|CLAUDECODE$|ANTHROPIC_|GEMINI_API_KEY$|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_GENAI_|GOOGLE_GEMINI_BASE_URL$|AGY_LLM_GATEWAY_)/);

/** The environment of a worker that only answers: also without what belongs to the Pi session that starts it. */
export const cliEnvironment = (env: Environment): Environment => without(planEnvironment(env), /^(?:PI_|LOOM_)/);

/** The running workers. Pi stops them itself when it shuts down; one it had no time for must not run on, on the operator's plan, with nobody to stop it. */
const running = new Map<ChildProcess, NodeJS.Signals>();
const killRunning = (): void => running.forEach((lastSignal, child) => signalGroup(child, lastSignal));

/** Workers a Ctrl-C ended. Pi may live on, and must not take that for a program that failed and start the task again elsewhere. */
const interrupted = new WeakSet<ChildProcess>();

/**
 * Ctrl-C in a Pi without a display ends it at once, and does not reach the
 * workers, which have a process group of their own. Listening takes away the
 * signal's own effect, so this stops listening before anyone else hears it: the
 * library that cleans up Pi's file locks (signal-exit) listens as well, and
 * ends Pi only when no listener but its own is left.
 */
function onInterrupt(): void {
  running.forEach((_lastSignal, child) => interrupted.add(child));
  killRunning();
  process.off("SIGINT", onInterrupt);
  if (process.listenerCount("SIGINT") === 0) process.kill(process.pid, "SIGINT");
}

function stopListeningWhenIdle(): void {
  if (running.size === 0) process.off("exit", killRunning).off("SIGINT", onInterrupt);
}

/** Listens before the program starts: a Ctrl-C between the two would end Pi and leave the program running. */
function startWorker<Child extends ChildProcess>(lastSignal: NodeJS.Signals, start: () => Child): Child {
  // Before what a run leaves on disk is taken away: the program still writes there.
  if (running.size === 0) process.prependListener("exit", killRunning);
  // First in line, and again after a Ctrl-C that Pi survived while a worker was still ending.
  process.off("SIGINT", onInterrupt).prependListener("SIGINT", onInterrupt);
  try {
    const child = start();
    running.set(child, lastSignal);
    return child;
  } finally {
    // Nothing runs when `start` threw, and a listener left behind would take Ctrl-C from Pi.
    stopListeningWhenIdle();
  }
}

function forgetWorker(child: ChildProcess): void {
  running.delete(child);
  stopListeningWhenIdle();
}

type RunGuard = Readonly<{
  /** A line arrived that shows this. The first that gives the result has the last word. */
  heard: (shows: CliLineShows) => void;
  stop: (reason: CliStop) => void;
  /** Why the guard stopped the process, or null when it did not. Ends the guard. */
  release: () => CliStop | null;
}>;

const NEVER_WAITED = (): number => 0;

/** Stops the process on the caller's abort and at each limit, once: a request first, then by force. */
function guardRun(child: ChildProcess, { signal, limits, waitedMs = NEVER_WAITED, endsItsOwn }: CliProcessRequest): RunGuard {
  let stopped: CliStop | "finished" | null = null;
  let killTimer: NodeJS.Timeout | undefined;
  let isOver = false;
  let stopQuiet = (): void => undefined;
  const stop = (reason: CliStop | "finished"): void => {
    if (stopped !== null) return;
    stopped = reason;
    signalGroup(child, "SIGTERM");
    killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), endsItsOwn ? OWN_END_GRACE_MS : KILL_GRACE_MS);
  };
  const onAbort = (): void => stop("aborted");
  const stopFirstAnswer = countDown(limits.firstAnswerMs, waitedMs, () => stop("unanswered"));
  const stopDeadline = countDown(limits.totalMs, waitedMs, () => stop("deadline"));
  signal?.addEventListener("abort", onAbort, { once: true });
  return Object.freeze({
    stop,
    heard: (shows) => {
      if (shows === "nothing" || isOver) return;
      isOver = shows === "finished";
      stopFirstAnswer();
      stopQuiet();
      stopQuiet = isOver ? countDown(limits.finishMs, waitedMs, () => stop("finished")) : countDown(limits.silenceMs, waitedMs, () => stop("silent"));
    },
    release: () => {
      clearTimeout(killTimer);
      for (const stopCounting of [stopQuiet, stopFirstAnswer, stopDeadline]) stopCounting();
      signal?.removeEventListener("abort", onAbort);
      return stopped === "finished" ? null : stopped;
    },
  });
}

/** Cuts text that arrives in pieces into its non-empty lines. */
function lineReader(onLine: (line: string) => void): Readonly<{ add: (chunk: string) => void; end: () => void }> {
  // Kept in pieces, so that a line of many megabytes is not read again with each one.
  let partial: string[] = [];
  const read = (line: string): void => { if (line.trim() !== "") onLine(line); };
  return Object.freeze({
    add: (chunk) => {
      const [first, ...rest] = chunk.split("\n");
      partial.push(first);
      if (rest.length === 0) return;
      read(partial.join(""));
      partial = [rest.pop() ?? ""];
      rest.forEach(read);
    },
    end: () => read(partial.join("")),
  });
}

export function runCliProcess(request: CliProcessRequest): Promise<CliProcessEnd> {
  if (request.signal?.aborted === true) {
    return Promise.resolve(Object.freeze({ stdout: "", stderr: "", exitCode: null, exitSignal: null, spawnError: null, stopped: "aborted" }));
  }
  return new Promise((resolve) => {
    const { command, args, cwd, env, input = "", sharesGroup = false, endsItsOwn = false, maxOutput = MAX_OUTPUT } = request;
    const child = startWorker(endsItsOwn ? "SIGTERM" : "SIGKILL", () => spawn(command, [...args], { cwd, env: { ...env }, stdio: ["pipe", "pipe", "pipe"], detached: !sharesGroup && process.platform !== "win32" }));
    const guard = guardRun(child, request);
    let stdout = "";
    let stderr = "";
    let pipeTimer: NodeJS.Timeout | undefined;
    const lines = lineReader((line) => guard.heard(request.onLine(line)));
    const settle = (end: Pick<CliProcessEnd, "exitCode" | "exitSignal" | "spawnError">): void => {
      clearTimeout(pipeTimer);
      forgetWorker(child);
      resolve(Object.freeze({ stdout, stderr, stopped: guard.release() ?? (interrupted.has(child) ? "aborted" : null), ...end }));
    };
    child.on("error", (error) => settle({ exitCode: null, exitSignal: null, spawnError: error.message }));
    // One that did not start may have no pipes at all; the error that says so is on its way.
    if (child.pid === undefined) return;
    // A program that ends without reading its input breaks the pipe; its exit says what went wrong.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length + chunk.length > maxOutput) {
        guard.stop("overflow");
        child.stdout.destroy();
        return;
      }
      stdout += chunk;
      lines.add(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = withoutMiddle(stderr + chunk); });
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
