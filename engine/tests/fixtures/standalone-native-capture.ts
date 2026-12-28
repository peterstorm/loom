import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import type { RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { LOOM_REVIEW_AUTHORITY_BRIDGE, readLoomReviewAuthorityBridge } from "../../src/handlers/helpers/programs/review-authority-bridge";
import { fixtureSession } from "./pi-session";
import { value } from "./parse-result";
import { runReadCoverage } from "../../src/orchestration/standalone-read-coverage-evidence";
import { claudeReadLines, frozenDiffReaderPages, piReadMessages } from "./read-coverage";
import { deliverClaudeSubagentStop } from "./claude-native-capture";
import { advertiseInstalledLaunchPort, SynchronousEventBus } from "./emission-launch-port";

type Handler = (event: Record<string, unknown>, context: Record<string, unknown>) => unknown;
type Emit = (event: string, payload: Record<string, unknown>) => Promise<unknown[]>;
const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));

type CaptureRequest = { authority: AgentRequestAuthority; task: string };

/** A scripted child's answer: the texts of its final message, or (from a Pi child) one executed call of its emission tool and no text. */
export type ScriptedAnswer = readonly string[] | Readonly<{ emits: Readonly<{ toolName: string; toolCallId: string; arguments: unknown }> }>;

function piAnswerMessages(answer: ScriptedAnswer): readonly Record<string, unknown>[] {
  if (!("emits" in answer)) return [{ role: "assistant", content: answer.map(text => ({ type: "text", text })) }];
  const { toolName, toolCallId, arguments: args } = answer.emits;
  return [
    { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }] },
    { role: "toolResult", toolCallId, toolName, isError: false, content: [{ type: "text", text: "accepted" }] },
  ];
}

function claudeFinalTexts(answer: ScriptedAnswer): readonly string[] {
  if ("emits" in answer) throw Error("a Claude child has no emission tool");
  return answer;
}

/**
 * What each scripted reviewer read: its whole frozen diff (ADR-0022); empty for runs without a read
 * obligation. A Run whose registration a test deliberately made unreadable gives the reviewer
 * nothing to read — the engine must refuse that capture before observing anything. Only that
 * case is absorbed: any other fault while building the pages throws out of the fixture.
 */
function scriptedReads(handle: RunDirHandle, requests: readonly CaptureRequest[]) {
  const registrationReadable = runReadCoverage(handle).ok;
  return requests.map(({ authority }) => registrationReadable ? frozenDiffReaderPages(handle, authority) : []);
}

async function nativeBatchCapturer(root: string, harness: "claude" | "pi", session: ReturnType<typeof fixtureSession>, emit: Emit) {
  const bindings = await import("../../src/orchestration/session-run-bindings");
  const dispatch = await import("../../src/handlers/subagent-stop/dispatch");
  let ordinal = 0;
  let redeliver: ((answers?: readonly ScriptedAnswer[]) => Promise<unknown[]>) | undefined;
  /** `backend` is what a Pi result says of the CLI worker that answered in the place of a Pi child. */
  const capture = async (handle: RunDirHandle, requests: readonly CaptureRequest[], answers: readonly ScriptedAnswer[],
    backend: Readonly<{ backend?: "agy"; evidence?: "agy-result" }> = {}) => {
    const toolCallId = `owned-native-${++ordinal}`;
    const reads = scriptedReads(handle, requests);
    if (harness === "pi") {
      value(await bindings.registerSessionRunBinding(session.transport, session.sessionId, {
        runId: handle.runId, runsRoot: handle.identity.runsRoot, runDirectory: handle.runDirectory,
        requestIds: requests.map(row => row.authority.requestId), resultDigest: null,
      }, "pi"));
      const input = { tasks: requests.map(row => ({ agent: row.authority.role, task: row.task, cwd: root })), agentScope: "user" };
      const calls = await emit("tool_call", { toolName: "subagent", toolCallId, input });
      if (calls.some(result => result !== undefined)) throw Error(`native spawn refused: ${JSON.stringify(calls)}`);
      redeliver = (observed = answers) => emit("tool_result", { toolName: "subagent", toolCallId, input, isError: false, content: [],
        details: { results: input.tasks.map((item, index) => ({ ...backend, agent: item.agent, task: item.task, exitCode: 0,
          messages: [...piReadMessages(reads[index]), ...piAnswerMessages(observed[index])] })) } });
      return redeliver();
    }
    // Claude: each request's harness correlator is recorded once; every
    // (re)delivery then writes its transcript and dispatches its SubagentStop.
    const nativeIds = requests.map((_, index) => `${toolCallId}-${index}`);
    for (const [index, { authority }] of requests.entries()) {
      value(await handle.recordHarnessCorrelator({ schemaVersion: 1, harness: "claude", nativeId: nativeIds[index],
        requestId: authority.requestId, role: authority.role, attempt: authority.attempt }));
    }
    redeliver = async (observed = answers) => {
      const responses: unknown[] = [];
      for (const [index, { authority }] of requests.entries()) {
        process.env.LOOM_ORCHESTRATION_RUNS_ROOT = handle.identity.runsRoot;
        process.env.LOOM_ORCHESTRATION_RUN_DIR = handle.runDirectory;
        responses.push(await deliverClaudeSubagentStop({ sessionId: session.sessionId, agentId: nativeIds[index],
          agentType: authority.role, transcriptDirectory: session.directory, finalTexts: claudeFinalTexts(observed[index]),
          leadingRecords: claudeReadLines(reads[index]) }, (stop) => dispatch.runDispatch(JSON.stringify(stop), [])));
      }
      return responses;
    };
    return redeliver();
  };
  return { capture, retainFinalObservation: () => {
    if (redeliver === undefined) throw Error("native observation has not been issued");
    return redeliver;
  } };
}

const AMBIENT_ENV_KEYS = ["PI_CODING_AGENT_DIR", "LOOM_PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "LOOM_PI_EXTENSION_RUNTIME_ROOT", "LOOM_PI_EXTENSION_RUNTIME_REVISION",
  "LOOM_ORCHESTRATION_RUNS_ROOT", "LOOM_ORCHESTRATION_RUN_DIR"];

/** Snapshot the env keys and authority bridge a capture session touches; the returned thunk puts them back exactly. */
function snapshotAmbient(): () => void {
  const previous = AMBIENT_ENV_KEYS.map(key => [key, process.env[key]] as const);
  const globals = globalThis as unknown as Record<PropertyKey, unknown>;
  const oldBridge = globals[LOOM_REVIEW_AUTHORITY_BRIDGE];
  return () => {
    for (const [key, prior] of previous) { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; }
    if (oldBridge === undefined) delete globals[LOOM_REVIEW_AUTHORITY_BRIDGE]; else globals[LOOM_REVIEW_AUTHORITY_BRIDGE] = oldBridge;
  };
}

/** Load the real Pi extension against `handlers`, with every issued reviewer's and judge's agent definition rendered under `agentDir`. */
async function installPiExtension(handlers: Map<string, Handler[]>, agentDir: string): Promise<void> {
  const extension = await import("../../../pi/extension");
  const render = await import("../../src/utils/render-pi-agent");
  const { STANDALONE_REVIEWER_ROLES } = await import("../../src/core/standalone-review-scope");
  for (const role of [...STANDALONE_REVIEWER_ROLES, "review-verifier-agent", "arch-judge-agent"]) {
    writeFileSync(join(agentDir, "agents", `${role}.md`), render.expectedPiAgentDefinition(role, packageRoot));
  }
  // Every catalog reviewer is issued on the emission-qualified local route,
  // so a Pi parent's reviewer spawn is emission-enabled and needs the
  // installed launcher's v2 capability on the extension event bus. A
  // scripted child that answers in text falls back to extraction.
  const events = new SynchronousEventBus();
  advertiseInstalledLaunchPort(events);
  const api = { on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: () => undefined, registerCommand: () => undefined, events };
  extension.default(api as never, () => []);
}

/** Caller owns the ENTIRE session operation. No nested session scope, no ambient cleanup. */
export async function nativeSuccessorCapture(root: string, harness: "claude" | "pi") {
  const session = fixtureSession(root);
  const restore = snapshotAmbient();
  try {
    // Shadow only this test worker's inherited transport locators; durable parent bindings and PI admission stay untouched.
    delete process.env.LOOM_ORCHESTRATION_RUNS_ROOT;
    delete process.env.LOOM_ORCHESTRATION_RUN_DIR;
    process.env.PI_CODING_AGENT_DIR = join(session.directory, "pi-agent");
    mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "agents"), { recursive: true });
    const handlers = new Map<string, Handler[]>();
    if (harness === "pi") await installPiExtension(handlers, process.env.PI_CODING_AGENT_DIR);
    const context = { cwd: root, hasUI: false, sessionManager: { getSessionId: () => session.sessionId, getSessionFile: () => session.sessionFile } };
    const emit: Emit = async (event, payload) => {
      const responses: unknown[] = [];
      for (const handler of handlers.get(event) ?? []) responses.push(await handler(payload, context));
      return responses;
    };
    const capturer = await nativeBatchCapturer(root, harness, session, emit);
    return { ...capturer, emit, session, verify: () => {
      if (harness !== "pi") throw Error("Claude has durable capture provenance, not a Pi process witness");
      return readLoomReviewAuthorityBridge(globalThis).verify({ cwd: root, sessionId: session.sessionId });
      },
      close: async () => {
        try { await emit("session_shutdown", { reason: "quit" }); }
        finally { restore(); }
      } };
  } catch (cause) { restore(); throw cause; }
}
