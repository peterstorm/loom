/**
 * Top-level Antigravity CLI (`agy`) hook event dispatcher (ADR-0233).
 *
 * Routes each hook event (`session-start`, `pre-invocation`, `pre-tool-use`,
 * `post-tool-use`, `stop`) to parent vs child handlers based on
 * `conversationId === rootConversationId`. Fails closed on both `pre-tool-use`
 * (`decision: "deny"`) and `pre-invocation` (`terminationBehavior: "terminate"`).
 */

import { match } from "ts-pattern";
import {
  handleAgyChildPostToolUse,
  handleAgyChildPreInvocation,
  handleAgyChildPreToolUse,
  handleAgyChildSessionStart,
  handleAgyChildStopEvent,
} from "./child";
import {
  handleAgyParentPostToolUse,
  handleAgyParentPreInvocation,
  handleAgyParentPreToolUse,
  handleAgyParentSessionStart,
} from "./parent";
import {
  AGY_EMPTY_RESPONSE,
  agyDeny,
  agyTerminateInvocation,
  isAgyChildPayload,
  parseAgyHookPayload,
  type AgyHookEvent,
  type AgyHookResponse,
} from "./payload";

export const AGY_HOOK_EVENTS = Object.freeze([
  "session-start",
  "pre-invocation",
  "pre-tool-use",
  "post-tool-use",
  "stop",
] as const);

export function parseAgyHookEvent(raw: string | undefined): AgyHookEvent | null {
  return (AGY_HOOK_EVENTS as readonly string[]).includes(raw ?? "") ? (raw as AgyHookEvent) : null;
}

function failClosedEventResponse(event: AgyHookEvent, reason: string): AgyHookResponse {
  if (event === "pre-tool-use") return agyDeny(reason);
  if (event === "pre-invocation") return agyTerminateInvocation(reason);
  process.stderr.write(`loom(agy): ${event}: ${reason}\n`);
  return AGY_EMPTY_RESPONSE;
}

/** Dispatch one `agy` hook invocation to the appropriate parent or child handler. */
export async function dispatchAgyHook(
  event: AgyHookEvent,
  stdin: string,
): Promise<AgyHookResponse> {
  if (process.env.CORTEX_EXTRACTING === "1" && event !== "pre-tool-use" && event !== "pre-invocation") {
    return AGY_EMPTY_RESPONSE;
  }

  const parsed = parseAgyHookPayload(stdin);
  if (!parsed.ok) {
    return failClosedEventResponse(event, `BLOCKED: Loom agy hook could not parse ${event} payload: ${parsed.error}`);
  }
  const payload = parsed.value;
  const isChild = isAgyChildPayload(payload);

  // Enter the payload's cwd so TaskGraph discovery and relative paths resolve against the active workspace/worktree.
  if (payload.cwd !== "" && payload.cwd !== process.cwd()) {
    try {
      process.chdir(payload.cwd);
    } catch (error) {
      return failClosedEventResponse(
        event,
        `BLOCKED: Loom agy hook cannot enter workspace ${payload.cwd}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return match(event)
    .returnType<Promise<AgyHookResponse> | AgyHookResponse>()
    .with("session-start", () => isChild ? handleAgyChildSessionStart(payload) : handleAgyParentSessionStart(payload))
    .with("pre-invocation", () => isChild ? handleAgyChildPreInvocation(payload) : handleAgyParentPreInvocation(payload))
    .with("pre-tool-use", () => isChild ? handleAgyChildPreToolUse(payload) : handleAgyParentPreToolUse(payload))
    .with("post-tool-use", () => isChild ? handleAgyChildPostToolUse(payload) : handleAgyParentPostToolUse(payload))
    .with("stop", () => isChild ? handleAgyChildStopEvent(payload) : AGY_EMPTY_RESPONSE)
    .exhaustive();
}
