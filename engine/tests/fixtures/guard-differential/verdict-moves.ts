/** What changed between two goldens, command by command (`moves.ts` prints it). Pure. */
import type { GoldenEntry } from "./verdicts";

/** How many verification runs a command was found to hold. One that is no longer found is no longer checked. */
const VERIFY_RUNS = "verify runs";

/** One command whose verdict another golden gives differently: each guard and context that moved, as `<place>: <before> -> <after>`.
 *  Toward allow is an allowed command, or fewer verification runs found. */
export type VerdictMove = Readonly<{ command: string; places: readonly string[]; isTowardAllow: boolean }>;

/** A verdict without the digest of its text: `allow`, `block`, or the rule a refusal names. */
const kindOf = (verdict: string): string => verdict.split(" ")[0] ?? verdict;

/** Each kind of decision an entry holds, by the guard and the context it was asked in. */
const kindsOf = ({ state, subagent, verify }: GoldenEntry): ReadonlyMap<string, string> =>
  new Map([["state", kindOf(state)], ...subagent.map((verdict, at): [string, string] => [`authority ${at}`, kindOf(verdict)]), [VERIFY_RUNS, kindOf(verify)]]);

/** The commands of both goldens whose kind of decision moved, in the order of `after`. A change of text alone is no move. */
export function verdictMoves(before: readonly GoldenEntry[], after: readonly GoldenEntry[]): readonly VerdictMove[] {
  const known = new Map(before.map((entry) => [entry.command, kindsOf(entry)]));
  return after.flatMap((entry) => {
    const old = known.get(entry.command);
    if (old === undefined) return [];
    const moved = [...kindsOf(entry)].filter(([place, kind]) => old.get(place) !== kind);
    if (moved.length === 0) return [];
    return [{
      command: entry.command,
      places: moved.map(([place, kind]) => `${place}: ${old.get(place) ?? "none"} -> ${kind}`),
      isTowardAllow: moved.some(([place, kind]) => kind === "allow" || (place === VERIFY_RUNS && Number(kind) < Number(old.get(place)))),
    }];
  });
}
