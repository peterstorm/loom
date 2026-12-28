/**
 * What a run leaves on disk, and who takes it away (imperative shell). The run
 * itself does, when it ends. Pi can end first, as on a Ctrl-C without a display:
 * then nobody waits for the run any more, and it is done on the way out.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCause } from "../engine/src/utils/describe-cause";

const owed = new Set<() => void>();

function undoAll(): void {
  for (const undo of owed) {
    try {
      undo();
    } catch {
      // The process ends, and the others are still to be done.
    }
  }
}

/** Does `work`, and `undo` only when this process ends before that is over. */
export async function undoneAtExit<T>(undo: () => void, work: () => Promise<T>): Promise<T> {
  if (owed.size === 0) process.on("exit", undoAll);
  owed.add(undo);
  try {
    return await work();
  } finally {
    owed.delete(undo);
    if (owed.size === 0) process.off("exit", undoAll);
  }
}

/** Gives `work` a folder that only this user can open, and removes it afterwards. One that cannot be removed does not cost the run its result. */
export async function inRunFolder<T>(name: string, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), `${name}-`));
  // A program that was just killed can still be writing into it.
  const remove = (): void => rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  try {
    return await undoneAtExit(remove, () => work(folder));
  } finally {
    try {
      remove();
    } catch (cause) {
      process.stderr.write(`loom(pi): the folder of a run could not be removed: ${describeCause(cause)}\n`);
    }
  }
}
