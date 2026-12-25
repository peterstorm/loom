/**
 * Whether a branch, as it stands, has been reviewed (loom#425).
 *
 * Every completed Standalone Review leaves a Branch Review record: the head it
 * read, the exact bytes it read of each path, the file of each critical that
 * survived, and which earlier reviews it answers. A branch is reviewed when the
 * latest review of each path read it as it is now, and every critical left
 * standing was answered by a later review that had its file in view. Only the
 * latest reading counts: when a repair is undone, the bytes are ones an
 * earlier review read, and that review called for the repair. So a fix nobody
 * read shows as an unread path, whoever made it and whenever. Only a review
 * that reads its scope for correctness counts as having read it (`VOUCHES`).
 *
 * Pure: the shell keeps the records and asks Git where each one sits.
 */
import { match } from "ts-pattern";
import { z } from "zod/v4";
import { describePlan, type FullReviewOwed, type NextReview, type ReviewPlan } from "./branch-review-plan";
import { parseGitSha, type GitSha } from "./git-sha";
import { SHA256_HEX, failure, mapNonEmpty, nonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { FIX_REVIEW_SOURCE_LIMIT, type FileBytes } from "./fix-review";
import { compareStrings } from "./ordering";
import { parseStandaloneReviewKind, type StandaloneReviewKind } from "./standalone-review-kinds";
import { standaloneDispositionPublicationReferenceSchema, standalonePublicationReferenceSchema } from "./standalone-lineage-contract";

const digest = z.string().regex(SHA256_HEX);

/** A value read through the parser that owns its grammar; null refuses it. */
const parsedBy = <T>(parse: (raw: unknown) => T | null, expected: string) => z.unknown().transform((raw, context): T => {
  const parsed = parse(raw);
  if (parsed !== null) return parsed;
  context.addIssue({ code: "custom", input: raw, message: `expected ${expected}` });
  return z.NEVER;
});
const commit = parsedBy(parseGitSha, "a commit name");

const branchReviewRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("branch-review"),
  publication: standalonePublicationReferenceSchema,
  reviewKind: parsedBy(parseStandaloneReviewKind, "a review kind"),
  headRevision: commit,
  /** One row per critical left standing: the file it is in, or null when it names none. */
  survivingCriticals: z.array(z.strictObject({ file: z.string().min(1).nullable() }).readonly()).readonly(),
  /** The result digests of the reviews this one answers: a Fix Review's sources, a successor's predecessor. */
  answers: z.array(digest).readonly(),
  /** Each path the review read, with the sha256 of its bytes, or null for a path that held no file. */
  reviewed: z.array(z.strictObject({ path: z.string().min(1), sha256: digest.nullable() }).readonly()).min(1).readonly(),
}).readonly();
export type BranchReviewRecord = z.infer<typeof branchReviewRecordSchema>;
type SurvivingCritical = BranchReviewRecord["survivingCriticals"][number];

/** A published disposition closed a Fix Round over a review of this head. */
const fixRoundRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("fix-round"),
  publication: standaloneDispositionPublicationReferenceSchema,
  headRevision: commit,
}).readonly();
export type FixRoundRecord = z.infer<typeof fixRoundRecordSchema>;

const branchRecordSchema = z.discriminatedUnion("kind", [branchReviewRecordSchema, fixRoundRecordSchema]);
export type BranchRecord = z.infer<typeof branchRecordSchema>;

/** A record as the ledger holds it. `sequence` is the order it was first kept in; two kept at once may share one. */
const recordedSchema = z.strictObject({ sequence: z.number().int().min(1), record: branchRecordSchema }).readonly();
export type Recorded<R extends BranchRecord = BranchRecord> = Readonly<{ sequence: number; record: R }>;

export const isBranchReview = (recorded: Recorded): recorded is Recorded<BranchReviewRecord> => recorded.record.kind === "branch-review";

export function parseRecorded(raw: unknown): DomainResult<Recorded, string> {
  const parsed = recordedSchema.safeParse(raw);
  if (parsed.success) return success(parsed.data);
  return failure(parsed.error.issues.map(({ path, message }) => `${path.join(".") || "record"}: ${message}`).join("; "));
}

/** Whether a kind's reviewers read their scope for correctness. A comments or types review vouches for no code. */
const VOUCHES: Readonly<Record<StandaloneReviewKind, boolean>> = Object.freeze({
  all: true, code: true, fix: true,
  errors: false, tests: false, types: false, comments: false, architecture: false, simplify: false, "plan-design": false, contract: false,
});
const vouches = ({ reviewKind }: BranchReviewRecord): boolean => VOUCHES[reviewKind];

/** A review that read whole files for itself, not the change since another. */
const isFullReview = (record: BranchReviewRecord): boolean => record.reviewKind !== "fix" && vouches(record);

export type ChangedFile = Readonly<{ path: string; sha256: FileBytes }>;

/** Whether `files` has `file`'s path at its very bytes. */
const holds = (files: readonly ChangedFile[], { path, sha256 }: ChangedFile): boolean =>
  files.some((file) => file.path === path && file.sha256 === sha256);

/** Whether a review of a vouching kind read exactly `bytes` at `path`. */
export const readBy = (records: readonly BranchReviewRecord[]) => (path: string, bytes: FileBytes): boolean =>
  records.some((record) => vouches(record) && holds(record.reviewed, { path, sha256: bytes }));

/**
 * Where a reviewed head sits on the branch. `on-branch` holds the branch's own
 * commits up to that head, the head included. At the `branch-point` it holds
 * none, so a review there read uncommitted work, perhaps of another branch cut
 * at the same commit.
 */
export type Placement = Readonly<{ kind: "branch-point" }> | Readonly<{ kind: "on-branch"; commits: ReadonlySet<GitSha> }>;

/** Place a reviewed head by the branch's commits up to it: none of them at the branch point. */
export const placementOf = (head: GitSha, commits: ReadonlySet<GitSha>): Placement =>
  commits.has(head) ? { kind: "on-branch", commits } : { kind: "branch-point" };

/** A record whose reviewed head is in the branch's history. */
export type PlacedReview = Recorded<BranchReviewRecord> & Readonly<{
  /** What the branch changed after the reviewed head: what a Fix Review of it reads. Files only the main branch changed are not in it. */
  changedAfter: ReadonlySet<string>;
  /** The files it read in the branch's own version, not the main branch's, that the branch no longer changes and that no longer hold that version. */
  undone: ReadonlySet<string>;
  placement: Placement;
  /** Whether its Run Directory still exists. A record outlives it, but a Fix Review reads the Run it names. */
  runExists: boolean;
}>;

/** Whether a placed review is of this change. One at the branch point is only while the change still holds bytes it read. */
export const isOfThisChange = (changed: readonly ChangedFile[]) => ({ record, placement }: PlacedReview): boolean =>
  placement.kind === "on-branch"
  || changed.some((file) => holds(record.reviewed, file));

export type StandingCriticals = Readonly<{ runId: string; survivingCriticals: number }>;
/** A finished review that read an unread file as it is now, of a kind that does not vouch for code. */
export type UncountedReview = Readonly<{ runId: string; reviewKind: StandaloneReviewKind }>;

/** `Next` is what is owed as judged, or the reviews to start once its files were measured. */
export type BranchReviewVerdict<Next = NextReview> =
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "reviewed"; paths: number; runs: readonly string[] }>
  /** The latest vouching review of these paths did not read them as they are now, or none read them. `standing` lists the criticals that are unanswered as well. */
  | Readonly<{ kind: "unread"; paths: NonEmpty<string>; standing: readonly StandingCriticals[]; uncounted: readonly UncountedReview[]; next: Next }>
  /** Everything was read, but criticals are unanswered. */
  | Readonly<{ kind: "criticals-stand"; reviews: NonEmpty<StandingCriticals>; next: Next }>;

const readsHeadBefore = (earlier: PlacedReview, later: PlacedReview): boolean =>
  earlier.record.headRevision !== later.record.headRevision && later.placement.kind === "on-branch"
  && (earlier.placement.kind === "branch-point" || later.placement.commits.has(earlier.record.headRevision));

/** Whether `earlier` read the branch before `later` did: an earlier head, or the same one recorded earlier, with other uncommitted work. */
const readsBefore = (earlier: PlacedReview, later: PlacedReview): boolean => readsHeadBefore(earlier, later)
  || (earlier.record.headRevision === later.record.headRevision && later.sequence > earlier.sequence);

/** The reviews no other of `reviews` comes after. */
const latestBy = (isBefore: typeof readsBefore, reviews: readonly PlacedReview[]): readonly PlacedReview[] =>
  reviews.filter((review) => !reviews.some((other) => isBefore(review, other)));

const readingOf = ({ record }: Recorded<BranchReviewRecord>, path: string): ChangedFile | undefined => record.reviewed.find((file) => file.path === path);

/** Where a critical of `record` is: its file, or, when it names none, every file its review read, those the branch still changes if any. */
function placesOf(critical: SurvivingCritical, record: BranchReviewRecord, changed: readonly ChangedFile[]): readonly string[] {
  if (critical.file !== null) return [critical.file];
  const read = record.reviewed.map(({ path }) => path);
  const stillChanged = read.filter((path) => changed.some((file) => file.path === path));
  return stillChanged.length > 0 ? stillChanged : read;
}

/**
 * `review`'s criticals that nobody answered, each as the places it is in. A
 * critical is answered by a review that names its review and had the
 * critical's file in view, or by full reviews of later heads that read its
 * places again: they report what they find there themselves. A successor
 * assesses every critical it inherits, whatever its scope. That the branch no
 * longer changes the file answers nothing: a review of named files may find a
 * critical in one the branch never changed.
 */
function unanswered(review: PlacedReview, changed: readonly ChangedFile[], reviews: readonly PlacedReview[]): readonly (readonly string[])[] {
  const { record } = review;
  const naming = reviews.map((other) => other.record).filter(({ answers }) => answers.includes(record.publication.resultDigest));
  // A second review of the same work at the same head is a second opinion, not a repair: it answers nothing.
  const readOtherWork = (other: PlacedReview): boolean => record.reviewed.some(({ path, sha256 }) => {
    const reading = readingOf(other, path);
    return reading !== undefined && reading.sha256 !== sha256;
  });
  const fullReviews = reviews.filter((other) => isFullReview(other.record));
  const isReadAgain = (path: string): boolean => fullReviews.some((other) => readingOf(other, path) !== undefined
    && (readsHeadBefore(review, other) || (readsBefore(review, other) && readOtherWork(other))));
  return record.survivingCriticals.flatMap((critical) => {
    const { file } = critical;
    const places = placesOf(critical, record, changed);
    const inView = ({ reviewKind, reviewed }: BranchReviewRecord): boolean =>
      reviewKind !== "fix" || file === null || reviewed.some(({ path }) => path === file);
    return naming.some(inView) || places.every(isReadAgain) ? [] : [places];
  });
}

/**
 * The paths no review stands behind as they are. For a changed path that is
 * one its latest review did not read at its present bytes. A path the branch
 * no longer changes is owed when its latest review read the branch's own
 * version of it: that review may have relied on the change, which is gone.
 */
function unreadPaths(changed: readonly ChangedFile[], vouching: readonly PlacedReview[]): readonly string[] {
  const latestReadersOf = (path: string) => latestBy(readsBefore, vouching.filter((review) => readingOf(review, path) !== undefined));
  const owed = changed.filter((file) => !latestReadersOf(file.path).some(({ record }) => holds(record.reviewed, file))).map(({ path }) => path);
  const present = new Set(changed.map(({ path }) => path));
  const putBack = [...new Set(vouching.flatMap(({ record }) => record.reviewed.map(({ path }) => path)))]
    .filter((path) => !present.has(path) && latestReadersOf(path).every(({ undone }) => undone.has(path)));
  return [...owed, ...putBack.sort(compareStrings)];
}

/**
 * The criticals of a review whose head left the branch's history, each as the
 * files the branch still holds exactly as that review read them: rewriting the
 * history repaired nothing. One is answered by a review that read those same bytes and
 * left no critical there, and either names its review or, as a full review,
 * was recorded later. Without a common history nothing else says which is later.
 * One that names it counts only while the branch holds every file as it read
 * them: the repair may be in another file than the critical's.
 */
function condemned(lost: Recorded<BranchReviewRecord>, changed: readonly ChangedFile[], records: readonly Recorded<BranchReviewRecord>[]): readonly (readonly string[])[] {
  const isAnswer = ({ record, sequence }: Recorded<BranchReviewRecord>): boolean =>
    (record.answers.includes(lost.record.publication.resultDigest) && record.reviewed.every((read) => holds(changed, read)))
    || (isFullReview(record) && sequence > lost.sequence);
  const answers = records.filter(isAnswer);
  const isCleared = (held: ChangedFile): boolean => answers.some(({ record }) =>
    holds(record.reviewed, held) && !record.survivingCriticals.some(({ file }) => file === held.path || file === null));
  return lost.record.survivingCriticals
    .map(({ file }) => changed.filter((held) => (file === null || held.path === file) && holds(lost.record.reviewed, held) && !isCleared(held)).map(({ path }) => path))
    .filter((places) => places.length > 0);
}

type Owed = Readonly<{
  head: string;
  /** Placed reviews with an unanswered critical. */
  standing: readonly PlacedReview[];
  /** Whether a review whose head left the history has one: no Fix Review can start from it. */
  lost: boolean;
  unread: readonly string[];
  fullReview: FullReviewOwed;
}>;

/**
 * A Fix Review must name every standing review of the latest such head. With
 * none standing, any review of the latest head gives it its base. It is asked
 * for only when it would read everything that is unread. When the branch moved
 * on and changed nothing, as when it merged main's own repair, none can start.
 */
function nextReview({ head, standing, lost, unread, fullReview }: Owed, vouching: readonly PlacedReview[]): NextReview {
  const [first, ...rest] = standing.length > 0
    ? latestBy(readsHeadBefore, standing)
    : latestBy(readsHeadBefore, vouching.filter(({ runExists }) => runExists)).slice(0, 1);
  if (first === undefined || lost || unread.some((path) => !first.changedAfter.has(path))) return fullReview;
  if (first.changedAfter.size === 0 && first.record.headRevision !== head) return fullReview;
  const named = [first, ...rest.filter(({ record }) => record.headRevision === first.record.headRevision)];
  if (named.length > FIX_REVIEW_SOURCE_LIMIT || named.some(({ runExists }) => !runExists)) return fullReview;
  const criticalFiles = new Set(named.flatMap(({ record }) => record.survivingCriticals.flatMap(({ file }) => file === null ? [] : [file])));
  return {
    kind: "fix-review", since: mapNonEmpty([first, ...named.slice(1)], ({ record }) => record.publication), reviewedHead: first.record.headRevision,
    changed: [...first.changedAfter], alsoRead: [...criticalFiles].filter((path) => !first.changedAfter.has(path)), otherwise: fullReview,
  };
}

/** The reviews that read an unread file as it is, and do not count because of their kind. */
const uncountedReviews = (reviews: readonly PlacedReview[], changed: readonly ChangedFile[], unread: readonly string[]): readonly UncountedReview[] =>
  reviews.filter(({ record }) => !vouches(record) && changed.some((file) => unread.includes(file.path) && holds(record.reviewed, file)))
    .map(({ record: { publication, reviewKind } }) => ({ runId: publication.runId, reviewKind }));

const positionOf = ({ placement }: PlacedReview): number => placement.kind === "on-branch" ? placement.commits.size : 0;
const inRunOrder = (left: Recorded<BranchReviewRecord>, right: Recorded<BranchReviewRecord>): number =>
  compareStrings(left.record.publication.runId, right.record.publication.runId);

/** The repository's reviews as one branch sees them: `placed` in its history, `elsewhere` on another branch or a rewritten one. */
export type BranchReviews = Readonly<{ head: string; placed: readonly PlacedReview[]; elsewhere: readonly Recorded<BranchReviewRecord>[] }>;

/** Judge the change as it stands against every recorded review. The order they come in does not matter. */
export function judgeBranchReview(changed: readonly ChangedFile[], { head, placed, elsewhere }: BranchReviews): BranchReviewVerdict {
  if (changed.length === 0) return Object.freeze({ kind: "unchanged" });
  const reviews = placed.filter(isOfThisChange(changed)).sort((left, right) => positionOf(left) - positionOf(right) || inRunOrder(left, right));
  const vouching = reviews.filter(({ record }) => vouches(record));
  const open = reviews.map((review) => ({ review, criticals: unanswered(review, changed, reviews) }))
    .filter(({ criticals }) => criticals.length > 0);
  const lost = [...elsewhere].sort(inRunOrder)
    .map((review) => ({ review, criticals: condemned(review, changed, [...placed, ...elsewhere]) }))
    .filter(({ criticals }) => criticals.length > 0);
  const counted = [...open, ...lost].map(({ review, criticals }) => ({ runId: review.record.publication.runId, survivingCriticals: criticals.length }));
  const unread = nonEmpty(unreadPaths(changed, vouching));
  const changedPaths = changed.map(({ path }) => path);
  const owed = [...new Set([...(unread ?? []), ...[...open, ...lost].flatMap(({ criticals }) => criticals.flat())])];
  const alsoRead = owed.filter((path) => !changedPaths.includes(path)).sort(compareStrings);
  const next = nextReview({ head, standing: open.map(({ review }) => review), lost: lost.length > 0, unread: unread ?? [],
    fullReview: { kind: "full-review", changed: changedPaths, alsoRead, owed } }, vouching);
  if (unread !== null) return Object.freeze({ kind: "unread", paths: unread, standing: counted, uncounted: uncountedReviews(reviews, changed, unread), next });
  const standing = nonEmpty(counted);
  if (standing !== null) return Object.freeze({ kind: "criticals-stand", reviews: standing, next });
  return Object.freeze({ kind: "reviewed", paths: changed.length, runs: vouching.map(({ record }) => record.publication.runId) });
}

const NAMED_PATHS = 10;
const named = (paths: readonly string[]): string =>
  `${paths.slice(0, NAMED_PATHS).join(", ")}${paths.length > NAMED_PATHS ? ` and ${paths.length - NAMED_PATHS} more` : ""}`;
const describeStanding = (reviews: readonly StandingCriticals[]): string =>
  reviews.map(({ runId, survivingCriticals }) => `${runId} (${survivingCriticals})`).join(", ");
const files = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

const COUNTED_KINDS = Object.entries(VOUCHES).flatMap(([kind, counts]) => counts ? [kind] : []).join(", ");
const describeUncounted = (reviews: readonly UncountedReview[]): string =>
  `Not counted: ${reviews.map(({ runId, reviewKind }) => `${runId} (${reviewKind})`).join(", ")}. Only these kinds count as having read the code: ${COUNTED_KINDS}.`;

/** The verdict in the operator's words, with the exact input of each review it asks for. */
export function renderBranchReview(verdict: BranchReviewVerdict<ReviewPlan>): string {
  return match(verdict)
    .with({ kind: "unchanged" }, () => "Branch Review: nothing to review.")
    .with({ kind: "reviewed" }, ({ paths, runs }) => `Branch Review: reviewed. ${paths} changed file${paths === 1 ? "" : "s"}, every one read as it is now, by ${runs.join(", ")}.`)
    .with({ kind: "criticals-stand" }, ({ reviews, next }) =>
      `Branch Review: criticals stand in ${describeStanding(reviews)}. Once a commit repairs them: ${describePlan(next)}`)
    .with({ kind: "unread" }, ({ paths, standing, uncounted, next }) => [
      `Branch Review: ${files(paths.length)} never reviewed, or changed since the last review of ${paths.length === 1 ? "it" : "them"}: ${named(paths)}.`,
      ...(standing.length === 0 ? [] : [`Criticals not yet answered: ${describeStanding(standing)}.`]),
      ...(uncounted.length === 0 ? [] : [describeUncounted(uncounted)]),
      describePlan(next),
    ].join("\n"))
    .exhaustive();
}

/**
 * The latest Fix Round this branch closed before a review of `head`, or null
 * when that review's round is the first. `commits` are the branch's own
 * commits up to `head`, newest first. A round over `head` itself is a
 * parallel slice of this round, not an earlier one.
 */
export function latestEarlierFixRound(records: readonly FixRoundRecord[], head: GitSha, commits: ReadonlySet<GitSha>): FixRoundRecord | null {
  const closed = [...commits].filter((commit) => commit !== head)
    .flatMap((commit) => records.filter(({ headRevision }) => headRevision === commit));
  return closed[0] ?? null;
}
