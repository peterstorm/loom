/**
 * Temporary repository roots for the Declared Deletion suites (ADR-0134): a
 * root holding exactly the files named, and a directory made unreadable for
 * the length of one check, so a deletion under it cannot be observed.
 *
 * Call `declaredDeletionRoots` once per `describe`: it registers the
 * `afterEach` that restores every directory's mode and removes every root it
 * made, so a failing assertion never leaves an unreadable directory behind.
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { canonicalTempDir } from "./canonical-temp-dir";

export type DeclaredDeletionRoots = Readonly<{
  /** A fresh repository root holding `present` (repository-relative paths) and nothing else. */
  holding: (present: readonly string[]) => string;
  /** `body`'s result with `directory` unreadable (made first if missing); its mode is restored before returning. */
  whileUnreadable: <T>(directory: string, body: () => T) => T;
}>;

export function declaredDeletionRoots(prefix: string): DeclaredDeletionRoots {
  const roots: string[] = [];
  const locked: string[] = [];
  afterEach(() => {
    for (const directory of locked.splice(0)) chmodSync(directory, 0o700);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  return Object.freeze({
    holding: (present) => {
      const root = canonicalTempDir(prefix);
      roots.push(root);
      for (const path of present) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), "it('legacy', () => {});\n");
      }
      return root;
    },
    whileUnreadable: (directory, body) => {
      mkdirSync(directory, { recursive: true });
      locked.push(directory);
      chmodSync(directory, 0o000);
      try {
        return body();
      } finally {
        chmodSync(directory, 0o700);
      }
    },
  });
}
