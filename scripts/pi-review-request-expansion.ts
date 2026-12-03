/**
 * Pi's spawn-boundary expansion of one review request marker (loom#258), run
 * as its own process: `bun scripts/pi-review-request-expansion.ts <agent> <task>`.
 *
 * Under a Pi parent the façade prints a licensed review request as
 * `LOOM_REVIEW_REQUEST: <id>`, and Pi's spawn preparation replaces it with the
 * issued text through `expandPiReviewRequest`, in the Pi process, before any
 * gate or child reads it. A smoke that drives the façade as a Pi parent runs
 * this script with the façade child's own environment and cwd (the Pi session
 * id, the subagent transport holding the session's run bindings, the Pi
 * agent directory) so the expansion resolves the run exactly as Pi's does.
 *
 * Prints the expanded task verbatim on stdout. Exits non-zero, with the
 * engine's own words on stderr, when the task is no marker or the expansion
 * refuses it.
 */
import { expandPiReviewRequest } from "../pi/review-run-authority";
import { describeReviewRequestRefusal } from "../engine/src/handlers/helpers/programs";

const [agent, task] = process.argv.slice(2);
const sessionId = process.env.PI_SESSION_ID;
if (agent === undefined || task === undefined) {
  process.stderr.write("usage: pi-review-request-expansion.ts <agent> <task>\n");
  process.exit(2);
}
if (sessionId === undefined) {
  process.stderr.write("pi-review-request-expansion: the Pi environment announces no PI_SESSION_ID\n");
  process.exit(2);
}
const expansion = await expandPiReviewRequest(sessionId, task, agent);
if (expansion.kind === "none") {
  process.stderr.write(`pi-review-request-expansion: ${JSON.stringify(task)} is not a review request marker\n`);
  process.exit(1);
}
if (expansion.kind === "refused") {
  process.stderr.write(`pi-review-request-expansion: ${describeReviewRequestRefusal(expansion.refusal)}\n`);
  process.exit(1);
}
process.stdout.write(expansion.task);
