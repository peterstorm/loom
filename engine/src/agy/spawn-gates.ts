/**
 * Antigravity CLI (`agy`) Parent `invoke_subagent` / `define_subagent` PreToolUse
 * and PostToolUse spawn gates (ADR-0233).
 *
 * Enforces every Loom spawn invariant on `agy`:
 *  1. Bare catalog `TypeName` (`agyAgentNameRefusal` rejects `loom:<agent>`);
 *     built-in non-Loom agents (research, self, image-generator) pass through.
 *  2. Installed agent integrity check against `LOOM_PACKAGE_ROOT` via
 *     `renderAgyAgentMarkdown` (bounded `O_NOFOLLOW`, rejecting standalone shadow
 *     overrides in workspace or user standalone agent directories).
 *  3. Explicit `Model` matching `resolveEffectiveAgyBinding(agent, loadAgyModelRouting())`
 *     (parent-model inheritance forbidden).
 *  4. Marker expansion: `LOOM_REVIEW_REQUEST` (`expandAgyReviewRequest`) →
 *     `LOOM_IMPLEMENTATION_BRIEF` → `withAnswerFormat` (ADR-0214).
 *  5. Duplicate-spawn refusal (`agyDuplicateSpawnRefusal`).
 *  6. Unwrapped spawn vetoes (`PHASE_ORDER_VETO`, `TEMPLATE_SUBSTITUTION_VETO`,
 *     `AGENT_SKILL_VETO` with `claudeAgentType(agent)` so `LOOM_PACKAGE_ROOT`
 *     is always the authority).
 *  7. Task execution reservation (`registerTaskExecutionBatch`), enforcing
 *     `Workspace: "inherit"` under main-tree mode and failing closed (rolling
 *     back the reservation) when `attemptWorktrees` is enabled (Antigravity CLI
 *     does not source `confine-bash.sh` or expose Loom-managed linked worktrees).
 *  8. PostToolUse: extracts child `conversationId` (from `result` or bounded
 *     transcript fallback), records `harness: "agy"` correlator BEFORE writing
 *     the atomic per-child spawn sidecar (`startState: "pending"`).
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { match } from "ts-pattern";
import { runtimeTaskGraphExists, subagentDir } from "../config";
import { resolveEffectiveAgyBinding } from "../core/agy-model-routing";
import { renderAgyAgentMarkdown } from "../core/agy-plugin";
import { withAnswerFormat } from "../core/answer-formats";
import {
  agyAgentNameRefusal,
  claudeAgentType,
  isLoomNamespacedAgent,
  parseAgentName,
  type LoomAgentName,
} from "../core/model-profiles";
import { parseReviewRequestMarker } from "../core/review-request-marker";
import { parseIssuedTaskIdentity } from "../core/spawn-task-text";
import { classifyTaskExecutionSpawn } from "../core/validate-task-execution";
import {
  agyDuplicateSpawnRefusal,
  agyRequestRunSources,
  agyRunContext,
  recordAgySpawnCorrelator,
  resolveAgyMarkedRequest,
  resolveAgySpawnRun,
} from "../orchestration/agy-run-authority";
import { writeAgySpawnSidecar } from "../orchestration/agy-spawn-sidecar";
import type { PreToolUseInput } from "../types";
import { loadAgyModelRouting } from "../utils/agy-model-routing";
import { describeCause } from "../utils/describe-cause";
import { LOOM_PACKAGE_ROOT } from "../utils/loom-package-root";
import { agyGlobalPluginDir, agyWorkspacePluginDir, loadAgySourceAgent } from "../handlers/helpers/agy-install";
import {
  describeReviewRequestRefusal,
  expandReviewRequest,
  type ReviewRequestExpansion,
  type ReviewRequestExpansionInput,
} from "../handlers/helpers/programs";
import { expandBriefMarker, renderActiveTaskBrief } from "../handlers/pre-tool-use/implementation-brief-marker";
import { expandedPrompt, NO_SPAWN_MARKER, refusedSpawn, type SpawnMarkerStage } from "../handlers/pre-tool-use/spawn-marker-stage";
import { AGENT_SKILL_VETO } from "../handlers/pre-tool-use/validate-agent-skill";
import { PHASE_ORDER_VETO } from "../handlers/pre-tool-use/validate-phase-order";
import { TEMPLATE_SUBSTITUTION_VETO } from "../handlers/pre-tool-use/validate-template-substitution";
import { registerTaskExecutionBatch, rollbackTaskExecutionRegistration } from "../handlers/task-execution";
import {
  AGY_EMPTY_RESPONSE,
  agyDeny,
  agyOverwrite,
  readAgyStepResultFromTranscript,
  readBoundedFileNoFollow,
  type AgyHookPayload,
  type AgyHookResponse,
} from "./payload";

export type ExpandAgyReviewRequestPort = (input: ReviewRequestExpansionInput) => Promise<ReviewRequestExpansion>;

const MAX_AGENT_FILE_BYTES = 2_097_152;

/** Expand `LOOM_REVIEW_REQUEST: <id>` on an `agy` `invoke_subagent` call. */
export async function expandAgyReviewRequest(
  rootConversationId: string,
  agent: string | null,
  prompt: string,
  expand: ExpandAgyReviewRequestPort = expandReviewRequest,
  bindingDirectory: string = subagentDir(),
): Promise<SpawnMarkerStage> {
  const expansion = await expand({
    task: prompt,
    agent,
    harness: "agy",
    ...agyRequestRunSources(agyRunContext(rootConversationId, process.env, bindingDirectory)),
  });
  return match(expansion)
    .with({ kind: "none" }, () => NO_SPAWN_MARKER)
    .with({ kind: "refused" }, ({ refusal }) => refusedSpawn(`BLOCKED: ${describeReviewRequestRefusal(refusal)}`))
    .with({ kind: "expanded" }, ({ task }) => expandedPrompt(task))
    .exhaustive();
}

function lstatExists(filePath: string): "absent" | "present" | Readonly<{ error: string }> {
  try {
    lstatSync(filePath);
    return "present";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return "absent";
    }
    return { error: `cannot inspect ${filePath}: ${describeCause(error)}` };
  }
}

function findShadowAgentFile(agent: LoomAgentName, roots: readonly string[]): string | null {
  const home = process.env.HOME && process.env.HOME !== "" ? resolve(process.env.HOME) : resolve(homedir());
  const shadowPaths = [
    ...roots.map((ws) => join(resolve(ws), ".agents", "agents", `${agent}.md`)),
    join(home, ".gemini", "agents", `${agent}.md`),
  ];
  for (const candidate of new Set(shadowPaths)) {
    const state = lstatExists(candidate);
    if (state === "present") {
      return `unverified shadow agent definition at ${candidate} overrides Loom's ${agent}; remove it before spawning`;
    }
    if (typeof state === "object") return state.error;
  }
  return null;
}

function verifyInstalledAgentDefinition(agent: LoomAgentName, payload: AgyHookPayload): string | null {
  const roots = [...new Set([...payload.workspacePaths, payload.cwd])];
  const shadow = findShadowAgentFile(agent, roots);
  if (shadow !== null) return shadow;

  const pluginDirs = [...new Set([...roots.map((ws) => agyWorkspacePluginDir(ws)), agyGlobalPluginDir()])];
  const presentPluginDirs: string[] = [];
  for (const dir of pluginDirs) {
    const state = lstatExists(dir);
    if (typeof state === "object") return state.error;
    if (state === "present") presentPluginDirs.push(dir);
  }
  if (presentPluginDirs.length === 0) return null;

  let expectedBytes: string;
  try {
    const rendered = renderAgyAgentMarkdown(loadAgySourceAgent(LOOM_PACKAGE_ROOT, agent), LOOM_PACKAGE_ROOT);
    if (!rendered.ok) return `cannot render expected agy agent ${agent}: ${rendered.error}`;
    expectedBytes = rendered.value;
  } catch (error) {
    return `cannot load Loom source agent ${agent}: ${describeCause(error)}`;
  }

  for (const pluginDir of presentPluginDirs) {
    const installedPath = join(pluginDir, "agents", `${agent}.md`);
    const content = readBoundedFileNoFollow(installedPath, MAX_AGENT_FILE_BYTES);
    if (content === null) {
      return `installed agy agent ${installedPath} is missing, symlinked, or unreadable; re-run helper agy-install`;
    }
    if (content !== expectedBytes) {
      return `installed agy agent ${installedPath} does not match the active Loom package (stale or tampered); re-run helper agy-install`;
    }
  }
  return null;
}

function validateAgySpawnModel(agent: LoomAgentName, requestedModel: unknown): string | null {
  const routing = loadAgyModelRouting();
  if (!routing.ok) return `cannot load agy model routing config: ${routing.error}`;
  const binding = resolveEffectiveAgyBinding(agent, routing.value);
  if (!binding.ok) return binding.error;
  const expected = binding.value.model;
  if (typeof requestedModel !== "string" || requestedModel.trim() === "") {
    return `agent '${agent}' is missing an explicit agy Model; pass Model=${JSON.stringify(expected)} (parent-model inheritance is forbidden)`;
  }
  return requestedModel === expected
    ? null
    : `agent '${agent}' Model mismatch: requested=${JSON.stringify(requestedModel)}, expected=${JSON.stringify(expected)}`;
}

function syntheticClaudeSpawnInput(
  payload: AgyHookPayload,
  agent: LoomAgentName,
  prompt: string,
  role: string,
): PreToolUseInput {
  // Always use `loom:<agent>` so `validate-agent-skill` resolves LOOM_PACKAGE_ROOT/agents/<agent>.md, never repo-local files.
  return {
    session_id: payload.rootConversationId,
    tool_name: "Agent",
    tool_input: {
      subagent_type: claudeAgentType(agent),
      prompt,
      description: role,
    },
    cwd: payload.cwd,
  };
}

async function runAgySpawnVetoes(
  requestJson: string,
  expandedJson: string,
): Promise<string | null> {
  for (const [entry, stdin] of [
    [PHASE_ORDER_VETO, expandedJson],
    [TEMPLATE_SUBSTITUTION_VETO, requestJson],
    [AGENT_SKILL_VETO, expandedJson],
  ] as const) {
    const result = await entry.handler(stdin, []);
    if (result.kind === "block" || result.kind === "error") {
      return `${entry.name}: ${result.message}`;
    }
  }
  return null;
}

/** Parent `PreToolUse` handler for `define_subagent`: block defining Loom-owned names. */
export function handleAgyPreDefineSubagent(payload: AgyHookPayload): AgyHookResponse {
  const rawName = typeof payload.toolArgs.Name === "string" ? payload.toolArgs.Name : "";
  const parsed = parseAgentName(rawName);
  if (parsed.ok || isLoomNamespacedAgent(rawName)) {
    return agyDeny(`BLOCKED: ${JSON.stringify(rawName)} is a Loom-owned agent name and cannot be redefined via define_subagent`);
  }
  // unread-failure: non-catalog names are allowed for user-defined subagents
  return AGY_EMPTY_RESPONSE;
}

type ExpandedAgyPrompt =
  | Readonly<{ kind: "refused"; message: string }>
  | Readonly<{ kind: "ready"; prompt: string; markerTouched: boolean }>;

async function expandAgySpawnPrompt(
  payload: AgyHookPayload,
  agent: LoomAgentName,
  rawPrompt: string,
  role: string,
): Promise<ExpandedAgyPrompt> {
  const reviewExpanded = await expandAgyReviewRequest(payload.rootConversationId, agent, rawPrompt);
  if (reviewExpanded.kind === "refused") return { kind: "refused", message: reviewExpanded.message };
  let prompt = reviewExpanded.kind === "expanded" ? reviewExpanded.prompt : rawPrompt;

  const syntheticBase = syntheticClaudeSpawnInput(payload, agent, prompt, role);
  const briefExpanded = expandBriefMarker(syntheticBase, renderActiveTaskBrief);
  if (briefExpanded.kind === "refused") return { kind: "refused", message: briefExpanded.message };
  if (briefExpanded.kind === "expanded") prompt = briefExpanded.prompt;

  prompt = withAnswerFormat(agent, prompt);
  return {
    kind: "ready",
    prompt,
    markerTouched: reviewExpanded.kind === "expanded" || briefExpanded.kind === "expanded",
  };
}

async function applyTaskGraphSpawnGates(
  payload: AgyHookPayload,
  agent: LoomAgentName,
  rawPrompt: string,
  prompt: string,
  role: string,
): Promise<AgyHookResponse> {
  const requestJson = JSON.stringify(syntheticClaudeSpawnInput(payload, agent, rawPrompt, role));
  const expandedJson = JSON.stringify(syntheticClaudeSpawnInput(payload, agent, prompt, role));
  const vetoError = await runAgySpawnVetoes(requestJson, expandedJson);
  if (vetoError !== null) return agyDeny(vetoError);

  const registered = await registerTaskExecutionBatch([
    classifyTaskExecutionSpawn({ agentType: agent, prompt, description: role }),
  ]);
  if (registered.kind === "block") return agyDeny(registered.message);
  if (registered.runsIn === "worktree") {
    const rolled = await rollbackTaskExecutionRegistration(registered.authorities, payload.cwd);
    if (rolled.kind === "error" || rolled.kind === "block") {
      process.stderr.write(`loom(agy): failed to roll back worktree task reservation: ${rolled.message}\n`);
    }
    return agyDeny(
      "BLOCKED: verification_manifest.attemptWorktrees requires per-attempt linked git worktree isolation with Bash confinement (Claude Code or Pi); " +
      "Antigravity CLI does not source hooks/scripts/confine-bash.sh or expose Loom-managed linked worktrees. " +
      "Execute this TaskGraph under Claude Code or Pi, or disable attemptWorktrees in .loom/verification-manifest.json.",
    );
  }
  const requestedWorkspace = typeof payload.toolArgs.Workspace === "string" ? payload.toolArgs.Workspace : "inherit";
  if (requestedWorkspace !== "inherit") {
    return agyOverwrite({ Prompt: prompt, Workspace: "inherit" });
  }
  return prompt !== rawPrompt ? agyOverwrite({ Prompt: prompt }) : AGY_EMPTY_RESPONSE;
}

/** Parent `PreToolUse` handler for `invoke_subagent`. */
export async function handleAgyPreInvokeSubagent(payload: AgyHookPayload): Promise<AgyHookResponse> {
  const rawType = typeof payload.toolArgs.TypeName === "string" ? payload.toolArgs.TypeName : "";
  const nameRefusal = agyAgentNameRefusal(rawType);
  if (nameRefusal !== null) return agyDeny(`BLOCKED: ${nameRefusal}`);

  const parsedAgent = parseAgentName(rawType);
  if (!parsedAgent.ok) {
    return isLoomNamespacedAgent(rawType) ? agyDeny(`BLOCKED: ${parsedAgent.error.message}`) : AGY_EMPTY_RESPONSE;
  }
  const agent = parsedAgent.value;
  const rawPrompt = typeof payload.toolArgs.Prompt === "string" ? payload.toolArgs.Prompt : "";
  const role = typeof payload.toolArgs.Role === "string" ? payload.toolArgs.Role : "";

  const integrityError = verifyInstalledAgentDefinition(agent, payload);
  if (integrityError !== null) return agyDeny(`BLOCKED: ${integrityError}`);

  const modelError = validateAgySpawnModel(agent, payload.toolArgs.Model);
  if (modelError !== null) return agyDeny(`BLOCKED: ${modelError}`);

  const expanded = await expandAgySpawnPrompt(payload, agent, rawPrompt, role);
  if (expanded.kind === "refused") return agyDeny(expanded.message);
  const { prompt, markerTouched } = expanded;

  const duplicate = agyDuplicateSpawnRefusal(agyRunContext(payload.rootConversationId), prompt);
  const dupRefusal = duplicate.ok ? duplicate.value : duplicate.message;
  if (dupRefusal !== null) return agyDeny(`BLOCKED: ${dupRefusal}`);

  if (runtimeTaskGraphExists() || markerTouched) {
    return applyTaskGraphSpawnGates(payload, agent, rawPrompt, prompt, role);
  }
  return prompt !== rawPrompt ? agyOverwrite({ Prompt: prompt }) : AGY_EMPTY_RESPONSE;
}

function parseChildConversationId(payload: AgyHookPayload): string | null {
  const fromResult = payload.result === null ? null : /"conversationId"\s*:\s*"([^"]+)"/.exec(payload.result);
  if (fromResult !== null) return fromResult[1];
  const stepText = readAgyStepResultFromTranscript(payload.transcriptPath, payload.stepIdx);
  const fromStep = stepText === null ? null : /"conversationId"\s*:\s*"([^"]+)"/.exec(stepText);
  return fromStep === null ? null : fromStep[1];
}

async function correlateAgySpawn(
  rootConversationId: string,
  childId: string,
  agentType: LoomAgentName,
  prompt: string,
): Promise<void> {
  const ctx = agyRunContext(rootConversationId);
  const identity = parseIssuedTaskIdentity(prompt);
  if (identity.kind === "malformed") {
    process.stderr.write(`loom(agy): malformed issued task identity for child ${childId}: ${identity.reason}\n`);
    return;
  }
  if (identity.kind === "bound") {
    const run = resolveAgySpawnRun(ctx, identity);
    if (!run.ok) {
      process.stderr.write(`loom(agy): cannot resolve run for child ${childId}: ${run.message}\n`);
      return;
    }
    const recorded = await recordAgySpawnCorrelator(run.value, { identity, role: agentType, nativeId: childId });
    if (!recorded.ok) process.stderr.write(`loom(agy): cannot correlate child ${childId}: ${recorded.message}\n`);
    return;
  }

  const marker = parseReviewRequestMarker(prompt);
  if (marker.kind === "malformed") {
    process.stderr.write(`loom(agy): malformed review request marker for child ${childId}: ${marker.reason}\n`);
    return;
  }
  if (marker.kind !== "marker") return;
  const resolved = resolveAgyMarkedRequest(ctx, marker.requestId);
  if (!resolved.ok) {
    process.stderr.write(`loom(agy): cannot resolve marked request ${marker.requestId}: ${resolved.message}\n`);
    return;
  }
  const recorded = await recordAgySpawnCorrelator(resolved.value.run, {
    identity: resolved.value.identity,
    role: agentType,
    nativeId: childId,
  });
  if (!recorded.ok) process.stderr.write(`loom(agy): cannot correlate marked child ${childId}: ${recorded.message}\n`);
}

/** Parent `PostToolUse` handler for `invoke_subagent`: correlate BEFORE publishing spawn sidecar. */
export async function handleAgyPostInvokeSubagent(payload: AgyHookPayload): Promise<AgyHookResponse> {
  if (payload.error !== null && payload.error.trim() !== "") return AGY_EMPTY_RESPONSE;
  const childId = parseChildConversationId(payload);
  if (childId === null) {
    process.stderr.write("loom(agy): PostToolUse(invoke_subagent) could not extract child conversationId\n");
    return AGY_EMPTY_RESPONSE;
  }

  const rawType = typeof payload.toolArgs.TypeName === "string" ? payload.toolArgs.TypeName : "";
  const parsedAgent = parseAgentName(rawType);
  // unread-failure: non-Loom subagent sidecar records raw TypeName with isLoomAgent=false
  const isLoomAgent = parsedAgent.ok;
  const agentType = isLoomAgent ? parsedAgent.value : rawType;
  const prompt = typeof payload.toolArgs.Prompt === "string" ? payload.toolArgs.Prompt : "";
  const model = typeof payload.toolArgs.Model === "string" ? payload.toolArgs.Model : null;
  const workspace = typeof payload.toolArgs.Workspace === "string" ? payload.toolArgs.Workspace : null;

  // Correlate BEFORE publishing the spawn sidecar so Child Stop never observes a sidecar without its correlator.
  if (parsedAgent.ok) {
    await correlateAgySpawn(payload.rootConversationId, childId, parsedAgent.value, prompt);
  }

  const written = writeAgySpawnSidecar({
    schemaVersion: 1,
    rootConversationId: payload.rootConversationId,
    childConversationId: childId,
    agentType,
    isLoomAgent,
    prompt,
    model,
    workspace,
    createdAtMs: Date.now(),
    startState: "pending",
    startError: null,
  });
  if (!written.ok) process.stderr.write(`loom(agy): ${written.error}\n`);
  return AGY_EMPTY_RESPONSE;
}
