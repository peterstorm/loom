/**
 * Shell: end an engine call that is told to end (loom#544, ADR-0201).
 *
 * A project command has a process group of its own, so a signal to the engine
 * does not reach it. On SIGHUP, SIGINT or SIGTERM the call therefore cancels
 * the command it runs, waits until its group is gone, does what it owes (gives
 * its run back, removes an isolated copy) and exits. The wait is bounded: a
 * group that is not known to be gone by then is a command left behind.
 *
 * Whether a command is left behind is known here from the moment it settles,
 * for as long as the process lasts, and whichever way the call ends.
 *
 * Work that waits for a command of an ending call never goes on: its promise
 * does not settle. So no caller can take the cancelled command for a result
 * and record or publish it.
 *
 * Only the CLI obeys signals (`obeySignals`). In a process that is not the
 * engine's own, such as Pi, everything here passes through.
 */

import { readFileSync, writeSync } from "node:fs";
import { callEndedLine, exitStatusOf, signalsToObey, type EndingSignal } from "../core/call-end";
import type { ProcessGroupId } from "../core/process-group-members";
import { describeCause } from "../utils/describe-cause";

export type CallEndPorts = Readonly<{
  /** `/proc/self/status`; null where there is none. */
  processStatus: () => string | null;
  listen: (signal: EndingSignal, listener: () => void) => void;
  unlisten: (signal: EndingSignal, listener: () => void) => void;
  say: (line: string) => void;
  exit: (status: number) => void;
}>;

/** The signals, the stderr and the exit of this process. */
export const PROCESS_PORTS: CallEndPorts = Object.freeze({
  processStatus: () => {
    try {
      return readFileSync("/proc/self/status", "utf8");
    } catch {
      return null; // Not Linux.
    }
  },
  listen: (signal: EndingSignal, listener: () => void) => { process.on(signal, listener); },
  unlisten: (signal: EndingSignal, listener: () => void) => { process.off(signal, listener); },
  say: (line: string) => {
    try {
      writeSync(process.stderr.fd, `${line}\n`);
    } catch {
      // After a SIGHUP the terminal is gone, and the call must still end.
    }
  },
  exit: (status: number) => { process.exit(status); },
});

/** What the runner of a command is given: when to cancel it, and whom to tell the group it runs in. */
export type CommandControl = Readonly<{ cancel: AbortSignal; started: (groupId: ProcessGroupId) => void }>;

/** What a part of the call owes while its work goes on. */
export type CallDuty = Readonly<{
  /** A command started, in this process group. */
  started?: (groupId: ProcessGroupId) => void;
  /** The call ends, and the work with it. */
  ended: () => void | Promise<void>;
}>;

export type CallEnd = Readonly<{
  /** From now on a signal ends the call, while it runs a command or has a duty. */
  obeySignals: () => void;
  /** Run one command. `leftBehind` says why its result means that it may still run, or null. */
  command: <T>(run: (control: CommandControl) => Promise<T>, leftBehind: (result: T) => string | null) => Promise<T>;
  /** Why each command that has settled may still run, for those that may. */
  leftCommands: () => readonly string[];
  /** Do `work`, with `duty` to do if the call ends before it is done. */
  during: <T>(duty: CallDuty, work: () => Promise<T>) => Promise<T>;
  /**
   * What `observe` shows, unless a signal came by then. One that comes during
   * synchronous work is heard at the next turn of the event loop, and by then
   * that work may have failed for it: a Ctrl-C also reaches the Git it was
   * waiting for. So whatever is to be recorded is observed through here.
   */
  unlessEnding: <T>(observe: () => T | Promise<T>) => Promise<T>;
}>;

const never = <T>(): Promise<T> => new Promise(() => {});

/** Start `work` one microtask from now. */
const soon = <T>(work: () => Promise<T>): Promise<T> => Promise.resolve().then(work);

/** What `observe` gives or throws, once a turn of the event loop has let a waiting signal be heard; never, when `ending` is aborted by then. */
async function unlessAborted<T>(ending: AbortSignal, observe: () => T | Promise<T>): Promise<T> {
  try {
    return await observe();
  } finally {
    await new Promise((resolve) => { setImmediate(resolve); });
    if (ending.aborted) await never();
  }
}

/** What a call has to end: the commands that run, each until it has settled, and its duties, the outermost first. `left` is why each command that settled may still run. */
type Unfinished = Readonly<{ commands: Set<Promise<void>>; duties: Set<CallDuty>; left: string[] }>;

/** Wait for the cancelled commands, do the duties from the inside out, and exit. */
async function endCall(ports: CallEndPorts, { commands, duties, left }: Unfinished, signal: EndingSignal): Promise<void> {
  await Promise.all(commands);
  for (const duty of [...duties].reverse()) {
    try {
      await duty.ended();
    } catch (cause) {
      ports.say(JSON.stringify({ kind: "call-end-incomplete", reason: describeCause(cause) }));
    }
  }
  ports.say(callEndedLine(signal, left));
  ports.exit(exitStatusOf(signal));
}

/** The returned function starts or stops calling `heard` for each signal the process obeys. */
function signalListening(ports: CallEndPorts, heard: (signal: EndingSignal) => void): (isWanted: boolean) => void {
  let stops: readonly (() => void)[] = [];
  return (isWanted) => {
    if (isWanted === stops.length > 0) return;
    for (const stop of stops) stop();
    stops = !isWanted ? [] : signalsToObey(ports.processStatus()).map((signal) => {
      const listener = (): void => { heard(signal); };
      ports.listen(signal, listener);
      return () => { ports.unlisten(signal, listener); };
    });
  };
}

export function createCallEnd(ports: CallEndPorts): CallEnd {
  const ending = new AbortController();
  const unfinished: Unfinished = { commands: new Set(), duties: new Set(), left: [] };
  const { commands, duties, left } = unfinished;
  let isObeying = false;

  const listen = signalListening(ports, (signal) => {
    // Ending takes a bounded time, so an impatient second signal changes nothing.
    if (ending.signal.aborted) return;
    ending.abort();
    void endCall(ports, unfinished, signal);
  });

  /** Listen only while there is something to end: otherwise a signal does at once what it always did. */
  const listenWhileNeeded = (): void => { listen(isObeying && commands.size + duties.size > 0); };

  const unlessEnding = <T>(observe: () => T | Promise<T>): Promise<T> => unlessAborted(ending.signal, observe);

  /** `work` has not started yet, so a signal is heard from before its first step until after its last. */
  const whileIn = async <T, E>(set: Set<E>, entry: E, work: Promise<T>): Promise<T> => {
    set.add(entry);
    listenWhileNeeded();
    try {
      return await unlessEnding(() => work);
    } finally {
      set.delete(entry);
      listenWhileNeeded();
    }
  };

  const control: CommandControl = Object.freeze({
    cancel: ending.signal,
    started: (groupId: ProcessGroupId) => { for (const duty of duties) duty.started?.(groupId); },
  });

  return Object.freeze({
    obeySignals: () => { isObeying = true; },
    command: async <T>(run: (given: CommandControl) => Promise<T>, leftBehind: (result: T) => string | null): Promise<T> => {
      if (ending.signal.aborted) return never();
      const running = soon(() => run(control));
      const settled = running.then(leftBehind, describeCause).then((reason) => { if (reason !== null) left.push(reason); });
      return whileIn(commands, settled, running);
    },
    leftCommands: () => left,
    during: <T>(duty: CallDuty, work: () => Promise<T>): Promise<T> => whileIn(duties, duty, soon(work)),
    unlessEnding,
  });
}

/** How this process ends its call. */
export const CALL_END: CallEnd = createCallEnd(PROCESS_PORTS);
