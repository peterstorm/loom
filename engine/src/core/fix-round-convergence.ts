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
import { match } from "ts-pattern";
import { failure, nonEmptyOf, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { parseReviewPath, type ReviewPath } from "./review-path";

declare const COMMIT_NAME: unique symbol;
/** A full commit object name (SHA-1 or SHA-256), as `git blame --porcelain` and `git rev-list` print it. */
export type CommitName = string & { readonly [COMMIT_NAME]: true };

const COMMIT_NAME_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export const parseCommitName = (text: string): CommitName | null =>
  COMMIT_NAME_PATTERN.test(text) ? text as CommitName : null;

export type GitOutputError = Readonly<{ kind: "malformed-git-output"; command: "blame" | "rev-list"; detail: string }>;

/**
 * `git rev-list` output (one commit name per line) as the set it names. A
 * line that is not a commit name refuses the whole listing.
 */
export function parseCommitListing(text: string): DomainResult<ReadonlySet<CommitName>, GitOutputError> {
  const names = new Set<CommitName>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const name = parseCommitName(line);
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
export function parseBlamePorcelain(text: string): DomainResult<readonly CommitName[], GitOutputError> {
  const lines: CommitName[] = [];
  const refuse = (detail: string) => failure<readonly CommitName[], GitOutputError>({ kind: "malformed-git-output", command: "blame", detail });
  let expectingHeader = true;
  const rows = text === "" ? [] : text.replace(/\n$/u, "").split("\n");
  for (const row of rows) {
    if (expectingHeader) {
      const header = BLAME_HEADER.exec(row);
      if (header === null) return refuse(`expected a line header, found: ${row.slice(0, 80)}`);
      if (Number(header[2]) !== lines.length + 1) return refuse(`line ${header[2]} follows line ${lines.length}`);
      lines.push(header[1] as CommitName);
      expectingHeader = false;
    } else if (row.startsWith("\t")) {
      expectingHeader = true;
    }
  }
  return expectingHeader ? success(Object.freeze(lines)) : refuse("the last line entry has no content row");
}

/** One file as a round's reviewed head holds it. */
export type FileBlame =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "present"; lines: readonly CommitName[] }>;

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
  /** Paths this round's review read from the index or worktree instead of its head commit. */
  uncommitted: ReadonlySet<string>;
  writtenSincePrevious: ReadonlySet<CommitName>;
  blame: ReadonlyMap<string, FileBlame>;
}>;

/** `no-location`: the Finding names no line, or no canonical repository path. */
export type UntraceableCause = "no-location" | "uncommitted-at-review" | "absent-at-head" | "past-end-of-file";

/**
 * Who last wrote an advisory's line. `self-inflicted` means a first-parent
 * commit after the previous round's reviewed head, which is the previous
 * round's fixes, together with any merge made to land them.
 */
export type AdvisoryAttribution =
  | Readonly<{ kind: "self-inflicted"; commit: CommitName }>
  | Readonly<{ kind: "earlier"; commit: CommitName }>
  | Readonly<{ kind: "untraceable"; cause: UntraceableCause }>;

/** The files the shell must blame at a round's head: each one a committed advisory location names, once, in order. */
export function filesToBlame(advisories: readonly AdvisoryLocation[], uncommitted: ReadonlySet<string>): readonly string[] {
  return Object.freeze([...new Set(advisories.flatMap(({ file, line }) =>
    file !== null && line !== null && !uncommitted.has(file) ? [file] : []))]);
}

export type UnblamedFile = Readonly<{ kind: "unblamed-file"; file: string }>;

const untraceable = (cause: UntraceableCause): AdvisoryAttribution => Object.freeze({ kind: "untraceable", cause });

/** Attribute every advisory of one round. Refuses when a file `filesToBlame` named was never blamed. */
export function attributeAdvisories(advisories: readonly AdvisoryLocation[], ancestry: RoundAncestry,
): DomainResult<readonly AdvisoryAttribution[], UnblamedFile> {
  const attributions: AdvisoryAttribution[] = [];
  for (const { file, line } of advisories) {
    if (file === null || line === null) { attributions.push(untraceable("no-location")); continue; }
    if (ancestry.uncommitted.has(file)) { attributions.push(untraceable("uncommitted-at-review")); continue; }
    const blame = ancestry.blame.get(file);
    if (blame === undefined) return failure({ kind: "unblamed-file", file });
    if (blame.kind === "absent") { attributions.push(untraceable("absent-at-head")); continue; }
    const commit = blame.lines[line - 1];
    if (commit === undefined) { attributions.push(untraceable("past-end-of-file")); continue; }
    attributions.push(Object.freeze({ kind: ancestry.writtenSincePrevious.has(commit) ? "self-inflicted" : "earlier", commit }));
  }
  return success(Object.freeze(attributions));
}

/** What every round reports about its own review. */
export type RoundReview = Readonly<{
  runId: string;
  headRevision: string;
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

export type FixRoundReport =
  | RoundReview & Readonly<{ kind: "first"; round: 1; advisories: number }>
  | RoundReview & Readonly<{
    kind: "later"; round: number; advisories: number; trend: AdvisoryTrend;
    attribution: Readonly<{ selfInflicted: number; earlier: number; untraceable: number }>;
    /** Null when no advisory of the round could be traced. */
    selfInflictedShare: SelfInflictedShare | null;
  }>;

export type NoiseFloorReason = "advisories-not-falling" | "mostly-self-inflicted";

export type ConvergenceRecommendation =
  | Readonly<{ kind: "continue"; reason: "surviving-criticals" | "first-round" | "converging" }>
  | Readonly<{ kind: "stop-noise-floor"; reasons: NonEmpty<NoiseFloorReason> }>;

/**
 * How the latest round's advisories are decided by default: on their merit in
 * a first round or while a critical survives, and `deferred` in a later round
 * with none (loom#412). An advisory a later round defers is accepted only on
 * the operator's explicit word.
 */
export type AdvisoryDefault = "triage-on-merit" | "deferred";

export type ConvergenceReport = Readonly<{
  schemaVersion: 1;
  kind: "fix-round-convergence";
  rounds: NonEmpty<FixRoundReport>;
  recommendation: ConvergenceRecommendation;
  advisoryDefault: AdvisoryDefault;
  summary: string;
}>;

function trendOf(previous: number, current: number): AdvisoryTrend {
  if (current < previous) return "falling";
  return current === previous ? "flat" : "rising";
}

/** Strictly more than half of the traceable advisories (loom#412's starting threshold). */
const mostlySelfInflicted = (share: SelfInflictedShare | null): boolean =>
  share !== null && 2 * share.selfInflicted > share.traceable;

function laterReport(round: LaterFixRound, number: number, previousAdvisories: number): FixRoundReport {
  const count = (kind: AdvisoryAttribution["kind"]) => round.advisories.filter(attribution => attribution.kind === kind).length;
  const attribution = Object.freeze({ selfInflicted: count("self-inflicted"), earlier: count("earlier"), untraceable: count("untraceable") });
  const traceable = attribution.selfInflicted + attribution.earlier;
  return Object.freeze({
    kind: "later", round: number, runId: round.runId, headRevision: round.headRevision,
    survivingCriticals: round.survivingCriticals, advisories: round.advisories.length,
    trend: trendOf(previousAdvisories, round.advisories.length), attribution,
    selfInflictedShare: traceable === 0 ? null
      : Object.freeze({ selfInflicted: attribution.selfInflicted, traceable, percent: Math.round(100 * attribution.selfInflicted / traceable) }),
  });
}

function recommend(latest: FixRoundReport): ConvergenceRecommendation {
  if (latest.survivingCriticals > 0) return Object.freeze({ kind: "continue", reason: "surviving-criticals" });
  if (latest.kind === "first") return Object.freeze({ kind: "continue", reason: "first-round" });
  const reasons: NoiseFloorReason[] = [
    ...(latest.trend === "falling" ? [] : ["advisories-not-falling" as const]),
    ...(mostlySelfInflicted(latest.selfInflictedShare) ? ["mostly-self-inflicted" as const] : []),
  ];
  const [first, ...rest] = reasons;
  return first === undefined
    ? Object.freeze({ kind: "continue", reason: "converging" })
    : Object.freeze({ kind: "stop-noise-floor", reasons: nonEmptyOf(first, ...rest) });
}

const counted = (count: number, singular: string, plural: string): string => `${count} ${count === 1 ? singular : plural}`;

function describeRound(report: FixRoundReport, previous: FixRoundReport | undefined): string {
  const head = `round ${report.round}: ${counted(report.survivingCriticals, "surviving critical", "surviving criticals")}, `
    + counted(report.advisories, "advisory", "advisories");
  if (report.kind === "first" || previous === undefined) return head;
  const share = report.selfInflictedShare === null
    ? "none traceable"
    : `${report.selfInflictedShare.selfInflicted} of ${report.selfInflictedShare.traceable} traceable self-inflicted (${report.selfInflictedShare.percent}%)`;
  return `${head} (${report.trend} from ${previous.advisories}), ${share}`;
}

function describeRecommendation(recommendation: ConvergenceRecommendation): string {
  return match(recommendation)
    .with({ kind: "continue", reason: "surviving-criticals" }, () => "continue: a critical survives")
    .with({ kind: "continue", reason: "first-round" }, () => "continue: first round")
    .with({ kind: "continue", reason: "converging" }, () => "continue: advisories are falling and at most half are self-inflicted")
    .with({ kind: "stop-noise-floor" }, ({ reasons }) => `stop: noise floor (${reasons.join(", ")})`)
    .exhaustive();
}

/** The convergence report of a branch's Fix Rounds, judged on the latest round. */
export function assessConvergence(rounds: FixRounds): ConvergenceReport {
  const first: FixRoundReport = Object.freeze({ kind: "first", round: 1, runId: rounds.first.runId,
    headRevision: rounds.first.headRevision, survivingCriticals: rounds.first.survivingCriticals, advisories: rounds.first.advisories });
  const later: FixRoundReport[] = [];
  for (const [index, round] of rounds.later.entries()) {
    later.push(laterReport(round, index + 2, (later[index - 1] ?? first).advisories));
  }
  const all = nonEmptyOf(first, ...later);
  const latest = later.at(-1) ?? first;
  const recommendation = recommend(latest);
  const advisoryDefault: AdvisoryDefault = latest.kind === "later" && latest.survivingCriticals === 0 ? "deferred" : "triage-on-merit";
  const summary = [
    ...all.map((report, index) => describeRound(report, all[index - 1])),
    describeRecommendation(recommendation),
    `advisory default: ${advisoryDefault}`,
  ].join("; ");
  return Object.freeze({ schemaVersion: 1, kind: "fix-round-convergence", rounds: all, recommendation, advisoryDefault, summary });
}
