/**
 * PreToolUse handler: guard-red-then-green (ADR-0124)
 *
 * Refuses the write that would break an implementation attempt's owed
 * order: the epoch's first write to a Task implementation file while no
 * qualifying red run is recorded (I6), or, under a refactor reopening
 * (ADR-0151), while no green run of the scope's test files over the code
 * before the change is. After such a write no continuation of the epoch shows
 * the order, so settlement would refuse the attempt; refusing the write first
 * costs the Agent one test run instead.
 *
 * The sequence is the shared shell's (`guardRedThenGreenCall`): the call's
 * pending FileWrite facts as the recorder would mint them, the caller's
 * attempt by the recorder's own attribution and implementation sidecar
 * (`claudeCallerRedThenGreenAttempt`), and the shared decision. This handler
 * only translates the verdict: a refusal is a block, a stand-down is a
 * passthrough whose `systemMessage` (and stderr line) names why the call went
 * unjudged. It fails OPEN: stop is the authority for the order, and a guard that
 * blocked on its own fault would deadlock a path stop accepts. It is not a
 * fail-closed route.
 */

import { match } from "ts-pattern";
import { claudePendingToolCall } from "../../core/harness-tool-call";
import { fsSessionRegistry, parseAgentId, readActiveAgentRoles } from "../../machine";
import { blockResult, passthroughResult, type HookHandler, type HookResult } from "../../types";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";
import { enteredLoomCommands } from "../../utils/loom-package-root";
import { ensureReadyImplementationBinding } from "../implementation-binding";
import {
  claudeCallerRedThenGreenAttempt,
  guardRedThenGreenCall,
  productionRedThenGreenFeedbackPorts,
  redThenGreenStandDown,
  type RedThenGreenAttemptResolution,
  type RedThenGreenFeedbackPorts,
} from "../red-then-green-feedback";
import { parsePreToolUseInput } from "./pre-tool-use-input";

export type GuardRedThenGreenDeps = Readonly<{
  /** The caller's attempt from the payload's raw session and agent ids, and the directory it runs in. */
  attemptOf: (rawSessionId: unknown, rawAgentId: unknown, directory: string) => RedThenGreenAttemptResolution;
  ports: () => RedThenGreenFeedbackPorts;
}>;

/**
 * The attempt of an Agent running in `directory`, once its worktree is ready.
 * The edit guard admits a first write only then, and this hook runs beside it:
 * judged earlier, that write would find no code root. One that does not become
 * ready stands down on its reason. A call that names no agent is the main
 * session's, which works in no attempt's worktree.
 */
const readyAttemptOf: GuardRedThenGreenDeps["attemptOf"] = (rawSessionId, rawAgentId, directory) => {
  const resolved = claudeCallerRedThenGreenAttempt(rawSessionId, rawAgentId, fsSessionRegistry);
  const agentId = typeof rawAgentId === "string" ? parseAgentId(rawAgentId) : null;
  if (resolved.kind !== "attempt" || agentId === null) return resolved;
  const sessionId = resolved.attempt.ledger;
  const binding = ensureReadyImplementationBinding({ sessionId, agentId, roster: readActiveAgentRoles(sessionId), directory });
  return binding === null || binding.kind === "bound" ? resolved : redThenGreenStandDown(binding.reason);
};

const PRODUCTION: GuardRedThenGreenDeps = Object.freeze({
  attemptOf: readyAttemptOf,
  ports: () => productionRedThenGreenFeedbackPorts(enteredLoomCommands(), fsSessionRegistry),
});

const standDown = (reason: string): HookResult =>
  passthroughDiagnostic(`guard-red-then-green: not judged, admitting the call (stop still judges the order): ${reason}`);

export function runGuardRedThenGreen(stdin: string, deps: GuardRedThenGreenDeps = PRODUCTION): HookResult {
  const input = parsePreToolUseInput(stdin);
  if (input instanceof Error) return standDown(`malformed hook input: ${input.message}`);
  const directory = input.cwd ?? process.cwd();
  const call = claudePendingToolCall(input.tool_name, input.tool_input, directory);
  return match(guardRedThenGreenCall(call, { attempt: () => deps.attemptOf(input.session_id, input.agent_id, directory), ports: deps.ports }))
    .returnType<HookResult>()
    .with({ kind: "admit" }, () => passthroughResult())
    .with({ kind: "refuse" }, ({ message }) => blockResult(message))
    .with({ kind: "stand-down" }, ({ reason }) => standDown(reason))
    .exhaustive();
}

const handler: HookHandler = async (stdin) => runGuardRedThenGreen(stdin);

export default handler;
