/**
 * The hook command for the end of a CLI program that runs as a Pi child (ADR-0216).
 *
 * Everything that goes wrong ends in exit 0, the opposite of a call's hook: exit 2
 * would keep the program working with nobody there who could let it go, and
 * its parent judges the work again in any case.
 */
import { answerFromJudge } from "./cli-child-ask.mjs";

await answerFromJudge("/end", (reason) => {
  process.stderr.write(`Loom could not check this work, so it may end: ${reason}\n`);
  process.exit(0);
});
