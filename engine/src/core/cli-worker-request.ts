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
 * that does not count is thrown away with the folder.
 */

import { match } from "ts-pattern";
import { answerIsNotEnough, isCliAnswerRole, issuedCliRefusal, type CliAnswerRole, type CliBackend } from "./cli-backend";
import { projectOfAgentWorktree } from "./engine-owned-paths";
import { parseEmissionDescriptor } from "./issued-emission-capability";
import { resolveAgentPolicy, type AgentPolicy } from "./model-profiles";
import type { ContextDigest } from "./orchestration-contract";
import { REFUTATION_VERDICT_SCHEMA_V1 } from "./review-panel";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "./security-verification";
import { parseIssuedTaskIdentity } from "./spawn-task-text";

const ANSWER_SCHEMAS: Readonly<Record<CliAnswerRole, string>> = Object.freeze({
  "review-verifier-agent": REFUTATION_VERDICT_SCHEMA_V1,
  "security-verifier-agent": VERIFICATION_RESULT_JSON_SCHEMA,
});

export type IssuedCliTaskIdentity = Extract<ReturnType<typeof parseIssuedTaskIdentity>, { contextDigest: ContextDigest }>;

/** The Agent and task a launch is about to start; `tools` is what its definition declares, null when it declares none. */
export type CliTask = Readonly<{ agent: string; tools: readonly string[] | null; task: string }>;

/** The backend a task would run on, and the folder it would work in; null is the best one for it, an attempt's own worktree. */
export type CliPlace = Readonly<{ backend: CliBackend; cwd: string | null }>;

/** A task a CLI worker can do as it stands, an implementer's, an issued one whose answer must fit `answerSchema`, or why it can do none of them. */
export type CliRequest =
  | Readonly<{ kind: "plain" }>
  | Readonly<{ kind: "implementer"; backend: CliBackend }>
  | Readonly<{ kind: "issued"; identity: IssuedCliTaskIdentity; answerSchema: string }>
  | Readonly<{ kind: "refused"; reason: string }>;

/** Pi's tools that change nothing and that both programs have a counterpart for. */
const READ_ONLY_PI_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

const refused = (reason: string): CliRequest => Object.freeze({ kind: "refused", reason });

/** Why an implementer cannot run in this place, or null when it can. */
function implementerRefusal(agent: string, place: CliPlace | null): string | null {
  if (place === null) return `${agent} writes code, which needs a Pi child`;
  return place.cwd !== null && projectOfAgentWorktree(place.cwd) === null ? `${agent} writes code, which ${place.backend} does only in an attempt's own worktree` : null;
}

/** Why a Loom Agent's own settlement needs more than this place can give, or null when it does not. */
const settlementRefusal = ({ agent, kind }: AgentPolicy, place: CliPlace | null): string | null =>
  match(kind)
    .with({ kind: "impl" }, () => implementerRefusal(agent, place))
    .with({ kind: "phase" }, ({ phase }) => phase === "decompose" ? null : `${agent} writes its phase's document, which needs a Pi child`)
    .with({ kind: "arch-panel" }, { kind: "reviewer" }, { kind: "review-verifier" }, { kind: "spec-check" },
      { kind: "security-verdict" }, { kind: "utility" }, () => null)
    .exhaustive();

/** What the task asks of the backend at `place`; without a place, of whichever CLI backend it may come to. */
export function cliRequestOf({ agent, tools, task }: CliTask, place: CliPlace | null): CliRequest {
  const policy = resolveAgentPolicy(agent);
  if (policy.ok) {
    const settlement = settlementRefusal(policy.value, place);
    if (settlement !== null) return refused(settlement);
  }
  if (parseEmissionDescriptor(task).kind !== "absent") return refused("this request is answered through a Pi tool");
  if (place !== null && policy.ok && policy.value.kind.kind === "impl") return Object.freeze({ kind: "implementer", backend: place.backend });
  const identity = parseIssuedTaskIdentity(task);
  if (identity.kind === "malformed") return refused(identity.reason);
  if (identity.kind !== "unbound") {
    const role = policy.ok ? policy.value.agent : agent;
    if (!isCliAnswerRole(role)) return refused(answerIsNotEnough(role));
    return Object.freeze({ kind: "issued", identity, answerSchema: ANSWER_SCHEMAS[role] });
  }
  // An Agent that names no tools has all of them.
  if (tools === null || tools.length === 0) return refused(`${agent} may use every tool, and this backend only reads`);
  const other = tools.filter((tool) => !READ_ONLY_PI_TOOLS.has(tool.toLowerCase()));
  return other.length === 0 ? Object.freeze({ kind: "plain" }) : refused(`${agent} may use ${other.join(", ")}, and this backend only reads`);
}

/**
 * Why `backend` can never do the work this Agent is there for, or null when it
 * can: what an operator is told who has yet to start a task. A Loom Agent whose
 * work is issued is judged as an issued request is, any other by its tools.
 */
export function usualCliRefusal({ agent, tools }: Omit<CliTask, "task">, backend: CliBackend): string | null {
  const policy = resolveAgentPolicy(agent);
  const isIssued = policy.ok && match(policy.value.kind)
    .with({ kind: "impl" }, { kind: "phase" }, { kind: "utility" }, () => false)
    .with({ kind: "arch-panel" }, { kind: "reviewer" }, { kind: "review-verifier" }, { kind: "spec-check" }, { kind: "security-verdict" }, () => true)
    .exhaustive();
  if (isIssued) return issuedCliRefusal(policy.value.agent);
  const request = cliRequestOf({ agent, tools, task: "" }, { backend, cwd: null });
  return request.kind === "refused" ? request.reason : null;
}
