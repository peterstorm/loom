/**
 * Reads what a headless `claude -p --output-format stream-json` run printed
 * (functional core: no I/O, no clock). Recorded on Claude Code 2.1.354.
 *
 * Three of its habits decide the shape here. A failed run still ends in a
 * `result` line with `subtype: "success"`, so only `is_error` says it failed. A
 * run names the error by HTTP status or, without a login, by a word. And every
 * run reports how much of the subscription is used and when that resets, which
 * is how the operator's own share is kept free.
 */

import { match } from "ts-pattern";
import { CLAUDE_QUESTION_TOOL } from "./claude-child-tools";
import { heldOutage, outageUntil, type CliOutage, type CliStep, type OutageScope } from "./cli-backend";
import { QUESTION_TOOL } from "./cli-child-dialect";
import { isRecord, type UnknownRecord } from "./plain-record";
import type { WorkerUsage } from "./worker-result";

/** How far the subscription's windows are used, as the last report of the run says. */
export type ClaudeLimits = Readonly<{
  /** The program refused, or would refuse, more work on the plan. */
  rejected: boolean;
  /** When the window that decides `rejected` resets (epoch milliseconds). */
  resetsAt: number | null;
  /** The weekly window's used share, 0 to 1, and its reset; null when the run did not say. */
  week: Readonly<{ used: number; resetsAt: number | null }> | null;
}>;

export type ClaudeRun = Readonly<{
  model: string | null;
  limits: ClaudeLimits | null;
  /** What the last turn held in context; the `result` line adds up all turns and does not say. */
  contextTokens: number | null;
  /** Whether the model began to answer. */
  began: boolean;
  /** Null when the run ended without a `result` line: it crashed or was killed. */
  end: ClaudeEnd | null;
}>;

type ClaudeEnd = Readonly<{
  failed: boolean;
  /** The answer, or the error's text when `failed`. */
  text: string;
  /** The answer as the schema holds it; null when no schema was given. */
  structured: unknown;
  errorStatus: number | null;
  errorName: string | null;
  usage: WorkerUsage;
}>;

/** What one line of the stream adds: that the model is at work, with the tools it calls, or a fact about the run. */
export type ClaudeLine =
  | Readonly<{ kind: "model"; model: string }>
  | Readonly<{ kind: "assistant"; steps: readonly CliStep[]; contextTokens: number | null }>
  | Readonly<{ kind: "limits"; limits: ClaudeLimits }>
  | Readonly<{ kind: "end"; end: ClaudeEnd }>;

export const NO_CLAUDE_RUN: ClaudeRun = Object.freeze({ model: null, limits: null, contextTokens: null, began: false, end: null });

const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const seconds = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : null;
const records = (value: unknown): readonly UnknownRecord[] => {
  const items: readonly unknown[] = Array.isArray(value) ? value : [];
  return items.filter(isRecord);
};

/** `claude`'s tools in the words of Pi's; any other tool is shown under its own name. */
const stepOf = (name: string, input: UnknownRecord): CliStep =>
  match(name)
    .with("Read", () => ({ name: "read", args: { path: input.file_path, offset: input.offset, limit: input.limit } }))
    .with("Grep", () => ({ name: "grep", args: { pattern: input.pattern, path: input.path } }))
    .with("Glob", () => ({ name: "find", args: { pattern: input.pattern, path: input.path } }))
    .with("Edit", () => ({ name: "edit", args: { path: input.file_path } }))
    .with("Write", () => ({ name: "write", args: { path: input.file_path, content: input.content } }))
    .with("Bash", () => ({ name: "bash", args: { command: input.command } }))
    .with(CLAUDE_QUESTION_TOOL, () => ({ name: QUESTION_TOOL, args: { questions: input.questions } }))
    .otherwise(() => ({ name, args: input }));

/** The tool through which `claude` hands over a schema-bound answer; it is the answer, not a step. */
const ANSWER_TOOL = "StructuredOutput";

const stepsOf = (message: unknown): readonly CliStep[] =>
  (isRecord(message) ? records(message.content) : []).flatMap((part) => {
    const name = part.type === "tool_use" ? text(part.name) : null;
    return name === null || name === ANSWER_TOOL ? [] : [Object.freeze(stepOf(name, isRecord(part.input) ? part.input : {}))];
  });

function limitsOf(info: UnknownRecord): ClaudeLimits {
  const week = isRecord(info.unifiedWindows) && isRecord(info.unifiedWindows.seven_day) ? info.unifiedWindows.seven_day : null;
  return Object.freeze({
    rejected: info.status === "rejected",
    resetsAt: seconds(info.resetsAt),
    week: week !== null && typeof week.utilization === "number"
      ? Object.freeze({ used: week.utilization, resetsAt: seconds(week.resetsAt) })
      : null,
  });
}

/** The tokens a `usage` object counts, and their sum. */
function tokensOf(raw: unknown): Pick<WorkerUsage, "input" | "output" | "cacheRead" | "cacheWrite" | "contextTokens"> {
  const usage = isRecord(raw) ? raw : {};
  const [input, output, cacheRead, cacheWrite] = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(count);
  return { input, output, cacheRead, cacheWrite, contextTokens: input + output + cacheRead + cacheWrite };
}

/** What a `result` line says: the answer, or the error, which some failures give only as a list. */
const saidIn = (result: UnknownRecord): string => {
  const errors: readonly unknown[] = Array.isArray(result.errors) ? result.errors : [];
  return text(result.result) ?? errors.filter((error) => typeof error === "string").join("; ");
};

function endOf(result: UnknownRecord): ClaudeEnd {
  return Object.freeze({
    failed: result.is_error === true || result.subtype !== "success",
    text: saidIn(result),
    structured: result.structured_output ?? null,
    errorStatus: typeof result.api_error_status === "number" ? result.api_error_status : null,
    errorName: text(result.api_error) ?? text(result.api_error_type) ?? (result.subtype === "success" ? null : text(result.subtype)),
    // The plan pays, so the run costs the operator nothing beside it.
    usage: Object.freeze({ ...tokensOf(result.usage), cost: 0, turns: count(result.num_turns) }),
  });
}

/** The model named on a message `claude` writes itself, to tell an error as if the model had. */
const NO_MODEL = "<synthetic>";

/** The model thinks, or a tool gave it something. */
const AT_WORK: ClaudeLine = Object.freeze({ kind: "assistant", steps: Object.freeze([]), contextTokens: null });

function assistantLine(message: unknown): ClaudeLine | null {
  if (isRecord(message) && message.model === NO_MODEL) return null;
  const { contextTokens } = tokensOf(isRecord(message) ? message.usage : null);
  return Object.freeze({ kind: "assistant", steps: Object.freeze(stepsOf(message)), contextTokens: contextTokens === 0 ? null : contextTokens });
}

function systemLine(raw: UnknownRecord): ClaudeLine | null {
  if (raw.subtype === "thinking_tokens") return AT_WORK;
  const model = raw.subtype === "init" ? text(raw.model) : null;
  return model === null ? null : Object.freeze({ kind: "model", model });
}

/** One line of the stream, or null for a line that says nothing this reads (or is no JSON object). */
export function parseClaudeLine(line: string): ClaudeLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  return match(raw.type)
    .returnType<ClaudeLine | null>()
    .with("system", () => systemLine(raw))
    .with("assistant", () => assistantLine(raw.message))
    .with("user", () => AT_WORK)
    .with("rate_limit_event", () => isRecord(raw.rate_limit_info) ? Object.freeze({ kind: "limits", limits: limitsOf(raw.rate_limit_info) }) : null)
    .with("result", () => Object.freeze({ kind: "end", end: endOf(raw) }))
    .otherwise(() => null);
}

/** `run` with what one more line said; the last word on each fact stands. */
export function withClaudeLine(run: ClaudeRun, line: ClaudeLine): ClaudeRun {
  switch (line.kind) {
    case "model": return Object.freeze({ ...run, model: line.model });
    case "limits": return Object.freeze({ ...run, limits: line.limits });
    case "end": {
      const { usage } = line.end;
      return Object.freeze({ ...run, end: Object.freeze({ ...line.end, usage: Object.freeze({ ...usage, contextTokens: run.contextTokens ?? usage.contextTokens }) }) });
    }
    case "assistant": return Object.freeze({ ...run, began: true, contextTokens: line.contextTokens ?? run.contextTokens });
    default: return assertNever(line);
  }
}

/** The run in all `claude` printed. */
export const claudeRunOf = (stdout: string): ClaudeRun =>
  stdout.split("\n").map(parseClaudeLine).filter((line) => line !== null).reduce(withClaudeLine, NO_CLAUDE_RUN);

const assertNever = (value: never): never => {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
};

/** What the program or the API calls an error whose HTTP status, if it has one, says no more than that. */
const NAMED_OUTAGE: Readonly<Record<string, Parameters<typeof heldOutage>[0]>> = Object.freeze({
  no_credential: "login refused",
  authentication_error: "login refused",
  permission_error: "login refused",
  billing_error: "usage limit reached",
  rate_limit: "rate limited",
  rate_limit_error: "rate limited",
  overloaded_error: "server unavailable",
  api_error: "server unavailable",
  timeout_error: "not answering",
});

const UNREACHED = /unable to connect|fetch failed|timed out|(?:connection|network|socket).{0,16}(?:error|refused|reset|closed|lost)|\bE(?:CONN\w+|TIMEDOUT|NOTFOUND|AI_AGAIN)\b/iu;

/** The outage that ended a run without an answer; null when that was about the request, not the backend. */
export function claudeFailure({ end, limits }: ClaudeRun, now: number): CliOutage | null {
  if (limits?.rejected) return outageUntil("usage limit reached", limits.resetsAt, "backend", now);
  if (end === null || !end.failed) return null;
  const { errorStatus, errorName, text: message } = end;
  if (errorStatus === 429) return heldOutage("rate limited", now);
  // The API answers 403 to a login that was revoked, and to an account that is closed.
  if (errorStatus === 401 || errorStatus === 403) return heldOutage("login refused", now);
  if (errorStatus === 402) return heldOutage("usage limit reached", now);
  if (errorStatus === 408 || (errorStatus !== null && errorStatus >= 500)) return heldOutage("server unavailable", now);
  if (errorName !== null && Object.hasOwn(NAMED_OUTAGE, errorName)) return heldOutage(NAMED_OUTAGE[errorName], now);
  // Without a status the request never got an answer.
  return errorStatus === null && UNREACHED.test(message) ? heldOutage("not answering", now) : null;
}

/**
 * What the program could not do this task with at all, though it may do others: this
 * model, which it does not have or which never began, or any, when it ended before it
 * named one. Null when it could: a run that broke off after the model began is the
 * task's failure.
 */
export function claudeUnable({ model, began, end }: ClaudeRun): OutageScope | null {
  if (end !== null) return end.failed && end.errorStatus === 404 ? "model" : null;
  if (began) return null;
  return model === null ? "backend" : "model";
}

/**
 * Why `claude` should get no more work after this run, however it ended, or null:
 * the plan is spent, or the week is used up to `share` and what is left is the
 * operator's own. It says nothing about why this run failed.
 */
export function claudeSpent({ limits }: ClaudeRun, share: number, now: number): CliOutage | null {
  if (limits?.rejected) return outageUntil("usage limit reached", limits.resetsAt, "backend", now);
  const week = limits?.week ?? null;
  return week === null || week.used < share ? null
    : outageUntil(`${Math.round(week.used * 100)}% of the week used, the rest is kept for you`, week.resetsAt, "backend", now);
}

/** The variable that sets the share of the week subagents may use, as a percentage. */
export const CLAUDE_SHARE_VARIABLE = "PI_CLAUDE_WEEKLY_SHARE";
const DEFAULT_CLAUDE_SHARE = 0.8;

/** The share from {@link CLAUDE_SHARE_VARIABLE}: 1 to 100 percent, else the default 80. */
export function parseClaudeShare(raw: string | undefined): number {
  const percent = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw.trim().replace(/%$/, ""));
  return percent >= 1 && percent <= 100 ? percent / 100 : DEFAULT_CLAUDE_SHARE;
}
