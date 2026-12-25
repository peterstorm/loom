/**
 * Reads `agy usage --json`, the only place `agy` says that its quota is used up
 * and when it returns (functional core: no I/O, no clock). Recorded on 1.6.1.
 *
 * It is asked after a run failed. `agy` words its errors freely and retries a
 * full server in silence, so the wording proves nothing; the quota report does.
 */

import { heldOutage, outageUntil, type CliOutage } from "./cli-backend";
import { isRecord } from "./plain-record";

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

/** Every quota window the report holds: what is left of it, and when it is full again. Null when it is no report. */
function windowsOf(report: unknown): readonly Readonly<{ left: number; resetsAt: number | null }>[] | null {
  if (!isRecord(report) || report.status !== "SUCCESS" || !isRecord(report.command) || !isRecord(report.command.data)) return null;
  return list(report.command.data.groups)
    .flatMap((group) => isRecord(group) ? list(group.buckets) : [])
    .flatMap((bucket) => {
      if (!isRecord(bucket) || typeof bucket.remaining_fraction !== "number") return [];
      const resetsAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
      return [{ left: bucket.remaining_fraction, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt }];
    });
}

const SIGNED_OUT = /not logged in|not signed in|sign in|log ?in (?:again|required)|unauthenticated|invalid_grant/iu;

/**
 * The outage behind a failed `agy` run, or null when the task itself failed.
 * `usage` is what the quota report printed, or null when it gave none in time.
 */
export function agyOutage(error: string, usage: string | null, now: number): CliOutage | null {
  if (SIGNED_OUT.test(error)) return heldOutage("login refused", now);
  if (usage === null) return heldOutage("not answering", now);
  const report = parsed(usage);
  const windows = windowsOf(report);
  if (windows === null) {
    const refusal = isRecord(report) && typeof report.error === "string" ? report.error : usage;
    return heldOutage(SIGNED_OUT.test(refusal) ? "login refused" : "not answering", now);
  }
  const spent = windows.filter(({ left }) => left < SPENT_BELOW);
  if (spent.length > 0) {
    const resets = spent.flatMap(({ resetsAt }) => resetsAt === null ? [] : [resetsAt]);
    return outageUntil("usage limit reached", resets.length === 0 ? null : Math.max(...resets), now);
  }
  return /\b(?:503|529)\b|no capacity|UNAVAILABLE|overloaded/u.test(error) ? heldOutage("server unavailable", now) : null;
}
