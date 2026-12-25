/**
 * The process that stands in for a Pi child whose model is `claude` (imperative
 * shell). ADR-0184. It loads Loom's extension as that child would, starts
 * `claude` with hooks that ask it, passes `claude`'s stream on, and ends with one
 * line that says how the run may be settled. `pi/claude-child.ts` starts it.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childMessages, parseClaudeTurn, type ClaudeTurn } from "../engine/src/core/claude-child-record";
import { claudeChildReportLine, parseClaudeChildJob, type ClaudeChildJob, type ClaudeChildReport } from "../engine/src/core/claude-child-report";
import { parseClaudeLine } from "../engine/src/core/claude-worker-stream";
import { cliProgram, programPath } from "../engine/src/utils/cli-login";
import { describeCause } from "../engine/src/utils/describe-cause";
import { openClaudeChildBridge } from "./claude-child-bridge";
import { openClaudeChildSession } from "./claude-child-session";
import { claudeChildArgs } from "./claude-worker";
import { planEnvironment, runCliProcess, type CliLimits } from "./cli-process";

/** The parent watches the run and ends both programs; here only a `claude` that stays after its result is ended. */
const NO_LIMIT = 2 ** 31 - 1;
const LIMITS: CliLimits = Object.freeze({ firstAnswerMs: NO_LIMIT, silenceMs: NO_LIMIT, totalMs: NO_LIMIT, finishMs: 5_000 });

/** The shell `claude` runs commands in: one that reads the file which confines them, whatever the user's own is. */
const inBash = (env: ReturnType<typeof planEnvironment>): ReturnType<typeof planEnvironment> => ({ ...env, SHELL: programPath("bash", process.env) ?? "/bin/bash" });

async function runJob({ task, systemPrompt, model, effort }: ClaudeChildJob): Promise<ClaudeChildReport> {
  const cwd = process.cwd();
  const directory = mkdtempSync(join(tmpdir(), "loom-claude-child-"));
  const prompt = `Task: ${task}`;
  try {
    const session = await openClaudeChildSession({ cwd, prompt, systemPrompt });
    try {
      const bridge = await openClaudeChildBridge(session.judge, directory);
      try {
        const [systemPromptFile, settingsFile] = [join(directory, "system-prompt.md"), join(directory, "settings.json")];
        writeFileSync(systemPromptFile, systemPrompt, { mode: 0o600 });
        writeFileSync(settingsFile, JSON.stringify(bridge.settings), { mode: 0o600 });
        const turns: ClaudeTurn[] = [];
        const end = await runCliProcess({
          command: cliProgram("claude", process.env),
          args: claudeChildArgs({ model, effort, systemPromptFile, settingsFile }),
          cwd,
          env: inBash(planEnvironment(process.env)),
          input: [prompt, ...session.notes].join("\n\n"),
          limits: LIMITS,
          sharesGroup: true,
          onLine: (line) => {
            process.stdout.write(`${line}\n`);
            const turn = parseClaudeTurn(line);
            if (turn !== null) turns.push(turn);
            return parseClaudeLine(line)?.kind === "end" ? "finished" : "answering";
          },
        });
        process.stderr.write(end.stderr);
        if (end.spawnError !== null) return { kind: "fault", reason: `claude could not be started: ${end.spawnError}` };
        const messages = childMessages(turns, bridge.record());
        return messages.ok ? { kind: "messages", messages: messages.value } : { kind: "fault", reason: messages.error };
      } finally {
        await bridge.close();
      }
    } finally {
      await session.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The parent asks the whole group to end. `claude` does, and then what it did is reported and the grant's claims are released. */
process.on("SIGTERM", () => undefined);

const report = await (async (): Promise<ClaudeChildReport> => {
  try {
    const job = parseClaudeChildJob(JSON.parse(readFileSync(0, "utf8")));
    return job.ok ? await runJob(job.value) : { kind: "fault", reason: job.error };
  } catch (cause) {
    return { kind: "fault", reason: describeCause(cause) };
  }
})();
process.stdout.write(`${claudeChildReportLine(report)}\n`, () => process.exit(0));
