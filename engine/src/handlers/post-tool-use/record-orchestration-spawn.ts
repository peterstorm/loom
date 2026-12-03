/**
 * Claude spawn-side request correlator.
 *
 * The façade places the LOOM_REQUEST_ID / LOOM_CONTEXT_DIGEST authority markers
 * in every engine-issued Agent prompt (`renderSpawnTaskText`), read back by the
 * one parser beside it. Claude's PostToolUse payload is the first boundary that contains
 * both that exact prompt and the harness-native child id, so this handler
 * persists the binding — for a background spawn, before SubagentStop can
 * present result bytes. A foreground spawn finishes before its Agent call
 * returns, so its SubagentStop records the same correlator first from the
 * agent's own spawn prompt; the write is idempotent and this handler then
 * merely agrees with it.
 *
 * Which run the marker belongs to is resolved by `resolveClaudeSpawnRun`: the
 * explicit LOOM_ORCHESTRATION_* authority when set, otherwise the session run
 * binding the façade published for this Claude Code session.
 *
 * A spawn the parent sent as a Review Request Marker (loom#258) reaches the
 * child as its recomposed text, through PreToolUse's `updatedInput`. Should
 * this payload carry the call as the parent wrote it, the marker names the
 * request by id alone, so it is resolved through the id-only arm of the same
 * rule (`resolveClaudeMarkedRequest`) and correlated like any other: a
 * background marker spawn holds its Request Attempt Claim from here on, not
 * only from its stop.
 */

import { match } from "ts-pattern";
import type { HookHandler, HookResult } from "../../types";
import {
  claudeRunContext,
  recordClaudeSpawnCorrelator,
  resolveClaudeMarkedRequest,
  resolveClaudeSpawnRun,
  type ClaudeRunContext,
} from "../../orchestration/claude-run-authority";
import { explicitRun, failed, ok, type BindingResult, type RunLocation } from "../../orchestration/session-run-bindings";
import { parseReviewRequestMarker } from "../../core/review-request-marker";
import { parseIssuedTaskIdentity, type TaskIdentity } from "../../core/spawn-task-text";
import { subagentDir } from "../../config";
import { stripNamespace } from "../../utils/strip-namespace";

type ClaudePostToolUseInput = Readonly<{
  session_id?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
}>;

function exactRecord(raw: unknown): Readonly<Record<string, unknown>> | null {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? raw as Readonly<Record<string, unknown>>
    : null;
}

function nativeAgentIds(raw: unknown, depth = 0): readonly string[] {
  if (depth > 5) return Object.freeze([]);
  if (Array.isArray(raw)) return Object.freeze(raw.flatMap((entry) => nativeAgentIds(entry, depth + 1)));
  const record = exactRecord(raw);
  if (record === null) return Object.freeze([]);
  const direct = [record["agent_id"], record["agentId"]]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  const nested = Object.entries(record)
    .filter(([key]) => key !== "agent_id" && key !== "agentId")
    .flatMap(([, value]) => nativeAgentIds(value, depth + 1));
  return Object.freeze([...new Set([...direct, ...nested])]);
}

export async function recordClaudeSpawnCorrelation(
  raw: unknown,
  bindingDirectory: string = subagentDir(),
): Promise<HookResult> {
  const input = exactRecord(raw) as ClaudePostToolUseInput | null;
  const toolInput = exactRecord(input?.tool_input);
  const prompt = typeof toolInput?.["prompt"] === "string"
    ? toolInput["prompt"]
    : typeof toolInput?.["task"] === "string" ? toolInput["task"] : "";
  const context = claudeRunContext(input?.session_id, process.env, bindingDirectory);
  const claimed = claimedRequest(context, prompt);
  if (!claimed.ok) return { kind: "error", message: claimed.message };
  // PostToolUse is global. A call without engine markers is unrelated legacy
  // work and must not be claimed by any run — but half an explicit authority
  // is still a fault, whatever the prompt carries.
  if (claimed.value === null) {
    const explicit = explicitRun(context, "claude-code");
    return explicit.ok ? { kind: "passthrough" } : { kind: "error", message: explicit.message };
  }
  const { run, identity } = claimed.value;

  const rawRole = toolInput?.["subagent_type"] ?? toolInput?.["agent"];
  const role = typeof rawRole === "string" ? stripNamespace(rawRole) : "";
  if (role.length === 0) return { kind: "error", message: "Claude orchestration spawn has no agent role" };
  const nativeIds = nativeAgentIds(input?.tool_response);
  if (nativeIds.length !== 1) {
    return { kind: "error", message: `Claude orchestration spawn must return exactly one native agent id; observed ${nativeIds.length}` };
  }

  const recorded = await recordClaudeSpawnCorrelator(run, {
    identity,
    role,
    nativeId: nativeIds[0],
  });
  return recorded.ok ? { kind: "allow" } : { kind: "error", message: recorded.message };
}

/** The issued request a spawn claims and the run that issued it; null when it claims none. */
type ClaimedRequest = BindingResult<Readonly<{ run: RunLocation; identity: TaskIdentity }> | null>;

/**
 * The issued request a spawn's prompt claims, and the run that issued it, or
 * null when it claims none: its authority markers (the text the engine
 * issued, or a marker's recomposition), else its Review Request Marker (the
 * call as the parent wrote it). Malformed markers of either kind, and a claim
 * no run can be resolved for, fail closed.
 */
function claimedRequest(
  context: ClaudeRunContext,
  prompt: string,
): ClaimedRequest {
  const identity = parseIssuedTaskIdentity(prompt);
  if (identity.kind === "malformed") return failed(`Claude orchestration prompt ${identity.reason}`);
  if (identity.kind === "bound") {
    const run = resolveClaudeSpawnRun(context, identity);
    return run.ok ? ok(Object.freeze({ run: run.value, identity })) : run;
  }
  return match(parseReviewRequestMarker(prompt))
    .returnType<ClaimedRequest>()
    .with({ kind: "none" }, () => ok(null))
    .with({ kind: "malformed" }, ({ reason }) => failed(`Claude orchestration prompt: ${reason}`))
    .with({ kind: "marker" }, ({ requestId }) => resolveClaudeMarkedRequest(context, requestId))
    .exhaustive();
}

const handler: HookHandler = async (stdin) => {
  let input: unknown;
  try {
    input = JSON.parse(stdin) as unknown;
  } catch (error) {
    return { kind: "error", message: `Claude spawn correlation input is invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  return recordClaudeSpawnCorrelation(input);
};

export default handler;
