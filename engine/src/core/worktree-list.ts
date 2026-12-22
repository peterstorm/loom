/**
 * The worktrees of a repository, read from `git worktree list --porcelain -z`.
 * Each is a run of NUL-terminated attributes (`worktree <path>`,
 * `locked <reason>`, others) closed by an empty record. Pure.
 */

/** One registered worktree; the main tree is the first. `lockReason` is null when it is not locked, "" when no reason was given. */
export type RegisteredWorktree = Readonly<{ path: string; lockReason: string | null }>;

/** The value of the attribute `name` in one worktree's records, or null when it has none. */
function attribute(records: readonly string[], name: string): string | null {
  const found = records.find((record) => record === name || record.startsWith(`${name} `));
  return found === undefined ? null : found.slice(name.length + 1);
}

export function parseWorktreeList(output: string): readonly RegisteredWorktree[] {
  return output.split("\0\0").flatMap((block): readonly RegisteredWorktree[] => {
    const records = block.split("\0");
    const path = attribute(records, "worktree");
    return path === null ? [] : [{ path, lockReason: attribute(records, "locked") }];
  });
}
