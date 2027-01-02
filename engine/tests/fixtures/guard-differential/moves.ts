/**
 * Lists the verdicts that moved between an earlier golden and the one in this
 * checkout, those toward allow first and in full:
 *
 *   git show origin/main:engine/tests/fixtures/guard-differential/golden.json > /tmp/before.json
 *   bun tests/fixtures/guard-differential/moves.ts /tmp/before.json
 *
 * The golden itself cannot tell: once it is recorded again it holds only what
 * the guards answer now. Each move toward allow is a fail-open until it is
 * explained in `tests/core/guard-differential.test.ts`.
 */
import { readFileSync } from "node:fs";
import { golden, parseGolden } from "./verdicts";
import { verdictMoves } from "./verdict-moves";

const [, , before] = process.argv;
if (before === undefined) throw new Error("usage: bun moves.ts <the earlier golden.json>");

const { moves, onlyBefore, onlyAfter } = verdictMoves(parseGolden(readFileSync(before, "utf8")), golden());
const towardAllow = moves.filter((move) => move.isTowardAllow);
for (const { command, places } of towardAllow) process.stdout.write(`TOWARD ALLOW ${JSON.stringify(command)}\n  ${places.join("\n  ")}\n`);

const counts = new Map<string, number>();
for (const place of moves.flatMap(({ places }) => places)) counts.set(place, (counts.get(place) ?? 0) + 1);
for (const [place, count] of [...counts].sort(([, a], [, b]) => b - a)) process.stdout.write(`${count} × ${place}\n`);
process.stdout.write(`${moves.length} commands with another verdict, ${towardAllow.length} of them toward allow somewhere\n`);
process.stdout.write(`not compared: ${onlyBefore} commands that only the earlier golden holds, ${onlyAfter} that only this one does\n`);
