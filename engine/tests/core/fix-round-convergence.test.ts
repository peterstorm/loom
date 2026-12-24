/**
 * core/fix-round-convergence (loom#412): example rounds, including the three
 * rounds the issue measured on one Spring Boot PR, reading a recorded round,
 * attributing a later one through a head that records every read, and the Git
 * outputs the attribution reads.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findingLocation, assessConvergence, attributeRound, compareWithHead, convergenceReportOf, firstRoundOf, measuredFrom, parseBlamePorcelain, parseCommitListing, reviewedRoundOf,
  type FindingAttribution, type FindingLocation, type ConvergenceReport, type FixRounds, type HeadBytes, type HeadReader, type LaterFixRound,
  type ReviewedBytes, type ReviewedRound,
} from "../../src/core/fix-round-convergence";
import { parseGitSha, type GitSha } from "../../src/core/git-sha";
import { parseReviewPath, type ReviewPath } from "../../src/core/review-path";
import { fixRoundConvergenceReportSchema } from "../../src/core/standalone-lineage-contract";

const commit = (digit: string): GitSha => {
  const sha = parseGitSha(digit.repeat(40));
  if (sha === null) throw new Error(`not a commit digit: ${digit}`);
  return sha;
};
const path = (text: string): ReviewPath => {
  const parsed = parseReviewPath(text);
  if (!parsed.ok) throw new Error(`not a review path: ${text}`);
  return parsed.value;
};

const FEATURE = commit("a");
const FIX = commit("b");
const LATER_HEAD = commit("c");

const attributed = (selfInflicted: number, earlier: number, untraceable = 0): readonly FindingAttribution[] => [
  ...Array.from({ length: selfInflicted }, () => ({ kind: "self-inflicted" as const, commit: FIX })),
  ...Array.from({ length: earlier }, () => ({ kind: "earlier" as const, commit: FEATURE })),
  ...Array.from({ length: untraceable }, () => ({ kind: "untraceable" as const, cause: "no-location" as const })),
];

const later = (runId: string, advisories: readonly FindingAttribution[], criticals: readonly FindingAttribution[] = [], inheritedCriticals = 0): LaterFixRound =>
  ({ runId, headRevision: LATER_HEAD, scope: "branch", criticals, inheritedCriticals, advisories });

/** A Fix Review: it reads only a fix and asks for criticals. */
const fixReview = (runId: string, criticals: readonly FindingAttribution[] = [], advisories: readonly FindingAttribution[] = []): LaterFixRound =>
  ({ ...later(runId, advisories, criticals), scope: "fix" });

const rounds = (first: number, ...rest: readonly LaterFixRound[]): FixRounds =>
  ({ first: { runId: "review-1", headRevision: commit("1"), survivingCriticals: 0, advisories: first }, later: rest });

describe("assessConvergence on the rounds loom#412 measured", () => {
  // review-1: 23 advisories; review-2: 27, 8 of 19 traceable on the first fixes;
  // review-3: 26, 19 of 26 on the fixes.
  const review2 = later("review-2", attributed(8, 11, 8));
  const review3 = later("review-3", attributed(19, 7));

  it("stops at round 2: the advisories rose, though fewer than half were self-inflicted", () => {
    const report = assessConvergence(rounds(23, review2));
    expect(report.rounds[1]).toMatchObject({ kind: "later", round: 2, advisories: 27, trend: "rising",
      attribution: { selfInflicted: 8, earlier: 11, untraceable: 8 }, selfInflictedShare: { selfInflicted: 8, traceable: 19, percent: 42 } });
    expect(report.recommendation).toEqual({ kind: "stop-noise-floor", reasons: ["advisories-not-falling"] });
    expect(report.advisoryDefault).toBe("deferred");
  });

  it("stops at round 3: the advisories fell by one, but 73% were self-inflicted", () => {
    const report = assessConvergence(rounds(23, review2, review3));
    expect(report.rounds[2]).toMatchObject({ round: 3, advisories: 26, trend: "falling",
      selfInflictedShare: { selfInflicted: 19, traceable: 26, percent: 73 } });
    expect(report.recommendation).toEqual({ kind: "stop-noise-floor", reasons: ["mostly-self-inflicted"] });
    expect(report.summary).toBe([
      "round 1: 0 surviving criticals, 23 advisories",
      "round 2: 0 surviving criticals, 27 advisories (rising from 23), 8 of 19 traceable self-inflicted (42%), 8 untraceable",
      "round 3: 0 surviving criticals, 26 advisories (falling from 27), 19 of 26 traceable self-inflicted (73%)",
      "stop: noise floor (mostly-self-inflicted)",
      "advisory default: deferred",
    ].join("; "));
  });

  it("names both reasons when the advisories did not fall and most were self-inflicted", () => {
    const report = assessConvergence(rounds(10, later("review-2", attributed(7, 3))));
    expect(report.recommendation).toEqual({ kind: "stop-noise-floor", reasons: ["advisories-not-falling", "mostly-self-inflicted"] });
  });
});

describe("assessConvergence: when to continue", () => {
  it("continues after a first round, whose advisories are triaged on their merit", () => {
    const report = assessConvergence(rounds(23));
    expect(report.rounds).toEqual([{ kind: "first", round: 1, runId: "review-1", headRevision: commit("1"), survivingCriticals: 0, advisories: 23 }]);
    expect(report.recommendation).toEqual({ kind: "continue", reason: "first-round" });
    expect(report.advisoryDefault).toBe("triage-on-merit");
  });

  it("continues while advisories fall and at most half are self-inflicted, deferring them by default", () => {
    const report = assessConvergence(rounds(23, later("review-2", attributed(5, 5))));
    expect(report.recommendation).toEqual({ kind: "continue", reason: "converging" });
    expect(report.advisoryDefault).toBe("deferred");
  });

  it("exactly half self-inflicted is not mostly", () => {
    expect(assessConvergence(rounds(23, later("review-2", attributed(5, 5)))).rounds[1]).toMatchObject({ selfInflictedShare: { percent: 50 } });
  });

  it("continues while a critical survives, whatever the advisories do, and still defers them", () => {
    const report = assessConvergence(rounds(5, later("review-2", attributed(9, 0), attributed(1, 0))));
    expect(report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
    expect(report.advisoryDefault).toBe("deferred");
  });

  it("triages a first round's advisories on merit, whether or not it left a critical", () => {
    const first = { runId: "review-1", headRevision: commit("1"), survivingCriticals: 2, advisories: 4 };
    const report = assessConvergence({ first, later: [] });
    expect(report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
    expect(report.advisoryDefault).toBe("triage-on-merit");
    expect(report.summary).toContain("round 1: 2 surviving criticals, 4 advisories;");
  });

  it("stops at a round that found nothing, instead of calling its advisories untraced", () => {
    expect(assessConvergence(rounds(5, later("review-2", []))).recommendation).toEqual({ kind: "stop-noise-floor", reasons: ["no-advisories"] });
  });

  it("says the share was not measured when the advisories fell but none could be traced", () => {
    const report = assessConvergence(rounds(5, later("review-2", attributed(0, 0, 3))));
    expect(report.rounds[1]).toMatchObject({ selfInflictedShare: null });
    expect(report.recommendation).toEqual({ kind: "continue", reason: "falling-untraced" });
    expect(report.advisoryDefault).toBe("deferred");
    expect(report.summary).toBe([
      "round 1: 0 surviving criticals, 5 advisories",
      "round 2: 0 surviving criticals, 3 advisories (falling from 5), none traceable",
      "continue: advisories are falling, but none could be traced to a commit",
      "advisory default: deferred",
    ].join("; "));
  });

  it("says the share is mostly unmeasured, in the summary and the reason, when untraceable advisories outnumber the traceable ones", () => {
    const report = assessConvergence(rounds(30, later("review-2", attributed(0, 1, 25))));
    expect(report.recommendation).toEqual({ kind: "continue", reason: "converging-mostly-unmeasured" });
    expect(report.advisoryDefault).toBe("deferred");
    expect(report.summary).toBe([
      "round 1: 0 surviving criticals, 30 advisories",
      "round 2: 0 surviving criticals, 26 advisories (falling from 30), 0 of 1 traceable self-inflicted (0%), 25 untraceable: mostly unmeasured",
      "continue: advisories are falling and at most half of the traceable ones are self-inflicted, but most could not be traced",
      "advisory default: deferred",
    ].join("; "));
  });

  it("still stops a mostly unmeasured round whose advisories did not fall", () => {
    expect(assessConvergence(rounds(20, later("review-2", attributed(0, 1, 25)))).recommendation)
      .toEqual({ kind: "stop-noise-floor", reasons: ["advisories-not-falling"] });
  });

  it("names untraceable advisories without the warning while the traceable ones are at least as many", () => {
    expect(assessConvergence(rounds(30, later("review-2", attributed(1, 2, 3)))).summary)
      .toContain("1 of 3 traceable self-inflicted (33%), 3 untraceable;");
  });

  it("a flat count is not falling", () => {
    expect(assessConvergence(rounds(2, later("review-2", attributed(0, 2)))).recommendation)
      .toEqual({ kind: "stop-noise-floor", reasons: ["advisories-not-falling"] });
  });
});

describe("assessConvergence on a round's surviving criticals", () => {
  it("counts who wrote each one's line, and the ones an earlier review left", () => {
    const report = assessConvergence(rounds(5, later("review-2", attributed(0, 2), attributed(2, 1, 1), 3)));
    expect(report.rounds[1]).toMatchObject({ kind: "later", survivingCriticals: 7,
      criticalAttribution: { selfInflicted: 2, earlier: 1, untraceable: 1, inherited: 3 } });
    expect(report.summary).toContain("round 2: 7 surviving criticals (2 self-inflicted, 1 earlier, 1 untraceable, 3 inherited), 2 advisories");
  });

  it("names only the counts that are not zero", () => {
    expect(assessConvergence(rounds(5, later("review-2", attributed(0, 2), attributed(1, 0)))).summary)
      .toContain("round 2: 1 surviving critical (1 self-inflicted), 2 advisories");
  });
});

describe("assessConvergence on a Fix Review", () => {
  it("stops when the last fix was reviewed and no critical survives", () => {
    const report = assessConvergence(rounds(20, fixReview("fix-review-1")));
    expect(report.rounds[1]).toEqual({ kind: "fix-review", round: 2, runId: "fix-review-1", headRevision: LATER_HEAD, survivingCriticals: 0,
      criticalAttribution: { selfInflicted: 0, earlier: 0, untraceable: 0, inherited: 0 }, advisories: 0, attribution: { selfInflicted: 0, earlier: 0, untraceable: 0 } });
    expect(report.recommendation).toEqual({ kind: "stop-fix-reviewed" });
    expect(report.advisoryDefault).toBe("deferred");
    expect(report.summary).toBe(["round 1: 0 surviving criticals, 20 advisories", "round 2, a Fix Review: 0 surviving criticals, 0 advisories",
      "stop: the last fix was reviewed and no critical survives", "advisory default: deferred"].join("; "));
  });

  it("continues when it found a critical, and says the fix wrote it", () => {
    const report = assessConvergence(rounds(20, fixReview("fix-review-1", attributed(1, 0), attributed(1, 0))));
    expect(report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
    expect(report.advisoryDefault).toBe("deferred");
    expect(report.summary).toContain("round 2, a Fix Review: 1 surviving critical (1 self-inflicted), 1 advisory;");
  });

  it("is no measure for the next round's advisories: they are compared with the last full round", () => {
    const report = assessConvergence(rounds(20, fixReview("fix-review-1", attributed(1, 0)), later("review-3", attributed(1, 9))));
    expect(report.rounds[2]).toMatchObject({ kind: "later", round: 3, advisories: 10, trend: "falling" });
    expect(report.recommendation).toEqual({ kind: "continue", reason: "converging" });
    expect(report.summary).toContain("round 3: 0 surviving criticals, 10 advisories (falling from 20)");
  });
});

describe("a schema 1 report, read back from a disposition published before criticals were traced", () => {
  const first = { runId: "review-1", headRevision: commit("1"), survivingCriticals: 0, advisories: 5 };
  const counted = (survivingCriticals: number, selfInflicted: number) =>
    ({ runId: "review-2", headRevision: LATER_HEAD, survivingCriticals, attribution: { selfInflicted, earlier: 0, untraceable: 0 } });

  it("keeps the verdict it was published with: on merit while a critical survives", () => {
    const report = convergenceReportOf({ schemaVersion: 1, first, later: [counted(1, 9)] });
    expect(report.schemaVersion).toBe(1);
    expect(report.rounds[1]).toEqual({ kind: "later", round: 2, runId: "review-2", headRevision: LATER_HEAD, survivingCriticals: 1, advisories: 9, trend: "rising",
      attribution: { selfInflicted: 9, earlier: 0, untraceable: 0 }, selfInflictedShare: { selfInflicted: 9, traceable: 9, percent: 100 } });
    expect(report.advisoryDefault).toBe("triage-on-merit");
    expect(report.summary).toBe(["round 1: 0 surviving criticals, 5 advisories",
      "round 2: 1 surviving critical, 9 advisories (rising from 5), 9 of 9 traceable self-inflicted (100%)",
      "continue: a critical survives", "advisory default: triage-on-merit"].join("; "));
  });

  it("still calls a round that found nothing untraced", () => {
    expect(convergenceReportOf({ schemaVersion: 1, first, later: [counted(0, 0)] }).recommendation).toEqual({ kind: "continue", reason: "falling-untraced" });
  });

  it("triages a first round on merit, with and without a critical", () => {
    expect(convergenceReportOf({ schemaVersion: 1, first, later: [] })).toMatchObject({ recommendation: { reason: "first-round" }, advisoryDefault: "triage-on-merit" });
    expect(convergenceReportOf({ schemaVersion: 1, first: { ...first, survivingCriticals: 1 }, later: [] }))
      .toMatchObject({ recommendation: { reason: "surviving-criticals" }, advisoryDefault: "triage-on-merit" });
  });
});

describe("the reports the schema 1 engine wrote", () => {
  // Written by the engine at 72064d04, the last one of schema 1: never regenerate them.
  const written: unknown = JSON.parse(readFileSync(new URL("../fixtures/convergence-reports-schema-1.json", import.meta.url), "utf-8"));
  const reports = Object.entries(written as Record<string, unknown>);

  it.each(reports)("still read back exactly as written: %s", (_name, report) => {
    expect(fixRoundConvergenceReportSchema.parse(report)).toEqual(report);
  });

  it("cover every recommendation schema 1 could give", () => {
    const given = reports.map(([, report]) => fixRoundConvergenceReportSchema.parse(report).recommendation)
      .flatMap((each) => each.kind === "continue" ? [each.reason] : each.kind === "stop-noise-floor" ? each.reasons : []);
    expect([...new Set(given)].sort()).toEqual(["advisories-not-falling", "converging", "converging-mostly-unmeasured", "falling-untraced",
      "first-round", "mostly-self-inflicted", "surviving-criticals"]);
  });
});

describe("measuredFrom", () => {
  const round = (runId: string, scope: "branch" | "fix"): ReviewedRound =>
    ({ runId, headRevision: LATER_HEAD, scope, reviewed: new Map(), criticals: [], inheritedCriticals: 0, advisories: [] });
  const [full1, fix1, fix2, full2] = [round("full-1", "branch"), round("fix-1", "fix"), round("fix-2", "fix"), round("full-2", "branch")];

  it("measures a full round from the latest full one before it, past any Fix Review", () => {
    expect(measuredFrom([full1, fix1, fix2], full2).runId).toBe("full-1");
    expect(measuredFrom([full1, fix1, full2, fix2], round("full-3", "branch")).runId).toBe("full-2");
  });

  it("measures a Fix Review from the round right before it", () => {
    expect(measuredFrom([full1, fix1], fix2).runId).toBe("fix-1");
    expect(measuredFrom([full1], fix1).runId).toBe("full-1");
  });

  it("measures from the oldest round when only Fix Reviews came before", () => {
    expect(measuredFrom([fix1, fix2], full2).runId).toBe("fix-1");
  });
});

describe("the convergence report", () => {
  it("is made only by its constructor, so no report can contradict its own rounds", () => {
    const made = convergenceReportOf({ schemaVersion: 1, first: { runId: "review-1", headRevision: FEATURE, survivingCriticals: 0, advisories: 1 }, later: [] });
    if (made.schemaVersion !== 1) throw new Error("a schema 1 report was asked for");
    // @ts-expect-error a report literal lacks the constructor's witness
    const forged: ConvergenceReport = { schemaVersion: 1, kind: "fix-round-convergence", rounds: made.rounds, summary: "invented",
      recommendation: { kind: "continue", reason: "first-round" }, advisoryDefault: "triage-on-merit" };
    expect(forged.summary).not.toBe(made.summary);
  });

  it("has its witness, and the as-reviewed one, cast nowhere in the engine but by the core that mints them", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
    const casts = readdirSync(src, { recursive: true, encoding: "utf-8" }).filter(file => file.endsWith(".ts"))
      .flatMap(file => [...readFileSync(join(src, file), "utf-8").matchAll(/\bas\s+(?:unknown\s+as\s+)?(ConvergenceReport|AsReviewedFile)\b/gu)]
        .map(cast => `${relative(src, join(src, file))}: ${cast[1]}`));
    expect(casts.sort()).toEqual(["core/fix-round-convergence.ts: AsReviewedFile", "core/fix-round-convergence.ts: ConvergenceReport"]);
  });
});

describe("reviewedRoundOf", () => {
  const digest = "1".repeat(64);
  const recorded = {
    runId: "review-2", headRevision: LATER_HEAD, scope: "branch" as const,
    snapshot: [{ kind: "present" as const, path: "src/a.ts", digest }, { kind: "absent" as const, path: "src/gone.ts" },
      { kind: "historical-unknown" as const, path: "src/old.ts" }],
    advisories: [{ file: "src/a.ts", line: 2 }, { file: "../outside.ts", line: 1 }, { file: null, line: null }],
    criticals: [{ file: "src/a.ts", line: 4 }, { file: "/abs.ts", line: 2 }], inheritedCriticals: 1,
  };

  it("reads the bytes the review recorded per scope path, and where each Finding points", () => {
    expect(reviewedRoundOf(recorded)).toEqual({ ok: true, value: {
      runId: "review-2", headRevision: LATER_HEAD, scope: "branch",
      criticals: [{ file: "src/a.ts", line: 4 }, { file: null, line: 2 }], inheritedCriticals: 1,
      reviewed: new Map<string, ReviewedBytes>([["src/a.ts", { kind: "present", sha256: digest }], ["src/gone.ts", { kind: "absent" }],
        ["src/old.ts", { kind: "unknown" }]]),
      advisories: [{ file: "src/a.ts", line: 2 }, { file: null, line: 1 }, { file: null, line: null }],
    } });
  });

  it("counts a first round's surviving criticals, its own and the inherited", () => {
    const read = reviewedRoundOf(recorded);
    if (!read.ok) throw new Error("the fixture round is readable");
    expect(firstRoundOf(read.value)).toEqual({ runId: "review-2", headRevision: LATER_HEAD, survivingCriticals: 3, advisories: 3 });
  });

  it("refuses a recorded head that is not a commit name", () => {
    expect(reviewedRoundOf({ ...recorded, headRevision: "HEAD" })).toEqual({ ok: false, error: { kind: "head-not-a-commit", head: "HEAD" } });
  });

  it("refuses a scope path that is not a canonical repository path", () => {
    expect(reviewedRoundOf({ ...recorded, snapshot: [{ kind: "absent", path: "./src/a.ts" }] }))
      .toEqual({ ok: false, error: { kind: "non-canonical-path", path: "./src/a.ts" } });
  });
});

/** A round's head holding `files`, which records every read in order, so a test sees what was asked. */
function recordingHead(files: Readonly<Record<string, Readonly<{ bytes: HeadBytes; lines?: readonly GitSha[] }>>>) {
  const reads: string[] = [];
  const head: HeadReader<string> = {
    bytes: (file) => {
      reads.push(`bytes ${file}`);
      return { ok: true, value: files[file]?.bytes ?? { kind: "absent" } };
    },
    blame: (file) => {
      reads.push(`blame ${file}`);
      const lines = files[file]?.lines;
      return lines === undefined ? { ok: false, error: `${file} has no blame` } : { ok: true, value: lines };
    },
  };
  return { head, reads };
}

describe("attributeRound", () => {
  const sha = (digit: string) => digit.repeat(64);
  const reviewedRound = (advisories: readonly FindingLocation[], criticals: readonly FindingLocation[] = []): ReviewedRound => ({
    runId: "review-2", headRevision: LATER_HEAD, scope: "branch", criticals, inheritedCriticals: 2,
    reviewed: new Map<ReviewPath, ReviewedBytes>([
      [path("src/a.ts"), { kind: "present", sha256: sha("1") }],
      [path("src/gone.ts"), { kind: "absent" }],
      [path("src/dirty.ts"), { kind: "present", sha256: sha("1") }],
    ]),
    advisories,
  });
  const files = {
    "src/a.ts": { bytes: { kind: "blob", sha256: sha("1") }, lines: [FEATURE, FIX] },
    "src/dirty.ts": { bytes: { kind: "blob", sha256: sha("2") }, lines: [FIX] },
  } as const;

  it("names who last wrote each advisory's line, and why one cannot be traced", () => {
    const advisories = [
      findingLocation("src/a.ts", 2), findingLocation("src/a.ts", 1), findingLocation("src/a.ts", 3),
      findingLocation("src/gone.ts", 1), findingLocation("src/a.ts", null), findingLocation(null, 4),
      findingLocation("../outside.ts", 1), findingLocation("src/dirty.ts", 1),
    ];
    expect(attributeRound(reviewedRound(advisories), new Set([FIX]), recordingHead(files).head)).toEqual({ ok: true, value: {
      runId: "review-2", headRevision: LATER_HEAD, scope: "branch", criticals: [], inheritedCriticals: 2, advisories: [
        { kind: "self-inflicted", commit: FIX },
        { kind: "earlier", commit: FEATURE },
        { kind: "untraceable", cause: "past-end-of-file" },
        { kind: "untraceable", cause: "absent-at-head" },
        { kind: "untraceable", cause: "no-location" },
        { kind: "untraceable", cause: "no-location" },
        { kind: "untraceable", cause: "no-location" },
        { kind: "untraceable", cause: "uncommitted-at-review" },
      ] } });
  });

  it("reads each located file once, in order, and blames only a file whose head bytes the review read", () => {
    const { head, reads } = recordingHead(files);
    const advisories = [findingLocation("src/a.ts", 2), findingLocation("src/a.ts", 9), findingLocation("src/dirty.ts", 1),
      findingLocation("src/c.ts", null), findingLocation("src/gone.ts", 1), findingLocation("/abs.ts", 1), findingLocation("src/dirty.ts", 2)];
    expect(attributeRound(reviewedRound(advisories), new Set(), head).ok).toBe(true);
    expect(reads).toEqual(["bytes src/a.ts", "blame src/a.ts", "bytes src/dirty.ts", "bytes src/gone.ts"]);
  });

  it("attributes the criticals first, and reads a file both severities name once", () => {
    const { head, reads } = recordingHead(files);
    const round = reviewedRound([findingLocation("src/a.ts", 1)], [findingLocation("src/dirty.ts", 1), findingLocation("src/a.ts", 2)]);
    expect(attributeRound(round, new Set([FIX]), head)).toMatchObject({ ok: true, value: {
      criticals: [{ kind: "untraceable", cause: "uncommitted-at-review" }, { kind: "self-inflicted", commit: FIX }],
      advisories: [{ kind: "earlier", commit: FEATURE }] } });
    expect(reads).toEqual(["bytes src/dirty.ts", "bytes src/a.ts", "blame src/a.ts"]);
  });

  it("refuses a critical on a file the review recorded no bytes for", () => {
    expect(attributeRound(reviewedRound([], [findingLocation("src/unrecorded.ts", 1)]), new Set(), recordingHead(files).head))
      .toEqual({ ok: false, error: { kind: "unrecorded-file", file: "src/unrecorded.ts" } });
  });

  it("refuses an advisory on a file the review recorded no bytes for, instead of reading it as an edit", () => {
    const { head, reads } = recordingHead(files);
    expect(attributeRound(reviewedRound([findingLocation("src/a.ts", 1), findingLocation("src/unrecorded.ts", 1)]), new Set(), head))
      .toEqual({ ok: false, error: { kind: "unrecorded-file", file: "src/unrecorded.ts" } });
    expect(reads).not.toContain("bytes src/unrecorded.ts");
  });

  it("blames only a file the core read as the review did: a bare review path is no proof", () => {
    const { head } = recordingHead(files);
    // @ts-expect-error a review path is not an AsReviewedFile, which only the core mints
    expect(head.blame(path("src/a.ts"))).toEqual({ ok: true, value: [FEATURE, FIX] });
  });

  it("refuses the round with the head's own refusal", () => {
    const { head } = recordingHead({ "src/a.ts": { bytes: { kind: "blob", sha256: sha("1") } } });
    expect(attributeRound(reviewedRound([findingLocation("src/a.ts", 1)]), new Set(), head)).toEqual({ ok: false, error: "src/a.ts has no blame" });
  });
});

describe("compareWithHead", () => {
  const sha = (digit: string) => digit.repeat(64);

  it("blames the head only when the review read its exact bytes", () => {
    expect(compareWithHead({ kind: "present", sha256: sha("1") }, { kind: "blob", sha256: sha("1") })).toBe("as-reviewed");
  });

  it("reads a staged, unstaged or untracked edit, or an unrecorded one, as not what the review read", () => {
    expect(compareWithHead({ kind: "present", sha256: sha("1") }, { kind: "blob", sha256: sha("2") })).toBe("not-as-reviewed");
    expect(compareWithHead({ kind: "present", sha256: sha("1") }, { kind: "absent" })).toBe("not-as-reviewed");
    expect(compareWithHead({ kind: "absent" }, { kind: "blob", sha256: sha("1") })).toBe("not-as-reviewed");
    expect(compareWithHead({ kind: "unknown" }, { kind: "blob", sha256: sha("1") })).toBe("not-as-reviewed");
  });

  it("finds a file absent when the head holds none and the review recorded none, as absent or as not recorded", () => {
    expect(compareWithHead({ kind: "absent" }, { kind: "absent" })).toBe("absent");
    expect(compareWithHead({ kind: "unknown" }, { kind: "absent" })).toBe("absent");
  });
});

describe("Git output parsers", () => {
  it("reads git blame --porcelain: groups, repeated commits without metadata, and tab-led content", () => {
    const porcelain = [
      `${FEATURE} 1 1 2`, "author Fixture", "author-mail <fixture@example.invalid>", "summary feature", "filename src/a.ts", "\tconst a = 1;",
      `${FEATURE} 2 2`, `\t${FIX} 9 9 9`,
      `${FIX} 1 3 1`, "author Fixture", "previous " + FEATURE + " src/a.ts", "summary fix", "filename src/a.ts", "\t\tindented",
      `${FEATURE} 3 4 1`, "filename src/a.ts", "\t",
      "",
    ].join("\n");
    expect(parseBlamePorcelain(porcelain)).toEqual({ ok: true, value: [FEATURE, FEATURE, FIX, FEATURE] });
  });

  it("reads an empty file as no lines", () => {
    expect(parseBlamePorcelain("")).toEqual({ ok: true, value: [] });
  });

  it("refuses a gap in the final line numbers, a stray row, and a truncated entry", () => {
    expect(parseBlamePorcelain(`${FEATURE} 1 2 1\n\tx\n`)).toMatchObject({ ok: false, error: { command: "blame" } });
    expect(parseBlamePorcelain("fatal: no such path\n")).toMatchObject({ ok: false, error: { command: "blame" } });
    expect(parseBlamePorcelain(`${FEATURE} 1 1 1\nsummary x\n`)).toMatchObject({ ok: false, error: { detail: "the last line entry has no content row" } });
  });

  it("refuses a repeated final line number and a zero line number, so no line moves onto another commit", () => {
    expect(parseBlamePorcelain(`${FEATURE} 1 1 2\n\tx\n${FIX} 2 1\n\ty\n`))
      .toEqual({ ok: false, error: { kind: "malformed-git-output", command: "blame", detail: "line 1 follows line 1" } });
    expect(parseBlamePorcelain(`${FEATURE} 1 0 1\n\tx\n`)).toMatchObject({ ok: false, error: { command: "blame" } });
  });

  it("reads git rev-list as a set of commit names and refuses anything else", () => {
    expect(parseCommitListing(`${FIX}\n${FEATURE}\n`)).toEqual({ ok: true, value: new Set([FIX, FEATURE]) });
    expect(parseCommitListing("")).toEqual({ ok: true, value: new Set() });
    expect(parseCommitListing(`${FIX}\nwarning: x\n`)).toMatchObject({ ok: false, error: { command: "rev-list" } });
  });
});
