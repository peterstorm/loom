/** Runs a task on the operator's own `claude` or `agy`, judged as a Pi child is (imperative shell over `pi/cli-child-host.ts`). ADR-0184, ADR-0186, ADR-0192. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCliChildReport, type CliChildJob, type CliChildReport } from "../engine/src/core/cli-child-report";
import type { CliBackend } from "../engine/src/core/cli-backend";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";
import type { CliWorkerEnd } from "../engine/src/core/worker-result";
import { runCliProcess, type CliLimits, type CliLineShows, type CliProcessEnd } from "./cli-process";
import { openQuestionDesk, type DialogsUntil } from "./question-desk";
import { PI_SUBAGENT_ENV } from "./subagent-process";

const HOST = fileURLToPath(new URL("./cli-child-host.ts", import.meta.url));

const limitsWith = (silenceMs: number): CliLimits => Object.freeze({ firstAnswerMs: 180_000, silenceMs, totalMs: 14_400_000, finishMs: 10_000 });

/**
 * A program says nothing while a command runs, nor while the call after it is
 * judged, for up to 5 minutes. `claude` ends a command after 10 minutes; `agy` lets
 * it run as long as it takes, as a Pi child does, which has no limit at all.
 */
export const CLI_CHILD_LIMITS: Readonly<Record<CliBackend, CliLimits>> = Object.freeze({ agy: limitsWith(3_600_000), claude: limitsWith(1_200_000) });

/** `cwd` is the attempt's own worktree, or for work that only reads where a Pi child would run. */
export type CliChildRequest = Omit<CliChildJob, "directory"> & Readonly<{
  limits: CliLimits;
  signal?: AbortSignal;
  /** How a program that asks the user reaches them. */
  dialogs?: DialogsUntil;
  /** One line of the program's own stream. */
  onLine: (line: string) => CliLineShows;
}>;

/** `end` holds all the program printed. */
export type CliChildEnd = Readonly<{ end: CliProcessEnd; report: CliChildReport }>;

export async function runCliChild(request: CliChildRequest): Promise<CliChildEnd> {
  if (request.work === "implement" && projectOfAgentWorktree(request.cwd) === null) throw new Error(`${request.backend} writes only in an attempt's own worktree, and ${request.cwd} is none`);
  const directory = mkdtempSync(join(tmpdir(), "loom-cli-child-"));
  try {
    if (request.dialogs === undefined) return await runHost(request, directory);
    const desk = await openQuestionDesk(directory, request.dialogs, request.signal);
    try {
      return await runHost(request, directory, desk.waitedMs);
    } finally {
      await desk.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const unreported = (backend: string, { spawnError }: CliProcessEnd): CliChildReport => Object.freeze(spawnError === null
  ? { kind: "fault", reason: `the process that judges ${backend} ended without a report` }
  : { kind: "unable", reason: `bun, which judges ${backend}, could not be started: ${spawnError}` });

async function runHost({ limits, signal, onLine, dialogs: _dialogs, ...job }: CliChildRequest, directory: string, waitedMs?: () => number): Promise<CliChildEnd> {
  let report: CliChildReport | null = null;
  const end = await runCliProcess({
    command: "bun",
    args: [HOST],
    cwd: "/",
    env: { ...process.env, [PI_SUBAGENT_ENV]: "1" },
    input: JSON.stringify({ ...job, directory }),
    limits,
    endsItsOwn: true,
    ...(signal === undefined ? {} : { signal }),
    ...(waitedMs === undefined ? {} : { waitedMs }),
    onLine: (line) => {
      report = parseCliChildReport(line) ?? report;
      if (report !== null) return "finished";
      // The process that judges the run has to say how it may be settled, also when the program is done.
      return onLine(line) === "nothing" ? "nothing" : "answering";
    },
  });
  return Object.freeze({ end, report: report ?? unreported(job.backend, end) });
}

/** Whether the program never got to work, so that a retry should go elsewhere for a while. */
export const isUnable = ({ end, report }: CliChildEnd): boolean => report.kind === "unable" && end.stopped === null;

/**
 * How a judged run ended. `said` is what the program's own stream tells,
 * and `failedItself` whether that is a failure in the program's own words. The run
 * counts only with the transcript Loom vouches for.
 */
export function judgedEnd({ end, report }: CliChildEnd, said: CliWorkerEnd, failedItself: boolean): CliWorkerEnd {
  if (report.kind === "messages") return said.kind === "answered" ? Object.freeze({ kind: "worked", answer: said.answer, messages: report.messages }) : said;
  // The process that judges the run can end it before the program says anything, and then knows why.
  return said.kind === "answered" || (end.stopped === null && !failedItself) ? Object.freeze({ kind: "failed", outcome: "failed", error: report.reason }) : said;
}
