# ADR-0155: A lock wait is bounded by the queue, not by a count of tries

## Status
Accepted (2026-12-20). Closes loom#399.

## Context
Twenty `adr-writer-agent` spawns sent in one message reached the spawn gate at once. Each Claude Code PreToolUse hook
is its own process, and each implementation spawn registers its attempt in one locked TaskGraph update. Thirteen of
the twenty were refused with `Could not acquire anchored lock after 50 attempts: .task_graph`. Sent again seven at a
time, all succeeded.

Both cross-process locks waited the same way: 50 tries, 100 ms apart, about five seconds in all. Three things made
that budget fail under ordinary width:

- **Waiters disturbed the holder.** An anchored-lock waiter that found the lock taken ran stale-lock recovery on every
  try, even though the owner was alive. Recovery publishes the `.recovery` guard and removes it again. A waiter that
  saw another's guard spent its try waiting, and a process that had just won the lock released it again because a
  guard was present. In `utils/lock.ts`, each waiter's stale check wrote a `generation-claim` inside the lock
  directory before it probed the owner, and the owner's own release must take that same claim, so the crowd slowed
  the very release it was waiting for.
- **The budget ignored progress.** A TaskGraph update loads, validates and writes the whole graph, which takes
  hundreds of milliseconds on a large graph. Twenty such updates need more than five seconds even when every one of
  them succeeds, so the waiters at the back gave up while the queue was moving.
- **The retries ran in lockstep.** Contenders started together polled together, every 100 ms.

The same five-second spin guards the per-session `.cleanup` lock that every SubagentStart takes for the roster. A
start that loses it leaves an admitted spawn off the roster, so its reservation is never claimed and is reclaimed ten
minutes later as `unclaimed`. That is a likely source of the 21 reclaimed reservations of the same run.

A refusal for contention reserved nothing: the lock is acquired before the registration runs. Nothing said so,
though. The error was a plain string, indistinguishable from any other registration failure.

## Options Considered
1. **A larger try count.** Simple, but still a guess: it moves the width at which spawns fail, and a stuck holder
   then blocks every hook for longer.
2. **A fair ticket queue in the filesystem.** Strict FIFO, but a second protocol of numbered tickets beside the lock,
   with its own stale-ticket recovery. Every hook would pay for it to fix a waiting rule.
3. **One batched reservation per message.** A Claude Code message's spawns reach the gate as separate hook
   processes. Nothing in the engine sees the message as a whole, so there is no seam to batch at. (Pi already
   registers a native subagent call's whole batch in one update.)
4. **Wait while the lock changes hands; never disturb a live holder.** Chosen.

## Decision
One pure wait policy (`core/lock-wait.ts`) governs both cross-process locks, `utils/lock.ts` and the anchored lock in
`utils/no-follow-fs.ts`:

- After each failed attempt the shell reports which holder occupied the lock: its owner token, its generation, or
  the recovery guard's token. A holder different from the last one observed is a hand-off, which is progress.
- The wait gives up only when one holder kept the lock for `stallMs` (10 s) without handing it on, or when the whole
  wait reaches `ceilingMs` (30 s). While contenders ahead keep finishing, a contender keeps waiting. Its wait is
  bounded by the queue in front of it, not by a count of tries.
- Each retry sleeps a jittered 10–60 ms, so contenders started together spread out.
- A stall is judged before the ceiling, so a `ceiling` give-up always names a lock that was still changing hands.
  The policy is a parsed type (`parseLockWaitPolicy`): whole milliseconds, a positive stall no longer than the
  ceiling, and an ordered poll window. A policy that breaks any of these cannot be constructed.

Stale-lock recovery runs only against an owner already observed dead, or whose owner token cannot be read as one at
all (as before, that recovery then fails closed on it). A live owner, or a claim whose owner token has not landed, is
waited on and never touched. Recovery itself still re-checks everything under its guard. The pre-check only stops
live contention from taking the guard.

Both locks wait through one driver (`waitForLock` / `waitForLockSync` in `utils/lock-contention.ts`). A lock supplies
only its attempt (acquired, retry at once after reclaiming a stale holder, or held by an observed holder). The driver
judges each held attempt, sleeps, and gives up. Its clock, jitter and sleep come through a `LockWaitClock` seam, so a
test drives a stall or a ceiling with a scripted clock.

A wait that gives up throws `LockContentionError`, which carries the lock (a `lock.ts` file by path, or an anchored lock
by leaf), why it gave up and the last holder. It is thrown before the protected operation runs. The spawn gate's
registration recognises it and says nothing was reserved. After a ceiling (the lock kept changing hands) it says to send
the spawn again. After a stall it names the holder: the spawn succeeds once that holder finishes, and a holder that never
will (a process stuck under the lock, or an empty lock file a crash left) must be stopped or removed first.

## Consequences
- A spawn batch as wide as the harness allows registers instead of failing at the back of the queue. The SubagentStart
  roster lock and the run directory's event-append lock wait the same way.
- A holder that stops making progress still fails every waiter, after 10 s instead of 5 s, and the refusal names that
  holder.
- A test that needs a fast give-up passes its own policy: `acquireLock`, `acquireLockSync`,
  `withAnchoredDirectoryHandleLock` and `withAnchoredDirectoryLock` take an optional `LockWaitPolicy`, built with
  `lockWaitPolicy`. Production callers pass none.
- `utils/lock.ts` refuses win32 at every acquiring entry point with `LockPlatformUnsupportedError`, before it creates
  anything (loom#410). There a rename onto a held lock directory fails with the `EPERM` a real permission failure has, so a
  contender would fail at once instead of waiting. The anchored lock already refused it, and so do the CLI and the Pi
  extension at their start, so nothing that works on Windows took this lock.
- The release path of `utils/lock.ts` keeps its own short bounded retry. Waiters no longer take the generation claim it
  needs, so it now contends only with a real stale-lock recovery.
