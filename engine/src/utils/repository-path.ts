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
import { agentFault, environmentFault, type AttemptFault } from "../core/attempt-fault";
import { describeCause } from "./describe-cause";
import type { ResolvedBaseDirectory } from "./no-follow-fs";

/**
 * A leading prefix of a supplied path that exists, or may exist, but could
 * not be asked whether it names the base. `reason` is the thrown cause, which
 * opens with its errno. `reaches` is what the cause proves about the prefix:
 * `nothing` when no path through it can resolve at all (a symlink loop, a name
 * too long), so nothing reached through it lies in the base now; `unknown` when
 * the prefix was not inspectable (permission denied, an I/O error), so it may
 * still name the base. A strict caller refuses both by name; the stop epoch
 * reads `reaches` (`epochChangedFiles`).
 */
export type PrefixProbeFailure = Readonly<{
  kind: "prefix-unprobeable";
  prefix: string;
  reason: string;
  reaches: "nothing" | "unknown";
}>;

/** The errno values that answer "this prefix names nothing": the prefix, or a
 *  component of it, is absent or is not a directory. Every other failure is
 *  a `PrefixProbeFailure`, never a silent "not the base". */
const NAMES_NOTHING: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

/** The errno values proving that resolution through the prefix cannot
 *  succeed whatever it is: a `PrefixProbeFailure` that `reaches` nothing. */
const REACHES_NOTHING: ReadonlySet<string> = new Set(["ELOOP", "ENAMETOOLONG"]);

const errnoOf = (error: unknown): unknown =>
  error !== null && typeof error === "object" && "code" in error ? error.code : undefined;

/** What a failed resolution proves about the path it was asked of (`PrefixProbeFailure.reaches`). */
const reachesOf = (error: unknown): PrefixProbeFailure["reaches"] => {
  const code = errnoOf(error);
  return typeof code === "string" && REACHES_NOTHING.has(code) ? "nothing" : "unknown";
};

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
    return failure({ kind: "prefix-unprobeable", prefix, reason: describeCause(error), reaches: reachesOf(error) });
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
 *
 * The one minting point of `SameSpellingPath`: the root is a
 * `ResolvedBaseDirectory` and every prefix is asked of the filesystem, so the
 * pair it returns is spelled the same way in fact, not just by construction.
 */
export function respellOntoResolvedBase(
  base: ResolvedBaseDirectory,
  supplied: string,
): DomainResult<SameSpellingPath, PrefixProbeFailure> {
  const spelled = respellOntoRoot(base, supplied, (prefix) => namesBase(prefix, base));
  if (!spelled.ok) return spelled;
  const pair: Readonly<{ root: string; path: string }> = Object.freeze({ root: base, path: spelled.value });
  return success(pair as SameSpellingPath);
}

/**
 * A supplied path in the base's spelling, still unparsed: an absolute path is
 * re-spelled onto the base; a relative path is already spelled against the
 * base and is returned as given, so a `..` that leaves the base stays outside
 * it. The containment parse that follows sees one spelling either way.
 */
export function spellSuppliedOnBase(base: ResolvedBaseDirectory, supplied: string): DomainResult<string, PrefixProbeFailure> {
  if (!isAbsolute(supplied)) return success(supplied);
  return respellOntoRoot(base, supplied, (prefix) => namesBase(prefix, base));
}

/** Why a marker path is not anchored on its base: a prefix could not be
 *  probed, the anchoring rule refused the re-spelled path, or the anchored
 *  path is not reached from the base directly (a symlink below the base, a
 *  non-directory component). */
export type MarkerAnchorRefusal =
  | PrefixProbeFailure
  | Readonly<{ kind: "unanchored" }>
  | Readonly<{ kind: "indirect"; reason: string }>;

/**
 * The whole refusal message, opening with `refused`, the caller's statement
 * of what was not anchored. An `unanchored` refusal is that statement alone:
 * the anchoring rule names no further cause. The other two add theirs.
 */
export function describeMarkerAnchorRefusal(refusal: MarkerAnchorRefusal, refused: string): string {
  return match(refusal)
    .with({ kind: "prefix-unprobeable" }, (probe) => `${refused}: ${describePrefixProbeFailure(probe)}`)
    .with({ kind: "unanchored" }, () => refused)
    .with({ kind: "indirect" }, ({ reason }) => `${refused}: ${reason}`)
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
 * Why supplied repository paths were refused, by what the refusal proves
 * (ADR-0130): `unsafe` when every refused path is unsafe as spelled (outside
 * the base, malformed, or through a prefix no resolution can pass: a symlink
 * loop, a name too long), which the supplier caused; `unprobeable` when some
 * prefix could not be inspected at all (permission denied, an I/O error), so
 * the filesystem, not the spelling, withheld the answer. Each error names one
 * refused path.
 */
export type RepositoryPathsRefusal = Readonly<{
  kind: "unsafe" | "unprobeable";
  errors: readonly [string, ...string[]];
}>;

/** One refused path: what its failure proves (`PrefixProbeFailure.reaches`) and the error naming it. */
type RefusedPath = Readonly<{ reaches: PrefixProbeFailure["reaches"]; error: string }>;

/** A refusal of the paths `refused` collected, by what each refusal proves (`RepositoryPathsRefusal`). */
const refusalOf = (refused: readonly RefusedPath[], label: string): RepositoryPathsRefusal => Object.freeze({
  kind: refused.some(({ reaches }) => reaches === "unknown") ? "unprobeable" : "unsafe",
  errors: refusedPaths(refused.map(({ error }) => error), label),
});

/**
 * Whose fault a refused write path is (ADR-0130): a path the agent spelled
 * unsafely is its own; a filesystem that could not be inspected is the
 * environment's.
 */
export const writePathRefusalFault = (refusal: RepositoryPathsRefusal, detail: string): AttemptFault =>
  match(refusal.kind)
    .with("unsafe", (): AttemptFault => agentFault("unsafe-write-path", detail))
    .with("unprobeable", (): AttemptFault => environmentFault("write-path-unprobeable", detail))
    .exhaustive();

/**
 * An Agent's transcript write evidence as the repository paths settlement
 * attributes to its attempt, or the Attempt Fault that keeps it from being
 * read (ADR-0130): the one seam both harnesses cross. Writes outside the
 * repository are set aside (`partitionWriteEvidence`); the rest are spelled
 * and parsed on the base (`parseRepositoryPathsOnBase`). A path the agent
 * spelled unsafely is its own fault, a filesystem that withheld the answer is
 * the environment's (`writePathRefusalFault`), wherever the refusal arose.
 */
export function transcriptWriteTargets(
  base: ResolvedBaseDirectory,
  raw: readonly string[],
  label: string,
  taskId: string,
): DomainResult<readonly string[], AttemptFault> {
  const partitioned = partitionWriteEvidence(base, raw, label);
  const writes = partitioned.ok ? parseRepositoryPathsOnBase(base, partitioned.value.repository, label) : partitioned;
  if (writes.ok) return writes;
  return failure(writePathRefusalFault(writes.error, `modified-file evidence for ${taskId}: ${writes.error.errors.join("; ")}`));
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
 * spelling are each refused by name; the refusal says which kind it is.
 */
export function parseRepositoryPathsOnBase(
  base: ResolvedBaseDirectory,
  raw: readonly string[],
  label = "repository paths",
): DomainResult<readonly string[], RepositoryPathsRefusal> {
  const spelled: string[] = [];
  const refused: RefusedPath[] = [];
  raw.forEach((path, index) => {
    const spelling = spellSuppliedOnBase(base, path);
    if (spelling.ok) {
      spelled.push(spelling.value);
      return;
    }
    refused.push({
      reaches: spelling.error.reaches,
      error: `${label}[${index}]: ${describePrefixProbeFailure(spelling.error)}`,
    });
  });
  if (refused.length > 0) return failure(refusalOf(refused, label));
  const parsed = parseRepositoryPathSet(base, spelled, label);
  if (!parsed.ok) return failure({ kind: "unsafe", errors: refusedPaths(parsed.errors, label) });
  return success(Object.freeze(parsed.value.map(({ relative }) => relative)));
}

/** A refusal's errors, never empty: a refusal that named nothing still names its label. */
const refusedPaths = (errors: readonly string[], label: string): readonly [string, ...string[]] => {
  const [first, ...rest] = errors;
  return first === undefined ? [`${label}: refused`] : [first, ...rest];
};

/**
 * `parseRepositoryPathsOnBase` for a caller whose paths the engine itself
 * issued or already admitted, so any refusal is a fault to throw, naming each
 * refused path.
 */
export function canonicalRepositoryPaths(
  base: ResolvedBaseDirectory,
  raw: readonly string[],
  label = "repository paths",
): readonly string[] {
  const parsed = parseRepositoryPathsOnBase(base, raw, label);
  if (!parsed.ok) throw resultError(parsed.error.errors);
  return parsed.value;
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
 *
 * The root is a `ResolvedBaseDirectory`, so the compiler proves it was
 * resolved, once, before it got here (ADR-0116); the walk only re-checks that
 * it is still a real directory, and holds every component below it to the
 * no-follow rule.
 */
export function inspectRepositoryPath(
  root: ResolvedBaseDirectory,
  raw: string,
  label = "repository path",
  options: RepositoryPathInspectionOptions = {},
): InspectedRepositoryPath {
  const parsed = parseRepositoryPath(root, raw, label);
  if (!parsed.ok) throw resultError(parsed.errors);

  const rootStat = lstatIfPresent(root);
  if (rootStat === null) throw new Error(`repository root does not exist: ${root}`);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`repository root must be a real directory: ${root}`);
  }

  let current: string = root;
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
 *
 * Total: a candidate whose real location cannot be resolved is refused by
 * name, by what the failure proves (`RepositoryPathsRefusal`): a loop or an
 * over-long name in the supplied path is `unsafe`; any other failure, and any
 * failure to resolve the root itself, is `unprobeable`.
 */
export function partitionWriteEvidence(
  root: string,
  raw: readonly string[],
  label = "write evidence",
): DomainResult<PartitionedWriteEvidence, RepositoryPathsRefusal> {
  const canonicalRoot = resolve(root);
  // Resolved only when a lexically external candidate needs the second proof,
  // so repository-only evidence never touches the filesystem here.
  let realRoot: DomainResult<string, string> | undefined;
  const resolveRoot = (): DomainResult<string, string> => {
    try {
      return success(realpathSync(canonicalRoot));
    } catch (error) {
      return failure(describeCause(error));
    }
  };
  const repository: string[] = [];
  const external: string[] = [];
  const refused: RefusedPath[] = [];
  raw.forEach((path, index) => {
    if (!isAbsolute(path) || !isOutside(canonicalRoot, resolve(path))) {
      repository.push(path);
      return;
    }
    realRoot ??= resolveRoot();
    if (!realRoot.ok) {
      refused.push({ reaches: "unknown", error: `${label}[${index}]: cannot resolve the repository root ${canonicalRoot}: ${realRoot.error}` });
      return;
    }
    try {
      (isOutside(realRoot.value, realLocation(resolve(path))) ? external : repository).push(path);
    } catch (error) {
      refused.push({ reaches: reachesOf(error), error: `${label}[${index}]: cannot locate ${path}: ${describeCause(error)}` });
    }
  });
  if (refused.length > 0) return failure(refusalOf(refused, label));
  return success(Object.freeze({ repository: Object.freeze(repository), external: Object.freeze(external) }));
}
