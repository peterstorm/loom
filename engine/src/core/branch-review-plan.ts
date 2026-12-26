/**
 * Which reviews to start for a branch that owes one (loom#425, loom#492). The
 * answer asks only for reviews that can start: a Fix Review its preflight
 * refuses, or one over the read-coverage budget, is replaced by a full review,
 * and a full review over the budget by several, of the owed files, that each fit.
 *
 * Pure: the shell runs the preflight and measures the files.
 */
import { match } from "ts-pattern";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { StandalonePublicationReference } from "./standalone-lineage-contract";
import { READ_COVERAGE_SCOPE_BUDGET_UNITS } from "./standalone-read-coverage";

/** A review of everything the branch changed, and of the owed files beside it. */
export type FullReviewOwed = Readonly<{
  kind: "full-review";
  changed: readonly string[];
  /** The owed files the branch does not change. */
  alsoRead: readonly string[];
  /** The files some review must still read, which need not be all of them. */
  owed: readonly string[];
}>;
export const fullReviewOf = (changed: readonly string[], owed: readonly string[]): FullReviewOwed =>
  ({ kind: "full-review", changed, alsoRead: owed.filter((path) => !changed.includes(path)), owed });

/** A review of what changed since the head the reviews in `since` read, or `otherwise` when it cannot start. */
export type FixReviewOwed = Readonly<{
  kind: "fix-review";
  since: NonEmpty<StandalonePublicationReference>;
  /** `to-come` while nothing changed since that head: the review is of a repair still to be made. */
  repair: "made" | "to-come";
  otherwise: FullReviewOwed;
}>;
/** What is owed for an unread or unanswered change, before anyone tried to start it. */
export type NextReview = FixReviewOwed | FullReviewOwed;

type Readable = Readonly<{ kind: "readable"; path: string; units: number }>;
type Unreadable = Readonly<{ kind: "unreadable"; path: string; why: string }>;
/** What one file adds to the reading of a review: its diff text in UTF-16 units, or why no review can start on it. */
export type FileSize = Readable | Unreadable;

/** What came of a Fix Review's preflight. */
export type FixReviewTrial =
  | Readonly<{ kind: "nothing-yet" }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "prepared"; files: readonly FileSize[] }>;

/** Why the Fix Review that would do cannot start, or null when a full review was owed to begin with. */
type InPlaceOfFix = Readonly<{ noFixReview: string | null }>;
type FullReviewPlan = InPlaceOfFix & (
  | Readonly<{ kind: "full-review"; changed: readonly string[]; alsoRead: readonly string[] }>
  /** Full reviews of these files, each in its own Run, and the owed files no review can read. */
  | Readonly<{ kind: "split"; slices: readonly NonEmpty<string>[]; unreadable: readonly Unreadable[] }>);
export type ReviewPlan = Readonly<{ kind: "fix-review"; since: NonEmpty<StandalonePublicationReference> }> | FullReviewPlan;

/** The files some review can read, and those none can: a file over the budget by itself is one. */
function byReadability(files: readonly FileSize[]): Readonly<{ readable: readonly Readable[]; unreadable: readonly Unreadable[] }> {
  const readable: Readable[] = [];
  const unreadable: Unreadable[] = [];
  for (const file of files) {
    if (file.kind === "unreadable") unreadable.push(file);
    else if (file.units > READ_COVERAGE_SCOPE_BUDGET_UNITS) unreadable.push({ kind: "unreadable", path: file.path, why: `its own diff is ${file.units} units` });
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

/** Why no single review can start on all of `files`, or null when one can. */
function whyNotOneReview(files: readonly FileSize[]): string | null {
  const { readable, unreadable } = byReadability(files);
  if (unreadable.length > 0) return `no review can read ${named(unreadable)}`;
  return sliced(readable).length <= 1 ? null : `it would read more than the ${READ_COVERAGE_SCOPE_BUDGET_UNITS} units one review can`;
}

/** The size of each file of a scope, as a review of the branch's whole change would read it. */
export type MeasureScope = (scope: readonly string[]) => readonly FileSize[];

/** Plan a full review as one that can start, or as several. */
export function planFullReview({ changed, alsoRead, owed }: FullReviewOwed, measure: MeasureScope, noFixReview: string | null = null): ReviewPlan {
  const files = measure([...changed, ...alsoRead]);
  if (whyNotOneReview(files) === null) return { kind: "full-review", changed, alsoRead, noFixReview };
  const { readable, unreadable } = byReadability(files.filter(({ path }) => owed.includes(path)));
  return { kind: "split", slices: sliced(readable), unreadable, noFixReview };
}

/** Plan a Fix Review its preflight let through and one reviewer can read, or the full review in its place. */
export function planFixReview({ since, otherwise }: FixReviewOwed, trial: FixReviewTrial, measure: MeasureScope): ReviewPlan {
  const refusal = match(trial)
    .with({ kind: "nothing-yet" }, () => null)
    .with({ kind: "refused" }, ({ reason }) => reason)
    .with({ kind: "prepared" }, ({ files }) => whyNotOneReview(files))
    .exhaustive();
  return refusal === null ? { kind: "fix-review", since } : planFullReview(otherwise, measure, refusal);
}

const named = (files: readonly Unreadable[]): string => files.map(({ path, why }) => `${path} (${why})`).join(", ");
const startFull = (files: readonly string[] | null): string => `start standalone-review with ${JSON.stringify({ kind: "all", files, dryRun: false })}`;

const describeSlices = (slices: NonEmpty<NonEmpty<string>>): string => [
  `Run a full review of each of these parts, in a run of its own; one review reads at most ${READ_COVERAGE_SCOPE_BUDGET_UNITS} units:`,
  ...slices.map(startFull),
].join("\n");

const describeUnreadable = (files: NonEmpty<Unreadable>): string =>
  `No review can read ${named(files)}, so the branch cannot read as reviewed while it changes ${files.length === 1 ? "it" : "them"} this way. `
  + "Make the change to such a file smaller, or leave it out; merging it unread is the operator's decision.";

function describeFullReview(plan: FullReviewPlan): string {
  if (plan.kind === "split") {
    const [parts, files] = [nonEmpty(plan.slices), nonEmpty(plan.unreadable)];
    return [...(files === null ? [] : [describeUnreadable(files)]), ...(parts === null ? [] : [describeSlices(parts)])].join("\n");
  }
  const { changed, alsoRead } = plan;
  return alsoRead.length === 0
    ? `Run a full review of the branch: ${startFull(null)}`
    : `Run a full review of the branch and of the owed files it does not change, ${alsoRead.join(", ")}: ${startFull([...changed, ...alsoRead])}`;
}

/** The plan in the operator's words, with the exact start input of each review. */
export function describePlan(plan: ReviewPlan): string {
  if (plan.kind === "fix-review") {
    return `Run a Fix Review: start standalone-review with ${JSON.stringify({ kind: "fix", files: null, dryRun: false, since: plan.since })}`;
  }
  return [...(plan.noFixReview === null ? [] : [`A Fix Review cannot start: ${plan.noFixReview}.`]), describeFullReview(plan)].join("\n");
}
