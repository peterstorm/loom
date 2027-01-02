/**
 * Reads `agy usage --json`, the only place `agy` says that its quota is used up
 * and when it returns (functional core: no I/O, no clock). Recorded on 1.6.1.
 *
 * It is asked after a run failed, and decides first: `agy` words its errors
 * freely and retries a full server in silence. Only with quota left does an
 * error's own status or wording count.
 */

import { heldOutage, outageUntil, type CliOutage } from "./cli-backend";
import { isRecord, type UnknownRecord } from "./plain-record";

/** Below this share the quota counts as used up: the report rounds, and a run costs more than what is left. */
const SPENT_BELOW = 0.005;

const parsed = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

const words = (value: unknown): string => typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "";

const hasPhrase = (phrase: string, ...fields: readonly string[]): boolean => {
  const normalized = fields.map(words).filter((text) => text !== "").join(" ");
  return normalized !== "" && ` ${normalized} `.includes(` ${phrase} `);
};

/** `agy models` IDs may end with an effort suffix (for example "gemini-4-neon-high" or "claude-opus-5-5-high"). */
const EFFORT_SUFFIX = /-(?:none|low|medium|high|xhigh|max)$/iu;

const GENERIC_FAMILY = new Set(["model", "models", "other", "and", "the"]);

type UsageBucket = Readonly<{ remainingFraction: number; resetTime: string | null }>;
type UsageGroup = Readonly<{ name: string; description: string; buckets: readonly UsageBucket[] }>;

function parseGroup(raw: UnknownRecord): UsageGroup {
  const buckets = list(raw.buckets).filter(isRecord).flatMap(({ remaining_fraction: left, reset_time: at }) =>
    typeof left === "number" ? [Object.freeze({ remainingFraction: left, resetTime: typeof at === "string" ? at : null })] : []);
  return Object.freeze({
    name: typeof raw.name === "string" ? raw.name : "",
    description: typeof raw.description === "string" ? raw.description : "",
    buckets: Object.freeze(buckets),
  });
}

type GroupMatch =
  | Readonly<{ kind: "unique"; group: UsageGroup }>
  | Readonly<{ kind: "ambiguous" }>
  | Readonly<{ kind: "none" }>;

/** Whether `predicate` picks one group, several (ambiguous), or none. */
function findUniqueGroup(groups: readonly UsageGroup[], predicate: (group: UsageGroup) => boolean): GroupMatch {
  const matched = groups.filter(predicate);
  if (matched.length === 1) return { kind: "unique", group: matched[0]! };
  return matched.length > 1 ? { kind: "ambiguous" } : { kind: "none" };
}

/**
 * The quota group `model` draws on, or undefined when none matches uniquely.
 * `agy usage --json` names models in prose ("Gemini Neon", "Claude Opus 5.5"), whereas
 * `agy models` / routing IDs insert generation numbers ("gemini-4-neon"), prefixes
 * ("gemini-pro-orchestrator-neon"), or effort suffixes ("gemini-4-neon-high").
 * An ambiguous match at a more specific tier stops immediately rather than guessing via a coarser tier.
 */
function groupFor(groups: readonly UsageGroup[], model: string): UsageGroup | undefined {
  const trimmed = model.trim();
  const base = trimmed.replace(EFFORT_SUFFIX, "") || trimmed;
  const exact = words(base);
  if (exact === "") return undefined;
  const direct = findUniqueGroup(groups, (group) => hasPhrase(exact, group.name, group.description));
  if (direct.kind !== "none") return direct.kind === "unique" ? direct.group : undefined;
  const tokens = exact.split(" ");
  const withoutNumbers = tokens.filter((token) => !/^\d+$/u.test(token));
  if (withoutNumbers.length >= 2 && withoutNumbers.length < tokens.length) {
    const alpha = withoutNumbers.join(" ");
    const byAlpha = findUniqueGroup(groups, (group) => hasPhrase(alpha, group.description));
    if (byAlpha.kind !== "none") return byAlpha.kind === "unique" ? byAlpha.group : undefined;
  }
  const family = tokens.length >= 2 ? tokens[0] : undefined;
  if (family !== undefined && !GENERIC_FAMILY.has(family)) {
    const byFamily = findUniqueGroup(groups, (group) => hasPhrase(family, group.name));
    return byFamily.kind === "unique" ? byFamily.group : undefined;
  }
  return undefined;
}

/** Whether a quota is used up, and then when the last of its spent windows is full again (null when the report does not say). */
type Quota = Readonly<{ spent: false }> | Readonly<{ spent: true; resetsAt: number | null }>;

const LEFT: Quota = Object.freeze({ spent: false });

function quotaOf(group: UsageGroup): Quota {
  const spent = group.buckets.filter(({ remainingFraction }) => remainingFraction < SPENT_BELOW);
  if (spent.length === 0) return LEFT;
  const resets = spent.map(({ resetTime }) => resetTime === null ? Number.NaN : Date.parse(resetTime)).filter((at) => !Number.isNaN(at));
  return Object.freeze({ spent: true, resetsAt: resets.length === 0 ? null : Math.max(...resets) });
}

/**
 * The quota `model` draws on, or null when `report` is no report. A model that no
 * group names may draw on any of them, so it is out only when all are; the soonest
 * to return then decides.
 */
function quotaFor(report: unknown, model: string): Quota | null {
  if (!isRecord(report) || report.status !== "SUCCESS" || !isRecord(report.command) || !isRecord(report.command.data)) return null;
  const groups = list(report.command.data.groups).filter(isRecord).map(parseGroup);
  const own = groupFor(groups, model);
  if (own !== undefined) return quotaOf(own);
  const ends = groups.map(quotaOf).flatMap((quota) => quota.spent ? [quota.resetsAt] : []);
  if (groups.length === 0 || ends.length < groups.length) return LEFT;
  return Object.freeze({ spent: true, resetsAt: ends.includes(null) ? null : Math.min(...ends.filter((at) => at !== null)) });
}

const SIGNED_OUT = /\b(?:not logged in|not signed in|sign in|log ?in (?:again|required)|authentication failed|unauthenticated|invalid_grant)/iu;
const QUOTA_EXCEEDED = /\b(?:(?:usage.?limits?|quota).?(?:exceeded|reached|exhausted|used\s+up|hit)|(?:exceeded|reached|exhausted|hit)\s+(?:\w+\s+){0,3}(?:usage.?limits?|quota)|insufficient_quota)\b/iu;
/** A status counts where an error opens with it or names it as one: the text may hold other numbers. */
const RATE_LIMITED = /(?:^|\(|\b(?:http|status|code|error)[: ]+)429\b|RESOURCE_EXHAUSTED|rate.?limit(?:ed| exceeded| reached)|too many requests/iu;
const UNREACHED = /connection (?:refused|reset|timed out)|no such host|network is unreachable|\bdial tcp\b/iu;
const SERVER_FAILED = /(?:^|\(|\b(?:http|status|code|error)[: ]+)5(?:0[0-4]|29)\b|no capacity|UNAVAILABLE|DEADLINE_EXCEEDED|overloaded/iu;

/** The outage an error names by itself. */
const wordedOutage = (error: string, now: number): CliOutage | null =>
  QUOTA_EXCEEDED.test(error) ? outageUntil("usage limit reached", null, "model", now)
  : RATE_LIMITED.test(error) ? heldOutage("rate limited", now)
  : SERVER_FAILED.test(error) ? heldOutage("server unavailable", now)
  : UNREACHED.test(error) ? heldOutage("not answering", now)
  : null;

/** How the failed run ended, as far as it says something about `agy`. */
export type AgyFailedRun = Readonly<{
  error: string;
  /** It ended with a result of its own, so the program was working and a missing quota report proves nothing. */
  reported: boolean;
}>;

/**
 * The outage behind a failed `agy` run of `model`, or null when the task itself failed.
 * `usage` is what the quota report printed, or null when it gave none in time. A spent
 * quota is this model's alone: another may draw on a group that has some left.
 */
export function agyOutage({ error, reported }: AgyFailedRun, usage: string | null, model: string, now: number): CliOutage | null {
  if (SIGNED_OUT.test(error)) return heldOutage("login refused", now);
  const report = usage === null ? null : parsed(usage);
  const quota = quotaFor(report, model);
  if (quota?.spent) return outageUntil("usage limit reached", quota.resetsAt, "model", now);
  const worded = wordedOutage(error, now);
  if (worded !== null || quota !== null) return worded;
  const refusal = isRecord(report) && typeof report.error === "string" ? report.error : usage ?? "";
  if (SIGNED_OUT.test(refusal)) return heldOutage("login refused", now);
  return reported ? null : heldOutage("not answering", now);
}
