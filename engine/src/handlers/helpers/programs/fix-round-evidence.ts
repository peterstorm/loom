/**
 * The shell for `helper orchestration inspect --convergence` (loom#412). It
 * reads a branch's Fix Rounds, oldest first, as authenticated completed
 * Standalone Review Runs. It asks Git whether each round's reviewed head
 * descends from the previous one, which first-parent commits lie between
 * them, whether the review read the head's bytes of each file a later round's
 * advisories name, and if so who last wrote each such line. The pure core
 * (`core/fix-round-convergence.ts`) turns those answers into the report.
 *
 * Read-only: nothing is written, and no Run is registered or advanced. The
 * standalone disposition reads the same report over the rounds its records
 * chain (`readRecordedFixRoundConvergence`) when it publishes.
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { canonicalStructuralEquals, type NonEmpty } from "../../../core/orchestration-contract";
import { mapNonEmpty } from "../../../core/orchestration-contract/identity";
import {
  FIX_ROUND_LIMIT, advisoryLocation, assessConvergence, attributeAdvisories, compareWithHead, parseBlamePorcelain, parseCommitListing, recordedFilesToBlame,
  type AdvisoryLocation, type ConvergenceReport, type FileBlame, type HeadBytes, type LaterFixRound, type ReviewedBytes, type RoundReview,
} from "../../../core/fix-round-convergence";
import { parseGitSha, type GitSha } from "../../../core/git-sha";
import { parseReviewPath, type ReviewPath } from "../../../core/review-path";
import type { StandalonePublicationReference } from "../../../core/standalone-lineage-contract";
import { projectStandaloneLineageSource } from "../../../core/standalone-review";
import { describeGitOutcome, gitCleanNegative, gitExitedWith, gitStdoutText } from "../../../utils/git-spawn-outcome";
import type { GitSpawn } from "../../../utils/git-execution-policy";
import { readAuthenticatedStandaloneRun } from "./standalone-source";
import type { ProgramParse } from "./program-result";

/** Blame porcelain repeats a header per line; a large source file's listing runs to megabytes. */
const BLAME_OUTPUT_LIMIT = 64 * 1024 * 1024;
const LISTING_OUTPUT_LIMIT = 16 * 1024 * 1024;

type ReviewedRound = Readonly<{
  review: RoundReview;
  /** The bytes the review recorded for each scope path. */
  reviewed: ReadonlyMap<ReviewPath, ReviewedBytes>;
  /** The advisories this round's own roster emitted; inherited ones belong to their own round. */
  advisories: readonly AdvisoryLocation[];
}>;

const refused = <T>(message: string): ProgramParse<T> => ({ ok: false, message });

/** Where a round's review Run is, and the published result it must hold when a record names it. */
type RoundLocation = Readonly<{ runsRoot: string; run: string; expected: StandalonePublicationReference | null }>;

async function readRound({ runsRoot, run, expected }: RoundLocation): Promise<ProgramParse<ReviewedRound>> {
  const authenticated = await readAuthenticatedStandaloneRun(runsRoot, run);
  if (!authenticated.ok) return refused(`Fix Round ${run}: ${authenticated.message}`);
  const { done, lineage } = authenticated.value;
  if (expected !== null && !canonicalStructuralEquals(lineage.publication, expected)) {
    return refused(`Fix Round ${run}: its published result is not the one the disposition chain recorded`);
  }
  const projection = projectStandaloneLineageSource(lineage, { kind: "historical-decision-unavailable" });
  if (!projection.ok) return refused(`Fix Round ${run}: ${projection.error.message}`);
  const emittedHere = (origin: (typeof projection.value.inventory)[number]["origin"]): boolean =>
    "publication" in origin && canonicalStructuralEquals(origin.publication, lineage.publication);
  const { headRevision: recordedHead } = done.authority.changedPaths;
  const headRevision = parseGitSha(recordedHead);
  if (headRevision === null) return refused(`Fix Round ${run}: reviewed head ${recordedHead} is not a commit name`);
  const reviewed = new Map<ReviewPath, ReviewedBytes>();
  for (const row of lineage.snapshot) {
    const path = parseReviewPath(row.path);
    if (!path.ok) return refused(`Fix Round ${run}: reviewed path ${row.path} is not a canonical repository path`);
    reviewed.set(path.value, row.kind === "present" ? Object.freeze({ kind: "present", sha256: row.digest })
      : Object.freeze({ kind: row.kind === "absent" ? "absent" : "unknown" }));
  }
  return { ok: true, value: Object.freeze({
    review: Object.freeze({ runId: lineage.publication.runId, headRevision, survivingCriticals: projection.value.counts.survivingCritical }),
    reviewed,
    advisories: Object.freeze(projection.value.inventory
      .filter(row => row.finding.severity === "advisory" && emittedHere(row.origin))
      .map(({ finding }) => advisoryLocation(finding.file, finding.line))),
  }) };
}

/** Git, run in the repository the rounds reviewed. */
export type RoundGit = Readonly<{ git: GitSpawn; root: string }>;

/**
 * Whether the repository at `port.root` holds `head`. Every later answer is
 * read in that repository, so a round whose head it lacks was reviewed
 * elsewhere: run from the repository the rounds reviewed.
 */
function holds(port: RoundGit, round: RoundReview): ProgramParse<true> {
  const outcome = port.git(["cat-file", "-e", round.headRevision], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (gitExitedWith(outcome, [0])) return { ok: true, value: true };
  if (gitCleanNegative(outcome)) {
    return refused(`Fix Round ${round.runId} reviewed ${round.headRevision}, which the repository at ${port.root} does not hold: `
      + "run from the repository the rounds reviewed");
  }
  return refused(`git cat-file -e ${round.headRevision} ${describeGitOutcome(outcome)}`);
}

function descends(port: RoundGit, previous: GitSha, head: GitSha): ProgramParse<boolean> {
  const outcome = port.git(["merge-base", "--is-ancestor", previous, head], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (gitExitedWith(outcome, [0])) return { ok: true, value: true };
  if (gitCleanNegative(outcome)) return { ok: true, value: false };
  return refused(`git merge-base --is-ancestor ${previous} ${head} ${describeGitOutcome(outcome)}`);
}

function firstParentCommitsBetween(port: RoundGit, previous: GitSha, head: GitSha): ProgramParse<ReadonlySet<GitSha>> {
  const outcome = port.git(["rev-list", "--first-parent", `${previous}..${head}`], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (!gitExitedWith(outcome, [0])) return refused(`git rev-list --first-parent ${previous}..${head} ${describeGitOutcome(outcome)}`);
  const listing = parseCommitListing(gitStdoutText(outcome));
  return listing.ok ? { ok: true, value: listing.value } : refused(listing.error.detail);
}

/**
 * `file` in the head commit: the sha256 of its blob's bytes, or absent when
 * the head holds nothing there. A review refuses a scope path its head holds
 * as a directory or submodule, so finding one here refuses the report.
 */
function headBytes(port: RoundGit, head: GitSha, file: ReviewPath): ProgramParse<HeadBytes> {
  const entry = port.git(["ls-tree", "-z", "--full-tree", head, "--", file], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (!gitExitedWith(entry, [0])) return refused(`git ls-tree ${head} -- ${file} ${describeGitOutcome(entry)}`);
  const listed = gitStdoutText(entry);
  if (listed === "") return { ok: true, value: Object.freeze({ kind: "absent" }) };
  // `<mode> SP <type> SP <object> TAB <path> NUL`
  const [, type, object] = /^[0-7]{6} ([a-z]+) ([0-9a-f]+)\t/u.exec(listed) ?? [];
  if (type === undefined || object === undefined) return refused(`git ls-tree ${head} -- ${file} printed an unexpected entry: ${listed.slice(0, 80)}`);
  if (type !== "blob") return refused(`${head} holds a ${type}, not a file, at ${file}, which its review read as a file`);
  const blob = port.git(["cat-file", "blob", object], { cwd: port.root, maxBuffer: BLAME_OUTPUT_LIMIT });
  if (!gitExitedWith(blob, [0])) return refused(`git cat-file blob ${object} (${file}) ${describeGitOutcome(blob)}`);
  return { ok: true, value: Object.freeze({ kind: "blob", sha256: createHash("sha256").update(blob.stdout).digest("hex") }) };
}

function blameAt(port: RoundGit, head: GitSha, file: ReviewPath, reviewed: ReviewedBytes): ProgramParse<FileBlame> {
  const atHead = headBytes(port, head, file);
  if (!atHead.ok) return atHead;
  const comparison = compareWithHead(reviewed, atHead.value);
  if (comparison !== "as-reviewed") return { ok: true, value: Object.freeze({ kind: comparison }) };
  const blamed = port.git(["blame", "--porcelain", head, "--", file], { cwd: port.root, maxBuffer: BLAME_OUTPUT_LIMIT });
  if (!gitExitedWith(blamed, [0])) return refused(`git blame ${head} -- ${file} ${describeGitOutcome(blamed)}`);
  const lines = parseBlamePorcelain(gitStdoutText(blamed));
  return lines.ok ? { ok: true, value: Object.freeze({ kind: "present", lines: lines.value }) } : refused(`${file}: ${lines.error.detail}`);
}

function laterRound(port: RoundGit, previous: ReviewedRound, round: ReviewedRound): ProgramParse<LaterFixRound> {
  const { headRevision } = round.review;
  const ordered = descends(port, previous.review.headRevision, headRevision);
  if (!ordered.ok) return ordered;
  if (!ordered.value) {
    return refused(`Fix Round ${round.review.runId} reviewed ${headRevision}, which does not descend from ${previous.review.headRevision}, `
      + `the head Fix Round ${previous.review.runId} reviewed: name the rounds of one branch, oldest first`);
  }
  const writtenSincePrevious = firstParentCommitsBetween(port, previous.review.headRevision, headRevision);
  if (!writtenSincePrevious.ok) return writtenSincePrevious;
  const recorded = recordedFilesToBlame(round.advisories, round.reviewed);
  if (!recorded.ok) return refused(`Fix Round ${round.review.runId}: an advisory names ${recorded.error.file}, which the review recorded no bytes for`);
  const blame = new Map<ReviewPath, FileBlame>();
  for (const { file, reviewed } of recorded.value) {
    const blamed = blameAt(port, headRevision, file, reviewed);
    if (!blamed.ok) return blamed;
    blame.set(file, blamed.value);
  }
  const attributed = attributeAdvisories(round.advisories, { writtenSincePrevious: writtenSincePrevious.value, blame });
  return attributed.ok
    ? { ok: true, value: Object.freeze({ ...round.review, advisories: attributed.value }) }
    : refused(`Fix Round ${round.review.runId}: ${attributed.error.file} was never blamed`);
}

/** The convergence report of `runs`, a branch's Fix Rounds oldest first, each a completed Standalone Review Run under `runsRoot`. */
export async function readFixRoundConvergence(runsRoot: string, runs: NonEmpty<string>, port: RoundGit): Promise<ProgramParse<ConvergenceReport>> {
  const repeated = runs.find((run, index) => runs.indexOf(run) !== index);
  if (repeated !== undefined) return refused(`Fix Round ${repeated} is named twice; name each round once, oldest first`);
  return convergenceOf(mapNonEmpty(runs, run => Object.freeze({ runsRoot, run, expected: null })), port);
}

/**
 * The convergence report of the rounds a disposition chain recorded, oldest
 * first: each round is the exact published result its reference names.
 */
export async function readRecordedFixRoundConvergence(rounds: NonEmpty<StandalonePublicationReference>, port: RoundGit,
): Promise<ProgramParse<ConvergenceReport>> {
  const repeated = rounds.find((round, index) => rounds.findIndex(other => other.locator === round.locator) !== index);
  if (repeated !== undefined) return refused(`Fix Round ${repeated.runId} appears twice in the disposition chain`);
  return convergenceOf(mapNonEmpty(rounds, round => Object.freeze({ runsRoot: dirname(round.locator), run: round.locator, expected: round })), port);
}

async function convergenceOf(locations: NonEmpty<RoundLocation>, port: RoundGit): Promise<ProgramParse<ConvergenceReport>> {
  if (locations.length > FIX_ROUND_LIMIT) return refused(`a convergence report covers at most ${FIX_ROUND_LIMIT} Fix Rounds; ${locations.length} were named`);
  const rounds: ReviewedRound[] = [];
  for (const location of locations) {
    const round = await readRound(location);
    if (!round.ok) return round;
    rounds.push(round.value);
  }
  const [first, ...rest] = rounds;
  // A first round alone asks Git nothing; once Git attributes, it must be the rounds' own repository.
  if (rest.length > 0) {
    for (const round of rounds) {
      const held = holds(port, round.review);
      if (!held.ok) return held;
    }
  }
  const later: LaterFixRound[] = [];
  for (const [index, round] of rest.entries()) {
    const attributed = laterRound(port, rounds[index], round);
    if (!attributed.ok) return attributed;
    later.push(attributed.value);
  }
  return { ok: true, value: assessConvergence({ first: Object.freeze({ ...first.review, advisories: first.advisories.length }), later }) };
}
