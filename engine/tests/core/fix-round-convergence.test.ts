/**
 * core/fix-round-convergence (loom#412): example rounds, including the three
 * rounds the issue measured on one Spring Boot PR, and the Git outputs the
 * attribution reads.
 */
import { describe, expect, it } from "vitest";
import {
  advisoryLocation, assessConvergence, attributeAdvisories, compareWithHead, filesToBlame, parseBlamePorcelain, parseCommitListing, recordedFilesToBlame,
  type AdvisoryAttribution, type FixRounds, type LaterFixRound, type RoundAncestry,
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

  it("says the share is mostly unmeasured when untraceable advisories outnumber the traceable ones", () => {
    const report = assessConvergence(rounds(30, later("review-2", attributed(0, 1, 25))));
    expect(report.recommendation).toEqual({ kind: "continue", reason: "converging" });
    expect(report.summary).toBe([
      "round 1: 0 surviving criticals, 30 advisories",
      "round 2: 0 surviving criticals, 26 advisories (falling from 30), 0 of 1 traceable self-inflicted (0%), 25 untraceable: mostly unmeasured",
      "continue: advisories are falling and at most half are self-inflicted",
      "advisory default: deferred",
    ].join("; "));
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

describe("attributeAdvisories", () => {
  const ancestry: RoundAncestry = {
    writtenSincePrevious: new Set([FIX]),
    blame: new Map([
      [path("src/a.ts"), { kind: "present", lines: [FEATURE, FIX] }],
      [path("src/gone.ts"), { kind: "absent" }],
      [path("src/dirty.ts"), { kind: "not-as-reviewed" }],
    ]),
  };

  it("names who last wrote each advisory's line, and why one cannot be traced", () => {
    const advisories = [
      advisoryLocation("src/a.ts", 2), advisoryLocation("src/a.ts", 1), advisoryLocation("src/a.ts", 3),
      advisoryLocation("src/gone.ts", 1), advisoryLocation("src/a.ts", null), advisoryLocation(null, 4),
      advisoryLocation("../outside.ts", 1), advisoryLocation("src/dirty.ts", 1),
    ];
    expect(attributeAdvisories(advisories, ancestry)).toEqual({ ok: true, value: [
      { kind: "self-inflicted", commit: FIX },
      { kind: "earlier", commit: FEATURE },
      { kind: "untraceable", cause: "past-end-of-file" },
      { kind: "untraceable", cause: "absent-at-head" },
      { kind: "untraceable", cause: "no-location" },
      { kind: "untraceable", cause: "no-location" },
      { kind: "untraceable", cause: "no-location" },
      { kind: "untraceable", cause: "uncommitted-at-review" },
    ] });
  });

  it("looks up each located file once, and none without a line or a canonical path", () => {
    const advisories = [advisoryLocation("src/a.ts", 2), advisoryLocation("src/a.ts", 9), advisoryLocation("src/b.ts", 1),
      advisoryLocation("src/c.ts", null), advisoryLocation("src/dirty.ts", 1), advisoryLocation("/abs.ts", 1)];
    expect(filesToBlame(advisories)).toEqual(["src/a.ts", "src/b.ts", "src/dirty.ts"]);
  });

  it("refuses rather than guess when a file to blame was never blamed", () => {
    expect(attributeAdvisories([advisoryLocation("src/new.ts", 1)], ancestry))
      .toEqual({ ok: false, error: { kind: "unblamed-file", file: "src/new.ts" } });
  });
});

describe("recordedFilesToBlame", () => {
  const sha256 = "1".repeat(64);

  it("pairs each located file with the bytes its review recorded", () => {
    const reviewed = new Map([[path("src/a.ts"), { kind: "present" as const, sha256 }], [path("src/gone.ts"), { kind: "absent" as const }]]);
    expect(recordedFilesToBlame([advisoryLocation("src/a.ts", 1), advisoryLocation("src/gone.ts", 2), advisoryLocation("src/a.ts", 3),
      advisoryLocation("src/c.ts", null)], reviewed)).toEqual({ ok: true, value: [
      { file: "src/a.ts", reviewed: { kind: "present", sha256 } },
      { file: "src/gone.ts", reviewed: { kind: "absent" } },
    ] });
  });

  it("refuses an advisory on a file the review recorded no bytes for, instead of reading it as an edit", () => {
    expect(recordedFilesToBlame([advisoryLocation("src/a.ts", 1), advisoryLocation("src/unrecorded.ts", 1)],
      new Map([[path("src/a.ts"), { kind: "present" as const, sha256 }]])))
      .toEqual({ ok: false, error: { kind: "unrecorded-file", file: "src/unrecorded.ts" } });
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

  it("finds a file absent when neither the review nor the head held one", () => {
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
