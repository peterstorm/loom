/**
 * A Task's `file_list` entry, and the one rule deciding whether it is a
 * repository path (ADR-0142).
 *
 * A plan's File Structure may name a set of files as a shell pattern
 * (`src/core/{garmin-*,instagram-*}.ts`, `scripts/*`) or a directory
 * (src/infra/agent-backends/). Neither is a path: nothing at that spelling
 * is the file the plan means, and an lstat of an over-long brace pattern fails
 * with ENAMETOOLONG. `parseFileListEntry` refuses both shapes, so decompose
 * emits each file as its own entry and population never stores a pattern.
 *
 * A State File populated before this rule may still hold one. It loads (the
 * stored shape is `parseReviewPath`'s, unchanged), and every reader that would
 * touch the filesystem asks `observableEntries` first and reports the rest
 * (`notPathEntries`) as not observed, never as a refusal. A reader leaves out
 * only a glob using a brace, star or question shape (`unobservableGlobOf`):
 * no file name plausibly spells one, and a brace list can be longer than any
 * name may be. A bracket class or a trailing `/` is still a spelling lstat
 * reads literally (a file named `x[1]`, a declared directory artifact), so an
 * older graph's such entry is observed as it always was.
 *
 * The rule, in order:
 * 1. an entry ending in `/` names a directory;
 * 2. an entry `parseReviewPath` refuses is malformed (absolute, `..`,
 *    surrounding whitespace, a backslash, an empty segment);
 * 3. an entry holding `*`, `?`, a brace expansion (`{a,b}` or `{1..3}`), or a
 *    bracket class (`[abc]`, `[!a]`, `[0-9]`) is a glob. A bracket group that
 *    spells a framework route parameter (`[id]`, `[post-id]`, `[...slug]`,
 *    `[[...slug]]`, `[slug=matcher]`, as Next.js, SvelteKit and Astro name
 *    route directories and files) at the start of a segment, or right after
 *    another such group and at most one `-`, `_` or `.` (SvelteKit's
 *    `[a]-[b]`), is literal. So is a lone `{`, `}`, `[` or `]`, and a brace
 *    pair with no `,` or `..` (`{{cookiecutter.slug}}`): neither bash nor
 *    minimatch expands those. A segment that is exactly an identifier in
 *    brackets is read as a route parameter, so `[abc]` alone is a path;
 *    `file[abc].ts` is a glob.
 *
 * Pure: no I/O.
 */

import { match } from "ts-pattern";
import { failure, success, type DomainResult, type NonEmpty, nonEmpty } from "./orchestration-contract/identity";
import { parseReviewPath, type ReviewPath } from "./review-path";

declare const FILE_LIST_PATH: unique symbol;

/** A `file_list` entry that is a repository path: canonical, relative, and no pattern or directory. */
export type FileListPath = ReviewPath & { readonly [FILE_LIST_PATH]: true };

/** Which shell-pattern syntax a glob entry uses, in this fixed order. */
export type GlobShape = "brace" | "star" | "question" | "bracket-class";

const GLOB_SHAPE_ORDER: readonly GlobShape[] = Object.freeze(["brace", "star", "question", "bracket-class"]);

/** Why an entry names a set of files rather than one: a shell pattern, or a directory. */
export type PatternShape =
  | Readonly<{ kind: "glob"; shapes: NonEmpty<GlobShape> }>
  | Readonly<{ kind: "directory" }>;

/** Why an entry is not a repository path: a pattern, or a spelling no path parser admits. */
export type NotARepositoryPath = PatternShape | Readonly<{ kind: "malformed"; errors: NonEmpty<string> }>;

/** A glob pattern: the shell-pattern arm of `PatternShape`. */
export type GlobPattern = Extract<PatternShape, { kind: "glob" }>;

/** An authored entry of one Task that is a pattern, not a repository path, and its shape. */
export type PatternEntry = Readonly<{ taskId: string; entry: string; reason: PatternShape }>;

/** A stored entry of one Task that no reader observes (`unobservableGlobOf`), and its glob. */
export type NotPathEntry = Readonly<{ taskId: string; entry: string; reason: GlobPattern }>;

const DIRECTORY: PatternShape = Object.freeze({ kind: "directory" });

/** A brace expansion: a `{…}` holding a `,` or a `..` sequence. */
const BRACE_EXPANSION = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;

/** Every bracket group, the doubled `[[…]]` form included. */
const BRACKET_GROUP = /\[\[?[^[\]]*\]?\]/g;

/** A framework route parameter: `[id]`, `[post-id]`, `[...slug]`, `[[...slug]]`, `[slug=matcher]`. */
const ROUTE_PARAMETER = /^\[(?:\[\.\.\.[A-Za-z_$][\w$]*(?:-[\w$]+)*\]|(?:\.\.\.)?[A-Za-z_$][\w$]*(?:-[\w$]+)*(?:=[A-Za-z_$][\w$]*)?)\]$/;

/** A single-character range, `[a-z]`, which reads as a parameter name otherwise. */
const SINGLE_RANGE = /^\[.-.\]$/;

/** What may precede a route parameter: a segment start, or an earlier parameter and at most one separator. */
const ROUTE_PARAMETER_PREFIX = /(?:^|\/|\](?:[-_.])?)$/;

/** Whether the bracket group at `index` of `entry` is a glob class, not a route parameter. */
const isBracketClass = (entry: string, group: string, index: number): boolean =>
  SINGLE_RANGE.test(group) || !ROUTE_PARAMETER.test(group) || !ROUTE_PARAMETER_PREFIX.test(entry.slice(0, index));

/** The glob shapes an entry uses, in `GLOB_SHAPE_ORDER`. */
function globShapesOf(entry: string): readonly GlobShape[] {
  const present: Readonly<Record<GlobShape, boolean>> = {
    brace: BRACE_EXPANSION.test(entry),
    star: entry.includes("*"),
    question: entry.includes("?"),
    "bracket-class": [...entry.matchAll(BRACKET_GROUP)].some(({ 0: group, index }) => isBracketClass(entry, group, index)),
  };
  return GLOB_SHAPE_ORDER.filter((shape) => present[shape]);
}

/**
 * The pattern an entry spells (rules 1 and 3), or null when it names at most
 * one file. Lexical and total: whether a non-pattern entry is a well-formed
 * path is `parseReviewPath`'s question, not this one.
 */
export function patternShapeOf(entry: string): PatternShape | null {
  if (entry.length > 1 && entry.endsWith("/")) return DIRECTORY;
  const shapes = nonEmpty(globShapesOf(entry));
  return shapes === null ? null : Object.freeze({ kind: "glob", shapes: Object.freeze(shapes) });
}

/**
 * Parse one `file_list` entry: the repository path it is, or why it is none.
 * Total over any value. `label` names the entry in a malformed refusal's
 * errors, which are `parseReviewPath`'s.
 */
export function parseFileListEntry(raw: unknown, label = "entry"): DomainResult<FileListPath, NotARepositoryPath> {
  const pattern = typeof raw === "string" ? patternShapeOf(raw) : null;
  if (pattern?.kind === "directory") return failure(pattern);
  const path = parseReviewPath(raw, label);
  if (!path.ok) {
    return failure(Object.freeze({ kind: "malformed", errors: nonEmpty(path.errors) ?? ([`${label} is malformed`] as const) }));
  }
  return pattern === null ? success(path.value as FileListPath) : failure(pattern);
}

/** Whether an entry is a pattern (a glob or directory): no Task's plan names a file with one. */
export const isPatternEntry = (entry: string): boolean => patternShapeOf(entry) !== null;

/** The glob shapes no file name plausibly spells: a stored entry using one is never read from disk. */
const UNOBSERVABLE_SHAPES: ReadonlySet<GlobShape> = new Set<GlobShape>(["brace", "star", "question"]);

/**
 * The glob a stored entry spells that no reader may touch the filesystem at,
 * or null: a glob using a brace, star or question shape. Lexical: a stored
 * entry already passed `parseReviewPath` at the State File boundary.
 */
export function unobservableGlobOf(entry: string): GlobPattern | null {
  const shape = patternShapeOf(entry);
  return shape?.kind === "glob" && shape.shapes.some((glob) => UNOBSERVABLE_SHAPES.has(glob)) ? shape : null;
}

/** Whether a reader may read a stored entry from disk (`unobservableGlobOf`). */
export const isObservableEntry = (entry: string): boolean => unobservableGlobOf(entry) === null;

/** The entries of a stored `file_list` a reader observes, in their order. */
export const observableEntries = (fileList: readonly string[]): readonly string[] =>
  Object.freeze(fileList.filter(isObservableEntry));

type FileListHolder = Readonly<{ id: string; file_list?: readonly string[] }>;

/** Every entry of each Task's `file_list` `shapeOf` names a shape for, in roster and file_list order. */
const entriesShaped = <Shape>(tasks: readonly FileListHolder[], shapeOf: (entry: string) => Shape | null) =>
  Object.freeze(tasks.flatMap(({ id, file_list: fileList }) => (fileList ?? []).flatMap((entry) => {
    const reason = shapeOf(entry);
    return reason === null ? [] : [Object.freeze({ taskId: id, entry, reason })];
  })));

/** The authored entries that are patterns (`patternShapeOf`): what population refuses. */
export const patternEntries = (tasks: readonly FileListHolder[]): readonly PatternEntry[] => entriesShaped(tasks, patternShapeOf);

/** The stored entries no reader observes (`unobservableGlobOf`): what status and the brief list as not observed. */
export const notPathEntries = (tasks: readonly FileListHolder[]): readonly NotPathEntry[] => entriesShaped(tasks, unobservableGlobOf);

/** Why an entry is not a repository path, as one phrase: `a glob: brace, star`, `a directory`. */
export const describeNotARepositoryPath = (reason: NotARepositoryPath): string =>
  match(reason)
    .with({ kind: "glob" }, ({ shapes }) => `a glob: ${shapes.join(", ")}`)
    .with({ kind: "directory" }, () => "a directory")
    .with({ kind: "malformed" }, ({ errors }) => `malformed: ${errors.join("; ")}`)
    .exhaustive();

/** What a reader says of an entry it did not observe: not blocking, only stated. */
export const notObservedOutcome = (reason: NotARepositoryPath): string =>
  `not a repository path (${describeNotARepositoryPath(reason)}), not observed`;

/** The non-blocking status line for an entry status did not observe. */
export const renderNotPathEntry = ({ taskId, entry, reason }: NotPathEntry): string =>
  `${taskId} ${entry}: ${notObservedOutcome(reason)}`;

/**
 * Why a Task's authored entry is refused, naming the Task and the entry, and
 * what to write instead.
 */
export function fileListEntryRefusal(taskId: string, entry: string, reason: NotARepositoryPath): string {
  const remedy = reason.kind === "malformed" ? "" : "; list each file it names as its own file_list entry";
  return `Task ${taskId}: file_list entry '${entry}' is not a repository path (${describeNotARepositoryPath(reason)})${remedy}`;
}

/**
 * Why a path an operator flag names for a Task's file list is refused: a
 * malformed one with the path parser's own errors, a glob or directory naming
 * the flag and what to name instead.
 */
export const flagEntryRefusal = (flag: string, entry: string, reason: NotARepositoryPath): string =>
  reason.kind === "malformed"
    ? reason.errors.join("; ")
    : `${flag} '${entry}' is not a repository path (${describeNotARepositoryPath(reason)}); name each file it covers with its own ${flag}`;
