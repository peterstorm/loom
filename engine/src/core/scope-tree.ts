/**
 * A set of repository paths as one Git tree: its leaves, its wire format and
 * why reading or writing one failed. A Distill Snapshot is one
 * (`distill-snapshot.ts`, ADR-0068 §5), and so is each of the three trees an
 * attempt's installation compares (`attempt-installation.ts`, ADR-0167).
 * `orchestration/scope-tree-store.ts` is the Git adapter. Pure.
 */
import { match } from "ts-pattern";
import type { DomainResult } from "./orchestration-contract";

/** Why a scope tree could not be captured, read or written. Expected failures are values. */
export type ScopeTreeFailure =
  /** A Git command the operation needs did not succeed. */
  | Readonly<{ kind: "git-failed"; command: string; detail: string }>
  /** No temporary directory could be made to build an index or stage a leaf in. */
  | Readonly<{ kind: "staging-failed"; detail: string }>
  /** A scope path could not be read, written or removed (a path outside the
   *  repository boundary, an unsupported node, a filesystem error). */
  | Readonly<{ kind: "scope-path-failed"; path: string; detail: string }>;

/** One failure as an operator reads it. */
export const describeScopeTreeFailure = (failure: ScopeTreeFailure): string =>
  match(failure)
    .with({ kind: "git-failed" }, ({ command, detail }) => `git ${command} ${detail}`)
    .with({ kind: "staging-failed" }, ({ detail }) => `could not create a temporary directory: ${detail}`)
    .with({ kind: "scope-path-failed" }, ({ path, detail }) => `${path}: ${detail}`)
    .exhaustive();

/** A ref that keeps a scope tree. Loom's own namespace: a branch or a tag is none. */
export type ScopeTreeRef = `refs/loom/${string}`;

/** The Git modes a leaf may carry: a file, an executable file, a symlink. */
const TREE_MODES = ["100644", "100755", "120000"] as const;
export type ScopeTreeMode = (typeof TREE_MODES)[number];

/** One leaf of a scope tree: its mode, its blob and its repository-relative path. */
export type ScopeTreeEntry = Readonly<{ mode: ScopeTreeMode; sha: string; path: string }>;

const isTreeMode = (mode: string): mode is ScopeTreeMode => (TREE_MODES as readonly string[]).includes(mode);

/** The mode a worktree file's permission bits are stored as: Git keeps only the owner's executable bit. */
export const worktreeFileMode = (permissions: number): ScopeTreeMode =>
  (permissions & 0o100) === 0 ? "100644" : "100755";

/** `git update-index -z --index-info` input for `entries`: `<mode> SP <sha> TAB <path> NUL` each. */
export const scopeTreeIndexInfo = (entries: readonly ScopeTreeEntry[]): string =>
  entries.map(({ mode, sha, path }) => `${mode} ${sha}\t${path}\0`).join("");

/**
 * The leaves of a scope tree from `git ls-tree -r -z` output
 * (`<mode> SP <type> SP <sha> TAB <path> NUL` each). A record that is no
 * file, executable or symlink blob is refused: capture never writes one.
 */
export function parseScopeTree(listing: string): DomainResult<readonly ScopeTreeEntry[], string> {
  const entries: ScopeTreeEntry[] = [];
  for (const record of listing.split("\0").filter((line) => line !== "")) {
    const parsed = /^(\d{6}) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(record);
    const mode = parsed?.[1];
    if (parsed === null || mode === undefined || !isTreeMode(mode)) {
      return { ok: false, error: `unreadable scope tree record ${JSON.stringify(record)}` };
    }
    entries.push(Object.freeze({ mode, sha: parsed[2] ?? "", path: parsed[3] ?? "" }));
  }
  return { ok: true, value: Object.freeze(entries) };
}

/** Whether `path` is `scopePath` itself or lies below it. */
export const withinScopePath = (scopePath: string, path: string): boolean =>
  path === scopePath || path.startsWith(`${scopePath}/`);

/** The tree's leaves at or below one scope path, in tree order. */
export const scopeTreeEntriesUnder = (
  entries: readonly ScopeTreeEntry[],
  scopePath: string,
): readonly ScopeTreeEntry[] => entries.filter(({ path }) => withinScopePath(scopePath, path));

/**
 * The permission bits a restored file gets: what it has now, with the
 * executable bits set wherever a read bit is (as Git checks a `100755` blob
 * out) or cleared, so a restore changes only what the tree records.
 */
export const restoredFilePermissions = (current: number, executable: boolean): number =>
  executable ? current | ((current & 0o444) >> 2) : current & ~0o111;
