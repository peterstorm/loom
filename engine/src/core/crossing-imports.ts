/**
 * What the reviewers of one part of a change are told of the rest of it
 * (loom#295, ADR-0219): the imports between the files they read and the changed
 * files they do not. A defect in how one file uses another shows only to a
 * reviewer who looks at both, and no cut of a large change joins them all.
 *
 * It is a pointer, not an obligation: nothing is owed for an import, and what
 * counts as reviewed stays a fact about one file's bytes (ADR-0166).
 *
 * Pure: the shell reads the files, at the packet's own revision, and
 * `change-imports.ts` reads the imports.
 */
import type { ChangeImports, NamedImport } from "./change-imports";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";
import { joinsSources } from "./review-parts";
import { changedPathUnion, type ChangedPathLists } from "./scope-classification";

/** The byte-section label of the crossing imports in a reviewer's packet. */
export const CROSSING_IMPORTS_SECTION = "crossing-imports";

/** The most the section holds, in UTF-16 units: one page of the packet reader, which shows 4,096. */
export const CROSSING_IMPORTS_LIMIT_UNITS = 4_000;

/** A scope that holds some of a change, and leaves some of it to other reviews. */
export type PartOfChange = Readonly<{
  scope: readonly string[];
  /** The changed files the scope leaves out. */
  outside: NonEmpty<string>;
  /** Those of them that hold changes no commit has. */
  uncommitted: readonly string[];
}>;

/** `scope` as a part of the change `lists` holds, or null when it is none: it holds all of the change, or nothing of it. */
export function partOfChange(scope: readonly string[], lists: ChangedPathLists): PartOfChange | null {
  const scoped = new Set(scope);
  const changed = changedPathUnion(lists);
  const outside = nonEmpty(changed.filter((path) => !scoped.has(path)));
  if (outside === null || outside.length === changed.length) return null;
  const loose = new Set([...lists.unstaged, ...lists.staged]);
  return Object.freeze({ scope, outside, uncommitted: outside.filter((path) => loose.has(path)) });
}

/** An import with one end in the scope: the file at its other end, and what the listing says of it below that file. */
type Crossing = Readonly<{ outside: string; betweenSources: boolean; line: string }>;

/** How many of the names an import takes are listed. */
const NAMES_LISTED = 8;

function namesOf(names: readonly string[]): string {
  if (names.length === 0) return "";
  const more = names.length > NAMES_LISTED ? ` and ${names.length - NAMES_LISTED} more` : "";
  return `: ${names.slice(0, NAMES_LISTED).join(", ")}${more}`;
}

/** The imports that leave the scope or come into it, those between two sources first, then by the file outside. */
function crossingsOf({ scope }: PartOfChange, between: readonly NamedImport[]): readonly Crossing[] {
  const scoped = new Set(scope);
  return between
    .filter(({ from, to }) => scoped.has(from) !== scoped.has(to))
    .map((crossing): Crossing => {
      const { from, to, names } = crossing;
      const betweenSources = joinsSources(crossing);
      return scoped.has(from)
        ? { outside: to, betweenSources, line: `  - imported by \`${from}\`${namesOf(names)}` }
        : { outside: from, betweenSources, line: `  - imports \`${to}\`${namesOf(names)}` };
    })
    .sort((one, other) => Number(other.betweenSources) - Number(one.betweenSources) || compareStrings(one.outside, other.outside));
}

/** `crossings`, in their order, under each file outside the scope; nothing for none. */
function listing(heading: string, crossings: readonly Crossing[]): readonly string[] {
  if (crossings.length === 0) return [];
  const lines = crossings.flatMap(({ outside, line }, index) => crossings[index - 1]?.outside === outside ? [line] : [`- \`${outside}\``, line]);
  return [`### ${heading}`, lines.join("\n")];
}

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What the listing does not hold: imports for want of space, files that may import more, and changes no commit has. */
function whatIsMissing(left: readonly Crossing[], unknown: ChangeImports["unknown"], uncommitted: number): readonly string[] {
  const unread = unknown.filter(({ kind }) => kind === "not-read").length;
  const kindless = unknown.length - unread;
  const files = [
    ...(unread === 0 ? [] : [`${counted(unread, "file")} Loom could not read in full`]),
    ...(kindless === 0 ? [] : [`${counted(kindless, "file")} of kinds it reads no imports of`]),
  ];
  return [
    ...(left.length === 0 ? [] : [`Left out for space: ${counted(left.length, "more import")}, ${left.filter(({ betweenSources }) => betweenSources).length} of them between sources.`]),
    ...(files.length === 0 ? [] : [`May import more than is known here: ${files.join(", ")}.`]),
    ...(uncommitted === 0 ? [] : [`Not seen here: the uncommitted changes to ${counted(uncommitted, "file")} outside this scope.`]),
  ];
}

/** What a reviewer does with the listing. */
const instruction = (headRevision: string): string =>
  "This review reads one part of a larger change. Below are the imports between its files and the changed files outside it. "
  + `Where one bears on what you judge, open the other side with \`git show ${headRevision}:PATH\` and judge the hand-off: `
  + "who invalidates a value that is kept, whether a value taken as parsed was parsed, who bounds a wait. "
  + "You owe no answer for each import, and a finding still names a file in this scope.";

const NOTHING_CROSSES = "This review reads one part of a larger change. Loom found no import between its files and the changed files outside it.";

/** The section every reviewer of `part` gets, within `CROSSING_IMPORTS_LIMIT_UNITS`: as many of the imports as fit, and a count of the rest. */
export function renderCrossingImports(part: PartOfChange, headRevision: string, { between, unknown }: ChangeImports): string {
  const crossings = crossingsOf(part, between);
  const holding = (count: number): string => {
    const listed = crossings.slice(0, count);
    return [
      "## Imports that leave this scope (engine-issued)",
      crossings.length === 0 ? NOTHING_CROSSES : instruction(headRevision),
      ...listing("Between sources", listed.filter(({ betweenSources }) => betweenSources)),
      ...listing("With a test at one end", listed.filter(({ betweenSources }) => !betweenSources)),
      ...whatIsMissing(crossings.slice(count), unknown, part.uncommitted.length),
    ].join("\n\n") + "\n";
  };
  const fits = (count: number): boolean => holding(count).length <= CROSSING_IMPORTS_LIMIT_UNITS;
  if (fits(crossings.length)) return holding(crossings.length);
  let count = 0;
  while (fits(count + 1)) count += 1;
  return holding(count);
}
