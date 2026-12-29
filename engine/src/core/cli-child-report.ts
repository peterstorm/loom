/**
 * What passes between Pi and the process that runs a CLI program as a Pi child
 * (functional core: no I/O). That process prints the program's own stream as it
 * comes, for the parent to show, and one line of ours at its end.
 */

import { match } from "ts-pattern";
import { isCliBackend, JUDGED_WORK, type CliBackend, type JudgedWork, type OutageScope } from "./cli-backend";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";

/** The work, handed over on the process's input: the task holds a one-time permission, which no argument list may show. */
export type CliChildJob = Readonly<{
  backend: CliBackend;
  work: JudgedWork;
  task: string;
  systemPrompt: string;
  model: string;
  effort: string;
  /** Where the work is done. The process starts elsewhere: bun runs what the configuration file in its folder names, and reads the environment file there. */
  cwd: string;
  /** A folder for the run's own files, which the parent removes however the run ends. */
  directory: string;
}>;

export function parseCliChildJob(raw: unknown): DomainResult<CliChildJob, string> {
  if (!isRecord(raw)) return failure("the job is no object");
  const { backend, task, systemPrompt, model, effort, cwd, directory } = raw;
  const work = JUDGED_WORK.find((known) => known === raw.work);
  return work !== undefined && typeof backend === "string" && isCliBackend(backend) && typeof task === "string" && typeof systemPrompt === "string" && typeof model === "string" && typeof effort === "string" &&
    typeof cwd === "string" && typeof directory === "string"
    ? success(Object.freeze({ backend, work, task, systemPrompt, model, effort, cwd, directory }))
    : failure("the job lacks its backend, work, task, system prompt, model, effort or folders");
}

/** How the run may be settled: from its messages, or not at all. `unable` is a program that never got to work, or cannot be judged, which would be so the next time too. */
export type CliChildReport =
  | Readonly<{ kind: "messages"; messages: readonly unknown[] }>
  | Readonly<{ kind: "fault"; reason: string }>
  | Readonly<{ kind: "unable"; scope: OutageScope; reason: string }>;

const LINE_TYPE = "loom_cli_child";

export const cliChildReportLine = (report: CliChildReport): string => JSON.stringify({ type: LINE_TYPE, report });

/** The report in one line of the output, or null for a line of the program's own. */
export function parseCliChildReport(line: string): CliChildReport | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.type !== LINE_TYPE || !isRecord(raw.report)) return null;
  const { kind, messages, scope, reason } = raw.report;
  return match(kind)
    .returnType<CliChildReport | null>()
    .with("messages", () => Array.isArray(messages) ? Object.freeze({ kind: "messages", messages: Object.freeze([...messages as readonly unknown[]]) }) : null)
    .with("fault", (kind) => typeof reason === "string" ? Object.freeze({ kind, reason }) : null)
    .with("unable", (kind) => typeof reason === "string" && (scope === "backend" || scope === "model") ? Object.freeze({ kind, scope, reason }) : null)
    .otherwise(() => null);
}
