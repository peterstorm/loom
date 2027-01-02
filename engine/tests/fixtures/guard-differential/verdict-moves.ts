/** What changed between two goldens, command by command (`moves.ts` prints it). Pure. */
import type { GoldenEntry } from "./verdicts";

/** How many verification runs a command was found to hold. One that is no longer found is no longer checked. */
const VERIFY_RUNS = "verify runs";

/** One command whose verdict another golden gives differently: each guard and context that moved, as `<place>: <before> -> <after>`.
 *  Toward allow is an allowed command, or fewer verification runs found. */
export type VerdictMove = Readonly<{ command: string; places: readonly string[]; isTowardAllow: boolean }>;

/** The moves between two goldens, and how many commands only one of them holds: of those nothing is said to have moved. */
export type GoldenComparison = Readonly<{ moves: readonly VerdictMove[]; onlyBefore: number; onlyAfter: number }>;

/** A verdict without the digest of its text: `allow`, `block`, or the rule a refusal names. */
const kindOf = (verdict: string): string => verdict.split(" ")[0] ?? verdict;

/** Each kind of decision an entry holds, by the guard and the context it was asked in. */
const kindsOf = ({ state, subagent, verify }: GoldenEntry): ReadonlyMap<string, string> =>
  new Map([["state", kindOf(state)], ...subagent.map((verdict, at): [string, string] => [`authority ${at}`, kindOf(verdict)]), [VERIFY_RUNS, kindOf(verify)]]);

/** The commands of both goldens whose kind of decision moved, in the order of `after`, and the count of the others that cannot
 *  be compared. A change of text alone is no move. */
export function verdictMoves(before: readonly GoldenEntry[], after: readonly GoldenEntry[]): GoldenComparison {
  const known = new Map(before.map((entry) => [entry.command, kindsOf(entry)]));
  const shared = after.flatMap((entry) => {
    const old = known.get(entry.command);
    return old === undefined ? [] : [{ command: entry.command, old, now: kindsOf(entry) }];
  });
  const moves = shared.flatMap(({ command, old, now }) => {
    const moved = [...now].filter(([place, kind]) => old.get(place) !== kind);
    if (moved.length === 0) return [];
    return [{
      command,
      places: moved.map(([place, kind]) => `${place}: ${old.get(place) ?? "none"} -> ${kind}`),
      isTowardAllow: moved.some(([place, kind]) => kind === "allow" || (place === VERIFY_RUNS && Number(kind) < Number(old.get(place)))),
    }];
  });
  return { moves, onlyBefore: before.length - shared.length, onlyAfter: after.length - shared.length };
}
