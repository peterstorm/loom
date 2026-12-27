import { parseProcessGroupId, type ProcessGroupId } from "../../src/core/process-group-members";

/** The number of the group `pid` leads, or a thrown fixture bug when it leads none. */
export function groupId(pid: number | undefined): ProcessGroupId {
  const group = parseProcessGroupId(pid);
  if (group === null) throw new Error(`no process group has the number ${pid}`);
  return group;
}
