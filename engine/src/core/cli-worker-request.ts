/**
 * What one subagent task asks of a CLI backend, and whether it can be done
 * there (functional core: no I/O).
 *
 * `cliRequestOf` is the one rule. The launch port asks it while the launcher
 * chooses a backend, so a task no CLI worker can do is routed past them, and
 * the runner asks it again before it starts one. For an issued request it also
 * names the schema the program holds the final answer to: a real worker once put
 * a correct verdict in a code fence, and the run refused it (loom#438).
 *
 * Work that writes goes only into an attempt's own worktree: there Loom's
 * extension judges each call (ADR-0184, ADR-0186), and what a run leaves behind
 * that does not count is thrown away with the folder. An Agent that runs commands
 * to read is judged the same way where a Pi child would work (ADR-0192), and so is
 * one that writes its phase's document, which its write grant confines to the
 * folder of that document (ADR-0196). One that asks the user first runs only where
 * somebody can be asked (ADR-0198).
 */

import { match } from "ts-pattern";
import { agentRequiresInteractiveTransport } from "./agent-catalog-projections";
import { artifactWriteRoots } from "./artifact-write-scope";
import type { CliMachine } from "./backend-availability";
import { isCliAnswerRole, issuedCliRefusal, type CliAnswerRole, type CliBackend, type JudgedWork } from "./cli-backend";
import { cliMachineObstacle } from "./cli-machine";
import { projectOfAgentWorktree } from "./engine-owned-paths";
import { parseEmissionDescriptor } from "./issued-emission-capability";
import { resolveAgentPolicy, type AgentPolicy, type LoomAgentName } from "./model-profiles";
import type { ContextDigest } from "./orchestration-contract";
import { holdsWriteGrant } from "./pi-write-grant-marker";
import { JUDGE_VERDICT_SCHEMA_V1 } from "./panel-contract";
import { REFUTATION_VERDICT_SCHEMA_V1 } from "./review-panel";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "./security-verification";
import { parseIssuedTaskIdentity } from "./spawn-task-text";

const ANSWER_SCHEMAS: Readonly<Record<CliAnswerRole, string>> = Object.freeze({
  "review-verifier-agent": REFUTATION_VERDICT_SCHEMA_V1,
  "security-verifier-agent": VERIFICATION_RESULT_JSON_SCHEMA,
  "arch-judge-agent": JUDGE_VERDICT_SCHEMA_V1,
});

export type IssuedCliTaskIdentity = Extract<ReturnType<typeof parseIssuedTaskIdentity>, { contextDigest: ContextDigest }>;

/** The Agent and task a launch is about to start; `tools` is what its definition declares, null when it declares none. */
export type CliTask = Readonly<{ agent: string; tools: readonly string[] | null; task: string }>;

/** The backend a task would run on, and the folder it would work in; null is the best one for it, an attempt's own worktree. `hasUser` says that a question would reach the user. */
export type CliPlace = Readonly<{ backend: CliBackend; cwd: string | null; hasUser?: boolean }>;

/** A task a CLI worker can do as it stands, one it can do while each call is judged, an issued one whose answer must fit `answerSchema`, or why it can do none of them. */
export type CliRequest =
  | Readonly<{ kind: "plain" }>
  | Readonly<{ kind: "judged"; work: JudgedWork }>
  | Readonly<{ kind: "issued"; identity: IssuedCliTaskIdentity; answerSchema: string }>
  | Readonly<{ kind: "refused"; reason: string }>;

/** Pi's tools that change nothing and that both programs have a counterpart for. */
const READ_ONLY_PI_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

/** What an Agent may have besides, once each of its calls is judged. */
const COMMAND_PI_TOOL = "bash";

/** An Agent that names no tools has all of them. */
const hasEveryTool = (tools: readonly string[] | null): tools is null | readonly [] => tools === null || tools.length === 0;

const mayRunCommands = (tools: readonly string[] | null): boolean => hasEveryTool(tools) || tools.some((tool) => tool.toLowerCase() === COMMAND_PI_TOOL);

const refused = (reason: string): CliRequest => Object.freeze({ kind: "refused", reason });

/** Why an implementer cannot run in this place, or null when it can. */
function implementerRefusal(agent: string, place: CliPlace | null): string | null {
  if (place === null) return `${agent} writes code, which needs a Pi child`;
  return place.cwd !== null && projectOfAgentWorktree(place.cwd) === null ? `${agent} writes code, which ${place.backend} does only in an attempt's own worktree` : null;
}

/** Whether what the Agent leaves behind is a document: a phase's, or a panel's. */
const writesDocument = (agent: LoomAgentName): boolean => artifactWriteRoots(agent) !== null;

/** Why no program can write the document of an Agent with these tools where `hasUser` holds, or null when one can. */
function authorRefusal(agent: LoomAgentName, tools: readonly string[] | null, hasUser: boolean): string | null {
  if (!agentRequiresInteractiveTransport(agent)) return null;
  if (!hasUser) return `${agent} asks the user questions, and only loom_interactive_subagent can put them to the user`;
  // Every work that asks may also run commands, and an Agent gets no more than its definition gives it.
  return mayRunCommands(tools) ? null : `${agent} asks the user questions but may run no commands, which no work on this backend is for`;
}

/** Why a Loom Agent's own settlement needs more than this place and task can give, or null when it does not. */
function settlementRefusal({ agent, kind }: AgentPolicy<LoomAgentName>, { task, tools }: CliTask, place: CliPlace | null): string | null {
  if (kind.kind === "impl") return implementerRefusal(agent, place);
  if (!writesDocument(agent)) return null;
  // Without a grant nothing would confine what it writes.
  return authorRefusal(agent, tools, place?.hasUser === true) ?? (holdsWriteGrant(task) ? null : `${agent} writes a document, and this task holds no permission of a Loom run to write one`);
}

/** The judged work a document-writing Agent runs with; callers must have checked `writesDocument(agent)`. */
function documentWork(agent: LoomAgentName, tools: readonly string[] | null): JudgedWork {
  if (agentRequiresInteractiveTransport(agent)) return "interview";
  return mayRunCommands(tools) ? "document" : "document-from-files";
}

/** The judged work a Loom Agent is started for when it writes, or null for one that leaves nothing behind. */
function writingWork({ agent, kind }: AgentPolicy<LoomAgentName>, tools: readonly string[] | null): JudgedWork | null {
  if (kind.kind === "impl") return "implement";
  return writesDocument(agent) ? documentWork(agent, tools) : null;
}

/** A task judged by the tools of its Agent alone. `mustProve` is one whose answer does not settle it: what its commands print does. */
function requestByTools(agent: string, tools: readonly string[] | null, mustProve: boolean): CliRequest {
  if (hasEveryTool(tools)) return refused(`${agent} may use every tool, and only a Loom Agent that is given a permission writes on this backend`);
  const other = tools.map((tool) => tool.toLowerCase()).filter((tool) => !READ_ONLY_PI_TOOLS.has(tool));
  const writing = other.filter((tool) => tool !== COMMAND_PI_TOOL);
  if (writing.length > 0) return refused(`${agent} may use ${writing.join(", ")}, and only a Loom Agent that is given a permission writes on this backend`);
  if (other.length > 0) return Object.freeze({ kind: "judged", work: "read" });
  return mustProve ? refused(`${agent} must prove what it read, and may run no command that would`) : Object.freeze({ kind: "plain" });
}

/** What the task asks of the backend at `place`; without a place, of whichever CLI backend it may come to. */
export function cliRequestOf(asked: CliTask, place: CliPlace | null): CliRequest {
  const { agent, tools, task } = asked;
  const policy = resolveAgentPolicy(agent);
  if (policy.ok) {
    const settlement = settlementRefusal(policy.value, asked, place);
    if (settlement !== null) return refused(settlement);
  }
  if (parseEmissionDescriptor(task).kind !== "absent") return refused("this request is answered through a Pi tool");
  const work = policy.ok ? writingWork(policy.value, tools) : null;
  if (work !== null) return Object.freeze({ kind: "judged", work });
  const identity = parseIssuedTaskIdentity(task);
  if (identity.kind === "malformed") return refused(identity.reason);
  if (identity.kind !== "unbound") {
    const role = policy.ok ? policy.value.agent : agent;
    if (isCliAnswerRole(role)) return Object.freeze({ kind: "issued", identity, answerSchema: ANSWER_SCHEMAS[role] });
    const unfit = issuedCliRefusal(role);
    if (unfit !== null) return refused(unfit);
  }
  return requestByTools(agent, tools, identity.kind !== "unbound");
}

/** What work a backend usually does for an Agent, or why it can never do what the Agent is there for. */
type UsualCliWork =
  | Readonly<{ kind: "work"; work: JudgedWork | "answer" }>
  | Readonly<{ kind: "refused"; reason: string }>;

function usualCliWork({ agent, tools }: Omit<CliTask, "task">, backend: CliBackend): UsualCliWork {
  const policy = resolveAgentPolicy(agent);
  const isIssued = policy.ok && match(policy.value.kind)
    .with({ kind: "impl" }, { kind: "phase" }, { kind: "utility" }, () => false)
    .with({ kind: "reviewer" }, { kind: "review-verifier" }, { kind: "spec-check" }, () => true)
    // Of a security audit's or arch panel's Agents only the answer roles are issued directly; the rest are briefed by the parent.
    .with({ kind: "security-verdict" }, { kind: "arch-panel" }, () => isCliAnswerRole(policy.value.agent))
    .exhaustive();
  if (isIssued && isCliAnswerRole(policy.value.agent)) return Object.freeze({ kind: "work", work: "answer" });
  if (policy.ok && writesDocument(policy.value.agent)) {
    const refusal = authorRefusal(policy.value.agent, tools, true);
    return refusal !== null
      ? Object.freeze({ kind: "refused", reason: refusal })
      : Object.freeze({ kind: "work", work: documentWork(policy.value.agent, tools) });
  }
  const request = isIssued ? requestByTools(agent, tools, true) : cliRequestOf({ agent, tools, task: "" }, { backend, cwd: null });
  return match(request)
    .with({ kind: "refused" }, (result) => result)
    .with({ kind: "judged" }, ({ work }) => Object.freeze({ kind: "work" as const, work }))
    .with({ kind: "plain" }, { kind: "issued" }, () => Object.freeze({ kind: "work" as const, work: "answer" as const }))
    .exhaustive();
}

/**
 * Why `backend` cannot do the work this Agent is there for on `machine`, or null
 * when it can: what an operator is told who has yet to start a task. A Loom Agent whose
 * work is issued is judged as an issued request is, one that writes a document as if it
 * had its permission and a user to ask, and any other by its tools. Role eligibility is
 * checked before machine obstacles.
 */
export function usualCliRefusal(agent: Omit<CliTask, "task">, backend: CliBackend, machine: CliMachine): string | null {
  const usual = usualCliWork(agent, backend);
  if (usual.kind === "refused") return usual.reason;
  return cliMachineObstacle(usual.work, backend, machine);
}
