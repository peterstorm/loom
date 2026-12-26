/**
 * Writes inside an isolated copy of the repository (`withIsolatedWorktree`)
 * that never leave it: a copy may hold the repository's own symbolic links.
 */

import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Refuse a file beneath a linked directory: writing it would leave the copy for wherever the link leads. */
function assertNoLinkedParent(copy: string, file: string): void {
  for (let parent = dirname(file); parent !== "."; parent = dirname(parent)) {
    if (lstatSync(join(copy, parent), { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error(`${parent}, above ${file}, is a symbolic link`);
    }
  }
}

/** Take `file` out of the copy. A link is removed, never followed. */
export function removeFromCopy(copy: string, file: string): void {
  assertNoLinkedParent(copy, file);
  rmSync(join(copy, file), { force: true });
}

/** Put `text` at `file` in the copy, in place of whatever is there. */
export function replaceInCopy(copy: string, file: string, text: string): void {
  removeFromCopy(copy, file);
  const target = join(copy, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}
