/**
 * Whether a branch, as it stands, has been reviewed (loom#425).
 *
 * Every completed Standalone Review leaves a Branch Review record: the head it
 * read, the exact bytes it read of each path, how many criticals survived, and
 * which earlier reviews it answers. A branch is reviewed when some record read
 * each changed path's bytes as they are now, and every review that left a
 * critical standing was answered by a later one. So a fix nobody read shows as
 * an unread path, whoever made it and whenever.
 *
 * Pure: the shell keeps the records and asks Git where each one sits.
 */
import { match } from "ts-pattern";
import { z } from "zod/v4";
import { parseGitSha, type GitSha } from "./git-sha";
import { SHA256_HEX, failure, nonEmpty, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import type { FileBytes } from "./fix-review";
import { compareStrings } from "./ordering";
import { parseStandaloneReviewKind, type StandaloneReviewKind } from "./standalone-review-kinds";
import { standaloneDispositionPublicationReferenceSchema, standalonePublicationReferenceSchema,
  type StandalonePublicationReference } from "./standalone-lineage-contract";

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
  survivingCriticals: z.number().int().min(0),
  /** The result digests of the reviews this one answers: a Fix Review's sources, a successor's predecessor. */
  answers: z.array(digest).readonly(),
  /** Each path the review read, with the sha256 of its bytes, or null for a path that held no file. */
  reviewed: z.array(z.strictObject({ path: z.string().min(1), sha256: digest.nullable() }).readonly()).readonly(),
}).readonly();
export type BranchReviewRecord = z.infer<typeof branchReviewRecordSchema>;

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

export function parseBranchRecord(raw: unknown): DomainResult<BranchRecord, string> {
  const parsed = branchRecordSchema.safeParse(raw);
  if (parsed.success) return success(parsed.data);
  return failure(parsed.error.issues.map(({ path, message }) => `${path.join(".") || "record"}: ${message}`).join("; "));
}

/** The kinds whose reviewers read their scope for correctness. A comments or types review vouches for no code. */
const VOUCHING_KINDS: ReadonlySet<StandaloneReviewKind> = new Set(["all", "code", "fix"]);
const vouches = ({ reviewKind }: BranchReviewRecord): boolean => VOUCHING_KINDS.has(reviewKind);

/** Whether a review of a vouching kind read exactly `bytes` at `path`. */
export const readBy = (records: readonly BranchReviewRecord[]) => (path: string, bytes: FileBytes): boolean =>
  records.some((record) => vouches(record) && record.reviewed.some((file) => file.path === path && file.sha256 === bytes));

/** A record whose reviewed head is in the branch's history, with the branch's own commits up to that head. */
export type PlacedReview = Readonly<{
  record: BranchReviewRecord;
  /** The commits from the branch point to the reviewed head, that head included. Empty when the branch point itself was reviewed. */
  commits: ReadonlySet<GitSha>;
}>;

export type ChangedFile = Readonly<{ path: string; sha256: FileBytes }>;

/** What to do about an unread change: review just the change since these reviews, or the whole branch. */
export type NextReview =
  | Readonly<{ kind: "fix-review"; since: NonEmpty<StandalonePublicationReference> }>
  | Readonly<{ kind: "full-review" }>;

export type StandingCriticals = Readonly<{ runId: string; survivingCriticals: number }>;

export type BranchReviewVerdict =
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "reviewed"; paths: number; runs: readonly string[] }>
  /** Someone must still read these paths; any criticals still standing are the reason most often. */
  | Readonly<{ kind: "unread"; paths: NonEmpty<string>; standing: readonly StandingCriticals[]; next: NextReview }>
  /** Everything was read, and nothing changed since a review that left criticals. */
  | Readonly<{ kind: "criticals-stand"; reviews: NonEmpty<StandingCriticals> }>;

const readsHeadBefore = (earlier: PlacedReview, later: PlacedReview): boolean =>
  earlier.record.headRevision !== later.record.headRevision
  && (earlier.commits.size === 0 || later.commits.has(earlier.record.headRevision));

/**
 * The reviews whose criticals still stand. A review is answered when a later
 * one names it (a Fix Review, or a successor), or when full reviews at later
 * heads read again every file it read that is still changed: they read that
 * code afresh and report their own criticals. Slices answer it together.
 *
 * A review of uncommitted work on the branch point may belong to another
 * branch cut there, so it counts only while the change still holds bytes it read.
 */
function standingReviews(changed: readonly ChangedFile[], reviews: readonly PlacedReview[]): readonly PlacedReview[] {
  return reviews.filter((review) => {
    const { record, commits } = review;
    if (record.survivingCriticals === 0) return false;
    if (reviews.some((other) => other.record.answers.includes(record.publication.resultDigest))) return false;
    const stillChanged = changed.flatMap((now) => record.reviewed.filter(({ path }) => path === now.path).map((read) => ({ read, now })));
    if (commits.size === 0 && !stillChanged.some(({ read, now }) => read.sha256 === now.sha256)) return false;
    const readAgain = new Set(reviews
      .filter((other) => other.record.reviewKind !== "fix" && vouches(other.record) && readsHeadBefore(review, other))
      .flatMap((other) => other.record.reviewed.map(({ path }) => path)));
    return !stillChanged.every(({ now }) => readAgain.has(now.path));
  });
}

/** The reviews at the latest head of `reviews`: the ones no other read a later head than. */
const latestOf = (reviews: readonly PlacedReview[]): readonly PlacedReview[] =>
  reviews.filter((review) => !reviews.some((other) => readsHeadBefore(review, other)));

function nextReview(standing: readonly PlacedReview[], vouching: readonly PlacedReview[]): NextReview {
  const [first, ...rest] = latestOf(standing.length > 0 ? standing : vouching);
  if (first === undefined) return { kind: "full-review" };
  const sameHead = rest.filter(({ record }) => record.headRevision === first.record.headRevision);
  return { kind: "fix-review", since: [first.record.publication, ...sameHead.map(({ record }) => record.publication)] };
}

/** Judge the change as it stands against every review placed on the branch. The order they come in does not matter. */
export function judgeBranchReview(changed: readonly ChangedFile[], placed: readonly PlacedReview[]): BranchReviewVerdict {
  if (changed.length === 0) return Object.freeze({ kind: "unchanged" });
  const reviews = [...placed].sort((left, right) => left.commits.size - right.commits.size
    || compareStrings(left.record.publication.runId, right.record.publication.runId));
  const vouching = reviews.filter(({ record }) => vouches(record));
  const wasRead = readBy(vouching.map(({ record }) => record));
  const standing = standingReviews(changed, reviews);
  const criticals = standing.map(({ record }) => ({ runId: record.publication.runId, survivingCriticals: record.survivingCriticals }));
  const unread = nonEmpty(changed.filter(({ path, sha256 }) => !wasRead(path, sha256)).map(({ path }) => path));
  if (unread !== null) return Object.freeze({ kind: "unread", paths: unread, standing: criticals, next: nextReview(standing, vouching) });
  const standingCriticals = nonEmpty(criticals);
  if (standingCriticals !== null) return Object.freeze({ kind: "criticals-stand", reviews: standingCriticals });
  return Object.freeze({ kind: "reviewed", paths: changed.length, runs: vouching.map(({ record }) => record.publication.runId) });
}

const NAMED_PATHS = 10;
const named = (paths: readonly string[]): string =>
  `${paths.slice(0, NAMED_PATHS).join(", ")}${paths.length > NAMED_PATHS ? ` and ${paths.length - NAMED_PATHS} more` : ""}`;
const describeStanding = (reviews: readonly StandingCriticals[]): string =>
  reviews.map(({ runId, survivingCriticals }) => `${runId} (${survivingCriticals})`).join(", ");
const files = (count: number): string => `${count} changed file${count === 1 ? "" : "s"}`;

/** The verdict in the operator's words, with the exact input of the review it asks for. */
export function renderBranchReview(verdict: BranchReviewVerdict): string {
  return match(verdict)
    .with({ kind: "unchanged" }, () => "Branch Review: nothing to review.")
    .with({ kind: "reviewed" }, ({ paths, runs }) => `Branch Review: reviewed. ${files(paths)}, every one read as it is now, by ${runs.join(", ")}.`)
    .with({ kind: "criticals-stand" }, ({ reviews }) =>
      `Branch Review: criticals stand in ${describeStanding(reviews)}, and nothing changed since. Repair them, then run a Fix Review.`)
    .with({ kind: "unread" }, ({ paths, standing, next }) => [
      `Branch Review: no review has read ${files(paths.length)} as ${paths.length === 1 ? "it is" : "they are"} now: ${named(paths)}.`,
      ...(standing.length === 0 ? [] : [`Criticals not yet answered: ${describeStanding(standing)}.`]),
      next.kind === "full-review"
        ? "Run a full review of the branch."
        : `Run a Fix Review: start standalone-review with ${JSON.stringify({ kind: "fix", files: null, dryRun: false, since: next.since })}`,
    ].join("\n"))
    .exhaustive();
}

/**
 * The Fix Rounds this branch already closed before a review of `head`, among
 * its records. `commits` are the branch's own commits up to that head. A round
 * over the same head is a parallel slice of this round, not an earlier one.
 */
export function earlierFixRounds(records: readonly FixRoundRecord[], head: GitSha, commits: ReadonlySet<GitSha>): readonly FixRoundRecord[] {
  return records.filter(({ headRevision }) => headRevision !== head && commits.has(headRevision));
}
