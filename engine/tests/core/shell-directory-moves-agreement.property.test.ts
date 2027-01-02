/**
 * The two Bash guards agree on every move (loom#286 item 2, ADR-0120). The
 * state-file guard and the subagent authority guard read each segment's
 * directory change through the one resolver (core/shell-directory-moves), each
 * with what it knows; given the same knowledge — no home, no working
 * directory, no inherited value — they must read the same move, of the same
 * kind (and `via`, for a move of the shell), to the same target, for every
 * segment of every command line the differential golden holds and every
 * generated one.
 *
 * Each guard's reading is the one its own decision judges from, not a copy of
 * it: the state guard's judgment of every line calls `stateGuardLineMoves`,
 * and both subagent decisions start from `readAuthorityLine`.
 *
 * Only lines the state guard can read are compared: a line it cannot flatten
 * (an unclosed substitution) it blocks without reading any move, and so do both
 * guards a line of which some words are not known.
 */
import fc from "fast-check";
import { match } from "ts-pattern";
import { describe, expect, it } from "vitest";
import type { DirectoryMove } from "../../src/core/shell-directory-moves";
import type { SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { commandLine } from "../fixtures/guard-differential/corpus";
import { authorityMoves, BASE_CONTEXT, golden, goldenChunks, stateGuardMoves } from "../fixtures/guard-differential/verdicts";

const CHUNK = 2000;

/** The authority guard knowing what the state guard knows: no home, no working directory. */
const UNKNOWING: SubagentAuthorityContext = { ...BASE_CONTEXT, cwd: null, home: null };

/** What a move is, without the operand's spelling: its kind, how it is made and where it leads. */
const shapeOf = (move: DirectoryMove): string =>
  match(move)
    .with({ kind: "stays" }, () => "stays")
    .with({ kind: "moves" }, ({ via, target }) => `moves:${via}:${target}`)
    .with({ kind: "unknown" }, ({ via }) => `unknown:${via}:`)
    .with({ kind: "launches" }, ({ target }) => `launches::${target ?? ""}`)
    .exhaustive();

/** The two guards' readings of a line, or null when the state guard cannot read it. */
const readings = (command: string): Readonly<{ state: readonly string[]; authority: readonly string[] }> | null => {
  const state = stateGuardMoves(command);
  return state === null ? null : { state: state.map(shapeOf), authority: authorityMoves(command, UNKNOWING).map(shapeOf) };
};

describe("the two guards read the same moves", () => {
  it("reads most golden lines, and the moves in them", () => {
    // Floors relative to the golden's size, so a legitimate re-record keeps
    // them: the comparison below is vacuous unless both guards read most lines
    // and many of them move.
    const entries = golden();
    const read = entries.flatMap((entry) => {
      const both = readings(entry.command);
      return both === null ? [] : [both];
    });
    const holding = (kind: string): number => read.filter((both) => both.state.some((move) => move.startsWith(`${kind}:`))).length;
    expect(read.length).toBeGreaterThan(0.9 * entries.length);
    expect(holding("moves")).toBeGreaterThan(0.1 * entries.length);
    expect(holding("unknown")).toBeGreaterThan(0.05 * entries.length);
    expect(holding("launches")).toBeGreaterThan(0);
  }, 120_000);

  for (const { start, entries: chunk } of goldenChunks(CHUNK)) {
    it(`on every golden line ${start}–${start + chunk.length - 1}`, () => {
      const disagreements = chunk.flatMap(({ command }) => {
        const both = readings(command);
        return both === null || JSON.stringify(both.state) === JSON.stringify(both.authority) ? [] : [{ command, ...both }];
      });
      expect(disagreements).toEqual([]);
    }, 120_000);
  }

  it("on any generated line", () => {
    fc.assert(fc.property(commandLine, (command) => {
      const both = readings(command);
      if (both !== null) expect(both.authority).toEqual(both.state);
    }), { numRuns: 500 });
  }, 120_000);
});
