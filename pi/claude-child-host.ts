/**
 * The process that stands in for a Pi child whose model is `claude` (imperative
 * shell). ADR-0184. It loads Loom's extension as that child would, starts
 * `claude` with hooks that ask it, passes `claude`'s stream on, and ends with one
 * line that says how the run may be settled. `pi/claude-child.ts` starts it.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childMessages, parseClaudeTurn, type ClaudeTurn } from "../engine/src/core/claude-child-record";
import { claudeChildReportLine, parseClaudeChildJob, type ClaudeChildJob, type ClaudeChildReport } from "../engine/src/core/claude-child-report";
import { claudeCouldNotRun, NO_CLAUDE_RUN, parseClaudeLine, withClaudeLine } from "../engine/src/core/claude-worker-stream";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";
import { cliProgram, programPath } from "../engine/src/utils/cli-login";
import { describeCause } from "../engine/src/utils/describe-cause";
import { openClaudeChildBridge } from "./claude-child-bridge";
import { openClaudeChildSession } from "./claude-child-session";
import { claudeChildArgs } from "./claude-worker";
import { planEnvironment, runCliProcess, type CliLimits } from "./cli-process";

/** The parent watches the run and ends both programs; here only a `claude` that stays after its result is ended. */
const END_MS = 8_000;
const NO_LIMIT = 2 ** 31 - 1;
const LIMITS: CliLimits = Object.freeze({ firstAnswerMs: NO_LIMIT, silenceMs: NO_LIMIT, totalMs: NO_LIMIT, finishMs: 5_000 });

/**
 * How `claude` runs commands: in a shell that reads the file which confines them,
 * whatever the user's own is, and each from the root of the worktree, as Pi does.
 */
const childShell = (env: ReturnType<typeof planEnvironment>): ReturnType<typeof planEnvironment> =>
  ({ ...env, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1", SHELL: programPath("bash", process.env) ?? "/bin/bash" });

async function runJob({ task, systemPrompt, model, effort, cwd, directory }: ClaudeChildJob): Promise<ClaudeChildReport> {
  process.chdir(cwd);
  const root = process.cwd();
  const project = projectOfAgentWorktree(root);
  if (project === null) return { kind: "fault", reason: `claude writes only in an attempt's own worktree, and ${root} is none` };
  const prompt = `Task: ${task}`;
  const session = await openClaudeChildSession({ cwd: root, prompt, systemPrompt });
  try {
    const bridge = await openClaudeChildBridge(session.judge, { directory, root });
    try {
      const [systemPromptFile, settingsFile] = [join(directory, "system-prompt.md"), join(directory, "settings.json")];
      writeFileSync(systemPromptFile, systemPrompt, { mode: 0o600 });
      writeFileSync(settingsFile, JSON.stringify(bridge.settings), { mode: 0o600 });
      const turns: ClaudeTurn[] = [];
      let run = NO_CLAUDE_RUN;
      const end = await runCliProcess({
        command: cliProgram("claude", process.env),
        args: claudeChildArgs({ model, effort, systemPromptFile, settingsFile, project }),
        cwd: root,
        env: childShell(planEnvironment(process.env)),
        input: [prompt, ...session.notes].join("\n\n"),
        limits: LIMITS,
        sharesGroup: true,
        onLine: (line) => {
          process.stdout.write(`${line}\n`);
          const turn = parseClaudeTurn(line);
          if (turn !== null) turns.push(turn);
          const said = parseClaudeLine(line);
          if (said !== null) run = withClaudeLine(run, said);
          return run.end === null ? "answering" : "finished";
        },
      });
      process.stderr.write(end.stderr);
      if (end.spawnError !== null) return { kind: "unable", reason: `claude could not be started: ${end.spawnError}` };
      const broken = run.end?.text ?? `claude ended without a result (exit ${end.exitCode ?? end.exitSignal})`;
      if (claudeCouldNotRun(run)) return { kind: "unable", reason: broken };
      if (run.end === null) return { kind: "fault", reason: broken };
      const messages = childMessages(turns, bridge.record());
      return messages.ok ? { kind: "messages", messages: messages.value } : { kind: "fault", reason: messages.error };
    } finally {
      await bridge.close();
    }
  } finally {
    await session.close();
  }
}

/**
 * The parent asks the whole group to end. `claude` needs up to two seconds to end
 * the command it runs, which is in no group of ours, and then the grant's claims
 * are released. A `claude` that does not end is not left running, also when the
 * parent is gone by then.
 */
process.on("SIGTERM", () => { setTimeout(() => process.kill(-process.pid, "SIGKILL"), END_MS).unref(); });

const report = await (async (): Promise<ClaudeChildReport> => {
  try {
    const job = parseClaudeChildJob(JSON.parse(readFileSync(0, "utf8")));
    return job.ok ? await runJob(job.value) : { kind: "fault", reason: job.error };
  } catch (cause) {
    return { kind: "fault", reason: describeCause(cause) };
  }
})();
process.stdout.write(`${claudeChildReportLine(report)}\n`, () => process.exit(0));
