/**
 * Whether successive Fix Rounds on one branch still converge (loom#412).
 *
 * A Fix Round is one `/review-and-fix` pass: a Standalone Review of the
 * branch, then the fixes that follow it. Rounds on one branch tend to stop
 * converging. Each roster finds about as many advisories as the last, mostly
 * on lines the previous round's own fixes wrote. This module turns a branch's
 * ordered rounds into the numbers that show that: surviving criticals, the
 * advisory trend, and the share of each later round's advisories that are
 * Self-Inflicted. It then applies the Noise Floor stop rule to the latest
 * round.
 *
 * Pure: the shell reads the review Runs and asks Git, and passes the answers in.
 */
import { parseGitSha, type GitSha } from "./git-sha";
import { canonicalStructuralEquals, failure, nonEmptyOf, SAFE_AUTHORITY_ID, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { parseReviewPath, type ReviewPath } from "./review-path";

export type GitOutputError = Readonly<{ kind: "malformed-git-output"; command: "blame" | "rev-list"; detail: string }>;

/**
 * `git rev-list` output (one commit name per line) as the set it names. A
 * line that is not a commit name refuses the whole listing.
 */
export function parseCommitListing(text: string): DomainResult<ReadonlySet<GitSha>, GitOutputError> {
  const names = new Set<GitSha>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const name = parseGitSha(line);
    if (name === null) return failure({ kind: "malformed-git-output", command: "rev-list", detail: `not a commit name: ${line.slice(0, 80)}` });
    names.add(name);
  }
  return success(names);
}

const BLAME_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) [1-9][0-9]* ([1-9][0-9]*)(?: [1-9][0-9]*)?$/u;

/**
 * `git blame --porcelain` output as the commit that last wrote each line,
 * line 1 first. Every line's entry opens with a header naming the commit and
 * the line's original and final numbers. Metadata may follow it (only the
 * first time a commit appears), and the entry closes with the line's
 * tab-prefixed content. The final numbers must run 1, 2, 3, … with no gap;
 * anything else refuses, so a misread never shifts a line onto another commit.
 */
export function parseBlamePorcelain(text: string): DomainResult<readonly GitSha[], GitOutputError> {
  const lines: GitSha[] = [];
  const refuse = (detail: string) => failure<readonly GitSha[], GitOutputError>({ kind: "malformed-git-output", command: "blame", detail });
  let expectingHeader = true;
  const rows = text === "" ? [] : text.replace(/\n$/u, "").split("\n");
  for (const row of rows) {
    if (expectingHeader) {
      const header = BLAME_HEADER.exec(row);
      if (header === null) return refuse(`expected a line header, found: ${row.slice(0, 80)}`);
      if (Number(header[2]) !== lines.length + 1) return refuse(`line ${header[2]} follows line ${lines.length}`);
      lines.push(header[1] as GitSha);
      expectingHeader = false;
    } else if (row.startsWith("\t")) {
      expectingHeader = true;
    }
  }
  return expectingHeader ? success(Object.freeze(lines)) : refuse("the last line entry has no content row");
}

/** The bytes a round's review recorded for one scope path: their sha256, no file, or not recorded. */
export type ReviewedBytes =
  | Readonly<{ kind: "present"; sha256: string }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unknown" }>;

/** The same path in the round's reviewed head commit: a file with these bytes, or none. */
export type HeadBytes = Readonly<{ kind: "blob"; sha256: string }> | Readonly<{ kind: "absent" }>;

/**
 * Whether the review read the head commit's bytes. Only then does blaming the
 * head say who wrote the line the review saw. `not-as-reviewed` covers an edit
 * that was staged, unstaged or untracked at review, and a recording the review
 * did not make. `absent` means neither side held a file.
 */
export type HeadComparison = "as-reviewed" | "not-as-reviewed" | "absent";

export function compareWithHead(reviewed: ReviewedBytes, head: HeadBytes): HeadComparison {
  if (head.kind === "absent") return reviewed.kind === "present" ? "not-as-reviewed" : "absent";
  return reviewed.kind === "present" && reviewed.sha256 === head.sha256 ? "as-reviewed" : "not-as-reviewed";
}

/** One advisory file at a round's reviewed head: blamed when the review read those bytes. */
export type FileBlame =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "not-as-reviewed" }>
  | Readonly<{ kind: "present"; lines: readonly GitSha[] }>;

/** Where an advisory points, when it names a canonical repository path and a line. */
export type AdvisoryLocation = Readonly<{ file: ReviewPath | null; line: number | null }>;

/**
 * A Finding's location hint as an advisory location. A reviewer's file hint
 * that is not a canonical repository-relative path names nothing Git can
 * blame, so it reads as no file.
 */
export const advisoryLocation = (file: string | null, line: number | null): AdvisoryLocation => {
  const parsed = file === null ? null : parseReviewPath(file);
  return Object.freeze({ file: parsed !== null && parsed.ok ? parsed.value : null, line });
};

/**
 * What the shell observed about one round beyond its own review. The round's
 * head is a descendant of the previous round's head; `writtenSincePrevious`
 * holds the first-parent commits between the two, and `blame` the files named
 * by `filesToBlame`.
 */
export type RoundAncestry = Readonly<{
  writtenSincePrevious: ReadonlySet<GitSha>;
  blame: ReadonlyMap<ReviewPath, FileBlame>;
}>;

/**
 * `no-location`: the Finding names no line, or no canonical repository path.
 * `uncommitted-at-review`: the review read bytes the head commit does not
 * hold (`HeadComparison` `not-as-reviewed`).
 */
export type UntraceableCause = "no-location" | "uncommitted-at-review" | "absent-at-head" | "past-end-of-file";

/**
 * Who last wrote an advisory's line. `self-inflicted` means a first-parent
 * commit after the previous round's reviewed head, which is the previous
 * round's fixes, together with any merge made to land them.
 */
export type AdvisoryAttribution =
  | Readonly<{ kind: "self-inflicted"; commit: GitSha }>
  | Readonly<{ kind: "earlier"; commit: GitSha }>
  | Readonly<{ kind: "untraceable"; cause: UntraceableCause }>;

/** The files the shell must look up at a round's head: each one an advisory location names, once, in order. */
export function filesToBlame(advisories: readonly AdvisoryLocation[]): readonly ReviewPath[] {
  return Object.freeze([...new Set(advisories.flatMap(({ file, line }) => file !== null && line !== null ? [file] : []))]);
}

/** An advisory names a file the review recorded no bytes for. Admission keeps Findings in scope, so this is a broken review, never an edit. */
export type UnrecordedFile = Readonly<{ kind: "unrecorded-file"; file: ReviewPath }>;

/** Each file `filesToBlame` names, with the bytes the review recorded for it. Refuses a file with no recording. */
export function recordedFilesToBlame(advisories: readonly AdvisoryLocation[], reviewed: ReadonlyMap<ReviewPath, ReviewedBytes>,
): DomainResult<readonly Readonly<{ file: ReviewPath; reviewed: ReviewedBytes }>[], UnrecordedFile> {
  const recorded: Readonly<{ file: ReviewPath; reviewed: ReviewedBytes }>[] = [];
  for (const file of filesToBlame(advisories)) {
    const bytes = reviewed.get(file);
    if (bytes === undefined) return failure({ kind: "unrecorded-file", file });
    recorded.push(Object.freeze({ file, reviewed: bytes }));
  }
  return success(Object.freeze(recorded));
}

export type UnblamedFile = Readonly<{ kind: "unblamed-file"; file: ReviewPath }>;

const untraceable = (cause: UntraceableCause): AdvisoryAttribution => Object.freeze({ kind: "untraceable", cause });

function attributionOf({ file, line }: AdvisoryLocation, ancestry: RoundAncestry): AdvisoryAttribution | UnblamedFile {
  if (file === null || line === null) return untraceable("no-location");
  const blame = ancestry.blame.get(file);
  if (blame === undefined) return Object.freeze({ kind: "unblamed-file", file });
  if (blame.kind === "absent") return untraceable("absent-at-head");
  if (blame.kind === "not-as-reviewed") return untraceable("uncommitted-at-review");
  const commit = blame.lines[line - 1];
  if (commit === undefined) return untraceable("past-end-of-file");
  return Object.freeze({ kind: ancestry.writtenSincePrevious.has(commit) ? "self-inflicted" : "earlier", commit });
}

/** Attribute every advisory of one round. Refuses when a file `filesToBlame` named was never blamed. */
export function attributeAdvisories(advisories: readonly AdvisoryLocation[], ancestry: RoundAncestry,
): DomainResult<readonly AdvisoryAttribution[], UnblamedFile> {
  const attributions: AdvisoryAttribution[] = [];
  for (const advisory of advisories) {
    const attribution = attributionOf(advisory, ancestry);
    if (attribution.kind === "unblamed-file") return failure(attribution);
    attributions.push(attribution);
  }
  return success(Object.freeze(attributions));
}

/** What every round reports about its own review. */
export type RoundReview = Readonly<{
  runId: string;
  headRevision: GitSha;
  /** Active critical Findings after the Refutation Panel, inherited ones included. */
  survivingCriticals: number;
}>;

/** The first round has nothing earlier to attribute its advisories to. */
export type FirstFixRound = RoundReview & Readonly<{ advisories: number }>;
export type LaterFixRound = RoundReview & Readonly<{ advisories: readonly AdvisoryAttribution[] }>;
/** A branch's Fix Rounds, oldest first. */
export type FixRounds = Readonly<{ first: FirstFixRound; later: readonly LaterFixRound[] }>;

export type AdvisoryTrend = "falling" | "flat" | "rising";
/** Self-inflicted advisories over traceable ones (self-inflicted plus earlier). */
export type SelfInflictedShare = Readonly<{ selfInflicted: number; traceable: number; percent: number }>;
/** How many of a later round's advisories each attribution holds. */
export type AttributionCounts = Readonly<{ selfInflicted: number; earlier: number; untraceable: number }>;

export type FirstRoundReport = RoundReview & Readonly<{ kind: "first"; round: 1; advisories: number }>;
export type LaterRoundReport = RoundReview & Readonly<{
  kind: "later"; round: number; advisories: number; trend: AdvisoryTrend;
  attribution: AttributionCounts;
  /** Null when no advisory of the round could be traced. */
  selfInflictedShare: SelfInflictedShare | null;
}>;
export type FixRoundReport = FirstRoundReport | LaterRoundReport;

export type NoiseFloorReason = "advisories-not-falling" | "mostly-self-inflicted";

/**
 * Why to keep going. `falling-untraced`: the advisories fell, but none of the
 * round's advisories could be traced, so how many are self-inflicted is
 * unknown.
 */
export type ContinueReason = "surviving-criticals" | "first-round" | "converging" | "falling-untraced";

/** Stop or continue; a stop names every Noise Floor condition that held. */
export type ConvergenceRecommendation =
  | Readonly<{ kind: "continue"; reason: ContinueReason }>
  | Readonly<{ kind: "stop-noise-floor"; reasons: NonEmpty<NoiseFloorReason> }>;

/**
 * How the latest round's advisories are decided by default: on their merit in
 * a first round or while a critical survives, and `deferred` in a later round
 * with none (loom#412). An advisory a later round defers is accepted only on
 * the operator's explicit word.
 */
export type AdvisoryDefault = "triage-on-merit" | "deferred";

/**
 * The recommendation and the advisory default, judged together on the latest
 * round. Each recommendation fixes its default, so no other pairing can be
 * written.
 */
export type ConvergenceVerdict =
  | Readonly<{
    recommendation: Readonly<{ kind: "continue"; reason: "surviving-criticals" | "first-round" }>;
    advisoryDefault: "triage-on-merit";
  }>
  | Readonly<{
    recommendation:
      | Readonly<{ kind: "continue"; reason: "converging" | "falling-untraced" }>
      | Readonly<{ kind: "stop-noise-floor"; reasons: NonEmpty<NoiseFloorReason> }>;
    advisoryDefault: "deferred";
  }>;

export type ConvergenceReport = Readonly<{
  schemaVersion: 1;
  kind: "fix-round-convergence";
  /** One report per round, oldest first: the first round, then every later one. */
  rounds: readonly [FirstRoundReport, ...LaterRoundReport[]];
  /** Every round and the verdict in one line, for the operator. */
  summary: string;
}> & ConvergenceVerdict;

function trendOf(previous: number, current: number): AdvisoryTrend {
  if (current < previous) return "falling";
  return current === previous ? "flat" : "rising";
}

/** Strictly more than half of the traceable advisories (loom#412's starting threshold). */
const mostlySelfInflicted = (share: SelfInflictedShare): boolean => 2 * share.selfInflicted > share.traceable;

/** A later round as the report needs it: its review, and how many advisories each attribution holds. */
type CountedRound = RoundReview & Readonly<{ attribution: AttributionCounts }>;

function countAttributions({ advisories, ...review }: LaterFixRound): CountedRound {
  const count = (kind: AdvisoryAttribution["kind"]) => advisories.filter(attribution => attribution.kind === kind).length;
  return Object.freeze({ ...review,
    attribution: Object.freeze({ selfInflicted: count("self-inflicted"), earlier: count("earlier"), untraceable: count("untraceable") }) });
}

function laterReport(round: CountedRound, number: number, previousAdvisories: number): LaterRoundReport {
  const { attribution } = round;
  const advisories = attribution.selfInflicted + attribution.earlier + attribution.untraceable;
  const traceable = attribution.selfInflicted + attribution.earlier;
  return Object.freeze({
    kind: "later", round: number, runId: round.runId, headRevision: round.headRevision,
    survivingCriticals: round.survivingCriticals, advisories,
    trend: trendOf(previousAdvisories, advisories), attribution,
    selfInflictedShare: traceable === 0 ? null
      : Object.freeze({ selfInflicted: attribution.selfInflicted, traceable, percent: Math.round(100 * attribution.selfInflicted / traceable) }),
  });
}

function judge(latest: FixRoundReport): ConvergenceVerdict {
  const onMerit = (reason: "surviving-criticals" | "first-round"): ConvergenceVerdict =>
    Object.freeze({ recommendation: Object.freeze({ kind: "continue", reason }), advisoryDefault: "triage-on-merit" });
  if (latest.survivingCriticals > 0) return onMerit("surviving-criticals");
  if (latest.kind === "first") return onMerit("first-round");
  const share = latest.selfInflictedShare;
  const reasons: NoiseFloorReason[] = [
    ...(latest.trend === "falling" ? [] : ["advisories-not-falling" as const]),
    ...(share !== null && mostlySelfInflicted(share) ? ["mostly-self-inflicted" as const] : []),
  ];
  const [first, ...rest] = reasons;
  const recommendation = first !== undefined
    ? Object.freeze({ kind: "stop-noise-floor" as const, reasons: nonEmptyOf(first, ...rest) })
    : Object.freeze({ kind: "continue" as const, reason: share === null ? "falling-untraced" as const : "converging" as const });
  return Object.freeze({ recommendation, advisoryDefault: "deferred" });
}

const counted = (count: number, singular: string, plural: string): string => `${count} ${count === 1 ? singular : plural}`;

function describeFirst(report: FixRoundReport): string {
  return `round ${report.round}: ${counted(report.survivingCriticals, "surviving critical", "surviving criticals")}, `
    + counted(report.advisories, "advisory", "advisories");
}

/**
 * The round's self-inflicted share, and how much of the round it covers: the
 * untraceable advisories are named, and called `mostly unmeasured` when they
 * outnumber the traceable ones the share was taken over.
 */
function describeShare({ selfInflictedShare: share, attribution: { untraceable } }: LaterRoundReport): string {
  if (share === null) return "none traceable";
  const measured = `${share.selfInflicted} of ${share.traceable} traceable self-inflicted (${share.percent}%)`;
  if (untraceable === 0) return measured;
  return `${measured}, ${untraceable} untraceable${untraceable > share.traceable ? ": mostly unmeasured" : ""}`;
}

function describeLater(report: LaterRoundReport, previousAdvisories: number): string {
  return `${describeFirst(report)} (${report.trend} from ${previousAdvisories}), ${describeShare(report)}`;
}

/**
 * Why to continue, in the summary's words. A total record over the reasons, so a
 * new reason fails to compile until it is worded. Not `ts-pattern`: the stored
 * report is parsed inside the audited reviewer runtime closure, which grants no
 * such package (ADR-0158).
 */
const CONTINUE_REASONS: Readonly<Record<ContinueReason, string>> = {
  "surviving-criticals": "a critical survives",
  "first-round": "first round",
  converging: "advisories are falling and at most half are self-inflicted",
  "falling-untraced": "advisories are falling, but none could be traced to a commit",
};

function describeRecommendation(recommendation: ConvergenceRecommendation): string {
  return recommendation.kind === "continue"
    ? `continue: ${CONTINUE_REASONS[recommendation.reason]}`
    : `stop: noise floor (${recommendation.reasons.join(", ")})`;
}

/** The convergence report of a branch's Fix Rounds, judged on the latest round. */
export function assessConvergence(rounds: FixRounds): ConvergenceReport {
  return reportOf(rounds.first, rounds.later.map(countAttributions));
}

/** The report of a first round and the counted later ones. Every derived field comes from here, so a stored report can be rebuilt. */
function reportOf(firstRound: FirstFixRound, counted: readonly CountedRound[]): ConvergenceReport {
  const first: FirstRoundReport = Object.freeze({ kind: "first", round: 1, runId: firstRound.runId,
    headRevision: firstRound.headRevision, survivingCriticals: firstRound.survivingCriticals, advisories: firstRound.advisories });
  const later: LaterRoundReport[] = [];
  const descriptions = [describeFirst(first)];
  let previousAdvisories = first.advisories;
  for (const [index, round] of counted.entries()) {
    const report = laterReport(round, index + 2, previousAdvisories);
    later.push(report);
    descriptions.push(describeLater(report, previousAdvisories));
    previousAdvisories = report.advisories;
  }
  const verdict = judge(later.at(-1) ?? first);
  const summary = [...descriptions, describeRecommendation(verdict.recommendation), `advisory default: ${verdict.advisoryDefault}`].join("; ");
  const reports: readonly [FirstRoundReport, ...LaterRoundReport[]] = Object.freeze([first, ...later] as const);
  return Object.freeze({ schemaVersion: 1, kind: "fix-round-convergence", rounds: reports, summary, ...verdict });
}

/** The most rounds one report holds. A disposition stores the report of its whole branch, so a longer chain is refused. */
export const FIX_ROUND_LIMIT = 64;

/** A field of a stored round, read as a count: a non-negative safe integer. */
function countIn(round: Readonly<Record<string, unknown>>, key: string): number | null {
  const value = round[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const recordOf = (raw: unknown): Readonly<Record<string, unknown>> | null =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Readonly<Record<string, unknown>> : null;

/** A stored round's own review facts: its run, its head commit and its surviving criticals. */
function reviewIn(round: Readonly<Record<string, unknown>>): RoundReview | null {
  const { runId } = round;
  const headRevision = typeof round.headRevision === "string" ? parseGitSha(round.headRevision) : null;
  const survivingCriticals = countIn(round, "survivingCriticals");
  if (typeof runId !== "string" || !SAFE_AUTHORITY_ID.test(runId) || headRevision === null || survivingCriticals === null) return null;
  return Object.freeze({ runId, headRevision, survivingCriticals });
}

export type ConvergenceReportError = Readonly<{ kind: "malformed-convergence-report"; detail: string }>;

/**
 * A stored report, read back. It reads only each round's own facts (its run,
 * head, surviving criticals, and its advisory count or attribution counts),
 * rebuilds the whole report from them, and refuses unless the stored report is
 * exactly that rebuild. So a stored verdict, default, trend, share or summary
 * can only be the one its rounds give.
 */
export function parseConvergenceReport(raw: unknown): DomainResult<ConvergenceReport, ConvergenceReportError> {
  const refuse = (detail: string) => failure<ConvergenceReport, ConvergenceReportError>({ kind: "malformed-convergence-report", detail });
  const rounds = recordOf(raw)?.rounds;
  if (!Array.isArray(rounds) || rounds.length < 1 || rounds.length > FIX_ROUND_LIMIT) return refuse(`a convergence report holds 1 to ${FIX_ROUND_LIMIT} rounds`);
  const [rawFirst, ...rawLater]: readonly unknown[] = rounds;
  const firstRound = recordOf(rawFirst);
  const first = firstRound === null ? null : reviewIn(firstRound);
  const firstAdvisories = firstRound === null ? null : countIn(firstRound, "advisories");
  if (first === null || firstAdvisories === null) return refuse("round 1 lacks its run, head commit, surviving criticals or advisory count");
  const later: CountedRound[] = [];
  for (const [index, rawRound] of rawLater.entries()) {
    const round = recordOf(rawRound);
    const review = round === null ? null : reviewIn(round);
    const attribution = recordOf(round?.attribution);
    const counts = attribution === null ? null
      : { selfInflicted: countIn(attribution, "selfInflicted"), earlier: countIn(attribution, "earlier"), untraceable: countIn(attribution, "untraceable") };
    if (review === null || counts === null || counts.selfInflicted === null || counts.earlier === null || counts.untraceable === null) {
      return refuse(`round ${index + 2} lacks its run, head commit, surviving criticals or attribution counts`);
    }
    later.push(Object.freeze({ ...review,
      attribution: Object.freeze({ selfInflicted: counts.selfInflicted, earlier: counts.earlier, untraceable: counts.untraceable }) }));
  }
  const rebuilt = reportOf(Object.freeze({ ...first, advisories: firstAdvisories }), later);
  return canonicalStructuralEquals(rebuilt, raw) ? success(rebuilt) : refuse("the report differs from the one its rounds give");
}
