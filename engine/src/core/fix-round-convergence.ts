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
 * Pure: the shell reads the review Runs and asks Git. A later round's head is
 * read through the `HeadReader` the shell supplies; which files to read, when
 * to blame one and whom each advisory is attributed to are decided here.
 */
import { parseGitSha, type GitSha } from "./git-sha";
import { failure, nonEmptyOf, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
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
      const commit = header === null ? null : parseGitSha(header[1]);
      if (header === null || commit === null) return refuse(`expected a line header, found: ${row.slice(0, 80)}`);
      if (Number(header[2]) !== lines.length + 1) return refuse(`line ${header[2]} follows line ${lines.length}`);
      lines.push(commit);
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
 * head say who wrote the line the review saw. `not-as-reviewed`: the review
 * recorded bytes the head does not hold (an edit staged, unstaged or untracked
 * at review, or a file deleted since), or the head holds a file whose bytes
 * the review did not record. `absent`: the head holds no file, and the review
 * recorded none either, as absent or as not recorded.
 */
export type HeadComparison = "as-reviewed" | "not-as-reviewed" | "absent";

export function compareWithHead(reviewed: ReviewedBytes, head: HeadBytes): HeadComparison {
  if (head.kind === "absent") return reviewed.kind === "present" ? "not-as-reviewed" : "absent";
  return reviewed.kind === "present" && reviewed.sha256 === head.sha256 ? "as-reviewed" : "not-as-reviewed";
}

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

/** What every round reports about its own review. */
export type RoundReview = Readonly<{
  runId: string;
  headRevision: GitSha;
  /** Active critical Findings after the Refutation Panel, inherited ones included. */
  survivingCriticals: number;
}>;

/** A round's own review facts, and nothing else a wider value carries. */
const reviewOf = ({ runId, headRevision, survivingCriticals }: RoundReview): RoundReview => ({ runId, headRevision, survivingCriticals });

/**
 * One scope path as a review's snapshot records it. The rows of the lineage
 * contract's `StandaloneSnapshot`, read structurally: that contract parses
 * stored reports with this module, so this module does not import it.
 */
export type SnapshotRow =
  | Readonly<{ kind: "present"; path: string; digest: string }>
  | Readonly<{ kind: "absent"; path: string }>
  | Readonly<{ kind: "historical-unknown"; path: string }>;

/** A completed review as its authenticated Run records it. */
export type RecordedRound = Readonly<{
  runId: string;
  /** The head the review recorded, as recorded. */
  headRevision: string;
  survivingCriticals: number;
  snapshot: readonly SnapshotRow[];
  /** Where each advisory this round's own roster emitted points; inherited ones belong to their own round. */
  advisories: readonly Readonly<{ file: string | null; line: number | null }>[];
}>;

/** A round's review, read: its facts, the bytes it recorded per scope path, and where its advisories point. */
export type ReviewedRound = Readonly<{
  review: RoundReview;
  reviewed: ReadonlyMap<ReviewPath, ReviewedBytes>;
  advisories: readonly AdvisoryLocation[];
}>;

/** A recorded round no Git question can be asked about. */
export type UnreadableRound =
  | Readonly<{ kind: "head-not-a-commit"; head: string }>
  | Readonly<{ kind: "non-canonical-path"; path: string }>;

function reviewedBytesOf(row: SnapshotRow): ReviewedBytes {
  switch (row.kind) {
    case "present": return Object.freeze({ kind: "present", sha256: row.digest });
    case "absent": return Object.freeze({ kind: "absent" });
    case "historical-unknown": return Object.freeze({ kind: "unknown" });
    default: {
      const unreachable: never = row;
      return unreachable;
    }
  }
}

/** Read a recorded round: its head must be a commit name, and every scope path canonical. */
export function reviewedRoundOf(recorded: RecordedRound): DomainResult<ReviewedRound, UnreadableRound> {
  const headRevision = parseGitSha(recorded.headRevision);
  if (headRevision === null) return failure({ kind: "head-not-a-commit", head: recorded.headRevision });
  const reviewed = new Map<ReviewPath, ReviewedBytes>();
  for (const row of recorded.snapshot) {
    const path = parseReviewPath(row.path);
    if (!path.ok) return failure({ kind: "non-canonical-path", path: row.path });
    reviewed.set(path.value, reviewedBytesOf(row));
  }
  return success(Object.freeze({
    review: Object.freeze({ runId: recorded.runId, headRevision, survivingCriticals: recorded.survivingCriticals }),
    reviewed,
    advisories: Object.freeze(recorded.advisories.map(({ file, line }) => advisoryLocation(file, line))),
  }));
}

/**
 * `no-location`: the Finding names no line, or no canonical repository path.
 * `uncommitted-at-review`: the review did not read the head commit's bytes of
 * its file (`HeadComparison` `not-as-reviewed`). `absent-at-head`: the head
 * holds no such file, and the review read none. `past-end-of-file`: the head's
 * file, the one the review read, has fewer lines than the Finding names.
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

declare const AS_REVIEWED: unique symbol;

/**
 * A file whose bytes at the head are the ones the review read. Only
 * `blameAtHead` makes one, once `compareWithHead` answers `as-reviewed`, so
 * nothing can blame a file the review did not read as committed.
 */
export type AsReviewedFile = ReviewPath & Readonly<{ [AS_REVIEWED]: true }>;

/** A later round's reviewed head, as the shell reads it from Git. */
export type HeadReader<E> = Readonly<{
  bytes: (file: ReviewPath) => DomainResult<HeadBytes, E>;
  /** The commit that last wrote each line, line 1 first. */
  blame: (file: AsReviewedFile) => DomainResult<readonly GitSha[], E>;
}>;

/** An advisory names a file the review recorded no bytes for. Admission keeps Findings in scope, so this is a broken review, never an edit. */
export type UnrecordedFile = Readonly<{ kind: "unrecorded-file"; file: ReviewPath }>;

/** One advisory file at a round's reviewed head: blamed when the review read those bytes. */
type FileBlame =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "not-as-reviewed" }>
  | Readonly<{ kind: "present"; lines: readonly GitSha[] }>;

function blameAtHead<E>(file: ReviewPath, reviewed: ReviewedBytes, head: HeadReader<E>): DomainResult<FileBlame, E> {
  const bytes = head.bytes(file);
  if (!bytes.ok) return failure(bytes.error);
  const comparison = compareWithHead(reviewed, bytes.value);
  if (comparison !== "as-reviewed") return success(Object.freeze({ kind: comparison }));
  const lines = head.blame(file as AsReviewedFile);
  return lines.ok ? success(Object.freeze({ kind: "present", lines: lines.value })) : failure(lines.error);
}

const untraceable = (cause: UntraceableCause): AdvisoryAttribution => Object.freeze({ kind: "untraceable", cause });

function attributionAt(blame: FileBlame, line: number, writtenSincePrevious: ReadonlySet<GitSha>): AdvisoryAttribution {
  if (blame.kind === "absent") return untraceable("absent-at-head");
  if (blame.kind === "not-as-reviewed") return untraceable("uncommitted-at-review");
  const commit = blame.lines[line - 1];
  if (commit === undefined) return untraceable("past-end-of-file");
  return Object.freeze({ kind: writtenSincePrevious.has(commit) ? "self-inflicted" : "earlier", commit });
}

/** `file` at the head, read the first time an advisory names it and kept in `blames` for the rest. */
function fileBlame<E>(file: ReviewPath, round: ReviewedRound, blames: Map<ReviewPath, FileBlame>, head: HeadReader<E>,
): DomainResult<FileBlame, E | UnrecordedFile> {
  const known = blames.get(file);
  if (known !== undefined) return success(known);
  const reviewed = round.reviewed.get(file);
  if (reviewed === undefined) return failure({ kind: "unrecorded-file", file });
  const read = blameAtHead(file, reviewed, head);
  if (read.ok) blames.set(file, read.value);
  return read;
}

/**
 * Attribute every advisory of a later round. `writtenSincePrevious` holds the
 * first-parent commits between the previous round's reviewed head and this
 * one's. Each file an advisory locates is read from the head once, in the
 * order the advisories first name it. A file the review recorded no bytes for
 * refuses the round, and so does the first read `head` refuses.
 */
export function attributeRound<E>(round: ReviewedRound, writtenSincePrevious: ReadonlySet<GitSha>, head: HeadReader<E>,
): DomainResult<LaterFixRound, E | UnrecordedFile> {
  const blames = new Map<ReviewPath, FileBlame>();
  const attributions: AdvisoryAttribution[] = [];
  for (const { file, line } of round.advisories) {
    if (file === null || line === null) {
      attributions.push(untraceable("no-location"));
      continue;
    }
    const blame = fileBlame(file, round, blames, head);
    if (!blame.ok) return failure(blame.error);
    attributions.push(attributionAt(blame.value, line, writtenSincePrevious));
  }
  return success(Object.freeze({ ...reviewOf(round.review), advisories: Object.freeze(attributions) }));
}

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

/** Why to keep going while advisories are still triaged on their merit. */
export type OnMeritReason = "surviving-criticals" | "first-round";

/**
 * Why to keep going once a later round defers advisories by default.
 * `converging`: the advisories fell, and at most half of the traceable ones
 * are self-inflicted. `converging-mostly-unmeasured`: the same, but more of the
 * round's advisories are untraceable than traceable, so the share rests on a
 * minority of them. `falling-untraced`: the advisories fell, but none could
 * be traced, so how many are self-inflicted is unknown.
 */
export type DeferringReason = "converging" | "converging-mostly-unmeasured" | "falling-untraced";

export type ContinueReason = OnMeritReason | DeferringReason;

type Continue<R extends ContinueReason> = Readonly<{ kind: "continue"; reason: R }>;
/** A stop names every Noise Floor condition that held. */
type StopAtNoiseFloor = Readonly<{ kind: "stop-noise-floor"; reasons: NonEmpty<NoiseFloorReason> }>;

export type ConvergenceRecommendation = Continue<ContinueReason> | StopAtNoiseFloor;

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
  | Readonly<{ recommendation: Continue<OnMeritReason>; advisoryDefault: "triage-on-merit" }>
  | Readonly<{ recommendation: Continue<DeferringReason> | StopAtNoiseFloor; advisoryDefault: "deferred" }>;

declare const CONVERGENCE_REPORT: unique symbol;

export type ConvergenceReport = Readonly<{
  /** Nominal constructor-origin witness: only `convergenceReportOf` mints a
   *  report, so every derived field is the one its rounds' facts give. */
  readonly [CONVERGENCE_REPORT]: true;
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

/** A share taken over fewer advisories than went untraced. */
const mostlyUnmeasured = (share: SelfInflictedShare, untraceable: number): boolean => untraceable > share.traceable;

/** A later round as a report counts it: its review and its attribution counts. */
export type CountedRound = RoundReview & Readonly<{ attribution: AttributionCounts }>;

function countAttributions(round: LaterFixRound): CountedRound {
  const count = (kind: AdvisoryAttribution["kind"]) => round.advisories.filter(attribution => attribution.kind === kind).length;
  return Object.freeze({ ...reviewOf(round),
    attribution: Object.freeze({ selfInflicted: count("self-inflicted"), earlier: count("earlier"), untraceable: count("untraceable") }) });
}

function laterReport(round: CountedRound, number: number, previousAdvisories: number): LaterRoundReport {
  const { attribution } = round;
  const advisories = attribution.selfInflicted + attribution.earlier + attribution.untraceable;
  const traceable = attribution.selfInflicted + attribution.earlier;
  return Object.freeze({
    kind: "later", round: number, ...reviewOf(round), advisories,
    trend: trendOf(previousAdvisories, advisories), attribution,
    selfInflictedShare: traceable === 0 ? null
      : Object.freeze({ selfInflicted: attribution.selfInflicted, traceable, percent: Math.round(100 * attribution.selfInflicted / traceable) }),
  });
}

/** Each counted round's report, numbered from 2, its trend taken against the round before it. */
function laterReports(first: FirstRoundReport, counted: readonly CountedRound[]): readonly LaterRoundReport[] {
  const reports: LaterRoundReport[] = [];
  let previousAdvisories = first.advisories;
  for (const [index, round] of counted.entries()) {
    const report = laterReport(round, index + 2, previousAdvisories);
    reports.push(report);
    previousAdvisories = report.advisories;
  }
  return reports;
}

function deferringReason({ selfInflictedShare: share, attribution }: LaterRoundReport): DeferringReason {
  if (share === null) return "falling-untraced";
  return mostlyUnmeasured(share, attribution.untraceable) ? "converging-mostly-unmeasured" : "converging";
}

function judge(latest: FixRoundReport): ConvergenceVerdict {
  const onMerit = (reason: OnMeritReason): ConvergenceVerdict =>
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
    : Object.freeze({ kind: "continue" as const, reason: deferringReason(latest) });
  return Object.freeze({ recommendation, advisoryDefault: "deferred" });
}

const counted = (count: number, singular: string, plural: string): string => `${count} ${count === 1 ? singular : plural}`;

/** The opening every round's line shares: its number, surviving criticals and advisories. */
function describeRoundCounts(report: FixRoundReport): string {
  return `round ${report.round}: ${counted(report.survivingCriticals, "surviving critical", "surviving criticals")}, `
    + counted(report.advisories, "advisory", "advisories");
}

/**
 * The round's self-inflicted share, and how much of the round it covers: the
 * untraceable advisories are named, and called `mostly unmeasured` when they
 * outnumber the traceable ones the share was taken over.
 */
function describeShare(report: LaterRoundReport): string {
  const { selfInflictedShare: share, attribution: { untraceable } } = report;
  if (share === null) return "none traceable";
  const measured = `${share.selfInflicted} of ${share.traceable} traceable self-inflicted (${share.percent}%)`;
  if (untraceable === 0) return measured;
  return `${measured}, ${untraceable} untraceable${mostlyUnmeasured(share, untraceable) ? ": mostly unmeasured" : ""}`;
}

/** One line per round, oldest first; a later round's trend names the count of the round before it. */
function describeRounds(first: FirstRoundReport, later: readonly LaterRoundReport[]): readonly string[] {
  const previous: readonly FixRoundReport[] = [first, ...later];
  return [describeRoundCounts(first), ...later.map((report, index) =>
    `${describeRoundCounts(report)} (${report.trend} from ${previous[index].advisories}), ${describeShare(report)}`)];
}

/**
 * Why to continue, in the summary's words. A total record over the reasons, so a
 * new reason fails to compile until it is worded. Not `ts-pattern`: the stored
 * report is parsed inside the audited reviewer runtime closure, which grants no
 * such package (ADR-0160).
 */
const CONTINUE_REASONS: Readonly<Record<ContinueReason, string>> = {
  "surviving-criticals": "a critical survives",
  "first-round": "first round",
  converging: "advisories are falling and at most half are self-inflicted",
  "converging-mostly-unmeasured": "advisories are falling and at most half of the traceable ones are self-inflicted, but most could not be traced",
  "falling-untraced": "advisories are falling, but none could be traced to a commit",
};

function describeRecommendation(recommendation: ConvergenceRecommendation): string {
  return recommendation.kind === "continue"
    ? `continue: ${CONTINUE_REASONS[recommendation.reason]}`
    : `stop: noise floor (${recommendation.reasons.join(", ")})`;
}

/** The convergence report of a branch's Fix Rounds, judged on the latest round. */
export function assessConvergence(rounds: FixRounds): ConvergenceReport {
  return convergenceReportOf(rounds.first, rounds.later.map(countAttributions));
}

/**
 * The report of a first round and the counted later ones: the only way a
 * `ConvergenceReport` is made. Every derived field comes from here, so a
 * stored report is read back as this rebuild of its rounds' own facts
 * (`fixRoundConvergenceReportSchema`).
 */
export function convergenceReportOf(firstRound: FirstFixRound, counted: readonly CountedRound[]): ConvergenceReport {
  const first: FirstRoundReport = Object.freeze({ kind: "first", round: 1, ...reviewOf(firstRound), advisories: firstRound.advisories });
  const later = laterReports(first, counted);
  const verdict = judge(later.at(-1) ?? first);
  const summary = [...describeRounds(first, later), describeRecommendation(verdict.recommendation),
    `advisory default: ${verdict.advisoryDefault}`].join("; ");
  const rounds: readonly [FirstRoundReport, ...LaterRoundReport[]] = Object.freeze([first, ...later] as const);
  return Object.freeze({ schemaVersion: 1, kind: "fix-round-convergence", rounds, summary, ...verdict }) as ConvergenceReport;
}

/** The most rounds one report holds. A disposition stores the report of its whole branch, so a longer chain is refused. */
export const FIX_ROUND_LIMIT = 64;
