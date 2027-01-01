/**
 * The hook command for the tool calls of a CLI program that runs as a Pi child.
 *
 * Everything that goes wrong ends in exit 2: the only exit `claude` takes for a
 * refusal, and no answer to `agy`, which then runs nothing.
 */
import { answerFromJudge } from "./cli-child-ask.mjs";

await answerFromJudge("/", (reason) => {
  process.stderr.write(`Loom could not judge this call, so it is refused: ${reason}\n`);
  process.exit(2);
});
