/**
 * What passes between Pi and the process that runs a `claude` as a Pi child
 * (functional core: no I/O). That process prints `claude`'s own stream as it
 * comes, for the parent to show, and one line of ours at its end.
 */

import { match } from "ts-pattern";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";

/** The work, handed over on the process's input: the task holds a one-time permission, which no argument list may show. */
export type ClaudeChildJob = Readonly<{
  task: string;
  systemPrompt: string;
  model: string;
  effort: string;
  /** Where the work is done. The process starts elsewhere: bun runs what the configuration file in its folder names, and reads the environment file there. */
  cwd: string;
  /** A folder for the run's own files, which the parent removes however the run ends. */
  directory: string;
}>;

export function parseClaudeChildJob(raw: unknown): DomainResult<ClaudeChildJob, string> {
  if (!isRecord(raw)) return failure("the job is no object");
  const { task, systemPrompt, model, effort, cwd, directory } = raw;
  return typeof task === "string" && typeof systemPrompt === "string" && typeof model === "string" && typeof effort === "string" &&
    typeof cwd === "string" && typeof directory === "string"
    ? success(Object.freeze({ task, systemPrompt, model, effort, cwd, directory }))
    : failure("the job lacks its task, system prompt, model, effort or folders");
}

/** How the run may be settled: from its messages, or not at all. `unable` is a `claude` that never got to work, which the next one would not either. */
export type ClaudeChildReport =
  | Readonly<{ kind: "messages"; messages: readonly unknown[] }>
  | Readonly<{ kind: "fault" | "unable"; reason: string }>;

const LINE_TYPE = "loom_claude_child";

export const claudeChildReportLine = (report: ClaudeChildReport): string => JSON.stringify({ type: LINE_TYPE, report });

/** The report in one line of the output, or null for a line of `claude`'s own. */
export function parseClaudeChildReport(line: string): ClaudeChildReport | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.type !== LINE_TYPE || !isRecord(raw.report)) return null;
  const { kind, messages, reason } = raw.report;
  return match(kind)
    .returnType<ClaudeChildReport | null>()
    .with("messages", () => Array.isArray(messages) ? Object.freeze({ kind: "messages", messages: Object.freeze([...messages as readonly unknown[]]) }) : null)
    .with("fault", "unable", (kind) => typeof reason === "string" ? Object.freeze({ kind, reason }) : null)
    .otherwise(() => null);
}
