/**
 * Antigravity CLI (`agy`) parent rules gate shell (ADR-0233).
 *
 * Reads the parent's `transcript_full.jsonl` via bounded `readClaudeTranscriptText`
 * and `agyRulesTranscriptEvents`, exempts `<appDataDir>/brain/<conversationId>/scratch/`
 * without following symlinks on `scratch`, maps installed `agy` plugin
 * `skills/<name>/SKILL.md` reads to `gateDirs().skillsDir`, and delegates the
 * decision to `core/rules-gate` (`decideRulesGate`, `renderGateBlock(..., "agy")`).
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { agyRulesTranscriptEvents } from "../core/agy-rules-transcript";
import { bashCodeMutationTargets } from "../core/bash-code-mutation";
import {
  decideRulesGate,
  NO_SCRATCHPAD,
  renderGateBlock,
  type GatePorts,
  type TranscriptEvent,
} from "../core/rules-gate";
import { agyGlobalPluginDir, agyWorkspacePluginDir } from "../handlers/helpers/agy-install";
import { filesystemPorts, gateDirs } from "../handlers/pre-tool-use/rules-gate";
import { CLAUDE_TRANSCRIPT_MAX_BYTES, readClaudeTranscriptText } from "../orchestration/claude-transcript-file";
import { AGY_EMPTY_RESPONSE, agyDeny, type AgyHookPayload, type AgyHookResponse } from "./payload";

const MAX_ACTION_CHARS = 120;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/u;

const gateDisabled = (): boolean => process.env["LOOM_GATE"] === "off" || process.env["LOOM_GATE"] === "0";

type GatedTarget = Readonly<{ targets: readonly [string, ...string[]]; action: string }>;

function gatedAgyCall(payload: AgyHookPayload): GatedTarget | null {
  if (payload.toolName === "write_file" || payload.toolName === "edit_file") {
    const path = payload.toolArgs.Path;
    if (typeof path !== "string" || path === "") return null;
    return {
      targets: [path],
      action: `${payload.toolName === "write_file" ? "write" : "edit"} ${path}`,
    };
  }
  if (payload.toolName !== "run_command") return null;
  const command = payload.toolArgs.CommandLine;
  if (typeof command !== "string" || command === "") return null;
  const [first, ...rest] = bashCodeMutationTargets(command);
  if (first === undefined) return null;
  const shown = command.length > MAX_ACTION_CHARS ? `${command.slice(0, MAX_ACTION_CHARS)}…` : command;
  return { targets: [first, ...rest], action: `mutate code files via run_command: ${shown}` };
}

function resolveAppDataRoot(): string {
  const raw = process.env["ANTIGRAVITY_APP_DATA_DIR"]?.trim();
  if (raw !== undefined && raw !== "" && isAbsolute(raw)) return resolve(raw);
  return resolve(homedir(), ".gemini", "antigravity-cli");
}

function inAgyScratchDir(canonicalTarget: string, conversationId: string, ports: GatePorts): boolean {
  if (conversationId === "." || conversationId === ".." || !SAFE_CONVERSATION_ID.test(conversationId)) {
    return false;
  }
  // Canonicalize ONLY appData root — never resolve symlinks on `scratch` itself so a symlinked scratch dir cannot exempt repo files.
  const canonicalAppData = ports.canonicalPath(resolveAppDataRoot());
  const scratchPrefix = `${join(canonicalAppData, "brain", conversationId, "scratch")}/`;
  return canonicalTarget.startsWith(scratchPrefix);
}

/** Rewrite reads of installed `agy` plugin `skills/<name>/SKILL.md` to Loom's canonical `skillsDir/<name>/SKILL.md`. */
function normalizeInstalledPluginSkillReads(
  events: readonly TranscriptEvent[],
  payload: AgyHookPayload,
  skillsDir: string,
  ports: GatePorts,
): readonly TranscriptEvent[] {
  const pluginSkillRoots = [
    ...payload.workspacePaths.map((ws) => `${ports.canonicalPath(join(agyWorkspacePluginDir(ws), "skills"))}/`),
    `${ports.canonicalPath(join(agyWorkspacePluginDir(payload.cwd), "skills"))}/`,
    `${ports.canonicalPath(join(agyGlobalPluginDir(), "skills"))}/`,
  ];
  const uniqueRoots = [...new Set(pluginSkillRoots)];
  return events.map((event) => {
    if (event.kind !== "read") return event;
    const canonicalRead = ports.canonicalPath(event.path);
    for (const prefix of uniqueRoots) {
      if (!canonicalRead.startsWith(prefix)) continue;
      const tail = canonicalRead.slice(prefix.length);
      if (/^[a-z0-9][a-z0-9-]*\/SKILL\.md$/u.test(tail)) {
        return { ...event, path: join(skillsDir, tail) };
      }
    }
    return event;
  });
}

/** Run the Loom rules gate on an `agy` parent PreToolUse call. Fail closed if transcript is unreadable. */
export function runAgyRulesGate(payload: AgyHookPayload): AgyHookResponse {
  if (gateDisabled()) return AGY_EMPTY_RESPONSE;
  const call = gatedAgyCall(payload);
  if (call === null) return AGY_EMPTY_RESPONSE;

  const ports = filesystemPorts(payload.cwd);
  const target = call.targets.find((candidate) => !inAgyScratchDir(ports.canonicalPath(candidate), payload.conversationId, ports));
  if (target === undefined) return AGY_EMPTY_RESPONSE;

  if (payload.transcriptPath === null) {
    return agyDeny("BLOCKED by loom-rules-gate: Antigravity CLI hook payload supplied no transcriptPath — cannot prove Loom rules are in context.");
  }
  let raw: string;
  try {
    raw = readClaudeTranscriptText(payload.transcriptPath, CLAUDE_TRANSCRIPT_MAX_BYTES);
  } catch (error) {
    return agyDeny(`BLOCKED by loom-rules-gate: cannot read agy transcript ${payload.transcriptPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const dirs = gateDirs();
  const projected = agyRulesTranscriptEvents(raw.split("\n"), payload.stepIdx ?? undefined, payload.conversationId);
  const events = normalizeInstalledPluginSkillReads(projected.events, payload, dirs.skillsDir, ports);
  const decision = decideRulesGate(
    {
      target,
      events,
      pendingCallId: projected.pendingCallId,
      dirs,
      scratchpad: NO_SCRATCHPAD,
    },
    ports,
  );
  return decision.kind === "allow"
    ? AGY_EMPTY_RESPONSE
    : agyDeny(renderGateBlock(decision, call.action, "agy"));
}
