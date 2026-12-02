/**
 * The two Bash guards agree on every move (loom#286 item 2, ADR-0120). The
 * state-file guard and the subagent authority guard read each segment's
 * directory change through the one resolver (core/shell-directory-moves), each
 * with what it knows; given the same knowledge — no home, no working
 * directory, no inherited value — they must read the same move, of the same
 * kind and via, to the same target, for every segment of every command line
 * the differential golden holds and every generated one.
 *
 * Only lines the state guard can read are compared: a line it cannot flatten
 * (an unclosed substitution) it blocks without reading any move.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { stateGuardLineMoves } from "../../src/core/guard-state-file";
import type { DirectoryMove } from "../../src/core/shell-directory-moves";
import { authorityLineMoves, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { commandLine } from "../fixtures/guard-differential/corpus";
import { LOCATIONS, parseGolden, SUBAGENT_CONTEXTS } from "../fixtures/guard-differential/verdicts";

const GOLDEN = parseGolden(readFileSync(join(__dirname, "../fixtures/guard-differential/golden.json"), "utf8"));
const CHUNK = 2000;

/** The authority guard knowing what the state guard knows: no home, no working directory. */
const UNKNOWING: SubagentAuthorityContext = { ...(SUBAGENT_CONTEXTS[0] as SubagentAuthorityContext), cwd: null, home: null };

/** What a move is, without the operand's spelling: its kind, how it is made and where it leads. */
const shapeOf = (move: DirectoryMove): string =>
  move.kind === "stays" ? "stays" : `${move.kind}:${move.via}:${move.kind === "moves" ? move.target : ""}`;

/** The two guards' readings of a line, or null when the state guard cannot read it. */
const readings = (command: string): Readonly<{ state: readonly string[]; authority: readonly string[] }> | null => {
  const state = stateGuardLineMoves(command, LOCATIONS);
  return state === null ? null : { state: state.map(shapeOf), authority: authorityLineMoves(command, UNKNOWING).map(shapeOf) };
};

describe("the two guards read the same moves", () => {
  it("reads most golden lines, and the moves in them", () => {
    const read = GOLDEN.flatMap((entry) => {
      const both = readings(entry.command);
      return both === null ? [] : [both];
    });
    expect(read.length).toBeGreaterThan(14_000);
    expect(read.filter((both) => both.state.some((move) => move.startsWith("moves:"))).length).toBeGreaterThan(2_000);
    expect(read.filter((both) => both.state.some((move) => move.startsWith("unknown:"))).length).toBeGreaterThan(1_000);
  }, 120_000);

  for (let start = 0; start < GOLDEN.length; start += CHUNK) {
    const chunk = GOLDEN.slice(start, start + CHUNK);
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
