/**
 * Validate wave order, dependencies, and review gates before task execution.
 *
 * Claude Code wrapper — delegates to core/. It is the one spawn gate that
 * writes state (the execution reservation), so it first runs every read-only
 * spawn veto and reserves only when all of them admit the spawn.
 *
 * It is also the one hook that rewrites a spawn. A prompt that is a spawn marker
 * (`spawn-markers.ts`: a review request, then an implementation brief) is
 * replaced by its expanded text, which the duplicate-spawn check, the vetoes
 * and the reservation judged, so the child receives exactly the bytes every
 * gate judged. So is a prompt the parent wrote, once its role's answer format is
 * added to it (ADR-0214). An implementation agent whose attempt works in a
 * worktree of its own (ADR-0167) is started in one, which Claude Code makes.
 *
 * The gate runs under a TaskGraph, or for a payload that mentions a marker. Any
 * other spawn is judged by no gate: `state-answer-format` adds the format there
 * and enforces nothing. The script (`validate-task-execution.sh`) chooses so
 * where it can rule a TaskGraph out, and the hook route below everywhere else.
 *
 * Before any veto or reservation it refuses a duplicate spawn (loom#258): a
 * prompt naming an issued request that already has a live, captured or
 * rejected attempt, or whose issuing run or attempt cannot be read
 * (`claudeDuplicateSpawnRefusal`).
 */

import { preToolUseRewriteResult, type HookHandler } from "../../types";
import { runtimeTaskGraphExists } from "../../config";
import { failClosedGuard, parsePreToolUseInput } from "./pre-tool-use-input";
import stateAnswerFormat from "./state-answer-format";
import { registerTaskExecutionBatch } from "../task-execution";
import { classifyTaskExecutionSpawn } from "../../core/validate-task-execution";
import type { ImplementationAttemptAuthority } from "../../core/implementation-completion";
import type { NonEmpty } from "../../core/orchestration-contract/identity";
import { claudeAgentTypeRefusal } from "../../core/model-profiles";
import { CLAUDE_SPAWN_TOOLS, SUBAGENT_SPAWN_TOOLS } from "../../core/tool-vocabulary";
import { firstSpawnVeto, SPAWN_VETOES } from "./spawn-vetoes";
import type { SpawnVetoEntry } from "./spawn-veto-entry";
import { expandSpawnMarkers, mentionsSpawnMarker, SPAWN_MARKER_EXPANDERS, spawnVetoPayloads, type SpawnMarkerExpanders } from "./spawn-markers";
import { parseSessionId, type SessionId } from "../../machine/evidence";
import { findSandbox, unconfinedNotice } from "../../orchestration/bash-confinement";
import { recordUnconfinedReport, sessionShellsFault } from "../../orchestration/session-bash-environment";
import { claudeDuplicateSpawnRefusal, claudeRunContext } from "../../orchestration/claude-run-authority";

const promptOf = (toolInput: Readonly<Record<string, unknown>>): string =>
  (toolInput.prompt as string) ?? (toolInput.task as string) ?? "";

/** What makes Claude Code start the agent in a worktree of its own. */
const IN_OWN_WORKTREE = { isolation: "worktree" } as const;

/** Why the Bash commands of an agent this session starts are not confined, or null when they are. */
export function claudeContainmentFault(sessionId: SessionId, sandbox: ReturnType<typeof findSandbox> = findSandbox()): string | null {
  return sandbox.ok ? sessionShellsFault({ sessionId, pluginRoot: process.env.CLAUDE_PLUGIN_ROOT }) : sandbox.error;
}

/** The same, kept for the hook that will prepare the worktree of the attempt just registered: this harness spawns one agent at a time. */
function reportedFault(rawSessionId: string, [spawned]: NonEmpty<ImplementationAttemptAuthority>, containmentFault: (sessionId: SessionId) => string | null): string | null {
  const sessionId = parseSessionId(rawSessionId);
  if (sessionId === null) return `the session id ${JSON.stringify(rawSessionId)} cannot name a file`;
  const fault = containmentFault(sessionId);
  return fault === null ? null : recordUnconfinedReport({ sessionId, attempt: spawned.authorityDigest }, fault);
}

export function createValidateTaskExecutionHandler(
  vetoes: readonly SpawnVetoEntry[] = SPAWN_VETOES,
  expanders: SpawnMarkerExpanders = SPAWN_MARKER_EXPANDERS,
  containmentFault: (sessionId: SessionId) => string | null = (sessionId) => claudeContainmentFault(sessionId),
): HookHandler {
  // Malformed hook input on a spawn-gate route: fail CLOSED. An uncaught
  // parse crash exits 1 (NON-blocking for PreToolUse), waving the Task
  // spawn past wave-order/dependency/review-gate enforcement.
  return failClosedGuard("validate-task-execution", async (input, stdin) => {
    if (!SUBAGENT_SPAWN_TOOLS.has(input.tool_name)) return { kind: "allow" };
    // Before anything reserves: Claude Code rejects a Loom Agent named other
    // than `loom:<agent>` only after admission, which would strand the reservation.
    const unresolvable = CLAUDE_SPAWN_TOOLS.has(input.tool_name) ? claudeAgentTypeRefusal(input.tool_input.subagent_type) : null;
    if (unresolvable !== null) return { kind: "block", message: `validate-task-execution: BLOCKED: ${unresolvable}` };

    const expansion = await expandSpawnMarkers(input, expanders);
    if (expansion.kind === "refused") return { kind: "block", message: `validate-task-execution: ${expansion.message}` };
    const rewritten = expansion.kind === "rewritten" ? expansion.input : null;
    const toolInput = (rewritten ?? input).tool_input;

    // A refusal and an unanswerable question block alike: either way the spawn
    // may be a second child of an attempt that already has one.
    const duplicate = claudeDuplicateSpawnRefusal(claudeRunContext(input.session_id), promptOf(toolInput));
    const refusal = duplicate.ok ? duplicate.value : duplicate.message;
    if (refusal !== null) return { kind: "block", message: `validate-task-execution: BLOCKED: ${refusal}` };

    const veto = await firstSpawnVeto(spawnVetoPayloads(stdin, rewritten), vetoes);
    if (veto !== null) return veto;

    const registered = await registerTaskExecutionBatch([classifyTaskExecutionSpawn({
      agentType: (toolInput.subagent_type as string) ?? (toolInput.agent as string) ?? "",
      prompt: promptOf(toolInput),
      description: (toolInput.description as string) ?? "",
    })]);
    if (registered.kind === "block") return registered;
    if (registered.runsIn === "worktree") {
      const fault = reportedFault(input.session_id, registered.authorities, containmentFault);
      return preToolUseRewriteResult({ ...toolInput, ...IN_OWN_WORKTREE }, fault === null ? undefined : unconfinedNotice(fault));
    }
    return rewritten === null ? { kind: "allow" } : preToolUseRewriteResult(toolInput);
  });
}

const gate = createValidateTaskExecutionHandler();

/**
 * The hook route: the gate, for a spawn a TaskGraph governs and for one that
 * mentions a marker. Its script starts it wherever it cannot rule a graph out,
 * so the route asks, and any other spawn is only told its answer format, as the
 * script would have had it. A payload that does not parse is the gate's to refuse.
 */
const route: HookHandler = async (stdin, args) =>
  mentionsSpawnMarker(stdin) || parsePreToolUseInput(stdin) instanceof Error || runtimeTaskGraphExists()
    ? gate(stdin, args)
    : stateAnswerFormat(stdin, args);

export default route;
