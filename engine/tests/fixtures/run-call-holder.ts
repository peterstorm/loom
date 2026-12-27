/**
 * An engine call in a process of its own: it takes a run, runs one command in
 * the directory it is given, and says `recorded` once it has the result.
 *
 * argv: the runs root, the run id, the directory, the command and its arguments.
 */

import { CALL_END } from "../../src/orchestration/call-end";
import { asTheRunsOneCall } from "../../src/handlers/helpers/one-run-call";
import { runCompletionCheck } from "../../src/orchestration/completion-check-runner";
import { createRunDirectory, openRunDirectory } from "../../src/orchestration/run-directory-handle";
import { parseAuthorizedWaveCompletionCheck } from "../../src/core/completion-suite";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { existsSync } from "node:fs";
import { join } from "node:path";

const [runsRoot = "", runId = "", directory = "", executable = "", ...args] = process.argv.slice(2);

const root = parseCanonicalRepositoryRoot(directory);
const check = parseAuthorizedWaveCompletionCheck({
  kind: "project-command", checkId: "project:held", scope: "wave", executable, args, cwd: ".", timeoutMs: 60_000, reportPolicy: { kind: "not-required" },
});
const run = existsSync(join(runsRoot, runId)) ? openRunDirectory(runsRoot, join(runsRoot, runId)) : createRunDirectory(runsRoot, runId);
if (!root.ok || !check.ok || check.value.kind !== "project-command" || !run.ok) {
  throw new Error(`the fixture cannot use what it was given: ${JSON.stringify([root, check, run])}`);
}
const command = check.value;

CALL_END.obeySignals();
const result = await asTheRunsOneCall({ handle: run.value }, "resume", async () => {
  await runCompletionCheck(command, root.value);
  process.stdout.write("recorded\n");
  return { kind: "allow" };
});
if (result.kind === "error") process.stderr.write(`${result.message}\n`);
process.exitCode = result.kind === "allow" ? 0 : 1;
