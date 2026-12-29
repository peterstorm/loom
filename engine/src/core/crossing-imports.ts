/**
 * What the reviewers of one part of a change are told of the rest of it
 * (loom#295, ADR-0219): the imports between the files they read and the changed
 * files they do not. A defect in how one file uses another shows only to a
 * reviewer who looks at both, and no cut of a large change joins them all.
 *
 * It is a pointer, not an obligation: nothing is owed for an import, and what
 * counts as reviewed stays a fact about one file's bytes (ADR-0166).
 *
 * The section is the engine's own word to a reviewer, and the change under
 * review names what is in it. So a name, path or reason that could pass for
 * more than one is quoted: nothing in a reviewed file can write a line here.
 *
 * Pure: the shell reads the files in scope as the packet froze them and every
 * other one at the packet's head revision, and `change-imports.ts` reads the
 * imports.
 */
import type { ChangeImports, NamedImport, UnknownImports } from "./change-imports";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";
import { joinsSources } from "./review-parts";
import { changedPathUnion, type ChangedPathLists } from "./scope-classification";

/** The byte-section label of the crossing imports in a reviewer's packet. */
export const CROSSING_IMPORTS_SECTION = "crossing-imports";

/** The most the section holds, in UTF-16 units: one page of the packet reader, which shows 4,096. */
export const CROSSING_IMPORTS_LIMIT_UNITS = 4_000;

/** A scope that holds some of a change, and leaves some of it to other reviews. Only `partOfChange` makes one. */
export type PartOfChange = Readonly<{
  scope: readonly string[];
  /** The changed files the scope leaves out. */
  outside: NonEmpty<string>;
  /** Those of them that hold changes no commit has. */
  uncommitted: readonly string[];
}> & Readonly<{ __brand: "PartOfChange" }>;

/** `scope` as a part of the change `lists` holds, or null when it is none: it holds all of the change, or nothing of it. */
export function partOfChange(scope: readonly string[], lists: ChangedPathLists): PartOfChange | null {
  const scoped = new Set(scope);
  const changed = changedPathUnion(lists);
  const outside = nonEmpty(changed.filter((path) => !scoped.has(path)));
  if (outside === null || outside.length === changed.length) return null;
  const loose = new Set([...lists.unstaged, ...lists.staged]);
  const part: Omit<PartOfChange, "__brand"> = Object.freeze({ scope, outside, uncommitted: outside.filter((path) => loose.has(path)) });
  return part as PartOfChange;
}

/** How many of the names an import takes are listed. */
const NAMES_LISTED = 8;
/** The most characters of one name that are shown. */
const NAME_LENGTH = 80;
/** How many files of the scope whose imports are not all known are named with the reason, and the most characters of one that are shown. */
const UNREAD_NAMED = 5;
const REASON_LENGTH = 200;

/** Characters that end a line, are not seen, or close a code span. */
const UNSAFE = /[`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const PLAIN_NAME = /^(?:\*|[\p{ID_Start}$_][\p{ID_Continue}$]*)$/u;

const escaped = (character: string): string =>
  character.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

/** `text` as one JSON string on one line, every character of it seen. */
const quoted = (text: string): string => JSON.stringify(text).replace(new RegExp(UNSAFE, "gu"), escaped);

/** `text`, or as much of it as `most` characters hold. */
function cutTo(text: string, most: number): string {
  const characters = [...text];
  return characters.length <= most ? text : `${characters.slice(0, most).join("")}…`;
}

function nameShown(name: string): string {
  const shown = cutTo(name, NAME_LENGTH);
  return PLAIN_NAME.test(shown) ? shown : quoted(shown);
}

const pathShown = (path: string): string => UNSAFE.test(path) ? quoted(path) : `\`${path}\``;

function namesShown(names: readonly string[]): string {
  if (names.length === 0) return "";
  const more = names.length > NAMES_LISTED ? ` and ${names.length - NAMES_LISTED} more` : "";
  return `: ${names.slice(0, NAMES_LISTED).map(nameShown).join(", ")}${more}`;
}

/** An import with one end in the scope: the file at its other end, and what the listing says of it below that file. */
type Crossing = Readonly<{ outside: string; betweenSources: boolean; line: string }>;

/** The imports that leave the scope or come into it, those between two sources first, then by the file outside. */
function crossingsOf(scoped: ReadonlySet<string>, between: readonly NamedImport[]): readonly Crossing[] {
  return between
    .filter(({ from, to }) => scoped.has(from) !== scoped.has(to))
    .map((crossing): Crossing => {
      const { from, to, names } = crossing;
      const betweenSources = joinsSources(crossing);
      return scoped.has(from)
        ? { outside: to, betweenSources, line: `  - imported by ${pathShown(from)}${namesShown(names)}` }
        : { outside: from, betweenSources, line: `  - imports ${pathShown(to)}${namesShown(names)}` };
    })
    .sort((one, other) => Number(other.betweenSources) - Number(one.betweenSources) || compareStrings(one.outside, other.outside));
}

/** `crossings`, in their order, under each file outside the scope; nothing for none. */
function listing(heading: string, crossings: readonly Crossing[]): readonly string[] {
  if (crossings.length === 0) return [];
  const lines = crossings.flatMap(({ outside, line }, index) => crossings[index - 1]?.outside === outside ? [line] : [`- ${pathShown(outside)}`, line]);
  return [`### ${heading}`, lines.join("\n")];
}

type Unread = Extract<UnknownImports, { kind: "not-read" }>;

const unreadShown = (files: readonly Unread[]): readonly string[] => files.length === 0 ? [] : [[
  "Files of this scope that may import more than is known here:",
  ...files.map(({ path, why }) => `- ${pathShown(path)}: ${quoted(cutTo(why, REASON_LENGTH))}`),
].join("\n")];

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What the section only counts: imports it has no space for, files that may import more and are not named, and changes no commit has. */
function whatIsCounted(left: readonly Crossing[], unknown: ChangeImports["unknown"], uncommitted: number): readonly string[] {
  const unread = unknown.filter(({ kind }) => kind === "not-read").length;
  const kindless = unknown.length - unread;
  const files = [
    ...(unread === 0 ? [] : [`${counted(unread, "file")} Loom could not read in full`]),
    ...(kindless === 0 ? [] : [`${counted(kindless, "file")} of kinds it reads no imports of`]),
  ];
  return [
    ...(left.length === 0 ? [] : [`Left out for space: ${counted(left.length, "more import")}, ${left.filter(({ betweenSources }) => betweenSources).length} of them between sources.`]),
    ...(files.length === 0 ? [] : [`May import more than is known here, and not named: ${files.join(", ")}.`]),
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

/** All of `total` when they fit, else the most that do. What is left out is counted, which takes room too, so all may fit where one fewer does not. */
function mostThatFit(total: number, fits: (count: number) => boolean): number {
  if (fits(total)) return total;
  let count = 0;
  while (fits(count + 1)) count += 1;
  return count;
}

/**
 * The section every reviewer of `part` gets, within `CROSSING_IMPORTS_LIMIT_UNITS`:
 * the files of the scope whose imports are not all known come first, since no
 * list shows what those miss, then as many imports as fit, and a count of the rest.
 */
export function renderCrossingImports(part: PartOfChange, headRevision: string, { between, unknown }: ChangeImports): string {
  const scoped = new Set(part.scope);
  const crossings = crossingsOf(scoped, between);
  const unread = unknown.filter((file): file is Unread => file.kind === "not-read" && scoped.has(file.path)).slice(0, UNREAD_NAMED);
  const holding = (named: number, count: number): string => {
    const listed = crossings.slice(0, count);
    const shown = unread.slice(0, named);
    return [
      "## Imports that leave this scope (engine-issued)",
      crossings.length === 0 ? NOTHING_CROSSES : instruction(headRevision),
      ...listing("Between sources", listed.filter(({ betweenSources }) => betweenSources)),
      ...listing("With a test at one end", listed.filter(({ betweenSources }) => !betweenSources)),
      ...unreadShown(shown),
      ...whatIsCounted(crossings.slice(count), unknown.filter((file) => !shown.some(({ path }) => path === file.path)), part.uncommitted.length),
    ].join("\n\n") + "\n";
  };
  const fits = (named: number, count: number): boolean => holding(named, count).length <= CROSSING_IMPORTS_LIMIT_UNITS;
  const named = mostThatFit(unread.length, (some) => fits(some, 0));
  return holding(named, mostThatFit(crossings.length, (some) => fits(named, some)));
}
