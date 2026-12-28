/**
 * What this process still has to do when it ends before its runs do (imperative
 * shell): stop their programs, and then take away what they left on disk.
 *
 * A process that ends by a signal is told of no `exit`, so Ctrl-C is heard too.
 * Listening takes away the signal's own effect, so this stops listening before
 * anyone else hears it, and gives it back when nobody else does.
 */

const stops = new Set<() => void>();
const undos = new Set<() => void>();

function doAll(works: ReadonlySet<() => void>): void {
  for (const work of works) {
    try {
      work();
    } catch {
      // The process ends, and the others are still to be done.
    }
  }
}

function onExit(): void {
  doAll(stops);
  doAll(undos);
}

/** The library that cleans up Pi's file locks (signal-exit) listens for every signal, and counts here how many listeners are its own. */
type WithSignalExit = Readonly<{ __signal_exit_emitter__?: Readonly<{ count?: unknown }> }>;

/** Whether Ctrl-C ends this process: that library ends it too, once it is alone. */
function isEndedByInterrupt(): boolean {
  const count = (process as WithSignalExit).__signal_exit_emitter__?.count;
  return process.listenerCount("SIGINT") === (typeof count === "number" ? count : 0);
}

function onInterrupt(): void {
  doAll(stops);
  process.off("SIGINT", onInterrupt);
  // A process that lives on still ends its runs itself.
  if (!isEndedByInterrupt()) return;
  doAll(undos);
  if (process.listenerCount("SIGINT") === 0) process.kill(process.pid, "SIGINT");
}

function owe(works: Set<() => void>, work: () => void): () => void {
  if (stops.size + undos.size === 0) process.on("exit", onExit);
  // First in line, and again after a Ctrl-C that this process lived through.
  process.off("SIGINT", onInterrupt).prependListener("SIGINT", onInterrupt);
  works.add(work);
  return () => {
    works.delete(work);
    if (stops.size + undos.size === 0) process.off("exit", onExit).off("SIGINT", onInterrupt);
  };
}

/** Does `stop` when this process ends, and on a Ctrl-C also when it lives on. Gives what calls that off. */
export const stoppedAtEnd = (stop: () => void): (() => void) => owe(stops, stop);

/** Does `undo` when this process ends, after everything is stopped. Gives what calls that off. */
export const undoneAtEnd = (undo: () => void): (() => void) => owe(undos, undo);
