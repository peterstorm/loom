/**
 * Which reviews to start for a branch that owes one (loom#425, loom#492). A
 * review whose frozen diff is over the read-coverage budget is refused at
 * start, so the answer never asks for one: a change too large for a Fix Review
 * or for one full review is split into full reviews of the owed files that
 * each fit.
 *
 * Pure: the shell measures the files.
 */
import { match } from "ts-pattern";
import type { GitSha } from "./git-sha";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { StandalonePublicationReference } from "./standalone-lineage-contract";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS } from "./standalone-read-coverage";

/** The files a review reads: those of the change, and others beside it, which are shown whole. */
type Scope = Readonly<{ changed: readonly string[]; alsoRead: readonly string[] }>;

/** A review of everything the branch changed. `owed` are the files some review must still read, which need not be all of them. */
export type FullReviewOwed = Scope & Readonly<{ kind: "full-review"; owed: readonly string[] }>;
/** A review of what changed since `reviewedHead`, the head the reviews in `since` read; `otherwise` when that is too much for one. */
export type FixReviewOwed = Scope & Readonly<{
  kind: "fix-review"; since: NonEmpty<StandalonePublicationReference>; reviewedHead: GitSha; otherwise: FullReviewOwed;
}>;
/** What is owed for an unread or unanswered change, before anyone asked how large it is. */
export type NextReview = FixReviewOwed | FullReviewOwed;

/** What one file adds to the reading of a review: its diff text in UTF-16 units, or why no review can start on it. */
export type FileSize = Readonly<{ path: string; units: number }> | Readonly<{ path: string; refused: string }>;
/** The size of each file of `scope`, its change taken since `since`, or since the branch point when that is null. */
export type MeasureScope = (since: GitSha | null, scope: Scope) => readonly FileSize[];

type Readable = Extract<FileSize, { units: number }>;
type Unreadable = Extract<FileSize, { refused: string }>;
export type ReviewPlan =
  | Readonly<{ kind: "fix-review"; since: NonEmpty<StandalonePublicationReference> }>
  | (Scope & Readonly<{ kind: "full-review" }>)
  /** Full reviews of these files, each in its own Run, and the owed files no review can read. */
  | Readonly<{ kind: "split"; slices: readonly NonEmpty<string>[]; unreadable: readonly Unreadable[] }>;

/** The files some review can read, and those none can: a file over the budget by itself is one. */
function byReadability(files: readonly FileSize[]): Readonly<{ readable: readonly Readable[]; unreadable: readonly Unreadable[] }> {
  const readable: Readable[] = [];
  const unreadable: Unreadable[] = [];
  for (const file of files) {
    if ("refused" in file) unreadable.push(file);
    else if (file.units > READ_COVERAGE_SCOPE_BUDGET_UNITS) unreadable.push({ path: file.path, refused: `its own diff is ${file.units} units` });
    else readable.push(file);
  }
  return { readable, unreadable };
}

/** `files` in order, cut wherever the next one would not fit, so files that lie together are read together. */
function sliced(files: readonly Readable[]): readonly NonEmpty<string>[] {
  const slices: NonEmpty<string>[] = [];
  let units = 0;
  for (const file of files) {
    const last = slices.at(-1);
    if (last !== undefined && units + file.units <= READ_COVERAGE_SCOPE_BUDGET_UNITS) {
      slices[slices.length - 1] = [...last, file.path];
      units += file.units;
    } else {
      slices.push([file.path]);
      units = file.units;
    }
  }
  return slices;
}

/** Whether one review can start on all of `files`. */
function isOneReview(files: readonly FileSize[]): boolean {
  const { readable, unreadable } = byReadability(files);
  return unreadable.length === 0 && sliced(readable).length <= 1;
}

/** Turn what is owed into reviews that can start. */
export function planReview(next: NextReview, measure: MeasureScope): ReviewPlan {
  if (next.kind === "fix-review") {
    return isOneReview(measure(next.reviewedHead, next)) ? { kind: "fix-review", since: next.since } : planReview(next.otherwise, measure);
  }
  const { changed, alsoRead } = next;
  const files = measure(null, next);
  if (isOneReview(files)) return { kind: "full-review", changed, alsoRead };
  const { readable, unreadable } = byReadability(files.filter(({ path }) => next.owed.includes(path)));
  return { kind: "split", slices: sliced(readable), unreadable };
}

const fullReviewOf = (files: readonly string[] | null): string => `start standalone-review with ${JSON.stringify({ kind: "all", files, dryRun: false })}`;

const describeSlices = (slices: NonEmpty<NonEmpty<string>>): string => [
  `The change is over the ${READ_COVERAGE_SCOPE_BUDGET_UNITS} units one review can read. Review each part in a run of its own:`,
  ...slices.map(fullReviewOf),
].join("\n");

const describeUnreadable = (files: NonEmpty<Unreadable>): string =>
  `No review can read ${files.map(({ path, refused }) => `${path} (${refused})`).join(", ")}, so the branch cannot read as reviewed while it changes ${files.length === 1 ? "it" : "them"} this way. `
  + "Make the change to such a file smaller, or leave it out; merging it unread is the operator's decision.";

/** The plan in the operator's words, with the exact start input of each review. */
export function describePlan(plan: ReviewPlan): string {
  return match(plan)
    .with({ kind: "fix-review" }, ({ since }) => `Run a Fix Review: start standalone-review with ${JSON.stringify({ kind: "fix", files: null, dryRun: false, since })}`)
    .with({ kind: "full-review" }, ({ changed, alsoRead }) => alsoRead.length === 0
      ? `Run a full review of the branch: ${fullReviewOf(null)}`
      : `Run a full review of the branch and of the owed files it does not change, ${alsoRead.join(", ")}: ${fullReviewOf([...changed, ...alsoRead])}`)
    .with({ kind: "split" }, ({ slices, unreadable }) => {
      const [parts, files] = [nonEmpty(slices), nonEmpty(unreadable)];
      return [...(files === null ? [] : [describeUnreadable(files)]), ...(parts === null ? [] : [describeSlices(parts)])].join("\n");
    })
    .exhaustive();
}
