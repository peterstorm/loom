/**
 * Shell: ask the kernel by number whether a process group, or the process that
 * leads it, is there, and signal the group. A number alone never proves whose
 * group it is: `core/process-group-members.ts` and the callers decide that.
 */

import type { ClosedProcessGroupObservation } from "../core/process-group-members";
import { describeCause } from "../utils/describe-cause";

export type ProcessGroupProbe =
  | Readonly<{ kind: "gone" }>
  | Readonly<{ kind: "present" }>
  | Readonly<{ kind: "eperm" }>
  | Readonly<{ kind: "error"; message: string }>;

export type LeaderProbe =
  | Readonly<{ kind: "present" }>
  | Readonly<{ kind: "gone" }>
  | Readonly<{ kind: "error"; message: string }>;

/** Ports of the containment policy (architecture.md), each a single function:
 *  the adapters are the `process.kill`-backed probes below, and tests pass
 *  plain closures. */
export type GroupProbe = (processGroupId: number) => ProcessGroupProbe;
export type LeaderLivenessProbe = (processGroupId: number) => LeaderProbe;

function errnoCode(cause: unknown): string | null {
  return cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : null;
}

export function probeProcessGroup(processGroupId: number): ProcessGroupProbe {
  try {
    process.kill(-processGroupId, 0);
    return Object.freeze({ kind: "present" });
  } catch (cause) {
    const code = errnoCode(cause);
    if (code === "ESRCH") return Object.freeze({ kind: "gone" });
    // EPERM is its own state, never a generic error: the group contains at
    // least one process we may not signal. Healthy descendants inherit our
    // uid, so our own tree does not normally produce this — but a descendant
    // that changes uid (setuid/sudo execution inside a project command) can:
    // after the leader is reaped, EPERM is exactly the all-survivors-uid-changed
    // state, and it is indistinguishable from a foreign id that recycled the
    // numeric group. EPERM therefore never proves dissolution on its own; it
    // must still be correlated with the leader probe (see
    // observeClosedProcessGroup, and waitForProcessGroupGone and the EPERM arm
    // of terminateProcessGroup in `completion-check-runner.ts`).
    if (code === "EPERM") return Object.freeze({ kind: "eperm" });
    return Object.freeze({
      kind: "error",
      message: `process-group ${processGroupId} existence check failed: ${describeCause(cause)}`,
    });
  }
}

/** Liveness of the group LEADER itself (the spawned check process, positive
 *  pid). While the leader exists — including as an unreaped zombie — the
 *  group is legitimately ours. This invariant holds only while the spawned
 *  leader is un-reaped (the containment arm driven by
 *  `terminateProcessGroup`); once Node has reaped the leader, a positive-PID
 *  probe success names a recycled pid and authorizes nothing: signalling then
 *  depends on the proof in `GroupAuthority`. */
export function probeLeaderAlive(processGroupId: number): LeaderProbe {
  try {
    process.kill(processGroupId, 0);
    return Object.freeze({ kind: "present" });
  } catch (cause) {
    return errnoCode(cause) === "ESRCH"
      ? Object.freeze({ kind: "gone" })
      : Object.freeze({
          kind: "error",
          message: `process-group ${processGroupId} leader check failed: ${describeCause(cause)}`,
        });
  }
}

/** Classify a group only once its first process, the leader, has been reaped.
 *
 * At that point a positive PID probe cannot name that leader. If it succeeds,
 * the PID/PGID has been recycled and no negative-PGID signal is authorized.
 * A still-present group with no leader can only be observed, never signalled:
 * once the leader closes there is no atomic identity-bound group signalling
 * primitive available to Node. And EPERM with a reaped leader is not a
 * dissolution proof either — it names unsignalable members (uid-changed
 * survivors) or a recycled foreign id, so it reports unconfirmed rather than
 * gone; only a provable ESRCH settles the outcome.
 *
 * Both probes are defaulted ports (see `GroupProbe`/`LeaderLivenessProbe`):
 * production callers omit them; tests pass plain fakes. */
export function observeClosedProcessGroup(
  processGroupId: number,
  groupProbe: GroupProbe = probeProcessGroup,
  leaderProbe: LeaderLivenessProbe = probeLeaderAlive,
): ClosedProcessGroupObservation {
  const group = groupProbe(processGroupId);
  if (group.kind === "gone") return Object.freeze({ kind: "gone", reason: "absent" });
  if (group.kind === "error") return Object.freeze({ kind: "error", message: group.message });
  const leader = leaderProbe(processGroupId);
  if (leader.kind === "error") return Object.freeze({ kind: "error", message: leader.message });
  if (leader.kind === "present") return Object.freeze({ kind: "gone", reason: "recycled-leader" });
  // Leader reaped. "present" names unsignalled survivors; EPERM names at
  // least one unsignalable member (or a recycled foreign id). Neither is a
  // dissolution proof, so neither may be reported as contained: keep
  // observing (the state may still resolve to a provable ESRCH) and fail
  // closed at the deadline.
  return group.kind === "eperm"
    ? Object.freeze({ kind: "unconfirmed", reason: "foreign-eperm" })
    : Object.freeze({ kind: "surviving-descendants" });
}

/** Null when the signal was sent or nobody is left to get it, else why it was not. */
export function signalProcessGroup(processGroupId: number, signal: "SIGTERM" | "SIGKILL"): string | null {
  try {
    process.kill(-processGroupId, signal);
    return null;
  } catch (cause) {
    return errnoCode(cause) === "ESRCH"
      ? null
      : `process-group ${processGroupId} ${signal} failed: ${describeCause(cause)}`;
  }
}
