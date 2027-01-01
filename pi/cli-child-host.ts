/**
 * The process that stands in for a Pi child whose model runs in a CLI program
 * (imperative shell). ADR-0184, ADR-0186. It loads Loom's extension as that child
 * would, starts the program with hooks that ask it, passes the program's stream
 * on, and ends with one line that says how the run may be settled.
 * `pi/cli-child.ts` starts it.
 */

import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { CliBackend } from "../engine/src/core/cli-backend";
import { LET_GO, outsideWork } from "../engine/src/core/cli-child-dialect";
import { childMessages } from "../engine/src/core/cli-child-record";
import { cliChildReportLine, parseCliChildJob, type CliChildJob, type CliChildReport } from "../engine/src/core/cli-child-report";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { describeCause } from "../engine/src/utils/describe-cause";
import { resolveCanonicalGitRepositoryRoot } from "../engine/src/utils/workspace-digest";
import { AGY_CHILD } from "./agy-child-program";
import { CLAUDE_CHILD } from "./claude-child-program";
import { openCliChildBridge, type ChildJudge } from "./cli-child-bridge";
import type { CliChildProgram } from "./cli-child-program";
import { openCliChildSession } from "./cli-child-session";
import { runCliProcess, type CliLimits, type CliLineShows } from "./cli-process";

const PROGRAMS: Readonly<Record<CliBackend, CliChildProgram>> = Object.freeze({ agy: AGY_CHILD, claude: CLAUDE_CHILD });

/** The parent watches the run and ends both programs; here only a program that stays after its result is ended. */
const END_MS = 8_000;
const NO_LIMIT = 2 ** 31 - 1;
const LIMITS: CliLimits = Object.freeze({ firstAnswerMs: NO_LIMIT, silenceMs: NO_LIMIT, totalMs: NO_LIMIT, finishMs: 5_000 });

/** Passes each line on to the parent. */
const passingOn = (lineShows: CliChildProgram["lineShows"]) => (line: string): CliLineShows => {
  process.stdout.write(`${line}\n`);
  return lineShows(line);
};

/** The project `root` belongs to; for an implementer null outside an attempt's own worktree. */
function projectOf(root: string, work: CliChildJob["work"]): string | null {
  const project = projectOfAgentWorktree(root);
  if (project !== null || work === "implement") return project;
  const repository = resolveCanonicalGitRepositoryRoot(root);
  return repository.ok ? repository.value : root;
}

/** `judge`, which hears of no call that is outside the work, and of no end the parent asked for. */
const within = (work: CliChildJob["work"], judge: ChildJudge, stopping: AbortSignal): ChildJudge => Object.freeze({
  ...judge,
  before: async (call) => outsideWork(call, work) ?? judge.before(call),
  mayEnd: async (calls) => stopping.aborted ? LET_GO : judge.mayEnd(calls),
});

/** What cannot even be set up is the program's failure, so that a retry goes elsewhere. */
function launchable<T>(launch: () => T): DomainResult<T, string> {
  try {
    return success(launch());
  } catch (cause) {
    return failure(describeCause(cause));
  }
}

/** The run, until `stopping` says that the parent wants none any more. A program that runs by then hears that itself. */
async function runJob(job: CliChildJob, stopping: AbortSignal): Promise<CliChildReport> {
  const { backend, work, task, systemPrompt, cwd, directory } = job;
  process.chdir(cwd);
  const root = process.cwd();
  const project = projectOf(root, work);
  if (project === null) return { kind: "fault", reason: `${backend} writes only in an attempt's own worktree, and ${root} is none` };
  const { dialect: dialectIn, launch, lineShows, verdict } = PROGRAMS[backend];
  const dialect = dialectIn(root);
  const asked = `Task: ${task}`;
  const session = await openCliChildSession({ cwd: root, prompt: asked, systemPrompt });
  try {
    const bridge = await openCliChildBridge(within(work, session.judge, stopping), dialect, directory);
    try {
      const prompt = [asked, ...session.notes].join("\n\n");
      const { hookCommand, endCommand } = bridge;
      const launched = launchable(() => launch({ job, root, project, prompt, hookCommand, endCommand }));
      if (!launched.ok) return { kind: "unable", scope: "backend", reason: launched.error };
      // A signal is heard only once the event loop turns, and one that came before the program is there does not reach it.
      await setImmediate();
      if (stopping.aborted) return { kind: "fault", reason: "the run was stopped before it began" };
      const end = await runCliProcess({
        ...launched.value,
        cwd: root, limits: LIMITS, sharesGroup: true, onLine: passingOn(lineShows),
      });
      process.stderr.write(end.stderr);
      const ended = verdict(end);
      if (ended.kind !== "finished") return ended;
      const messages = childMessages({ program: backend, work }, dialect.turns(end.stdout), bridge.record());
      return messages.ok ? { kind: "messages", messages: messages.value } : { kind: "fault", reason: messages.error };
    } finally {
      await bridge.close();
    }
  } finally {
    await session.close();
  }
}

/**
 * The parent asks the whole group to end. A program needs up to two seconds to
 * end the command it runs, which is in no group of ours, and then the grant's
 * claims are released. A program that does not end is not left running, also when the
 * parent is gone by then.
 */
const stopping = new AbortController();
// The parent may be gone, and what is left to end here is to be ended all the same.
process.stdout.on("error", () => undefined);
process.on("SIGTERM", () => {
  stopping.abort();
  setTimeout(() => process.kill(-process.pid, "SIGKILL"), END_MS).unref();
});

const report = await (async (): Promise<CliChildReport> => {
  try {
    const job = parseCliChildJob(JSON.parse(readFileSync(0, "utf8")));
    return job.ok ? await runJob(job.value, stopping.signal) : { kind: "fault", reason: job.error };
  } catch (cause) {
    return { kind: "fault", reason: describeCause(cause) };
  }
})();
process.stdout.write(`${cliChildReportLine(report)}\n`, () => process.exit(0));
