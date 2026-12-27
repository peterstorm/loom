/**
 * Shell: end an engine call that is told to end (loom#544, ADR-0201).
 *
 * A project command has a process group of its own, so a signal to the engine
 * does not reach it. On SIGHUP, SIGINT or SIGTERM the call therefore cancels
 * the command it runs, waits until its group is gone, does what it owes (gives
 * its run back, removes an isolated copy) and exits.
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
import { describeCause } from "../utils/describe-cause";

export type CallEndPorts = Readonly<{
  /** `/proc/self/status`; null where there is none. */
  processStatus: () => string | null;
  listen: (signal: EndingSignal, listener: () => void) => void;
  unlisten: (signal: EndingSignal, listener: () => void) => void;
  say: (line: string) => void;
  exit: (status: number) => void;
}>;

const PROCESS_PORTS: CallEndPorts = Object.freeze({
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
export type CommandControl = Readonly<{ cancel: AbortSignal; started: (groupId: number) => void }>;

/** What a part of the call owes while its work goes on. */
export type CallDuty = Readonly<{
  /** A command started, in this process group. */
  started?: (groupId: number) => void;
  /** The call ends, and the work with it. `isCommandLeft`: a command may still run. */
  ended: (isCommandLeft: boolean) => void | Promise<void>;
}>;

export type CallEnd = Readonly<{
  /** From now on a signal ends the call, while it runs a command or has a duty. */
  obeySignals: () => void;
  /** Run one command. `leftBehind` says why its result means that it may still run, or null. */
  command: <T>(run: (control: CommandControl) => Promise<T>, leftBehind: (result: T) => string | null) => Promise<T>;
  /** Do `work`, with `duty` to do if the call ends before it is done. */
  during: <T>(duty: CallDuty, work: () => Promise<T>) => Promise<T>;
  /**
   * Go on only if no signal came. One that comes during synchronous work is
   * heard at the next turn of the event loop, and by then that work may have
   * failed for it: a Ctrl-C also reaches the Git it was waiting for. So this
   * comes before what the work showed is recorded.
   */
  unlessEnding: () => Promise<void>;
}>;

const never = <T>(): Promise<T> => new Promise(() => {});

/** Start `work` one microtask from now. */
const soon = <T>(work: () => Promise<T>): Promise<T> => Promise.resolve().then(work);

/** What a call has to end: the commands that run, each with what it leaves behind, and its duties, the outermost first. */
type Unfinished = Readonly<{ commands: Set<Promise<string | null>>; duties: Set<CallDuty> }>;

/** Wait for the cancelled commands, do the duties from the inside out, and exit. */
async function endCall(ports: CallEndPorts, { commands, duties }: Unfinished, signal: EndingSignal): Promise<void> {
  const left = (await Promise.all(commands)).flatMap((reason) => reason === null ? [] : [reason]);
  for (const duty of [...duties].reverse()) {
    try {
      await duty.ended(left.length > 0);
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
  const commands: Unfinished["commands"] = new Set();
  const duties: Unfinished["duties"] = new Set();
  let isObeying = false;

  const listen = signalListening(ports, (signal) => {
    // Ending takes a bounded time, so an impatient second signal changes nothing.
    if (ending.signal.aborted) return;
    ending.abort();
    void endCall(ports, { commands, duties }, signal);
  });

  /** Listen only while there is something to end: otherwise a signal does at once what it always did. */
  const listenWhileNeeded = (): void => { listen(isObeying && commands.size + duties.size > 0); };

  const unlessEnding = async (): Promise<void> => {
    await new Promise((resolve) => { setImmediate(resolve); });
    if (ending.signal.aborted) await never();
  };

  /** `work` has not started yet, so a signal is heard from before its first step until after its last. */
  const whileIn = async <T, E>(set: Set<E>, entry: E, work: Promise<T>): Promise<T> => {
    set.add(entry);
    listenWhileNeeded();
    try {
      return await work;
    } finally {
      await unlessEnding();
      set.delete(entry);
      listenWhileNeeded();
    }
  };

  const control: CommandControl = Object.freeze({
    cancel: ending.signal,
    started: (groupId: number) => { for (const duty of duties) duty.started?.(groupId); },
  });

  return Object.freeze({
    obeySignals: () => { isObeying = true; },
    command: async <T>(run: (given: CommandControl) => Promise<T>, leftBehind: (result: T) => string | null): Promise<T> => {
      if (ending.signal.aborted) return never();
      const running = soon(() => run(control));
      return whileIn(commands, running.then(leftBehind, describeCause), running);
    },
    during: <T>(duty: CallDuty, work: () => Promise<T>): Promise<T> => whileIn(duties, duty, soon(work)),
    unlessEnding,
  });
}

/** How this process ends its call. */
export const CALL_END: CallEnd = createCallEnd(PROCESS_PORTS);
