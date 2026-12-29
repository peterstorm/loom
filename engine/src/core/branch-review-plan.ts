/**
 * Which reviews to start for a branch that owes one (loom#425, loom#492). The
 * answer asks only for reviews that can start: a Fix Review its preflight
 * refuses, or one over the read-coverage budget, is replaced by a full review,
 * and a full review over the budget by several, of the owed files, that each fit
 * and are cut along the imports between those files (ADR-0217).
 *
 * Pure: the shell runs the preflight, measures the files and reads them.
 */
import { match } from "ts-pattern";
import type { FileImport, UnknownImports } from "./change-imports";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { CUT_STEP_LIMIT, reviewParts, sizedFile, type ReviewParts, type SizedFile } from "./review-parts";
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

type Unreadable = Readonly<{ kind: "unreadable"; path: string; why: string }>;
/** What one file adds to the reading of a review: its diff text in UTF-16 units, or why no review can start on it. */
export type FileSize = Readonly<{ kind: "readable"; path: string; units: number }> | Unreadable;

/** What came of a Fix Review's preflight. */
export type FixReviewTrial =
  | Readonly<{ kind: "nothing-yet" }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "prepared"; files: readonly FileSize[] }>;

/** Why the Fix Review that would do cannot start, or null when a full review was owed to begin with. */
type InPlaceOfFix = Readonly<{ noFixReview: string | null }>;
type FullReviewPlan = InPlaceOfFix & (
  | Readonly<{ kind: "full-review"; changed: readonly string[]; alsoRead: readonly string[] }>
  /** Full reviews of these parts, each in its own Run, and how their cut ended; the files of them whose imports it could not all know; and the owed files no review can read. */
  | ReviewParts & Readonly<{ kind: "split"; unknownImports: readonly UnknownImports[]; unreadable: readonly Unreadable[] }>);
type SplitPlan = Extract<FullReviewPlan, { kind: "split" }>;
export type ReviewPlan = Readonly<{ kind: "fix-review"; since: NonEmpty<StandalonePublicationReference> }> | FullReviewPlan;

/** The files some review can read, and those none can: a file over the budget by itself is one. */
function byReadability(files: readonly FileSize[]): Readonly<{ readable: readonly SizedFile[]; unreadable: readonly Unreadable[] }> {
  const readable: SizedFile[] = [];
  const unreadable: Unreadable[] = [];
  for (const file of files) {
    if (file.kind === "unreadable") {
      unreadable.push(file);
      continue;
    }
    const sized = sizedFile(file.path, file.units);
    if (sized === null) unreadable.push({ kind: "unreadable", path: file.path, why: `its own diff is ${file.units} units` });
    else readable.push(sized);
  }
  return { readable, unreadable };
}

/** Why no single review can start on all of `files`, or null when one can. */
function whyNotOneReview(files: readonly FileSize[]): string | null {
  const { readable, unreadable } = byReadability(files);
  if (unreadable.length > 0) return `no review can read ${named(unreadable)}`;
  return readable.reduce((sum, { units }) => sum + units, 0) <= READ_COVERAGE_SCOPE_BUDGET_UNITS
    ? null
    : `it would read more than the ${READ_COVERAGE_SCOPE_BUDGET_UNITS} units one review can`;
}

/** What a plan asks about the branch's files. */
export type BranchFiles = Readonly<{
  /** The size of each file of a scope, as a review of the branch's whole change would read it. */
  measure: (scope: readonly string[]) => readonly FileSize[];
  /** The imports among these files, and the files that may have more. */
  importsAmong: (paths: readonly string[]) => Readonly<{ between: readonly FileImport[]; unknown: readonly UnknownImports[] }>;
}>;

/** Plan a full review as one that can start, or as several. */
export function planFullReview({ changed, alsoRead, owed }: FullReviewOwed, branch: BranchFiles, noFixReview: string | null = null): ReviewPlan {
  const files = branch.measure([...changed, ...alsoRead]);
  if (whyNotOneReview(files) === null) return { kind: "full-review", changed, alsoRead, noFixReview };
  const { readable, unreadable } = byReadability(files.filter(({ path }) => owed.includes(path)));
  const { between, unknown } = branch.importsAmong(readable.map(({ path }) => path));
  return { kind: "split", ...reviewParts(readable, between), unknownImports: unknown, unreadable, noFixReview };
}

/** Plan a Fix Review its preflight let through and one reviewer can read, or the full review in its place. */
export function planFixReview({ since, otherwise }: FixReviewOwed, trial: FixReviewTrial, branch: BranchFiles): ReviewPlan {
  const refusal = match(trial)
    .with({ kind: "nothing-yet" }, () => null)
    .with({ kind: "refused" }, ({ reason }) => reason)
    .with({ kind: "prepared" }, ({ files }) => whyNotOneReview(files))
    .exhaustive();
  return refusal === null ? { kind: "fix-review", since } : planFullReview(otherwise, branch, refusal);
}

const named = (files: readonly Readonly<{ path: string; why: string }>[]): string => files.map(({ path, why }) => `${path} (${why})`).join(", ");
const startFull = (files: readonly string[] | null): string => `start standalone-review with ${JSON.stringify({ kind: "all", files, dryRun: false })}`;

/** What the cut into parts followed, whether it was finished, and of how many files it may not have known every import. */
function describeCut({ parts, ended, unknownImports }: SplitPlan): string {
  const files = parts.flat().length;
  const notRead = unknownImports.filter((file) => file.kind === "not-read");
  const noReader = unknownImports.length - notRead.length;
  const reasons = [
    ...(noReader === 0 ? [] : [`${noReader} of a kind it reads no imports of`]),
    ...(notRead.length === 0 ? [] : [named(notRead)]),
  ].join(", and ");
  return [
    ended === "settled"
      ? "No single move or trade of files between these parts brings more imports together."
      : `The cut stopped after ${CUT_STEP_LIMIT} steps, so files that import each other may be apart although one part could hold them.`,
    unknownImports.length === 0
      ? `Loom could place every import it found in the ${files} files.`
      : `Of ${unknownImports.length} of the ${files} files Loom may not know every import: ${reasons}.`,
  ].join(" ");
}

const describeParts = (plan: SplitPlan): string => [
  ...(plan.parts.length === 1 ? [] : [describeCut(plan)]),
  `Run a full review of each of these parts, in a run of its own; one review reads at most ${READ_COVERAGE_SCOPE_BUDGET_UNITS} units:`,
  ...plan.parts.map(startFull),
].join("\n");

const describeUnreadable = (files: NonEmpty<Unreadable>): string =>
  `No review can read ${named(files)}, so the branch cannot read as reviewed while it changes ${files.length === 1 ? "it" : "them"} this way. `
  + "Make the change to such a file smaller, or leave it out; merging it unread is the operator's decision.";

function describeFullReview(plan: FullReviewPlan): string {
  if (plan.kind === "split") {
    const files = nonEmpty(plan.unreadable);
    return [...(files === null ? [] : [describeUnreadable(files)]), ...(plan.parts.length === 0 ? [] : [describeParts(plan)])].join("\n");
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
