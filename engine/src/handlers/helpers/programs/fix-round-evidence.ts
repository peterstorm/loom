/**
 * The shell for `helper orchestration inspect --convergence` (loom#412). It
 * reads a branch's Fix Rounds, oldest first, as authenticated completed
 * Standalone Review Runs. It asks Git whether each round's reviewed head
 * descends from the previous one and which first-parent commits lie between
 * them, and it reads a later round's head for the pure core
 * (`core/fix-round-convergence.ts`) through a `HeadReader`: a file's bytes
 * there, and who last wrote each of its lines. The core decides which files
 * to read and blame, and turns the answers into the report.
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
  FIX_ROUND_LIMIT, assessConvergence, attributeRound, firstRoundOf, measuredFrom, parseBlamePorcelain, parseCommitListing, reviewedRoundOf,
  type AsReviewedFile, type ConvergenceReport, type HeadBytes, type HeadReader, type LaterFixRound, type ReviewedRound, type RoundIdentity, type UnreadableRound,
} from "../../../core/fix-round-convergence";
import type { GitSha } from "../../../core/git-sha";
import { failure, success, type DomainResult } from "../../../core/orchestration-contract/identity";
import type { ReviewPath } from "../../../core/review-path";
import type { StandalonePublicationReference } from "../../../core/standalone-lineage-contract";
import { projectStandaloneLineageSource } from "../../../core/standalone-review";
import { describeGitOutcome, gitCleanNegative, gitExitedWith, gitStdoutText } from "../../../utils/git-spawn-outcome";
import type { GitSpawn } from "../../../utils/git-execution-policy";
import { readAuthenticatedStandaloneRun } from "./standalone-source";
import type { ProgramParse } from "./program-result";

/** Blame porcelain repeats a header per line; a large source file's listing runs to megabytes. */
const BLAME_OUTPUT_LIMIT = 64 * 1024 * 1024;
/** A file's blob at a round's head, read whole to hash the bytes the review compared. */
const BLOB_OUTPUT_LIMIT = 64 * 1024 * 1024;
/** Commit listings, tree entries and existence checks. */
const LISTING_OUTPUT_LIMIT = 16 * 1024 * 1024;

const refused = <T>(message: string): ProgramParse<T> => ({ ok: false, message });

/** Where a round's review Run is, and the published result it must hold when a record names it. */
type RoundLocation = Readonly<{ runsRoot: string; run: string; expected: StandalonePublicationReference | null }>;

async function readRound({ runsRoot, run, expected }: RoundLocation): Promise<ProgramParse<ReviewedRound>> {
  const authenticated = await readAuthenticatedStandaloneRun(runsRoot, run);
  if (!authenticated.ok) return refused(`Fix Round ${run}: ${authenticated.message}`);
  const { done, lineage, registration } = authenticated.value;
  if (expected !== null && !canonicalStructuralEquals(lineage.publication, expected)) {
    return refused(`Fix Round ${run}: its published result is not the one the disposition chain recorded`);
  }
  const projection = projectStandaloneLineageSource(lineage, { kind: "historical-decision-unavailable" });
  if (!projection.ok) return refused(`Fix Round ${run}: ${projection.error.message}`);
  const emittedHere = (origin: (typeof projection.value.inventory)[number]["origin"]): boolean =>
    "publication" in origin && canonicalStructuralEquals(origin.publication, lineage.publication);
  const { inventory, counts } = projection.value;
  const located = (rows: typeof inventory) => rows.filter(row => emittedHere(row.origin)).map(({ finding: { file, line } }) => ({ file, line }));
  const criticals = located(inventory.filter(({ finding, state }) => finding.severity === "critical" && state === "active"));
  const round = reviewedRoundOf({
    runId: lineage.publication.runId,
    headRevision: done.authority.changedPaths.headRevision,
    scope: registration.input.kind === "fix" ? "fix" : "branch",
    snapshot: lineage.snapshot,
    criticals, inheritedCriticals: counts.survivingCritical - criticals.length,
    advisories: located(inventory.filter(({ finding }) => finding.severity === "advisory")),
  });
  return round.ok ? { ok: true, value: round.value } : refused(`Fix Round ${run}: ${describeUnreadable(round.error)}`);
}

function describeUnreadable(unreadable: UnreadableRound): string {
  switch (unreadable.kind) {
    case "head-not-a-commit": return `reviewed head ${unreadable.head} is not a commit name`;
    case "non-canonical-path": return `reviewed path ${unreadable.path} is not a canonical repository path`;
    default: {
      const unreachable: never = unreadable;
      return unreachable;
    }
  }
}

/** Git, run in the repository the rounds reviewed. */
export type RoundGit = Readonly<{ git: GitSpawn; root: string }>;

/**
 * Whether the repository at `port.root` holds the round's reviewed head, or
 * why Git could not say. One without it is another repository, or it has
 * pruned an amended commit: only the ledger can tell those apart
 * (`reviewedHeadAt`).
 */
export function observeReviewedHead(port: RoundGit, { headRevision }: RoundIdentity): ProgramParse<"held" | "absent"> {
  const outcome = port.git(["cat-file", "-e", headRevision], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (gitExitedWith(outcome, [0])) return { ok: true, value: "held" };
  return gitCleanNegative(outcome) ? { ok: true, value: "absent" } : refused(`git cat-file -e ${headRevision} ${describeGitOutcome(outcome)}`);
}

/** The refusal of a round whose reviewed head the repository does not hold: every answer about it is read there. */
export const headNotHeld = <T>({ root }: RoundGit, { runId, headRevision }: RoundIdentity): ProgramParse<T> =>
  refused(`Fix Round ${runId} reviewed ${headRevision}, which the repository at ${root} does not hold: run from the repository the rounds reviewed`);

/** Whether `head` is `previous` or comes after it, or why Git could not say. */
export function descends(port: RoundGit, previous: GitSha, head: GitSha): ProgramParse<boolean> {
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
 * A refusal Git's answer gave, already in the operator's words. The head
 * reader answers in the core's result type, so `laterRound` turns it into the
 * shell's refusal once.
 */
type GitRefusal = Readonly<{ kind: "git-refusal"; message: string }>;

const gitRefused = <T>(message: string): DomainResult<T, GitRefusal> => failure({ kind: "git-refusal", message });

/**
 * `file` in the head commit: the sha256 of its blob's bytes, or absent when
 * the head holds nothing there. A review refuses a scope path its head holds
 * as a directory or submodule, so finding one here refuses the report.
 */
function headBytes(port: RoundGit, head: GitSha, file: ReviewPath): DomainResult<HeadBytes, GitRefusal> {
  const entry = port.git(["ls-tree", "-z", "--full-tree", head, "--", file], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (!gitExitedWith(entry, [0])) return gitRefused(`git ls-tree ${head} -- ${file} ${describeGitOutcome(entry)}`);
  const listed = gitStdoutText(entry);
  if (listed === "") return success(Object.freeze({ kind: "absent" }));
  // `<mode> SP <type> SP <object> TAB <path> NUL`
  const [, type, object] = /^[0-7]{6} ([a-z]+) ([0-9a-f]+)\t/u.exec(listed) ?? [];
  if (type === undefined || object === undefined) return gitRefused(`git ls-tree ${head} -- ${file} printed an unexpected entry: ${listed.slice(0, 80)}`);
  if (type !== "blob") return gitRefused(`${head} holds a ${type}, not a file, at ${file}, which its review read as a file`);
  const blob = port.git(["cat-file", "blob", object], { cwd: port.root, maxBuffer: BLOB_OUTPUT_LIMIT });
  if (!gitExitedWith(blob, [0])) return gitRefused(`git cat-file blob ${object} (${file}) ${describeGitOutcome(blob)}`);
  return success(Object.freeze({ kind: "blob", sha256: createHash("sha256").update(blob.stdout).digest("hex") }));
}

/** Who last wrote each line of `file` in the head commit, line 1 first. */
function blameLines(port: RoundGit, head: GitSha, file: AsReviewedFile): DomainResult<readonly GitSha[], GitRefusal> {
  const blamed = port.git(["blame", "--porcelain", head, "--", file], { cwd: port.root, maxBuffer: BLAME_OUTPUT_LIMIT });
  if (!gitExitedWith(blamed, [0])) return gitRefused(`git blame ${head} -- ${file} ${describeGitOutcome(blamed)}`);
  const lines = parseBlamePorcelain(gitStdoutText(blamed));
  return lines.ok ? success(lines.value) : gitRefused(`${file}: ${lines.error.detail}`);
}

/** The core's view of `head`: each answer read from Git in the rounds' repository. */
const headReader = (port: RoundGit, head: GitSha): HeadReader<GitRefusal> => Object.freeze({
  bytes: file => headBytes(port, head, file),
  blame: file => blameLines(port, head, file),
});

/** `round`, attributed after the rounds before it, `previous` the latest of them. */
function laterRound(port: RoundGit, earlier: NonEmpty<ReviewedRound>, previous: ReviewedRound, round: ReviewedRound): ProgramParse<LaterFixRound> {
  const { runId, headRevision } = round;
  const ordered = descends(port, previous.headRevision, headRevision);
  if (!ordered.ok) return ordered;
  if (!ordered.value) {
    return refused(`Fix Round ${runId} reviewed ${headRevision}, which does not descend from ${previous.headRevision}, `
      + `the head Fix Round ${previous.runId} reviewed: name the rounds of one branch, oldest first`);
  }
  const writtenSincePrevious = firstParentCommitsBetween(port, measuredFrom(earlier, round).headRevision, headRevision);
  if (!writtenSincePrevious.ok) return writtenSincePrevious;
  const attributed = attributeRound(round, writtenSincePrevious.value, headReader(port, headRevision));
  if (attributed.ok) return { ok: true, value: attributed.value };
  const { error } = attributed;
  return refused(error.kind === "git-refusal" ? error.message
    : `Fix Round ${runId}: a Finding names ${error.file}, which the review recorded no bytes for`);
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
      const head = observeReviewedHead(port, round);
      if (!head.ok) return head;
      if (head.value === "absent") return headNotHeld(port, round);
    }
  }
  const later: LaterFixRound[] = [];
  for (const [index, round] of rest.entries()) {
    const attributed = laterRound(port, [first, ...rest.slice(0, index)], rounds[index], round);
    if (!attributed.ok) return attributed;
    later.push(attributed.value);
  }
  return { ok: true, value: assessConvergence({ first: firstRoundOf(first), later }) };
}
