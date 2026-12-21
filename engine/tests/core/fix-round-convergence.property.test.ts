/**
 * core/fix-round-convergence (loom#412): properties of the blame reader, the
 * attribution and the convergence report.
 *
 *  - The porcelain reader recovers, line by line, the commits a renderer of
 *    Git's own format wrote, whatever the content holds.
 *  - Attribution partitions a round's advisories, and is monotone in the
 *    commits written since the previous round.
 *  - The report is invariant under reordering a round's advisories, and a later
 *    round never changes what an earlier one reported.
 *  - The summary warns that a share is mostly unmeasured exactly when a later
 *    round's untraceable advisories outnumber its traceable ones.
 *  - A stored report reads back as itself, and any change to a field its
 *    rounds derive is refused (ADR-0158).
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  FIX_ROUND_LIMIT, advisoryLocation, assessConvergence, attributeAdvisories, compareWithHead, filesToBlame, parseBlamePorcelain,
  type AdvisoryAttribution, type AdvisoryLocation, type FileBlame, type FixRounds, type HeadBytes, type ReviewedBytes, type RoundAncestry,
} from "../../src/core/fix-round-convergence";
import type { GitSha } from "../../src/core/git-sha";
import { fixRoundConvergenceReportSchema } from "../../src/core/standalone-lineage-contract";

/** Test-minted commit names: 40 repeated hex digits are a valid Git object id. */
const COMMITS = ["a", "b", "c", "d", "e"].map(digit => digit.repeat(40) as GitSha);
const commitName = fc.constantFrom(...COMMITS);

/** A source line's content: any text without a newline, header look-alikes and leading tabs included. */
const content = fc.oneof(
  fc.string({ maxLength: 20 }).map(text => text.replace(/\n/gu, " ")),
  commitName.map(name => `${name} 1 1 1`),
  fc.constant("\tindented"),
);

/**
 * Git's porcelain format, written independently of the reader: consecutive
 * lines of one commit form a group whose first header carries the count, and
 * a commit's metadata follows only its first appearance.
 */
function renderPorcelain(lines: readonly Readonly<{ commit: GitSha; content: string }>[]): string {
  const seen = new Set<GitSha>();
  const rows: string[] = [];
  lines.forEach((line, index) => {
    const opensGroup = index === 0 || lines[index - 1].commit !== line.commit;
    let count = 0;
    while (opensGroup && lines[index + count]?.commit === line.commit) count += 1;
    rows.push(`${line.commit} ${index + 7} ${index + 1}${opensGroup ? ` ${count}` : ""}`);
    if (!seen.has(line.commit)) {
      seen.add(line.commit);
      rows.push("author Fixture", "author-time 1700000000", `summary ${line.content}`, "boundary");
    }
    if (opensGroup) rows.push("filename src/a.ts");
    rows.push(`\t${line.content}`);
  });
  return rows.length === 0 ? "" : `${rows.join("\n")}\n`;
}

const blamedLines = fc.array(fc.record({ commit: commitName, content }), { maxLength: 30 });

describe("parseBlamePorcelain", () => {
  it("recovers the commit of every line Git's format names, line 1 first", () => {
    fc.assert(fc.property(blamedLines, (lines) => {
      expect(parseBlamePorcelain(renderPorcelain(lines))).toEqual({ ok: true, value: lines.map(({ commit }) => commit) });
    }));
  });

  it("refuses a listing with one line entry dropped from the middle", () => {
    fc.assert(fc.property(blamedLines.filter(lines => lines.length >= 2), fc.nat(), (lines, pick) => {
      const rows = renderPorcelain(lines).split("\n");
      const headers = rows.flatMap((row, index) => /^[0-9a-f]{40} /u.test(row) && (index === 0 || rows[index - 1].startsWith("\t")) ? [index] : []);
      const dropped = headers[pick % (headers.length - 1)];
      const end = rows.findIndex((row, index) => index > dropped && row.startsWith("\t"));
      const damaged = [...rows.slice(0, dropped), ...rows.slice(end + 1)].join("\n");
      expect(parseBlamePorcelain(damaged).ok).toBe(false);
    }));
  });
});

const FILES = ["src/a.ts", "src/b.ts", "src/c.ts", "src/dirty.ts"];
const location: fc.Arbitrary<AdvisoryLocation> = fc.tuple(
  fc.option(fc.constantFrom(...FILES, "../outside.ts"), { nil: null }),
  fc.option(fc.integer({ min: 1, max: 8 }), { nil: null }),
).map(([file, line]) => advisoryLocation(file, line));

const fileBlame: fc.Arbitrary<FileBlame> = fc.oneof(
  fc.constant<FileBlame>({ kind: "absent" }),
  fc.constant<FileBlame>({ kind: "not-as-reviewed" }),
  fc.array(commitName, { maxLength: 8 }).map((lines): FileBlame => ({ kind: "present", lines })),
);

/** A round's advisories with every file `filesToBlame` names blamed. */
const round = fc.record({
  advisories: fc.array(location, { maxLength: 20 }),
  writtenSincePrevious: fc.subarray(COMMITS).map(names => new Set(names)),
  blames: fc.tuple(...FILES.map(() => fileBlame)),
}).map(({ advisories, writtenSincePrevious, blames }) => ({
  advisories,
  ancestry: { writtenSincePrevious,
    blame: new Map(filesToBlame(advisories).map(file => [file, blames[FILES.indexOf(file)]])) } satisfies RoundAncestry,
}));

const attributed = (advisories: readonly AdvisoryLocation[], ancestry: RoundAncestry): readonly AdvisoryAttribution[] => {
  const result = attributeAdvisories(advisories, ancestry);
  if (!result.ok) throw new Error(`unblamed ${result.error.file}`);
  return result.value;
};

const selfInflicted = (attributions: readonly AdvisoryAttribution[]) => attributions.filter(({ kind }) => kind === "self-inflicted").length;

describe("attributeAdvisories", () => {
  it("attributes every advisory exactly once when each file filesToBlame names is blamed", () => {
    fc.assert(fc.property(round, ({ advisories, ancestry }) => {
      expect(attributed(advisories, ancestry)).toHaveLength(advisories.length);
    }));
  });

  it("is monotone in the commits written since the previous round", () => {
    fc.assert(fc.property(round, fc.subarray(COMMITS), ({ advisories, ancestry }, more) => {
      const widened = { ...ancestry, writtenSincePrevious: new Set([...ancestry.writtenSincePrevious, ...more]) };
      const before = attributed(advisories, ancestry);
      const after = attributed(advisories, widened);
      expect(selfInflicted(after)).toBeGreaterThanOrEqual(selfInflicted(before));
      // Only an earlier attribution may change, and only to self-inflicted.
      before.forEach((attribution, index) => {
        if (attribution.kind !== "earlier") expect(after[index]).toEqual(attribution);
      });
    }));
  });

  it("finds nothing self-inflicted when nothing was written since the previous round", () => {
    fc.assert(fc.property(round, ({ advisories, ancestry }) => {
      expect(selfInflicted(attributed(advisories, { ...ancestry, writtenSincePrevious: new Set() }))).toBe(0);
    }));
  });
});

describe("compareWithHead", () => {
  const sha256 = fc.constantFrom("1", "2", "3").map(digit => digit.repeat(64));
  const reviewed: fc.Arbitrary<ReviewedBytes> = fc.oneof(
    sha256.map((digest): ReviewedBytes => ({ kind: "present", sha256: digest })),
    fc.constant<ReviewedBytes>({ kind: "absent" }), fc.constant<ReviewedBytes>({ kind: "unknown" }));
  const head: fc.Arbitrary<HeadBytes> = fc.oneof(
    sha256.map((digest): HeadBytes => ({ kind: "blob", sha256: digest })), fc.constant<HeadBytes>({ kind: "absent" }));

  it("blames the head exactly when the review recorded the head blob's bytes, and calls a file absent only when neither side holds one", () => {
    fc.assert(fc.property(reviewed, head, (review, atHead) => {
      const comparison = compareWithHead(review, atHead);
      const same = review.kind === "present" && atHead.kind === "blob" && review.sha256 === atHead.sha256;
      expect(comparison === "as-reviewed").toBe(same);
      expect(comparison === "absent").toBe(atHead.kind === "absent" && review.kind !== "present");
    }));
  });
});

const attribution: fc.Arbitrary<AdvisoryAttribution> = fc.oneof(
  commitName.map((commit): AdvisoryAttribution => ({ kind: "self-inflicted", commit })),
  commitName.map((commit): AdvisoryAttribution => ({ kind: "earlier", commit })),
  fc.constantFrom("no-location", "uncommitted-at-review", "absent-at-head", "past-end-of-file" as const)
    .map((cause): AdvisoryAttribution => ({ kind: "untraceable", cause })),
);

const review = (index: number, survivingCriticals: number) =>
  ({ runId: `review-${index}`, headRevision: COMMITS[index % COMMITS.length], survivingCriticals });

const fixRounds: fc.Arbitrary<FixRounds> = fc.record({
  first: fc.record({ criticals: fc.nat({ max: 2 }), advisories: fc.nat({ max: 30 }) }),
  later: fc.array(fc.record({ criticals: fc.nat({ max: 2 }), advisories: fc.array(attribution, { maxLength: 30 }) }), { maxLength: 5 }),
}).map(({ first, later }) => ({
  first: { ...review(1, first.criticals), advisories: first.advisories },
  later: later.map((round, index) => ({ ...review(index + 2, round.criticals), advisories: round.advisories })),
}));

describe("assessConvergence", () => {
  it("accounts for every advisory of a later round, and its share stays within 0-100%", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      for (const report of assessConvergence(rounds).rounds) {
        if (report.kind !== "later") continue;
        const { selfInflicted, earlier, untraceable } = report.attribution;
        expect(selfInflicted + earlier + untraceable).toBe(report.advisories);
        if (report.selfInflictedShare !== null) {
          expect(report.selfInflictedShare.percent).toBeGreaterThanOrEqual(0);
          expect(report.selfInflictedShare.percent).toBeLessThanOrEqual(100);
        }
      }
    }));
  });

  it("is unchanged by the order a round's advisories arrive in", () => {
    const reordered = fixRounds.chain(rounds => fc.tuple(fc.constant(rounds), fc.tuple(...rounds.later.map(round =>
      fc.shuffledSubarray([...round.advisories], { minLength: round.advisories.length })))));
    fc.assert(fc.property(reordered, ([rounds, shuffledAdvisories]) => {
      const shuffled = { ...rounds, later: rounds.later.map((round, index) => ({ ...round, advisories: shuffledAdvisories[index] })) };
      expect(assessConvergence(shuffled)).toEqual(assessConvergence(rounds));
    }));
  });

  it("a later round never changes what an earlier round reported", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const full = assessConvergence(rounds).rounds;
      rounds.later.forEach((_, index) => {
        const prefix = assessConvergence({ ...rounds, later: rounds.later.slice(0, index) }).rounds;
        expect(full.slice(0, prefix.length)).toEqual(prefix);
      });
    }));
  });

  it("never stops on a first round or while a critical survives, and defers by default only in a later round without one", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      const latest = report.rounds[report.rounds.length - 1];
      if (latest.kind === "first" || latest.survivingCriticals > 0) expect(report.recommendation.kind).toBe("continue");
      expect(report.advisoryDefault).toBe(latest.kind === "later" && latest.survivingCriticals === 0 ? "deferred" : "triage-on-merit");
    }));
  });

  it("reports the share as unmeasured exactly when a later round falls with nothing traceable", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      const latest = report.rounds[report.rounds.length - 1];
      const untraced = latest.kind === "later" && latest.survivingCriticals === 0 && latest.trend === "falling" && latest.selfInflictedShare === null;
      const isUntraced = report.recommendation.kind === "continue" && report.recommendation.reason === "falling-untraced";
      expect(isUntraced).toBe(untraced);
    }));
  });

  it("flags a later round's share as mostly unmeasured exactly when its untraceable advisories outnumber a nonzero traceable count", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      const lines = report.summary.split("; ").filter(line => line.startsWith("round "));
      report.rounds.forEach((round, index) => {
        const traceable = round.kind === "later" ? round.attribution.selfInflicted + round.attribution.earlier : 0;
        const mostlyUnmeasured = round.kind === "later" && traceable > 0 && round.attribution.untraceable > traceable;
        expect(lines[index].endsWith(": mostly unmeasured")).toBe(mostlyUnmeasured);
      });
    }));
  });
});

/** The report as a disposition stores it: JSON bytes, read back as untyped data. */
const stored = (raw: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;

/** A stored report read back by the schema every disposition reader uses: the report it rebuilds, or null when refused. */
const readBack = (raw: unknown) => {
  const parsed = fixRoundConvergenceReportSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

describe("the stored convergence report", () => {
  it("reads a stored report back as exactly the report its rounds give", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      expect(readBack(stored(report))).toEqual(report);
    }));
  });

  it("refuses a stored report whose verdict, default or summary was edited", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = stored(assessConvergence(rounds));
      const edits: readonly Record<string, unknown>[] = [
        { ...report, summary: `${String(report.summary)} ` },
        { ...report, advisoryDefault: report.advisoryDefault === "deferred" ? "triage-on-merit" : "deferred" },
        { ...report, recommendation: (report.recommendation as { kind: string }).kind === "continue"
          ? { kind: "stop-noise-floor", reasons: ["advisories-not-falling"] } : { kind: "continue", reason: "converging" } },
        { ...report, schemaVersion: 2 },
        { ...report, extra: true },
      ];
      for (const edited of edits) expect(readBack(edited)).toBeNull();
    }));
  });

  it("refuses a stored round whose derived counts disagree with its own facts", () => {
    fc.assert(fc.property(fixRounds, fc.nat(), (rounds, pick) => {
      const report = stored(assessConvergence(rounds));
      const reports = report.rounds as Record<string, unknown>[];
      const index = pick % reports.length;
      const round = reports[index]!;
      // A bumped count disagrees with what the rounds rebuild: a later round's count is the sum of its attribution, and a first
      // round's, though read as a fact, is named in the summary and trend, which the rebuild no longer matches.
      const edited = { ...report, rounds: reports.map((other, at) => at === index ? { ...round, advisories: Number(round.advisories) + 1 } : other) };
      expect(readBack(edited)).toBeNull();
    }));
  });

  it("refuses a report with no rounds, or with rounds missing their facts", () => {
    expect(readBack({ schemaVersion: 1, kind: "fix-round-convergence", rounds: [] })).toBeNull();
    expect(readBack(null)).toBeNull();
    expect(readBack({ rounds: [{ kind: "first", runId: "review-1" }] })).toBeNull();
    expect(readBack({ rounds: [{ kind: "first", runId: "review-1", headRevision: COMMITS[0], survivingCriticals: -1, advisories: 0 }] })).toBeNull();
    expect(readBack({ rounds: [{ kind: "first", runId: "review-1", headRevision: "not-a-commit", survivingCriticals: 0, advisories: 0 }] })).toBeNull();
  });

  it("holds at most FIX_ROUND_LIMIT rounds", () => {
    const branch = (count: number): FixRounds => ({
      first: { runId: "review-1", headRevision: COMMITS[0]!, survivingCriticals: 0, advisories: 1 },
      later: Array.from({ length: count - 1 }, (_, index) => ({ runId: `review-${index + 2}`, headRevision: COMMITS[0]!, survivingCriticals: 0, advisories: [] })),
    });
    const atLimit = assessConvergence(branch(FIX_ROUND_LIMIT));
    expect(readBack(stored(atLimit))).toEqual(atLimit);
    expect(readBack(stored(assessConvergence(branch(FIX_ROUND_LIMIT + 1))))).toBeNull();
  });
});
