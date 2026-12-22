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
  advisoryLocation, assessConvergence, attributeRound, compareWithHead, convergenceReportOf, parseBlamePorcelain, parseCommitListing, reviewedRoundOf,
  type AdvisoryAttribution, type AdvisoryLocation, type ConvergenceReport, type FixRounds, type HeadBytes, type HeadReader, type LaterFixRound,
  type ReviewedBytes, type ReviewedRound,
} from "../../src/core/fix-round-convergence";
import { parseGitSha, type GitSha } from "../../src/core/git-sha";
import { parseReviewPath, type ReviewPath } from "../../src/core/review-path";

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

const attributed = (selfInflicted: number, earlier: number, untraceable = 0): readonly AdvisoryAttribution[] => [
  ...Array.from({ length: selfInflicted }, () => ({ kind: "self-inflicted" as const, commit: FIX })),
  ...Array.from({ length: earlier }, () => ({ kind: "earlier" as const, commit: FEATURE })),
  ...Array.from({ length: untraceable }, () => ({ kind: "untraceable" as const, cause: "no-location" as const })),
];

const later = (runId: string, advisories: readonly AdvisoryAttribution[], survivingCriticals = 0): LaterFixRound =>
  ({ runId, headRevision: LATER_HEAD, survivingCriticals, advisories });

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

  it("continues while a critical survives, whatever the advisories do, and triages them on merit", () => {
    const report = assessConvergence(rounds(5, later("review-2", attributed(9, 0), 1)));
    expect(report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
    expect(report.advisoryDefault).toBe("triage-on-merit");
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

describe("the convergence report", () => {
  it("is made only by its constructor, so no report can contradict its own rounds", () => {
    const made = convergenceReportOf({ runId: "review-1", headRevision: FEATURE, survivingCriticals: 0, advisories: 1 }, []);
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
    runId: "review-2", headRevision: LATER_HEAD, survivingCriticals: 1,
    snapshot: [{ kind: "present" as const, path: "src/a.ts", digest }, { kind: "absent" as const, path: "src/gone.ts" },
      { kind: "historical-unknown" as const, path: "src/old.ts" }],
    advisories: [{ file: "src/a.ts", line: 2 }, { file: "../outside.ts", line: 1 }, { file: null, line: null }],
  };

  it("reads the bytes the review recorded per scope path, and where each advisory points", () => {
    expect(reviewedRoundOf(recorded)).toEqual({ ok: true, value: {
      review: { runId: "review-2", headRevision: LATER_HEAD, survivingCriticals: 1 },
      reviewed: new Map<string, ReviewedBytes>([["src/a.ts", { kind: "present", sha256: digest }], ["src/gone.ts", { kind: "absent" }],
        ["src/old.ts", { kind: "unknown" }]]),
      advisories: [{ file: "src/a.ts", line: 2 }, { file: null, line: 1 }, { file: null, line: null }],
    } });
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
  const reviewedRound = (advisories: readonly AdvisoryLocation[]): ReviewedRound => ({
    review: { runId: "review-2", headRevision: LATER_HEAD, survivingCriticals: 0 },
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
      advisoryLocation("src/a.ts", 2), advisoryLocation("src/a.ts", 1), advisoryLocation("src/a.ts", 3),
      advisoryLocation("src/gone.ts", 1), advisoryLocation("src/a.ts", null), advisoryLocation(null, 4),
      advisoryLocation("../outside.ts", 1), advisoryLocation("src/dirty.ts", 1),
    ];
    expect(attributeRound(reviewedRound(advisories), new Set([FIX]), recordingHead(files).head)).toEqual({ ok: true, value: {
      runId: "review-2", headRevision: LATER_HEAD, survivingCriticals: 0, advisories: [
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
    const advisories = [advisoryLocation("src/a.ts", 2), advisoryLocation("src/a.ts", 9), advisoryLocation("src/dirty.ts", 1),
      advisoryLocation("src/c.ts", null), advisoryLocation("src/gone.ts", 1), advisoryLocation("/abs.ts", 1), advisoryLocation("src/dirty.ts", 2)];
    expect(attributeRound(reviewedRound(advisories), new Set(), head).ok).toBe(true);
    expect(reads).toEqual(["bytes src/a.ts", "blame src/a.ts", "bytes src/dirty.ts", "bytes src/gone.ts"]);
  });

  it("refuses an advisory on a file the review recorded no bytes for, instead of reading it as an edit", () => {
    const { head, reads } = recordingHead(files);
    expect(attributeRound(reviewedRound([advisoryLocation("src/a.ts", 1), advisoryLocation("src/unrecorded.ts", 1)]), new Set(), head))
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
    expect(attributeRound(reviewedRound([advisoryLocation("src/a.ts", 1)]), new Set(), head)).toEqual({ ok: false, error: "src/a.ts has no blame" });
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
