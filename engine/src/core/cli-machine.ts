/**
 * What a run on a CLI backend needs of the machine, and why one cannot run there
 * (functional core: `utils/cli-machine.ts` does the looking).
 *
 * The launch port asks this for the task about to start, and Loom's admission for the
 * request it is about to issue, so both pass over the same program for the same reason.
 */

import type { CliMachine } from "./backend-availability";
import { isCliAnswerRole, issuedCliRefusal, WORK_ALLOWS, type CliBackend, type JudgedWork } from "./cli-backend";

export const READER_NEEDS_NODE = "agy's read-only boundary runs on node, and there is none in PATH";
export const SEARCH_NEEDS_NODE = "without commands agy searches with a server of Loom's that needs node, and there is none in PATH";

/** Why `agy` cannot be used beside the operator's own global customizations, or null when there are none. */
export function agyCustomizationRefusal(found: CliMachine["agyCustomizations"]): string | null {
  if (!found.ok) return `whether agy can run here could not be checked: ${found.error}`;
  return found.value.length === 0 ? null
    : `agy would also run your own global customizations, which this worker cannot vouch for: ${found.value.join(", ")}. Remove them to use agy as a subagent backend.`;
}

/** What `work` needs `node` for on `agy`, or null when it needs none. */
function agyNodeNeed(work: JudgedWork | "answer"): string | null {
  if (work === "answer") return READER_NEEDS_NODE;
  return WORK_ALLOWS[work].commands ? null : SEARCH_NEEDS_NODE;
}

/** Why `backend` cannot do `work` on this machine now, or null when it can. An `answer` is work whose calls nobody judges. */
export function cliMachineObstacle(work: JudgedWork | "answer", backend: CliBackend, machine: CliMachine): string | null {
  if (work !== "answer" && !machine.bun) return `judging what ${backend} does needs bun, and there is none in PATH`;
  if (backend !== "agy") return null;
  return (machine.node ? null : agyNodeNeed(work)) ?? agyCustomizationRefusal(machine.agyCustomizations);
}

/** Why `backend` cannot do a request issued to `agent` on this machine, or null when it can. What is not settled by an answer is read under judgement. */
export const issuedCliObstacle = (agent: string, backend: CliBackend, machine: CliMachine): string | null =>
  issuedCliRefusal(agent) ?? cliMachineObstacle(isCliAnswerRole(agent) ? "answer" : "read", backend, machine);
