/**
 * How a contender waits for a cross-process lock (loom#399, ADR-0155).
 *
 * A wait is bounded by the queue, not by a count of tries: while the lock
 * keeps changing hands, every contender ahead of this one is making progress
 * and this one keeps waiting. It gives up only when one holder keeps the lock
 * for `stallMs` without handing it on (a stuck or crashed-but-alive holder),
 * or when the whole wait reaches `ceilingMs`, which keeps a hook inside its
 * harness timeout. Each retry sleeps a jittered delay, so contenders started
 * together do not poll in lockstep.
 *
 * Progress is observed, never assumed: the shell reports which holder occupies
 * the lock at each attempt (its owner token, or the recovery guard's), and a
 * holder different from the last one observed is a hand-off. Pure: the clock
 * reading and the jitter draw are the shell's inputs.
 */

import { failure, success, type DomainResult } from "./orchestration-contract/identity";

/** What occupied the lock at one attempt: its holder's token, or null when nothing readable held it. */
export type LockHolder = string | null;

export type LockWaitPolicyFields = Readonly<{
  /** Give up when one holder has kept the lock this long without handing it on. */
  stallMs: number;
  /** Give up when the whole wait reaches this long, whatever the progress. */
  ceilingMs: number;
  /** Each retry sleeps a jittered whole number of milliseconds in [minPollMs, maxPollMs]. */
  minPollMs: number;
  maxPollMs: number;
}>;

declare const LOCK_WAIT_POLICY_BRAND: unique symbol;

/**
 * A policy `parseLockWaitPolicy` admitted: whole milliseconds, a positive
 * stall no longer than the ceiling (so a ceiling give-up always names a lock
 * that was still changing hands), and a poll window whose bounds are ordered.
 */
export type LockWaitPolicy = LockWaitPolicyFields & { readonly [LOCK_WAIT_POLICY_BRAND]: true };

/** Why a policy was refused. */
export type LockWaitPolicyError =
  | Readonly<{ kind: "not-whole-ms"; field: keyof LockWaitPolicyFields; value: number }>
  | Readonly<{ kind: "stall-not-positive" }>
  | Readonly<{ kind: "stall-exceeds-ceiling"; stallMs: number; ceilingMs: number }>
  | Readonly<{ kind: "poll-window-inverted"; minPollMs: number; maxPollMs: number }>;

const POLICY_FIELDS = ["stallMs", "ceilingMs", "minPollMs", "maxPollMs"] as const;

export function parseLockWaitPolicy(fields: LockWaitPolicyFields): DomainResult<LockWaitPolicy, LockWaitPolicyError> {
  const notWhole = POLICY_FIELDS.find((field) => !Number.isSafeInteger(fields[field]) || fields[field] < 0);
  if (notWhole !== undefined) return failure({ kind: "not-whole-ms", field: notWhole, value: fields[notWhole] });
  const { stallMs, ceilingMs, minPollMs, maxPollMs } = fields;
  if (stallMs === 0) return failure({ kind: "stall-not-positive" });
  if (stallMs > ceilingMs) return failure({ kind: "stall-exceeds-ceiling", stallMs, ceilingMs });
  if (minPollMs > maxPollMs) return failure({ kind: "poll-window-inverted", minPollMs, maxPollMs });
  return success(Object.freeze({ stallMs, ceilingMs, minPollMs, maxPollMs }) as LockWaitPolicy);
}

/**
 * A policy written in source. The invariant guard throws, as a constructor
 * may; only literals reach it, and `parseLockWaitPolicy` is the parser for
 * anything else.
 */
export function lockWaitPolicy(fields: LockWaitPolicyFields): LockWaitPolicy {
  const parsed = parseLockWaitPolicy(fields);
  if (!parsed.ok) throw new Error(`invalid lock wait policy: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
}

/**
 * Waiting for another hook to finish preparing the worktree of the same
 * attempt (ADR-0167). Its one holder copies the main tree's uncommitted work,
 * which may take far longer than a TaskGraph write; the wait stays inside the
 * 60 seconds a harness gives a hook, so the refusal it ends in is still heard.
 */
export const PREPARATION_LOCK_WAIT: LockWaitPolicy = lockWaitPolicy({
  stallMs: 50_000,
  ceilingMs: 50_000,
  minPollMs: 50,
  maxPollMs: 250,
});

/**
 * The production policy. A TaskGraph write holds the lock for well under a
 * second, so a ten-second stall is a holder that is not finishing; thirty
 * seconds lets about a hundred such writes go first and stays inside the
 * default hook timeout of the harnesses Loom runs under.
 */
export const LOCK_WAIT_POLICY: LockWaitPolicy = lockWaitPolicy({
  stallMs: 10_000,
  ceilingMs: 30_000,
  minPollMs: 10,
  maxPollMs: 60,
});

declare const LOCK_WAIT_BRAND: unique symbol;

/**
 * One wait in progress: when it began, when the lock last changed hands, and
 * who held it last. Only `beginLockWait` and `stepLockWait` mint one, so
 * `startedAtMs <= progressAtMs <= ` the latest clock reading it was stepped at.
 */
export type LockWait = Readonly<{ startedAtMs: number; progressAtMs: number; holder: LockHolder }> & {
  readonly [LOCK_WAIT_BRAND]: true;
};

const lockWait = (startedAtMs: number, progressAtMs: number, holder: LockHolder): LockWait =>
  Object.freeze({ startedAtMs, progressAtMs, holder }) as LockWait;

/** A wait begun at `nowMs`, having seen nothing readable hold the lock yet. */
export const beginLockWait = (nowMs: number): LockWait => lockWait(nowMs, nowMs, null);

/**
 * Why a wait ended without the lock:
 * - `stalled`: `holder` kept the lock for `stalledMs` without handing it on;
 * - `ceiling`: the lock kept changing hands (no holder stalled) but stayed
 *   contended for the whole ceiling.
 */
export type LockContention =
  | Readonly<{ kind: "stalled"; holder: LockHolder; stalledMs: number; waitedMs: number }>
  | Readonly<{ kind: "ceiling"; holder: LockHolder; waitedMs: number }>;

export type LockWaitStep =
  | Readonly<{ kind: "retry"; wait: LockWait; delayMs: number }>
  | Readonly<{ kind: "give-up"; contention: LockContention }>;

/**
 * The jittered delay for one draw in [0, 1): a whole number of ms in
 * [minPollMs, maxPollMs]. A draw outside [0, 1) (non-finite, negative, 1) is
 * clamped into the window, so the delay is total over any number.
 */
export function lockPollDelay(policy: LockWaitPolicy, jitter: number): number {
  const draw = Number.isFinite(jitter) ? Math.min(Math.max(jitter, 0), 1) : 0;
  const span = policy.maxPollMs - policy.minPollMs;
  return Math.min(policy.maxPollMs, policy.minPollMs + Math.floor(draw * (span + 1)));
}

/**
 * One failed attempt, judged: `observed` held the lock at `nowMs`. Retry after
 * a jittered delay, or give up with why. A stall is judged before the ceiling,
 * so a ceiling give-up names a lock that was still changing hands. Total and
 * deterministic for a given policy, wait, observation, clock reading and draw.
 */
export function stepLockWait(
  policy: LockWaitPolicy,
  wait: LockWait,
  observed: LockHolder,
  nowMs: number,
  jitter: number,
): LockWaitStep {
  const progressAtMs = observed === wait.holder ? wait.progressAtMs : nowMs;
  const waitedMs = nowMs - wait.startedAtMs;
  const stalledMs = nowMs - progressAtMs;
  if (stalledMs >= policy.stallMs) {
    return Object.freeze({ kind: "give-up", contention: Object.freeze({ kind: "stalled", holder: observed, stalledMs, waitedMs }) });
  }
  if (waitedMs >= policy.ceilingMs) {
    return Object.freeze({ kind: "give-up", contention: Object.freeze({ kind: "ceiling", holder: observed, waitedMs }) });
  }
  return Object.freeze({
    kind: "retry",
    wait: lockWait(wait.startedAtMs, progressAtMs, observed),
    delayMs: lockPollDelay(policy, jitter),
  });
}

const seconds = (milliseconds: number): string => `${(milliseconds / 1000).toFixed(1)}s`;

const holderLabel = (holder: LockHolder): string =>
  holder === null ? "no readable holder" : `holder ${JSON.stringify(holder)}`;

/** Why a wait gave up, in one sentence an operator can act on. */
export function describeLockContention(contention: LockContention): string {
  return contention.kind === "stalled"
    ? `${holderLabel(contention.holder)} kept it for ${seconds(contention.stalledMs)} without handing it on ` +
      `(waited ${seconds(contention.waitedMs)})`
    : `it kept changing hands but stayed contended for the whole ${seconds(contention.waitedMs)} wait ceiling ` +
      `(last ${holderLabel(contention.holder)})`;
}
