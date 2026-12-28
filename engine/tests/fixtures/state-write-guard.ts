/**
 * Notices a write under a state directory no test may touch.
 *
 * The suite's workers run in `engine/`, so a test that writes to the runtime's
 * default graph path writes `engine/.claude/state/active_task_graph.json`, and
 * every file running beside it reads that graph as its own (loom#484). Such a
 * test usually removes the file again, so looking for a leftover is not enough:
 * creating or removing an entry also moves the directory's modification time,
 * and that stays.
 *
 * Imports no engine module: the setup file loads it before every test file,
 * and a suite may later `vi.mock` one.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the runtime finds a graph when a test's process runs in `engine/`. */
export const ENGINE_STATE_DIRECTORIES: readonly string[] = [".claude/state", ".pi/state"]
  .map((directory) => fileURLToPath(new URL(`../../${directory}`, import.meta.url)));

const stampOf = (path: string): string | null => {
  const seen = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return seen === undefined ? null : `${path} ${seen.ino} ${seen.mtimeNs}`;
};

/** `directory` and its entries as they are now; any write among them changes it. */
function directoryStamp(directory: string): string {
  const own = stampOf(directory);
  return own === null ? "absent" : [own, ...readdirSync(directory).map((entry) => stampOf(join(directory, entry)))].join("\n");
}

/** A check that throws when one of `directories` was written since the last check, or since this call. */
export function stateWriteCheck(directories: readonly string[]): () => void {
  let before = directories.map(directoryStamp);
  return () => {
    const now = directories.map(directoryStamp);
    const written = directories.filter((_, index) => now[index] !== before[index]);
    before = now;
    if (written.length > 0) {
      throw new Error(
        `A test wrote state under ${written.join(" and ")}: this one, or one in a file running beside it. ` +
        "Every file running at that moment reads it as its own graph. Give the test a temporary directory, " +
        "or a graph of its own (tests/fixtures/own-task-graph.ts).",
      );
    }
  };
}
