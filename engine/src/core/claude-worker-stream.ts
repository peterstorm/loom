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

import { heldOutage, outageUntil, type CliOutage, type CliStep } from "./cli-backend";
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
  | Readonly<{ kind: "assistant"; steps: readonly CliStep[] }>
  | Readonly<{ kind: "limits"; limits: ClaudeLimits }>
  | Readonly<{ kind: "end"; end: ClaudeEnd }>;

export const NO_CLAUDE_RUN: ClaudeRun = Object.freeze({ model: null, limits: null, end: null });

const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const seconds = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : null;
const records = (value: unknown): readonly UnknownRecord[] => {
  const items: readonly unknown[] = Array.isArray(value) ? value : [];
  return items.filter(isRecord);
};

/** `claude`'s read tools in the words of Pi's; any other tool is shown under its own name. */
function stepOf(name: string, input: UnknownRecord): CliStep {
  switch (name) {
    case "Read": return { name: "read", args: { path: input.file_path, offset: input.offset, limit: input.limit } };
    case "Grep": return { name: "grep", args: { pattern: input.pattern, path: input.path } };
    case "Glob": return { name: "find", args: { pattern: input.pattern, path: input.path } };
    default: return { name, args: input };
  }
}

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

function endOf(result: UnknownRecord): ClaudeEnd {
  const usage = isRecord(result.usage) ? result.usage : {};
  const [input, output, cacheRead, cacheWrite] = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(count);
  return Object.freeze({
    failed: result.is_error === true || result.subtype !== "success",
    text: text(result.result) ?? "",
    structured: result.structured_output ?? null,
    errorStatus: typeof result.api_error_status === "number" ? result.api_error_status : null,
    errorName: text(result.api_error) ?? text(result.api_error_type) ?? (result.subtype === "success" ? null : text(result.subtype)),
    // The plan pays, so the run costs the operator nothing beside it.
    usage: Object.freeze({ input, output, cacheRead, cacheWrite, cost: 0, contextTokens: input + output + cacheRead + cacheWrite, turns: count(result.num_turns) }),
  });
}

const THINKING: ClaudeLine = Object.freeze({ kind: "assistant", steps: Object.freeze([]) });

/** One line of the stream, or null for a line that says nothing this reads (or is no JSON object). */
export function parseClaudeLine(line: string): ClaudeLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case "system": {
      if (raw.subtype === "thinking_tokens") return THINKING;
      const model = raw.subtype === "init" ? text(raw.model) : null;
      return model === null ? null : Object.freeze({ kind: "model", model });
    }
    case "assistant": return Object.freeze({ kind: "assistant", steps: Object.freeze(stepsOf(raw.message)) });
    case "rate_limit_event": return isRecord(raw.rate_limit_info) ? Object.freeze({ kind: "limits", limits: limitsOf(raw.rate_limit_info) }) : null;
    case "result": return Object.freeze({ kind: "end", end: endOf(raw) });
    default: return null;
  }
}

/** `run` with what one more line said; the last word on each fact stands. */
export function withClaudeLine(run: ClaudeRun, line: ClaudeLine): ClaudeRun {
  switch (line.kind) {
    case "model": return Object.freeze({ ...run, model: line.model });
    case "limits": return Object.freeze({ ...run, limits: line.limits });
    case "end": return Object.freeze({ ...run, end: line.end });
    case "assistant": return run;
    default: return assertNever(line);
  }
}

const assertNever = (value: never): never => {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
};

/** The outage a failed run's error names; null when the failure is about the request, not the backend. */
function failureOutage({ errorStatus, errorName, text: message }: ClaudeEnd, limits: ClaudeLimits | null, now: number): CliOutage | null {
  if (limits?.rejected) return outageUntil("usage limit reached", limits.resetsAt, now);
  if (errorStatus === 429) return heldOutage("rate limited", now);
  if (errorStatus === 401 || errorName === "no_credential" || errorName === "authentication_error") return heldOutage("login refused", now);
  if (errorStatus === 402) return heldOutage("usage limit reached", now);
  if (errorStatus === 408 || (errorStatus !== null && errorStatus >= 500)) return heldOutage("server unavailable", now);
  // Without a status the request never got an answer.
  return errorStatus === null && /connection|network|timed out|unable to connect|fetch failed/iu.test(message) ? heldOutage("not answering", now) : null;
}

/**
 * Why `claude` should get no more work after this run, or null. A run that
 * succeeded can say so too: once the week is used up to `share`, what is left is
 * the operator's own.
 */
export function claudeOutage({ end, limits }: ClaudeRun, share: number, now: number): CliOutage | null {
  const failure = end?.failed === true ? failureOutage(end, limits, now) : null;
  if (failure !== null) return failure;
  if (limits?.rejected) return outageUntil("usage limit reached", limits.resetsAt, now);
  const week = limits?.week ?? null;
  return week === null || week.used < share ? null
    : outageUntil(`${Math.round(week.used * 100)}% of the week used, the rest is kept for you`, week.resetsAt, now);
}

/** The variable that sets the share of the week subagents may use, as a percentage. */
export const CLAUDE_SHARE_VARIABLE = "PI_CLAUDE_WEEKLY_SHARE";
const DEFAULT_CLAUDE_SHARE = 0.8;

/** The share from {@link CLAUDE_SHARE_VARIABLE}: 1 to 100 percent, else the default 80. */
export function parseClaudeShare(raw: string | undefined): number {
  const percent = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw.trim().replace(/%$/, ""));
  return percent >= 1 && percent <= 100 ? percent / 100 : DEFAULT_CLAUDE_SHARE;
}
