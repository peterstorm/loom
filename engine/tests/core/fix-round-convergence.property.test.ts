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
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  advisoryLocation, assessConvergence, attributeAdvisories, filesToBlame, parseBlamePorcelain,
  type AdvisoryAttribution, type AdvisoryLocation, type CommitName, type FileBlame, type FixRounds, type RoundAncestry,
} from "../../src/core/fix-round-convergence";

const COMMITS = ["a", "b", "c", "d", "e"].map(digit => digit.repeat(40) as CommitName);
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
function renderPorcelain(lines: readonly Readonly<{ commit: CommitName; content: string }>[]): string {
  const seen = new Set<CommitName>();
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
  fc.array(commitName, { maxLength: 8 }).map((lines): FileBlame => ({ kind: "present", lines })),
);

/** A round's advisories with every file `filesToBlame` names blamed. */
const round = fc.record({
  advisories: fc.array(location, { maxLength: 20 }),
  uncommitted: fc.subarray(FILES).map(files => new Set<string>(files)),
  writtenSincePrevious: fc.subarray(COMMITS).map(names => new Set<CommitName>(names)),
  blames: fc.tuple(...FILES.map(() => fileBlame)),
}).map(({ advisories, uncommitted, writtenSincePrevious, blames }) => ({
  advisories,
  ancestry: { uncommitted, writtenSincePrevious,
    blame: new Map(filesToBlame(advisories, uncommitted).map(file => [file, blames[FILES.indexOf(file)]])) } satisfies RoundAncestry,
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
      before.forEach((attribution, index) => {
        if (attribution.kind === "self-inflicted") expect(after[index]).toEqual(attribution);
        if (attribution.kind === "untraceable") expect(after[index]).toEqual(attribution);
      });
    }));
  });

  it("finds nothing self-inflicted when nothing was written since the previous round", () => {
    fc.assert(fc.property(round, ({ advisories, ancestry }) => {
      expect(selfInflicted(attributed(advisories, { ...ancestry, writtenSincePrevious: new Set() }))).toBe(0);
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
});
