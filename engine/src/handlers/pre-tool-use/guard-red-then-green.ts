/**
 * PreToolUse handler: guard-red-then-green (ADR-0124)
 *
 * Refuses the write that would break an implementation attempt's
 * red-then-green order: the epoch's first write to a Task implementation
 * file while no qualifying red run is recorded. After such a write no
 * continuation of the epoch shows I6, so settlement would refuse the attempt;
 * refusing the write first costs the Agent one test run instead.
 *
 * The call's FileWrite facts are the ones the recorder would mint
 * (`pendingWriteFacts`, the minting rule's own reading), so an Edit, Write or
 * MultiEdit and a Bash redirect or `tee` are guarded alike. The caller's
 * epoch is the one the recorder appends to: its machine binding by the same
 * attribution (`attributeEvidence`), and the Task its implementation sidecar
 * names. A call with no pending write reads nothing past the payload.
 *
 * Fails OPEN on every input it cannot read, saying why: stop is the
 * authority for I6, and a guard that blocked on its own fault would deadlock
 * a path stop accepts. It is not a fail-closed route.
 */

import { match } from "ts-pattern";
import { claudePendingToolCall } from "../../core/harness-tool-call";
import {
  attributeEvidence,
  fsSessionRegistry,
  parseCallerIdentity,
  parseSessionId,
  pendingWriteFacts,
  type SessionId,
  type SessionRegistry,
} from "../../machine";
import type { MachineBinding } from "../../machine/evidence";
import { blockResult, passthroughResult, type HookHandler, type HookResult } from "../../types";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";
import { enteredLoomCommands } from "../../utils/loom-package-root";
import {
  claudeRedThenGreenAttempt,
  guardRedThenGreenWrite,
  productionRedThenGreenFeedbackPorts,
  type ClaudeAttemptResolution,
  type RedThenGreenFeedbackPorts,
} from "../red-then-green-feedback";
import { parsePreToolUseInput } from "./pre-tool-use-input";

export type GuardRedThenGreenDeps = Readonly<{
  registry: SessionRegistry;
  attemptOf: (sessionId: SessionId, binding: MachineBinding) => ClaudeAttemptResolution;
  ports: (registry: SessionRegistry) => RedThenGreenFeedbackPorts;
}>;

const PRODUCTION: GuardRedThenGreenDeps = Object.freeze({
  registry: fsSessionRegistry,
  attemptOf: (sessionId, binding) => claudeRedThenGreenAttempt(sessionId, binding, "ensure"),
  ports: (registry) => productionRedThenGreenFeedbackPorts(enteredLoomCommands(), registry),
});

const standDown = (reason: string): HookResult =>
  passthroughDiagnostic(`guard-red-then-green: not judged, admitting the call (stop still judges I6): ${reason}`);

export async function runGuardRedThenGreen(stdin: string, deps: GuardRedThenGreenDeps = PRODUCTION): Promise<HookResult> {
  try {
    const input = parsePreToolUseInput(stdin);
    if (input instanceof Error) return standDown(`malformed hook input: ${input.message}`);
    const pending = pendingWriteFacts(claudePendingToolCall(input.tool_name, input.tool_input, input.cwd ?? process.cwd()));
    if (pending.length === 0) return passthroughResult();
    const sessionId = parseSessionId(input.session_id);
    if (sessionId === null) return passthroughResult();
    const attribution = attributeEvidence(
      parseCallerIdentity(input.agent_id),
      deps.registry.readBindingAuthority(sessionId),
      deps.registry.readActiveRoster(sessionId),
    );
    // Only a call the recorder would credit to a binding reaches an epoch.
    if (attribution.kind !== "caller" && attribution.kind !== "sole") return passthroughResult();
    const resolved = deps.attemptOf(sessionId, attribution.binding);
    if (resolved.kind === "none") return passthroughResult();
    if (resolved.kind === "unavailable") return standDown(resolved.reason);
    return match(guardRedThenGreenWrite(resolved.attempt, pending, deps.ports(deps.registry)))
      .returnType<HookResult>()
      .with({ kind: "admit" }, () => passthroughResult())
      .with({ kind: "refuse" }, ({ message }) => blockResult(message))
      .with({ kind: "unavailable" }, ({ reason }) => standDown(reason))
      .exhaustive();
  } catch (error) {
    return standDown(`UNEXPECTED handler exception: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const handler: HookHandler = (stdin) => runGuardRedThenGreen(stdin);

export default handler;
