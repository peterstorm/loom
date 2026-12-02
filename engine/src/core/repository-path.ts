import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fail, ok, type ParseResult } from "./panel-kernel";
import { compareStrings } from "./ordering";

export interface RepositoryPath {
  readonly relative: string;
  readonly absolute: string;
}

function escapesRoot(path: string): boolean {
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/** Every leading prefix of an absolute path, shallowest first, ending with the path itself. */
function leadingPrefixes(absolute: string): readonly string[] {
  const prefixes = [absolute];
  for (let current = absolute; dirname(current) !== current; current = dirname(current)) prefixes.push(dirname(current));
  return prefixes.reverse();
}

/**
 * Re-spell a supplied path onto `root` (ADR-0116, "Comparing supplied paths").
 *
 * `root` is one spelling of a directory. A path a caller, a marker or a
 * harness supplies may name that directory through another spelling (a
 * symlinked ancestor, macOS `/var/…` for `/private/var/…`), and compared
 * lexically the two disagree, so an in-repository path reads as outside. This
 * rewrites the path's leading components that name the root so they read as
 * `root`, and keeps every component below them exactly as supplied.
 *
 * The path is resolved first, against `root` when relative, so `..` collapses
 * lexically exactly as `parseRepositoryPath` collapses it. A path already at
 * or under `root` is returned as resolved, and `namesRoot` is never asked.
 * Otherwise `namesRoot(prefix)` is asked of each leading prefix, shallowest
 * first, and the first that names the root is replaced by it: a symlink
 * further down that also leads to the root is a component below the root,
 * never its spelling. A path no prefix of which names the root is returned as
 * resolved.
 *
 * Only the spelling changes. Whether the result lies inside the root, and
 * whether a component below the root is a symlink, stay the caller's
 * containment and no-follow checks, which then compare one spelling.
 */
export function respellOntoRoot(root: string, path: string, namesRoot: (prefix: string) => boolean): string {
  const canonicalRoot = resolve(root);
  const absolute = resolve(canonicalRoot, path);
  if (!escapesRoot(relative(canonicalRoot, absolute))) return absolute;
  const spelling = leadingPrefixes(absolute).find(namesRoot);
  return spelling === undefined ? absolute : join(canonicalRoot, relative(spelling, absolute));
}

/**
 * Parse any host-native path spelling into one canonical repository-relative
 * POSIX path. Absolute paths are accepted only when they point inside `root`;
 * aliases (`./`, repeated separators, and `..` that stays inside the root) are
 * collapsed before identity comparisons or persistence.
 *
 * This is lexical containment only. Filesystem consumers that read or write
 * must additionally reject symlink components at their I/O boundary.
 */
export function parseRepositoryPath(
  root: string,
  raw: unknown,
  label = "repository path",
): ParseResult<RepositoryPath> {
  if (typeof raw !== "string" || raw.length === 0) return fail([`${label} must be non-empty`]);
  if (raw.trim() !== raw) return fail([`${label} must not have surrounding whitespace: ${JSON.stringify(raw)}`]);
  if (/[\r\n\0]/.test(raw)) return fail([`${label} must be a single line without NUL: ${JSON.stringify(raw)}`]);
  if (!isAbsolute(root)) return fail([`repository root must be absolute: ${root}`]);

  // A foreign-platform absolute spelling must never be interpreted as a
  // relative filename on this host. Native Windows paths use '\\' normally;
  // POSIX paths containing it are aliases the packet schema cannot represent.
  if (sep === "/" && (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw) || raw.includes("\\"))) {
    return fail([`${label} uses a non-native or non-canonical path spelling: ${raw}`]);
  }

  const canonicalRoot = resolve(root);
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(canonicalRoot, raw);
  const fromRoot = relative(canonicalRoot, absolute);
  if (fromRoot === "" || escapesRoot(fromRoot)) {
    return fail([`${label} must identify a file inside the repository: ${raw}`]);
  }

  return ok(Object.freeze({
    relative: fromRoot.split(sep).join("/"),
    absolute,
  }));
}

/** Parse, canonicalize, deduplicate, and sort a repository path set. */
export function parseRepositoryPathSet(
  root: string,
  raw: readonly unknown[],
  label = "repository paths",
): ParseResult<readonly RepositoryPath[]> {
  const byRelative = new Map<string, RepositoryPath>();
  const errors: string[] = [];
  raw.forEach((entry, index) => {
    const parsed = parseRepositoryPath(root, entry, `${label}[${index}]`);
    if (parsed.ok) byRelative.set(parsed.value.relative, parsed.value);
    else errors.push(...parsed.errors);
  });
  return errors.length > 0
    ? fail(errors)
    : ok(Object.freeze([...byRelative.values()].sort((left, right) =>
        compareStrings(left.relative, right.relative),
      )));
}
