import { lstatSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { match } from "ts-pattern";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import {
  parseRepositoryPath,
  parseRepositoryPathSet,
  respellOntoRoot,
  type RepositoryPath,
  type SameSpellingPath,
} from "../core/repository-path";
import { describeCause } from "./describe-cause";
import type { ResolvedBaseDirectory } from "./no-follow-fs";

/** A leading prefix of a supplied path that exists, or may exist, but could
 *  not be asked whether it names the base: permission denied, a symlink loop,
 *  an I/O error. `reason` is the thrown cause, which opens with its errno. */
export type PrefixProbeFailure = Readonly<{ kind: "prefix-unprobeable"; prefix: string; reason: string }>;

/** The errno values that answer "this prefix names nothing": the prefix, or a
 *  component of it, is absent or is not a directory. Every other failure is
 *  a `PrefixProbeFailure`, never a silent "not the base". */
const NAMES_NOTHING: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

const errnoOf = (error: unknown): unknown =>
  error !== null && typeof error === "object" && "code" in error ? error.code : undefined;

/** Whether `prefix` resolves, physically, to `base`. An absent prefix names
 *  nothing, so the path keeps its spelling and the containment check that
 *  follows refuses it. Any other failure to resolve it is the typed failure:
 *  the caller refuses the path and names why, so the refusal points at the
 *  real cause (an unreadable or looping prefix), not at containment. */
function namesBase(prefix: string, base: ResolvedBaseDirectory): DomainResult<boolean, PrefixProbeFailure> {
  try {
    return success(realpathSync.native(prefix) === base);
  } catch (error) {
    const code = errnoOf(error);
    if (typeof code === "string" && NAMES_NOTHING.has(code)) return success(false);
    return failure({
      kind: "prefix-unprobeable",
      prefix,
      reason: describeCause(error),
    });
  }
}

export function describePrefixProbeFailure(probe: PrefixProbeFailure): string {
  return `cannot tell whether ${probe.prefix} names the resolved base: ${probe.reason}`;
}

/**
 * A path a caller, a marker or a harness supplied, spelled on a resolved base
 * (ADR-0116, "Comparing supplied paths"): `respellOntoRoot` with each leading
 * prefix asked whether it resolves to the base. The base is physical, so a
 * logical spelling of it (the declared `CLAUDE_PROJECT_DIR`, macOS `/var/…`)
 * becomes the base's own, and the path can be compared with the base in one
 * spelling. Components below the base are kept as supplied, for the caller's
 * containment and no-follow checks. A prefix that cannot be probed fails the
 * re-spelling, naming the prefix and its cause.
 */
export function respellOntoResolvedBase(
  base: ResolvedBaseDirectory,
  supplied: string,
): DomainResult<SameSpellingPath, PrefixProbeFailure> {
  return respellOntoRoot(base, supplied, (prefix) => namesBase(prefix, base));
}

/**
 * A supplied path in the base's spelling, still unparsed: an absolute path is
 * re-spelled onto the base; a relative path is already spelled against the
 * base and is returned as given, so a `..` that leaves the base stays outside
 * it. The containment parse that follows sees one spelling either way.
 */
export function spellSuppliedOnBase(base: ResolvedBaseDirectory, supplied: string): DomainResult<string, PrefixProbeFailure> {
  if (!isAbsolute(supplied)) return success(supplied);
  const spelled = respellOntoResolvedBase(base, supplied);
  return spelled.ok ? success(spelled.value.path) : failure(spelled.error);
}

/** Why a marker path is not anchored on its base: a prefix could not be
 *  probed, the anchoring rule refused the re-spelled path, or the anchored
 *  path is not reached from the base directly (a symlink below the base, a
 *  non-directory component). */
export type MarkerAnchorRefusal =
  | PrefixProbeFailure
  | Readonly<{ kind: "unanchored" }>
  | Readonly<{ kind: "indirect"; reason: string }>;

export function describeMarkerAnchorRefusal(refusal: MarkerAnchorRefusal): string | null {
  return match(refusal)
    .with({ kind: "prefix-unprobeable" }, describePrefixProbeFailure)
    .with({ kind: "unanchored" }, () => null)
    .with({ kind: "indirect" }, ({ reason }) => reason)
    .exhaustive();
}

/**
 * Anchor a path a marker supplies on a resolved base (ADR-0116, "Comparing
 * supplied paths"): the one composition of the three steps every such read
 * needs, so no caller can do two of them.
 *
 * 1. The marker is re-spelled onto the base, so a logical spelling of the base
 *    names it and the pair is compared in one spelling.
 * 2. The pure `anchor` rule decides, over that `SameSpellingPath`, which path
 *    below the base the marker names, or that it names none.
 * 3. The anchored path must be reached from the base through no symlink, as
 *    every engine-owned component below a resolved base is: a symlinked
 *    directory would carry a later read out of what was anchored.
 *
 * Returns the anchored absolute path, spelled on the base.
 */
export function anchorMarkerPathOnBase(
  base: ResolvedBaseDirectory,
  marker: string,
  label: string,
  anchor: (spelled: SameSpellingPath) => string | null,
): DomainResult<string, MarkerAnchorRefusal> {
  const spelled = respellOntoResolvedBase(base, marker);
  if (!spelled.ok) return failure(spelled.error);
  const anchored = anchor(spelled.value);
  if (anchored === null) return failure({ kind: "unanchored" });
  try {
    inspectRepositoryPath(base, anchored, label);
  } catch (error) {
    return failure({ kind: "indirect", reason: describeCause(error) });
  }
  return success(anchored);
}

/**
 * The one entry point for repository paths compared with a resolved base
 * (ADR-0116, "Comparing supplied paths"): a Task's declared or modified
 * files, an Agent's transcript write evidence, and Git's own answers alike.
 * Each path is spelled on the base first (`spellSuppliedOnBase`), so one
 * spelled through a symlink to the base names its file. Then each is parsed
 * lexically, canonicalized, deduplicated and sorted.
 *
 * A path already in the base's spelling is never probed, so engine-issued
 * paths cost nothing here and need no second, lexical-only entry point. A
 * prefix that cannot be probed, a path outside the base and a malformed
 * spelling all throw, naming each refused path.
 */
export function canonicalRepositoryPaths(
  base: ResolvedBaseDirectory,
  raw: readonly string[],
  label = "repository paths",
): readonly string[] {
  const spellings = raw.map((path) => spellSuppliedOnBase(base, path));
  const unprobeable = spellings.flatMap((spelling, index) =>
    spelling.ok ? [] : [`${label}[${index}]: ${describePrefixProbeFailure(spelling.error)}`]);
  if (unprobeable.length > 0) throw resultError(unprobeable);
  // Every spelling answered, so this keeps `raw`'s indices for the parser's labels.
  const parsed = parseRepositoryPathSet(base, spellings.flatMap((spelling) => (spelling.ok ? [spelling.value] : [])), label);
  if (!parsed.ok) throw resultError(parsed.errors);
  return Object.freeze(parsed.value.map(({ relative }) => relative));
}

export interface InspectedRepositoryPath extends RepositoryPath {
  readonly exists: boolean;
}

export interface RepositoryPathInspectionOptions {
  readonly mustExist?: boolean;
  readonly mustBeFile?: boolean;
  /** Permit a symlink only at the final component. Parent symlinks remain an
   * escape and are always rejected. Callers must use lstat/readlink, not follow
   * the permitted leaf. */
  readonly allowLeafSymlink?: boolean;
}

function resultError(errors: readonly string[]): Error {
  return new Error(errors.join("; "));
}

function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Canonicalize a repository path and reject every existing symlink component.
 * Walking components (rather than checking only the leaf) prevents both reads
 * and writes from escaping through an in-repository symlinked directory.
 */
export function inspectRepositoryPath(
  root: string,
  raw: string,
  label = "repository path",
  options: RepositoryPathInspectionOptions = {},
): InspectedRepositoryPath {
  const canonicalRoot = resolve(root);
  const parsed = parseRepositoryPath(canonicalRoot, raw, label);
  if (!parsed.ok) throw resultError(parsed.errors);

  const rootStat = lstatIfPresent(canonicalRoot);
  if (rootStat === null) throw new Error(`repository root does not exist: ${canonicalRoot}`);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`repository root must be a real directory: ${canonicalRoot}`);
  }
  if (realpathSync(canonicalRoot) !== canonicalRoot) {
    throw new Error(`repository root must be canonical: ${canonicalRoot}`);
  }

  let current = canonicalRoot;
  const segments = parsed.value.relative.split("/");
  let pathExists = true;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const stat = lstatIfPresent(current);
    if (stat === null) {
      pathExists = false;
      break;
    }
    if (stat.isSymbolicLink() && !(options.allowLeafSymlink && index === segments.length - 1)) {
      throw new Error(`${label} must not traverse a symlink: ${raw}`);
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`${label} has a non-directory parent component: ${raw}`);
    }
  }

  if (options.mustExist && !pathExists) throw new Error(`${label} does not exist: ${raw}`);
  if (pathExists && options.mustBeFile && !lstatSync(parsed.value.absolute).isFile()) {
    throw new Error(`${label} must be a regular file: ${raw}`);
  }

  return Object.freeze({ ...parsed.value, exists: pathExists });
}

/** Transcript write evidence split at the repository boundary. */
export type PartitionedWriteEvidence = Readonly<{
  repository: readonly string[];
  external: readonly string[];
}>;

const isOutside = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path);
  return fromRoot === ".." || fromRoot.startsWith("../") || isAbsolute(fromRoot);
};

/** Real location of a possibly-absent path: the deepest existing ancestor
 *  resolved through every symlink, joined with the not-yet-existing suffix. */
function realLocation(path: string): string {
  let existing = path;
  const suffix: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(existing), ...suffix.reverse());
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(existing);
      if (parent === existing) return path;
      suffix.push(existing.slice(parent.length).replace(/^\//, ""));
      existing = parent;
    }
  }
}

/**
 * An Agent may write outside the repository (its scratchpad, /tmp). Such a
 * write cannot change repository bytes, so it is neither byte-scope evidence
 * nor an observation failure. "Outside" is proven twice — lexically and by
 * real location — so an alias that resolves into the repository (a symlinked
 * prefix) stays repository evidence. Relative paths always stay repository
 * evidence for the strict parser, so a `../` escape still fails closed.
 */
export function partitionWriteEvidence(root: string, raw: readonly string[]): PartitionedWriteEvidence {
  const canonicalRoot = resolve(root);
  // Resolved only when a lexically external candidate needs the second proof,
  // so repository-only evidence never touches the filesystem here.
  let realRoot: string | undefined;
  const repository: string[] = [];
  const external: string[] = [];
  for (const path of raw) {
    const outside = isAbsolute(path) && isOutside(canonicalRoot, resolve(path)) &&
      isOutside(realRoot ??= realpathSync(canonicalRoot), realLocation(resolve(path)));
    (outside ? external : repository).push(path);
  }
  return Object.freeze({ repository: Object.freeze(repository), external: Object.freeze(external) });
}
