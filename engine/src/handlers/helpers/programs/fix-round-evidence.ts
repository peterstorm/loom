/**
 * The shell for `helper orchestration inspect --convergence` (loom#412). It
 * reads a branch's Fix Rounds, oldest first, as authenticated completed
 * Standalone Review Runs. It asks Git whether each round's reviewed head
 * descends from the previous one, which first-parent commits lie between
 * them, and who last wrote each line a later round's advisories name. The
 * pure core (`core/fix-round-convergence.ts`) turns those answers into the
 * report.
 *
 * Read-only: nothing is written, and no Run is registered or advanced.
 */
import { canonicalStructuralEquals, type NonEmpty } from "../../../core/orchestration-contract";
import {
  advisoryLocation, assessConvergence, attributeAdvisories, filesToBlame, parseBlamePorcelain, parseCommitListing,
  type AdvisoryLocation, type CommitName, type ConvergenceReport, type FileBlame, type LaterFixRound, type RoundReview,
} from "../../../core/fix-round-convergence";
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
  uncommitted: ReadonlySet<string>;
  /** The advisories this round's own roster emitted; inherited ones belong to their own round. */
  advisories: readonly AdvisoryLocation[];
}>;

const refused = <T>(message: string): ProgramParse<T> => ({ ok: false, message });

async function readRound(runsRoot: string, run: string): Promise<ProgramParse<ReviewedRound>> {
  const authenticated = await readAuthenticatedStandaloneRun(runsRoot, run);
  if (!authenticated.ok) return refused(`Fix Round ${run}: ${authenticated.message}`);
  const { done, lineage } = authenticated.value;
  const projection = projectStandaloneLineageSource(lineage, { kind: "historical-decision-unavailable" });
  if (!projection.ok) return refused(`Fix Round ${run}: ${projection.error.message}`);
  const emittedHere = (origin: (typeof projection.value.inventory)[number]["origin"]): boolean =>
    "publication" in origin && canonicalStructuralEquals(origin.publication, lineage.publication);
  const { changedPaths } = done.authority;
  return { ok: true, value: Object.freeze({
    review: Object.freeze({ runId: lineage.publication.runId, headRevision: changedPaths.headRevision,
      survivingCriticals: projection.value.counts.survivingCritical }),
    uncommitted: new Set<string>([...changedPaths.staged, ...changedPaths.unstaged]),
    advisories: Object.freeze(projection.value.inventory
      .filter(row => row.finding.severity === "advisory" && emittedHere(row.origin))
      .map(({ finding }) => advisoryLocation(finding.file, finding.line))),
  }) };
}

/** Git, run in the repository the rounds reviewed. */
type RoundGit = Readonly<{ git: GitSpawn; root: string }>;

function descends(port: RoundGit, previous: string, head: string): ProgramParse<boolean> {
  const outcome = port.git(["merge-base", "--is-ancestor", previous, head], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (gitExitedWith(outcome, [0])) return { ok: true, value: true };
  if (gitCleanNegative(outcome)) return { ok: true, value: false };
  return refused(`git merge-base --is-ancestor ${previous} ${head} ${describeGitOutcome(outcome)}`);
}

function firstParentCommitsBetween(port: RoundGit, previous: string, head: string): ProgramParse<ReadonlySet<CommitName>> {
  const outcome = port.git(["rev-list", "--first-parent", `${previous}..${head}`], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (!gitExitedWith(outcome, [0])) return refused(`git rev-list --first-parent ${previous}..${head} ${describeGitOutcome(outcome)}`);
  const listing = parseCommitListing(gitStdoutText(outcome));
  return listing.ok ? { ok: true, value: listing.value } : refused(listing.error.detail);
}

function blameAt(port: RoundGit, head: string, file: string): ProgramParse<FileBlame> {
  const entry = port.git(["ls-tree", "-z", "--full-tree", head, "--", file], { cwd: port.root, maxBuffer: LISTING_OUTPUT_LIMIT });
  if (!gitExitedWith(entry, [0])) return refused(`git ls-tree ${head} -- ${file} ${describeGitOutcome(entry)}`);
  // `<mode> SP <type> SP <object> TAB <path> NUL`: only a file is blamed; a directory or submodule is not one.
  if (gitStdoutText(entry).split(" ")[1] !== "blob") return { ok: true, value: Object.freeze({ kind: "absent" }) };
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
  const blame = new Map<string, FileBlame>();
  for (const file of filesToBlame(round.advisories, round.uncommitted)) {
    const blamed = blameAt(port, headRevision, file);
    if (!blamed.ok) return blamed;
    blame.set(file, blamed.value);
  }
  const attributed = attributeAdvisories(round.advisories, { uncommitted: round.uncommitted, writtenSincePrevious: writtenSincePrevious.value, blame });
  return attributed.ok
    ? { ok: true, value: Object.freeze({ ...round.review, advisories: attributed.value }) }
    : refused(`Fix Round ${round.review.runId}: ${attributed.error.file} was never blamed`);
}

/** The convergence report of `runs`, a branch's Fix Rounds oldest first, each a completed Standalone Review Run under `runsRoot`. */
export async function readFixRoundConvergence(runsRoot: string, runs: NonEmpty<string>, port: RoundGit): Promise<ProgramParse<ConvergenceReport>> {
  const repeated = runs.find((run, index) => runs.indexOf(run) !== index);
  if (repeated !== undefined) return refused(`Fix Round ${repeated} is named twice; name each round once, oldest first`);
  const rounds: ReviewedRound[] = [];
  for (const run of runs) {
    const round = await readRound(runsRoot, run);
    if (!round.ok) return round;
    rounds.push(round.value);
  }
  const [first, ...rest] = rounds;
  const later: LaterFixRound[] = [];
  for (const [index, round] of rest.entries()) {
    const attributed = laterRound(port, rounds[index], round);
    if (!attributed.ok) return attributed;
    later.push(attributed.value);
  }
  return { ok: true, value: assessConvergence({ first: Object.freeze({ ...first.review, advisories: first.advisories.length }), later }) };
}
