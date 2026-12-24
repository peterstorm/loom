/**
 * Lists the processes of a group; `core/process-group-members.ts` decides what
 * the list proves.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { membersOf, parseProcessStat, parseStartedList, type GroupedProcess, type GroupLook } from "../core/process-group-members";
import { describeCause } from "../utils/describe-cause";
import { nullOnceEnded } from "../utils/ended-process";

/** Every process of the system, with its group. */
export type GroupMembersPort = () => Promise<readonly GroupedProcess[]>;

/** What Linux tells in the process file system mounted at `proc`. */
export const linuxGroups = (proc: string): GroupMembersPort => async () => {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/u.test(name));
  const read = await Promise.all(pids.map((pid) => readFile(`${proc}/${pid}/stat`, "utf8").then(parseProcessStat, nullOnceEnded)));
  return read.filter((process) => process !== null);
};

/** What `ps` lists where there is no such file system, in one language whatever the user's. */
export const listedGroups: GroupMembersPort = async () => parseStartedList((await promisify(execFile)("ps", ["-A", "-o", "pid=,pgid=,lstart="],
  { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } })).stdout);

export const SYSTEM_GROUPS: GroupMembersPort = process.platform === "linux" ? linuxGroups("/proc") : listedGroups;

/** Who is in `group` now. Never throws: a system that cannot be read is a look that saw nothing, and says why. */
export async function lookAtGroup(group: number, processes: GroupMembersPort = SYSTEM_GROUPS): Promise<GroupLook> {
  try {
    return Object.freeze({ kind: "seen", members: membersOf(await processes(), group) });
  } catch (cause) {
    return Object.freeze({ kind: "not-seen", reason: `the processes in it could not be listed: ${describeCause(cause)}` });
  }
}
