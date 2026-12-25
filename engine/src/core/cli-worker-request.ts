/**
 * What one subagent task asks of a CLI backend, and whether it can be done
 * there (functional core: no I/O).
 *
 * `cliRequestOf` is the one rule. The launch port asks it while the launcher
 * chooses a backend, so a task no CLI worker can do is routed past them, and
 * the runner asks it again before it starts one. For an issued request it also
 * names the schema the program holds the final answer to: a real worker once put
 * a correct verdict in a code fence, and the run refused it (loom#438).
 */

import { match } from "ts-pattern";
import { issuedCliRefusal, isCliAnswerRole, type CliAnswerRole } from "./cli-backend";
import { parseEmissionDescriptor } from "./issued-emission-capability";
import { resolveAgentPolicy, type AgentPolicy } from "./model-profiles";
import type { ContextDigest } from "./orchestration-contract";
import { REFUTATION_VERDICT_SCHEMA_V1 } from "./review-panel";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "./security-verification";
import { namesPanelView, parseIssuedTaskIdentity } from "./spawn-task-text";

const ANSWER_SCHEMAS: Readonly<Record<CliAnswerRole, string>> = Object.freeze({
  "review-verifier-agent": REFUTATION_VERDICT_SCHEMA_V1,
  "security-verifier-agent": VERIFICATION_RESULT_JSON_SCHEMA,
});

export type IssuedCliTaskIdentity = Extract<ReturnType<typeof parseIssuedTaskIdentity>, { contextDigest: ContextDigest }>;

/** The Agent and task a launch is about to start; `tools` is what its definition declares, null when it declares none. */
export type CliTask = Readonly<{ agent: string; tools: readonly string[] | null; task: string }>;

/** A task a CLI worker can do as it stands, an issued one whose answer must fit `answerSchema`, or why it can do neither. */
export type CliRequest =
  | Readonly<{ kind: "plain" }>
  | Readonly<{ kind: "issued"; identity: IssuedCliTaskIdentity; answerSchema: string }>
  | Readonly<{ kind: "refused"; reason: string }>;

/** Pi's tools that change nothing and that both programs have a counterpart for. */
const READ_ONLY_PI_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

const refused = (reason: string): CliRequest => Object.freeze({ kind: "refused", reason });

/** Why a Loom Agent's own settlement needs more than an answer, or null when it does not. */
const settlementRefusal = ({ agent, kind }: AgentPolicy): string | null =>
  match(kind)
    .with({ kind: "impl" }, () => `${agent} writes code, which needs a Pi child`)
    .with({ kind: "phase" }, ({ phase }) => phase === "decompose" ? null : `${agent} writes its phase's document, which needs a Pi child`)
    .with({ kind: "arch-panel" }, { kind: "reviewer" }, { kind: "review-verifier" }, { kind: "spec-check" },
      { kind: "security-verdict" }, { kind: "utility" }, () => null)
    .exhaustive();

export function cliRequestOf({ agent, tools, task }: CliTask): CliRequest {
  const policy = resolveAgentPolicy(agent);
  if (policy.ok) {
    const settlement = settlementRefusal(policy.value);
    if (settlement !== null) return refused(settlement);
  }
  if (parseEmissionDescriptor(task).kind !== "absent") return refused("this request is answered through a Pi tool");
  const identity = parseIssuedTaskIdentity(task);
  if (identity.kind === "malformed") return refused(identity.reason);
  if (identity.kind !== "unbound") {
    const role = policy.ok ? policy.value.agent : agent;
    if (!isCliAnswerRole(role)) return refused(issuedCliRefusal(role) ?? "this request needs a Pi child");
    if (namesPanelView(task)) return refused("this panel reads a view of the run before it, which only a Pi child is given");
    return Object.freeze({ kind: "issued", identity, answerSchema: ANSWER_SCHEMAS[role] });
  }
  // An Agent that names no tools has all of them.
  if (tools === null || tools.length === 0) return refused(`${agent} may use every tool, and this backend only reads`);
  const other = tools.filter((tool) => !READ_ONLY_PI_TOOLS.has(tool.toLowerCase()));
  return other.length === 0 ? Object.freeze({ kind: "plain" }) : refused(`${agent} may use ${other.join(", ")}, and this backend only reads`);
}
