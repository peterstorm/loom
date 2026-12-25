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

const words = (value: unknown): string => typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]+/g, " ") : "";

/** Whether a quota group is the one `model` draws on: the report names a group's models in its description ("Gemini Helium, …"). */
const covers = (group: UnknownRecord, model: string): boolean => `${words(group.name)} ${words(group.description)} `.includes(`${words(model)} `);

/** The quota windows `model` draws on: what is left of each, and when it is full again. All of them when no group names it; null when it is no report. */
function windowsOf(report: unknown, model: string): readonly Readonly<{ left: number; resetsAt: number | null }>[] | null {
  if (!isRecord(report) || report.status !== "SUCCESS" || !isRecord(report.command) || !isRecord(report.command.data)) return null;
  const groups = list(report.command.data.groups).filter(isRecord);
  const own = groups.filter((group) => covers(group, model));
  return (own.length > 0 ? own : groups)
    .flatMap((group) => list(group.buckets))
    .flatMap((bucket) => {
      if (!isRecord(bucket) || typeof bucket.remaining_fraction !== "number") return [];
      const resetsAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
      return [{ left: bucket.remaining_fraction, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt }];
    });
}

const SIGNED_OUT = /\b(?:not logged in|not signed in|sign in|log ?in (?:again|required)|authentication failed|unauthenticated|invalid_grant)/iu;
const RATE_LIMITED = /\b429\b|RESOURCE_EXHAUSTED|rate.?limit|too many requests/iu;
/** A status counts where an error opens with it or names it as one: the text may hold other numbers. */
const SERVER_FAILED = /(?:^|\(|\b(?:http|status|code|error)[: ]+)5(?:0[0-4]|29)\b|no capacity|UNAVAILABLE|DEADLINE_EXCEEDED|overloaded/iu;

/** The outage an error names by itself. */
const wordedOutage = (error: string, now: number): CliOutage | null =>
  RATE_LIMITED.test(error) ? heldOutage("rate limited", now)
  : SERVER_FAILED.test(error) ? heldOutage("server unavailable", now)
  : null;

/**
 * The outage behind a failed `agy` run of `model`, or null when the task itself failed.
 * `usage` is what the quota report printed, or null when it gave none in time.
 */
export function agyOutage(error: string, usage: string | null, model: string, now: number): CliOutage | null {
  if (SIGNED_OUT.test(error)) return heldOutage("login refused", now);
  if (usage === null) return heldOutage("not answering", now);
  const report = parsed(usage);
  const windows = windowsOf(report, model);
  if (windows === null) {
    const refusal = isRecord(report) && typeof report.error === "string" ? report.error : usage;
    return heldOutage(SIGNED_OUT.test(refusal) ? "login refused" : "not answering", now);
  }
  const spent = windows.filter(({ left }) => left < SPENT_BELOW);
  if (spent.length > 0) {
    const resets = spent.flatMap(({ resetsAt }) => resetsAt === null ? [] : [resetsAt]);
    return outageUntil("usage limit reached", resets.length === 0 ? null : Math.max(...resets), now);
  }
  return wordedOutage(error, now);
}
