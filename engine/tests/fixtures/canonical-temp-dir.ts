import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBaseDirectory, type ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";

/**
 * One canonical test temp root: mkdir under the OS tmpdir, then resolve the
 * system `/tmp` and `/var` symlinks once. Tests that exercise the anchored
 * primitives need the REAL path as their base — production resolves its
 * configured base for the same reason (see `no-follow-fs` base resolution) —
 * so the wrap lives here instead of being hand-rolled per fixture file. It is
 * resolved by production's own resolver, so a fixture root is accepted by
 * anything that takes a `ResolvedBaseDirectory` (ADR-0116).
 */
export function canonicalTempDir(prefix: string): ResolvedBaseDirectory {
  return resolveBaseDirectory(mkdtempSync(join(tmpdir(), prefix)));
}

/** A settlement root that a fake port never reads: a test-only stand-in for
 *  a resolved base, for suites whose repository observation is scripted. */
export const fakeResolvedBase = (path: string): ResolvedBaseDirectory => path as ResolvedBaseDirectory;
