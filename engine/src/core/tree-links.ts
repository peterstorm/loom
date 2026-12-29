/**
 * Where a path of a Git tree leads once its symlinks are followed (loom#295):
 * a tree holds a link as a file whose text is its target, so whoever reads a
 * revision has to follow links itself, as the filesystem does for a worktree.
 *
 * Pure: the caller reads a link's target.
 */

/** The file or directory a path leads to; `outside` when a link leaves the tree, `loop` when there are more links than are followed. */
export type Destination = Readonly<{ kind: "path"; path: string }> | Readonly<{ kind: "outside" }> | Readonly<{ kind: "loop" }>;

/** The most links one path follows: Linux's own limit. */
const MOST_LINKS = 40;

/** Follow every link on the way of `path`, a repository-relative one. `targetOf` gives the target of the link at a path, or null where there is none. */
export function followLinks(path: string, targetOf: (path: string) => string | null): Destination {
  let pending: readonly string[] = path.split("/");
  let reached: readonly string[] = [];
  let followed = 0;
  while (pending.length > 0) {
    const [segment, ...rest] = pending;
    pending = rest;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (reached.length === 0) return { kind: "outside" };
      reached = reached.slice(0, -1);
      continue;
    }
    const here = [...reached, segment];
    const target = targetOf(here.join("/"));
    if (target === null) {
      reached = here;
      continue;
    }
    if (target.startsWith("/")) return { kind: "outside" };
    followed += 1;
    if (followed > MOST_LINKS) return { kind: "loop" };
    pending = [...target.split("/"), ...rest];
  }
  return { kind: "path", path: reached.join("/") };
}
