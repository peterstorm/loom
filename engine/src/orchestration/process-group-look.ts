/**
 * Lists the processes of a command's group; `core/process-group-members.ts`
 * decides what the lists prove.
 */
import {
  groupContinuity, membersOf, parseProcessStat, parseStartedList, type GroupContinuity, type GroupedProcess, type GroupLook,
} from "../core/process-group-members";
import { describeCause } from "../utils/describe-cause";
import { LISTING_LIMIT_MS, psList, readEachProcess } from "./process-listing";

/** Every process of the system, with its group. */
export type GroupMembersPort = () => Promise<readonly GroupedProcess[]>;

/** What Linux tells in the process file system mounted at `proc`. */
export const linuxGroups = (proc: string): GroupMembersPort => () => readEachProcess(proc, "stat", parseProcessStat);

/** What `ps` lists where there is no such file system. */
export const listedGroups: GroupMembersPort = async () => parseStartedList(await psList("pid=,pgid=,lstart="));

export const SYSTEM_GROUPS: GroupMembersPort = process.platform === "linux" ? linuxGroups("/proc") : listedGroups;

const notSeen = (reason: string): GroupLook => Object.freeze({ kind: "not-seen", reason });

/**
 * Who is in `group` now. Never throws and never waits longer than a listing
 * may take: a system that cannot be read in time is a look that saw nothing,
 * and says why.
 */
export async function lookAtGroup(group: number, processes: GroupMembersPort = SYSTEM_GROUPS): Promise<GroupLook> {
  const late = Promise.withResolvers<GroupLook>();
  const timer = setTimeout(() => late.resolve(notSeen(`the processes in it could not be listed within ${LISTING_LIMIT_MS} ms`)), LISTING_LIMIT_MS);
  const look = processes().then(
    (all): GroupLook => Object.freeze({ kind: "seen", members: membersOf(all, group) }),
    (cause: unknown) => notSeen(`the processes in it could not be listed: ${describeCause(cause)}`),
  );
  try {
    return await Promise.race([look, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tells later whether a group is still the one it was made for. */
export type GroupWitness = Readonly<{ continuity: () => Promise<GroupContinuity> }>;

/**
 * Look at `group` while it is certainly the command's, to tell later whether
 * it still is. `isOurs` is asked after the look: one during which the leader
 * ended may have listed another group, and proves nothing.
 */
export async function witnessGroup(group: number, isOurs: () => boolean, processes?: GroupMembersPort): Promise<GroupWitness> {
  const look = await lookAtGroup(group, processes);
  const before = isOurs() ? look : notSeen("its leader ended while the processes in it were being listed");
  return Object.freeze({ continuity: async () => groupContinuity(before, await lookAtGroup(group, processes)) });
}
