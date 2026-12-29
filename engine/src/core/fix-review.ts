/**
 * The Fix Review (loom#425): a Standalone Review of what a Fix Round's own
 * fixes changed. Its baseline is the head the previous reviews read, never the
 * branch point, so its reviewers read the fixes and nothing they already read.
 * Only criticals count: it asks whether the fixes repair the criticals they
 * answer, and whether they break anything.
 *
 * Pure: what a Fix Review reads beside the change, which paths it may not vouch
 * for, and the lens its reviewers get. The shell reads the reviews it names,
 * and derives the change (`deriveChangedPathsAfter`).
 */
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { compareStrings } from "./ordering";
import type { StandaloneReviewerRole } from "./standalone-review-kinds";

/** Two lenses on every Fix Review: correctness, and failures the fix hides. */
export const FIX_REVIEWERS: NonEmpty<StandaloneReviewerRole> = nonEmptyOf<StandaloneReviewerRole>("code-reviewer", "silent-failure-hunter");

/** The most reviews one Fix Review answers: a large change is reviewed in slices, each its own Run. */
export const FIX_REVIEW_SOURCE_LIMIT = 16;

/** The byte-section label of the Fix Review lens in a `fix` review packet. */
export const FIX_REVIEW_LENS_SECTION = "fix-review-lens";

/** One path's bytes by their sha256, or null where there is no file. */
export type FileBytes = string | null;

/** A path as Git and the reviews hold it on the two sides a Fix Review's soundness rests on. */
export type FixFoundation = Readonly<{
  path: string;
  /** The path at the head the answered reviews read. */
  atReviewedHead: FileBytes;
  /** The path where that head left the main branch. */
  atBranchPoint: FileBytes;
}>;

/**
 * The paths a Fix Review cannot vouch for. Its reviewers read only what
 * changed after the reviewed head, so whatever the branch had already changed
 * there must have been read before: the path was then as the main branch had
 * it, or a recorded review read exactly those bytes.
 */
export function unreadFoundations(foundations: readonly FixFoundation[], wasRead: (path: string, bytes: FileBytes) => boolean): NonEmpty<string> | null {
  return nonEmpty(foundations
    .filter(({ path, atReviewedHead, atBranchPoint }) => atReviewedHead !== atBranchPoint && !wasRead(path, atReviewedHead))
    .map(({ path }) => path));
}

/** A critical the answered reviews left standing, as the lens quotes it. */
export type AnsweredCritical = Readonly<{ id: string; runId: string; file: string | null; line: number | null; claim: string }>;

/**
 * What a Fix Review reads. Each critical's file is in scope even when the
 * change left it alone: nobody can say the critical is repaired without
 * reading its place.
 */
export function fixReviewScope(changed: NonEmpty<string>, criticals: readonly AnsweredCritical[]): NonEmpty<string> {
  const [first, ...rest] = changed;
  const untouched = [...new Set(criticals.flatMap(({ file }) => file === null || changed.includes(file) ? [] : [file]))].sort(compareStrings);
  return nonEmptyOf(first, ...rest, ...untouched);
}

const located = ({ file, line }: AnsweredCritical): string => file === null ? "no file named" : `${file}${line === null ? "" : `:${line}`}`;

/** The lens every Fix Review reviewer's packet carries. */
export function renderFixReviewLens(criticals: readonly AnsweredCritical[]): string {
  return [
    "## Fix Review (engine-issued)",
    "An earlier review of this branch has already read everything up to the frozen diff's base. The frozen diff is what "
      + "was changed afterwards, mostly to repair that review's findings. Review that change, and check the criticals listed below. "
      + "A file the change left alone is there because a critical is in it: it is shown whole, as if added.",
    "### What to look for",
    [
      "Does the change break something that worked: a guard, a check or an error path it removed, weakened or moved?",
      "Does it handle every caller and every sibling of the code it changes, or only the one the finding named?",
      "Can its new code fail in a way that reads as success?",
      "Do the repairs work together? Two that are each right can be wrong at once: one takes a lock, and the other makes the work under it wait without a limit.",
      "Does each critical listed below still hold on the present code, its file changed or not? If so, report it again as critical.",
    ].map((question) => `- ${question}`).join("\n"),
    "### Only criticals count",
    "Report a finding only when it is critical under the severity rubric. Do not report advisories: style, naming, "
      + "structure, missing polish and further improvements were decided in the earlier review. No findings is a good answer.",
    "### Criticals the change must repair",
    criticals.length === 0
      ? "The earlier review left no critical standing."
      : criticals.map((critical) => `- \`${critical.id}\` (${critical.runId}, ${located(critical)}): ${critical.claim}`).join("\n"),
  ].join("\n\n") + "\n";
}
