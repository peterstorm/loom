/**
 * The raised time limits of a run's Wave checks (ADR-0200, loom#257): the
 * append-only `completion_time_limits` field, its parse, and the limit a check
 * has once its raises are applied.
 *
 * It is a separate field, not part of the Verification Manifest, so a raise
 * never changes the manifest digest every suite receipt is stamped with. What
 * it changes is the digest of the suite, because `authorizeWaveCompletionSuite`
 * authorizes each check under its raised limit. The transition that adds a
 * raise is `raise-time-limit.ts`.
 *
 * Pure. It knows a check only by its id and limit, so the manifest module can
 * depend on it.
 */

import { parseCompletionCheckId, parseCompletionTimeoutMs, type CompletionCheckId, type CompletionTimeoutMs } from "./completion-suite";
import { parseErr, parseOk, toParseResult, type LineParseResult } from "./parse-result";
import { isExactRecord, isTrimmedText } from "./plain-record";

declare const TIME_LIMIT_REASON: unique symbol;
/** Why a limit was raised: one trimmed line of bounded length. Minted only by the parser here. */
export type TimeLimitReason = string & { readonly [TIME_LIMIT_REASON]: true };

/** One raise the operator made: the limit the check had, the one it has since, and why. */
export type CompletionTimeLimitRaise = Readonly<{
  checkId: CompletionCheckId;
  from: CompletionTimeoutMs;
  to: CompletionTimeoutMs;
  reason: TimeLimitReason;
}>;

/** What the operator asks for: the raise without the limit it starts from. */
export type TimeLimitRequest = Omit<CompletionTimeLimitRaise, "from">;

/** A Wave check as far as its time limit goes. */
export type LimitedCheck = Readonly<{ checkId: CompletionCheckId; timeoutMs: CompletionTimeoutMs }>;

/** The longest reason a raise records. */
const MAX_TIME_LIMIT_REASON_LENGTH = 500;

const RAISE_FIELDS = ["checkId", "from", "to", "reason"] as const;

/** `check` under the limit in force: that of its last raise, else its own. */
export function withRaisedLimit<Check extends LimitedCheck>(check: Check, raises: readonly CompletionTimeLimitRaise[]): Check {
  const last = raises.findLast(({ checkId }) => checkId === check.checkId);
  return last === undefined ? check : Object.freeze({ ...check, timeoutMs: last.to });
}

/** The check `checkId` names under the limit in force, or why there is none. */
export function limitedCheck(
  checks: readonly LimitedCheck[],
  raises: readonly CompletionTimeLimitRaise[],
  checkId: CompletionCheckId,
): LineParseResult<LimitedCheck> {
  const check = checks.find((candidate) => candidate.checkId === checkId);
  if (check !== undefined) return parseOk(withRaisedLimit(check, raises));
  const known = checks.length === 0 ? "it has none" : `it has ${checks.map((candidate) => candidate.checkId).join(", ")}`;
  return parseErr(`the frozen Verification Manifest has no Wave check ${checkId}; ${known}`);
}

const parseTimeLimitReason = (raw: unknown): LineParseResult<TimeLimitReason> =>
  isTrimmedText(raw) && !/[\r\n]/.test(raw) && raw.length <= MAX_TIME_LIMIT_REASON_LENGTH
    ? parseOk(raw as TimeLimitReason)
    : parseErr(`the reason must be one trimmed line of at most ${MAX_TIME_LIMIT_REASON_LENGTH} characters`);

/** Parse what a raise asks for, from the command line or the State File. */
export function parseTimeLimitRequest(raw: Readonly<{ checkId: unknown; to: unknown; reason: unknown }>): LineParseResult<TimeLimitRequest> {
  const checkId = toParseResult(parseCompletionCheckId(raw.checkId, "the check"));
  if (!checkId.ok) return checkId;
  const to = toParseResult(parseCompletionTimeoutMs(raw.to, "the new time limit"));
  if (!to.ok) return to;
  const reason = parseTimeLimitReason(raw.reason);
  if (!reason.ok) return reason;
  return parseOk(Object.freeze({ checkId: checkId.value, to: to.value, reason: reason.value }));
}

/** The raise of `check` that `request` asks for, or why it is none. */
export function raiseOf(check: LimitedCheck, { to, reason }: TimeLimitRequest): LineParseResult<CompletionTimeLimitRaise> {
  return to > check.timeoutMs
    ? parseOk(Object.freeze({ checkId: check.checkId, from: check.timeoutMs, to, reason }))
    : parseErr(`${check.checkId} has a time limit of ${check.timeoutMs} ms, and a limit can only be raised`);
}

/**
 * One stored raise. It must name a check of the manifest, start from the limit
 * the `earlier` raises left it with, and end above that.
 */
export function parseCompletionTimeLimitRaise(
  raw: unknown,
  checks: readonly LimitedCheck[],
  earlier: readonly CompletionTimeLimitRaise[],
): LineParseResult<CompletionTimeLimitRaise> {
  if (!isExactRecord(raw, RAISE_FIELDS)) return parseErr(`must have exactly ${RAISE_FIELDS.join(", ")}`);
  const request = parseTimeLimitRequest({ checkId: raw.checkId, to: raw.to, reason: raw.reason });
  if (!request.ok) return request;
  const check = limitedCheck(checks, earlier, request.value.checkId);
  if (!check.ok) return check;
  return raw.from === check.value.timeoutMs
    ? raiseOf(check.value, request.value)
    : parseErr(`from must be ${check.value.timeoutMs}, the time limit ${check.value.checkId} had before it`);
}
