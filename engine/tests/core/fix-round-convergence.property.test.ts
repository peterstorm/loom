/**
 * core/fix-round-convergence (loom#412): properties of the blame reader, the
 * attribution and the convergence report.
 *
 *  - The porcelain reader recovers, line by line, the commits a renderer of
 *    Git's own format wrote, whatever the content holds.
 *  - Attribution partitions a round's advisories, and is monotone in the
 *    commits written since the previous round. It reads each located file
 *    from the head once, and blames only a file whose head bytes the review
 *    read.
 *  - The report is invariant under reordering a round's advisories, and a later
 *    round never changes what an earlier one reported.
 *  - The summary warns that a share is mostly unmeasured exactly when a later
 *    round's untraceable advisories outnumber its traceable ones, and a
 *    continuing latest round says so in its reason.
 *  - A stored report reads back as itself, and any change to a field its
 *    rounds derive is refused (ADR-0160).
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  FIX_ROUND_LIMIT, findingLocation, assessConvergence, attributeRound, compareWithHead, convergenceReportOf, parseBlamePorcelain,
  type FindingAttribution, type FindingLocation, type FixRounds, type HeadBytes, type HeadReader, type ReviewedBytes, type ReviewedRound,
} from "../../src/core/fix-round-convergence";
import type { ReviewPath } from "../../src/core/review-path";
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
const location: fc.Arbitrary<FindingLocation> = fc.tuple(
  fc.option(fc.constantFrom(...FILES, "../outside.ts"), { nil: null }),
  fc.option(fc.integer({ min: 1, max: 8 }), { nil: null }),
).map(([file, line]) => findingLocation(file, line));

const digestOf = fc.constantFrom("1", "2").map(digit => digit.repeat(64));
const reviewedBytes: fc.Arbitrary<ReviewedBytes> = fc.oneof(
  digestOf.map((sha256): ReviewedBytes => ({ kind: "present", sha256 })),
  fc.constant<ReviewedBytes>({ kind: "absent" }), fc.constant<ReviewedBytes>({ kind: "unknown" }));
const headBytes: fc.Arbitrary<HeadBytes> = fc.oneof(
  digestOf.map((sha256): HeadBytes => ({ kind: "blob", sha256 })), fc.constant<HeadBytes>({ kind: "absent" }));

/** One scope file: the bytes the review recorded, the head's bytes, and the head's blame. */
const scopeFile = fc.record({ reviewed: reviewedBytes, head: headBytes, lines: fc.array(commitName, { maxLength: 8 }) });

/** A later round over every file in `FILES`, its advisories, and the commits written since the previous round. */
const round = fc.record({
  advisories: fc.array(location, { maxLength: 20 }),
  criticals: fc.array(location, { maxLength: 5 }),
  writtenSincePrevious: fc.subarray(COMMITS).map(names => new Set(names)),
  files: fc.tuple(...FILES.map(() => scopeFile)),
}).map(({ advisories, criticals, writtenSincePrevious, files }) => {
  const table = new Map(FILES.map((file, index) => [file, files[index]!]));
  const reviewed: ReviewedRound = {
    runId: "review-2", headRevision: COMMITS[0]!, scope: "branch", criticals, inheritedCriticals: 0,
    reviewed: new Map([...table].map(([file, { reviewed: bytes }]) => [file as ReviewPath, bytes])),
    advisories,
  };
  return { round: reviewed, writtenSincePrevious, table };
});

type ScopeTable = ReadonlyMap<string, Readonly<{ reviewed: ReviewedBytes; head: HeadBytes; lines: readonly GitSha[] }>>;

/** The head `table` describes, recording every read in order. */
function headOf(table: ScopeTable): Readonly<{ head: HeadReader<never>; reads: string[] }> {
  const reads: string[] = [];
  const entry = (file: string) => {
    const found = table.get(file);
    if (found === undefined) throw new Error(`read outside the scope: ${file}`);
    return found;
  };
  return { reads, head: {
    bytes: (file) => { reads.push(`bytes ${file}`); return { ok: true, value: entry(file).head }; },
    blame: (file) => { reads.push(`blame ${file}`); return { ok: true, value: entry(file).lines }; },
  } };
}

const attributed = (reviewed: ReviewedRound, writtenSincePrevious: ReadonlySet<GitSha>, table: ScopeTable): readonly FindingAttribution[] => {
  const result = attributeRound(reviewed, writtenSincePrevious, headOf(table).head);
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`);
  return result.value.advisories;
};

const selfInflicted = (attributions: readonly FindingAttribution[]) => attributions.filter(({ kind }) => kind === "self-inflicted").length;

describe("attributeRound", () => {
  it("attributes every advisory exactly once", () => {
    fc.assert(fc.property(round, ({ round: reviewed, writtenSincePrevious, table }) => {
      expect(attributed(reviewed, writtenSincePrevious, table)).toHaveLength(reviewed.advisories.length);
    }));
  });

  it("is monotone in the commits written since the previous round", () => {
    fc.assert(fc.property(round, fc.subarray(COMMITS), ({ round: reviewed, writtenSincePrevious, table }, more) => {
      const before = attributed(reviewed, writtenSincePrevious, table);
      const after = attributed(reviewed, new Set([...writtenSincePrevious, ...more]), table);
      expect(selfInflicted(after)).toBeGreaterThanOrEqual(selfInflicted(before));
      // Only an earlier attribution may change, and only to self-inflicted.
      before.forEach((attribution, index) => {
        if (attribution.kind !== "earlier") expect(after[index]).toEqual(attribution);
      });
    }));
  });

  it("finds nothing self-inflicted when nothing was written since the previous round", () => {
    fc.assert(fc.property(round, ({ round: reviewed, table }) => {
      expect(selfInflicted(attributed(reviewed, new Set(), table))).toBe(0);
    }));
  });

  it("reads exactly the located files, each once, and blames only one whose head bytes the review read", () => {
    fc.assert(fc.property(round, ({ round: reviewed, writtenSincePrevious, table }) => {
      const { head, reads } = headOf(table);
      expect(attributeRound(reviewed, writtenSincePrevious, head).ok).toBe(true);
      const located = new Set([...reviewed.criticals, ...reviewed.advisories].flatMap(({ file, line }) => file !== null && line !== null ? [file] : []));
      expect(reads.filter(read => read.startsWith("bytes ")).map(read => read.slice(6)).sort()).toEqual([...located].sort());
      const blamed = reads.filter(read => read.startsWith("blame ")).map(read => read.slice(6));
      expect(new Set(blamed).size).toBe(blamed.length);
      for (const file of located) {
        const { reviewed: bytes, head: atHead } = table.get(file)!;
        expect(blamed.includes(file)).toBe(compareWithHead(bytes, atHead) === "as-reviewed");
      }
    }));
  });
});

describe("compareWithHead", () => {
  it("blames the head exactly when the review recorded the head blob's bytes, and calls a file absent only when neither side holds one", () => {
    fc.assert(fc.property(reviewedBytes, headBytes, (review, atHead) => {
      const comparison = compareWithHead(review, atHead);
      const same = review.kind === "present" && atHead.kind === "blob" && review.sha256 === atHead.sha256;
      expect(comparison === "as-reviewed").toBe(same);
      expect(comparison === "absent").toBe(atHead.kind === "absent" && review.kind !== "present");
    }));
  });
});

const attribution: fc.Arbitrary<FindingAttribution> = fc.oneof(
  commitName.map((commit): FindingAttribution => ({ kind: "self-inflicted", commit })),
  commitName.map((commit): FindingAttribution => ({ kind: "earlier", commit })),
  fc.constantFrom("no-location", "uncommitted-at-review", "absent-at-head", "past-end-of-file" as const)
    .map((cause): FindingAttribution => ({ kind: "untraceable", cause })),
);

const identity = (index: number) => ({ runId: `review-${index}`, headRevision: COMMITS[index % COMMITS.length]! });

const fixRounds: fc.Arbitrary<FixRounds> = fc.record({
  first: fc.record({ criticals: fc.nat({ max: 2 }), advisories: fc.nat({ max: 30 }) }),
  later: fc.array(fc.record({ scope: fc.constantFrom("branch" as const, "branch" as const, "fix" as const),
    criticals: fc.array(attribution, { maxLength: 2 }), inheritedCriticals: fc.nat({ max: 1 }),
    advisories: fc.array(attribution, { maxLength: 30 }) }), { maxLength: 5 }),
}).map(({ first, later }) => ({
  first: { ...identity(1), survivingCriticals: first.criticals, advisories: first.advisories },
  later: later.map((round, index) => ({ ...identity(index + 2), ...round })),
}));

/** The same rounds as a schema 1 report counted them: a Fix Review like every later round, and criticals only as a number. */
const v1Report = fixRounds.map(({ first, later }) => convergenceReportOf({ schemaVersion: 1, first, later: later.map((round) => {
  const count = (kind: FindingAttribution["kind"]) => round.advisories.filter(each => each.kind === kind).length;
  return { runId: round.runId, headRevision: round.headRevision, survivingCriticals: round.criticals.length + round.inheritedCriticals,
    attribution: { selfInflicted: count("self-inflicted"), earlier: count("earlier"), untraceable: count("untraceable") } };
}) }));

describe("assessConvergence", () => {
  it("accounts for every surviving critical of a later round", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const [, ...reports] = assessConvergence(rounds).rounds;
      expect(reports.map(({ survivingCriticals }) => survivingCriticals))
        .toEqual(rounds.later.map(({ criticals, inheritedCriticals }) => criticals.length + inheritedCriticals));
    }));
  });

  it("gives the same report of the other rounds when a Fix Review is left out, but for their numbers", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const unnumbered = (reports: ReturnType<typeof assessConvergence>["rounds"]) =>
        reports.filter(({ kind }) => kind !== "fix-review").map(({ round: _round, ...rest }) => rest);
      const without = { ...rounds, later: rounds.later.filter(({ scope }) => scope === "branch") };
      expect(unnumbered(assessConvergence(rounds).rounds)).toEqual(unnumbered(assessConvergence(without).rounds));
    }));
  });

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

  it("never stops on a first round or while a critical survives, and defers by default in every later round", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      const latest = report.rounds[report.rounds.length - 1];
      if (latest.kind === "first" || latest.survivingCriticals > 0) expect(report.recommendation.kind).toBe("continue");
      expect(report.advisoryDefault).toBe(latest.kind === "first" ? "triage-on-merit" : "deferred");
    }));
  });

  it("reports the share as unmeasured exactly when a later round's advisories fall with none traceable", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      const latest = report.rounds[report.rounds.length - 1];
      const untraced = latest.kind === "later" && latest.survivingCriticals === 0 && latest.trend === "falling" && latest.advisories > 0 && latest.selfInflictedShare === null;
      const isUntraced = report.recommendation.kind === "continue" && report.recommendation.reason === "falling-untraced";
      expect(isUntraced).toBe(untraced);
    }));
  });

  it("continues as converging-mostly-unmeasured exactly when a falling, mostly-not-self-inflicted latest round is mostly untraceable", () => {
    fc.assert(fc.property(fixRounds, (rounds) => {
      const report = assessConvergence(rounds);
      const latest = report.rounds[report.rounds.length - 1];
      const expected = latest.kind === "later" && latest.survivingCriticals === 0 && latest.trend === "falling"
        && latest.selfInflictedShare !== null && 2 * latest.selfInflictedShare.selfInflicted <= latest.selfInflictedShare.traceable
        && latest.attribution.untraceable > latest.selfInflictedShare.traceable;
      expect(report.recommendation.kind === "continue" && report.recommendation.reason === "converging-mostly-unmeasured").toBe(expected);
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

  it("reads a schema 1 report back by the rules it was written with", () => {
    fc.assert(fc.property(v1Report, (report) => {
      expect(readBack(stored(report))).toEqual(report);
    }));
  });

  it("refuses a stored count the rebuild does not give, in either schema version", () => {
    fc.assert(fc.property(fc.oneof(fixRounds.map(assessConvergence), v1Report).filter(({ rounds }) => rounds.length > 1), (report) => {
      const [first, second, ...rest] = stored(report).rounds as Record<string, Record<string, unknown>>[];
      const edited = { ...second, attribution: { ...second!.attribution, invented: 0 } };
      expect(readBack({ ...stored(report), rounds: [first, edited, ...rest] })).toBeNull();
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
        { ...report, schemaVersion: 3 },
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
    expect(readBack({ schemaVersion: 2, kind: "fix-round-convergence", rounds: [] })).toBeNull();
    expect(readBack(null)).toBeNull();
    expect(readBack({ schemaVersion: 2, rounds: [{ kind: "first", runId: "review-1" }] })).toBeNull();
    expect(readBack({ schemaVersion: 2, rounds: [{ kind: "first", runId: "review-1", headRevision: COMMITS[0], survivingCriticals: -1, advisories: 0 }] })).toBeNull();
    expect(readBack({ schemaVersion: 2, rounds: [{ kind: "first", runId: "review-1", headRevision: "not-a-commit", survivingCriticals: 0, advisories: 0 }] })).toBeNull();
  });

  it("holds at most FIX_ROUND_LIMIT rounds", () => {
    const branch = (count: number): FixRounds => ({
      first: { runId: "review-1", headRevision: COMMITS[0]!, survivingCriticals: 0, advisories: 1 },
      later: Array.from({ length: count - 1 }, (_, index) => ({ runId: `review-${index + 2}`, headRevision: COMMITS[0]!, scope: "branch" as const, criticals: [], inheritedCriticals: 0, advisories: [] })),
    });
    const atLimit = assessConvergence(branch(FIX_ROUND_LIMIT));
    expect(readBack(stored(atLimit))).toEqual(atLimit);
    expect(readBack(stored(assessConvergence(branch(FIX_ROUND_LIMIT + 1))))).toBeNull();
  });
});
