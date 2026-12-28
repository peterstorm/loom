/** What a run leaves on disk, and who takes it away (imperative shell): the run itself when it ends, or this process when that ends first. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCause } from "../engine/src/utils/describe-cause";
import { undoneAtEnd } from "./process-end";

/** Does `work`, and `undo` only when this process ends before that is over. */
export async function undoneAtExit<T>(undo: () => void, work: () => Promise<T>): Promise<T> {
  const callOff = undoneAtEnd(undo);
  try {
    return await work();
  } finally {
    callOff();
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
