import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { standalonePayload } from "../fixtures/cited-review";
import { authorityMarkedPrompt as markedPrompt, canonicalTaskIdentity } from "../fixtures/issued-task-identity";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { claudeAttemptBackend } from "../../src/core/attempt-backend";
import { parseAttemptSpawn } from "../../src/core/request-attempt";
import { buildContextPacket, encodeByteSection } from "../../src/orchestration/context-packets";
import { readAttemptBackend } from "../../src/orchestration/attempt-backend-store";
import { openRunDirectory } from "../../src/orchestration/run-directory-handle";
import { ORCHESTRATION_RUNS_SUFFIX, registerSessionRunBinding } from "../../src/orchestration/session-run-bindings";
import { captureHarnessResult, captureUnavailable, RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import {
  claudeDuplicateSpawnRefusal,
  resolveClaudeSpawnRun,
  resolveClaudeStopRun,
  type ClaudeRunContext,
} from "../../src/orchestration/claude-run-authority";
import { recordClaudeSpawnCorrelation } from "../../src/handlers/post-tool-use/record-orchestration-spawn";
import { createValidateTaskExecutionHandler } from "../../src/handlers/pre-tool-use/validate-task-execution";
import captureOrchestrationResult, { establishClaudeStopRun } from "../../src/handlers/subagent-stop/capture-orchestration-result";
import { projectSlug } from "../../src/utils/agent-transcript-path";

/**
 * Claude Code run authority WITHOUT the LOOM_ORCHESTRATION_* environment: the
 * session run binding the façade publishes is what tells Claude's PostToolUse
 * and SubagentStop hooks which run they speak for.
 */

const SESSION = "8a510c9a-c1fb-4b89-b61f-08ef6a007c78";
const ENV_KEYS = [RUNS_ROOT_ENV, RUN_DIR_ENV, "LOOM_SUBAGENT_DIR", "CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR"] as const;
const cleanup: string[] = [];
let base: string;
let bindingDirectory: string;
let previousEnv: readonly (readonly [string, string | undefined])[];

beforeEach(() => {
  base = canonicalTempDir("loom-claude-run-authority-");
  cleanup.push(base);
  bindingDirectory = join(base, "subagents");
  mkdirSync(bindingDirectory);
  previousEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  delete process.env[RUNS_ROOT_ENV];
  delete process.env[RUN_DIR_ENV];
  process.env.LOOM_SUBAGENT_DIR = bindingDirectory;
});

afterEach(() => {
  for (const [key, prior] of previousEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

type StagedRun = Readonly<{ runsRoot: string; runDirectory: string; requests: readonly AgentRequestAuthority[] }>;

/**
 * One registered run with one reserved request per id, all for code-reviewer.
 * `contextLabel` varies the published context, so two runs can issue the same
 * request id under different context digests.
 */
async function stagedRun(name: string, requestIds: readonly string[], contextLabel = "context"): Promise<StagedRun> {
  const runsRoot = join(base, `runs-${name}`);
  const runDirectory = join(runsRoot, `run.${name}`);
  mkdirSync(runDirectory, { recursive: true });
  const opened = openRunDirectory(runsRoot, runDirectory);
  if (!opened.ok) throw new Error(opened.error.message);
  const requests: AgentRequestAuthority[] = [];
  for (const [index, requestId] of requestIds.entries()) {
    const section = encodeByteSection("test", `${contextLabel} for ${requestId}`);
    if (!section.ok) throw new Error(section.error.message);
    const packet = buildContextPacket({
      requestId: requestId as AgentRequestAuthority["requestId"],
      role: "code-reviewer",
      requiredSkill: "none",
      outputContract: "test output",
      fixedContext: [section.value],
      variableContext: [],
    });
    if (!packet.ok) throw new Error(packet.error.message);
    if (!(await opened.value.publishContext(packet.value)).ok) throw new Error("context publication failed");
    const slotId = `slot-${index + 1}`;
    const request = agentRequestAuthority(`run.${name}`, {
      requestId,
      slotId,
      contextDigest: packet.value.digest,
      outputSlot: { kind: "fixed-artifact-slot", path: `transcripts/${slotId}/attempt-1.raw` },
    });
    const reserved = await opened.value.reserveRequest(request);
    if (!reserved.ok) throw new Error(reserved.error.message);
    requests.push(request);
  }
  return { runsRoot, runDirectory, requests };
}

/** A context digest no staged run issued. */
const FOREIGN_DIGEST = "f".repeat(64);

/** The prompt the engine issued for `request`. */
const issuedPrompt = (request: AgentRequestAuthority, body = "Review."): string =>
  markedPrompt(request.requestId, request.contextDigest, body);

async function bind(run: StagedRun, requestIds: readonly string[] = run.requests.map(({ requestId }) => requestId)) {
  const registered = await registerSessionRunBinding(bindingDirectory, SESSION, {
    runId: run.runDirectory.split("/").pop(),
    runsRoot: run.runsRoot,
    runDirectory: run.runDirectory,
    requestIds,
    resultDigest: null,
  }, "claude-code");
  if (!registered.ok) throw new Error(registered.message);
}

function correlator(run: StagedRun, nativeId: string) {
  const opened = openRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) throw new Error(opened.error.message);
  const read = opened.value.readHarnessCorrelator("claude", nativeId);
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
}

const spawnPayload = (prompt: string, agentId: string, sessionId: string | undefined = SESSION) => ({
  session_id: sessionId,
  tool_name: "Agent",
  tool_input: { subagent_type: "loom:code-reviewer", prompt },
  tool_response: { status: "async_launched", agentId },
});

/** A current Claude Code subagent transcript: spawn prompt, SubagentHandback call, its acknowledgement. */
function handbackTranscript(name: string, prompt: string, payload: string): string {
  const path = join(base, `${name}.jsonl`);
  writeFileSync(path, [
    { type: "user", sessionId: SESSION, message: { role: "user", content: prompt } },
    { type: "assistant", message: { role: "assistant", model: "claude-sonnet-5-6", content: [{ type: "tool_use", id: "toolu_1", name: "SubagentHandback", input: { message: payload } }] } },
    { type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_1", type: "tool_result", content: [{ type: "text", text: "{\"success\":true}" }] }] } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
}

const stop = (agentId: string, transcriptPath: string, sessionId: string = SESSION) => JSON.stringify({
  session_id: sessionId,
  agent_id: agentId,
  agent_type: "loom:code-reviewer",
  agent_transcript_path: transcriptPath,
});

function capturedText(run: StagedRun, request: AgentRequestAuthority): string {
  const opened = openRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) throw new Error(opened.error.message);
  const bytes = opened.value.readTranscriptBytes(request);
  if (!bytes.ok) throw new Error(bytes.error.message);
  return Buffer.from(bytes.value).toString("utf8");
}

function backendOf(run: StagedRun, request: AgentRequestAuthority) {
  const opened = openRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) throw new Error(opened.error.message);
  return readAttemptBackend(opened.value, request);
}

const context = (overrides: Partial<ClaudeRunContext> = {}): ClaudeRunContext => ({
  runsRoot: undefined,
  runDirectory: undefined,
  bindingDirectory,
  sessionId: SESSION,
  ...overrides,
});

describe("Claude PostToolUse spawn correlation through the session run binding", () => {
  it("records the correlator in the one bound run that issued the marker", async () => {
    const issuing = await stagedRun("issuing", ["request:alpha:1"]);
    const other = await stagedRun("other", ["request:beta:1"]);
    await bind(issuing);
    await bind(other);

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(issuedPrompt(issuing.requests[0]!), "agent-alpha"), bindingDirectory);

    expect(result).toEqual({ kind: "allow" });
    expect(correlator(issuing, "agent-alpha")).toMatchObject({ requestId: "request:alpha:1", role: "code-reviewer" });
    expect(correlator(other, "agent-alpha")).toBeNull();
  });

  it("passes through an unrelated agent even when the session has bound runs", async () => {
    await bind(await stagedRun("bound", ["request:alpha:1"]));

    const result = await recordClaudeSpawnCorrelation(spawnPayload("Explain this repository.", "agent-x"), bindingDirectory);

    expect(result).toEqual({ kind: "passthrough" });
  });

  it("fails closed on a marker no session binding issued", async () => {
    await bind(await stagedRun("bound", ["request:alpha:1"]));

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(markedPrompt("request:stale:1", FOREIGN_DIGEST), "agent-x"), bindingDirectory);

    expect(result).toMatchObject({
      kind: "error",
      message: `no Claude Code session run binding contains issued request/context authority request:stale:1@${FOREIGN_DIGEST}`,
    });
  });

  it("refuses an issued request id whose context digest the binding's run did not issue, recording nothing", async () => {
    const run = await stagedRun("bound", ["request:alpha:1"]);
    await bind(run);

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(markedPrompt("request:alpha:1", FOREIGN_DIGEST), "agent-x"), bindingDirectory);

    expect(result).toEqual({
      kind: "error",
      message: `no Claude Code session run binding contains issued request/context authority request:alpha:1@${FOREIGN_DIGEST}`,
    });
    expect(correlator(run, "agent-x")).toBeNull();
  });

  it("refuses a mismatched context digest under explicit authority too, recording nothing", async () => {
    const explicit = await stagedRun("explicit", ["request:alpha:1"]);
    process.env[RUNS_ROOT_ENV] = explicit.runsRoot;
    process.env[RUN_DIR_ENV] = explicit.runDirectory;

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(markedPrompt("request:alpha:1", FOREIGN_DIGEST), "agent-env"), bindingDirectory);

    expect(result).toEqual({
      kind: "error",
      message: `Claude spawn request request:alpha:1 names context ${FOREIGN_DIGEST}, not its issued context ${explicit.requests[0]!.contextDigest}`,
    });
    expect(correlator(explicit, "agent-env")).toBeNull();
  });

  it.each([
    ["a request marker without its digest", "LOOM_REQUEST_ID: request:alpha:1\nReview.", "LOOM_CONTEXT_DIGEST marker is absent"],
    ["a digest marker without its request", `LOOM_CONTEXT_DIGEST: ${FOREIGN_DIGEST}\nReview.`, "LOOM_REQUEST_ID marker is absent"],
    ["two different request markers", "LOOM_REQUEST_ID: request:a\nLOOM_REQUEST_ID: request:b\nGo.", "LOOM_REQUEST_ID marker is contradictory"],
  ])("fails closed on %s, recording nothing", async (_label, prompt, reason) => {
    const run = await stagedRun("bound", ["request:alpha:1"]);
    await bind(run);

    const result = await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-x"), bindingDirectory);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining(reason) });
    expect(correlator(run, "agent-x")).toBeNull();
  });

  it("tells apart two bound runs issuing one request id by the context digest", async () => {
    const first = await stagedRun("first", ["request:alpha:1"], "first context");
    const second = await stagedRun("second", ["request:alpha:1"], "second context");
    await bind(first);
    await bind(second);

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(issuedPrompt(second.requests[0]!), "agent-second"), bindingDirectory);

    expect(result).toEqual({ kind: "allow" });
    expect(correlator(second, "agent-second")).toMatchObject({ requestId: "request:alpha:1" });
    expect(correlator(first, "agent-second")).toBeNull();
  });

  it("fails closed when several session bindings issued the same request and context", async () => {
    const first = await stagedRun("first", ["request:alpha:1"]);
    const second = await stagedRun("second", ["request:alpha:1"]);
    await bind(first);
    await bind(second);

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(issuedPrompt(first.requests[0]!), "agent-x"), bindingDirectory);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("multiple Claude Code session run bindings") });
    expect(correlator(first, "agent-x")).toBeNull();
    expect(correlator(second, "agent-x")).toBeNull();
  });

  it("refuses a Pi registry as Claude Code authority", async () => {
    const run = await stagedRun("pi-owned", ["request:alpha:1"]);
    const registered = await registerSessionRunBinding(bindingDirectory, SESSION, {
      runId: "run.pi-owned", runsRoot: run.runsRoot, runDirectory: run.runDirectory,
      requestIds: ["request:alpha:1"], resultDigest: null,
    }, "pi");
    expect(registered.ok).toBe(true);

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(issuedPrompt(run.requests[0]!), "agent-x"), bindingDirectory);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("belongs to Pi, not Claude Code") });
    expect(correlator(run, "agent-x")).toBeNull();
  });

  it("lets explicit environment authority take precedence over the session binding", async () => {
    const bound = await stagedRun("bound", ["request:alpha:1"]);
    const explicit = await stagedRun("explicit", ["request:alpha:1"]);
    await bind(bound);
    process.env[RUNS_ROOT_ENV] = explicit.runsRoot;
    process.env[RUN_DIR_ENV] = explicit.runDirectory;

    const result = await recordClaudeSpawnCorrelation(
      spawnPayload(issuedPrompt(explicit.requests[0]!), "agent-env"), bindingDirectory);

    expect(result).toEqual({ kind: "allow" });
    expect(correlator(explicit, "agent-env")).not.toBeNull();
    expect(correlator(bound, "agent-env")).toBeNull();
  });
});

describe("Claude SubagentStop capture through the session run binding", () => {
  const payload = standalonePayload();

  it("captures into the bound run whose correlator records the agent", async () => {
    const run = await stagedRun("capture", ["request:alpha:1"]);
    await bind(run);
    await bind(await stagedRun("unrelated", ["request:beta:1"]));
    const prompt = issuedPrompt(run.requests[0]!);
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-alpha"), bindingDirectory)).toEqual({ kind: "allow" });

    const result = await captureOrchestrationResult(stop("agent-alpha", handbackTranscript("alpha", prompt, payload)), []);

    expect(result).toEqual({ kind: "passthrough" });
    expect(capturedText(run, run.requests[0]!)).toBe(payload);
    expect(backendOf(run, run.requests[0]!)).toEqual({ kind: "known", model: { provider: "anthropic", model: "claude-sonnet-5-6" } });
  });

  it("records which model gave an answer it refuses", async () => {
    const run = await stagedRun("refused", ["request:alpha:1"]);
    await bind(run);
    const prompt = issuedPrompt(run.requests[0]!);
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-alpha"), bindingDirectory)).toEqual({ kind: "allow" });

    await captureOrchestrationResult(stop("agent-alpha", handbackTranscript("alpha", prompt, "")), []);

    expect(backendOf(run, run.requests[0]!)).toEqual({ kind: "known", model: { provider: "anthropic", model: "claude-sonnet-5-6" } });
  });

  it("records nobody for a result it could not read, and then the model of the answer it could", async () => {
    const run = await stagedRun("unread", ["request:alpha:1"]);
    await bind(run);
    const prompt = issuedPrompt(run.requests[0]!);
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-alpha"), bindingDirectory)).toEqual({ kind: "allow" });
    const delivery = { harness: "claude", runsRoot: run.runsRoot, runDirectory: run.runDirectory, nativeId: "agent-alpha" } as const;

    expect(await captureHarnessResult({ ...delivery, observe: () => captureUnavailable("transcript-read", "not written yet"),
      observeBackend: () => claudeAttemptBackend([]) })).toMatchObject({ kind: "retriable-failure" });
    expect(backendOf(run, run.requests[0]!)).toBeNull();
    await captureOrchestrationResult(stop("agent-alpha", handbackTranscript("alpha", prompt, payload)), []);

    expect(capturedText(run, run.requests[0]!)).toBe(payload);
    expect(backendOf(run, run.requests[0]!)).toEqual({ kind: "known", model: { provider: "anthropic", model: "claude-sonnet-5-6" } });
  });

  it("captures the answer of an adapter that cannot tell the model, and records nobody", async () => {
    const run = await stagedRun("untold", ["request:alpha:1"]);
    await bind(run);
    expect(await recordClaudeSpawnCorrelation(spawnPayload(issuedPrompt(run.requests[0]!), "agent-alpha"), bindingDirectory)).toEqual({ kind: "allow" });

    expect(await captureHarnessResult({ harness: "claude", runsRoot: run.runsRoot, runDirectory: run.runDirectory, nativeId: "agent-alpha",
      candidates: [{ origin: "content[0].text", text: payload }] })).toMatchObject({ kind: "captured" });
    expect(backendOf(run, run.requests[0]!)).toBeNull();
  });

  it("captures an answer whose model it cannot record, and says so", async () => {
    const run = await stagedRun("unrecorded", ["request:alpha:1"]);
    await bind(run);
    const prompt = issuedPrompt(run.requests[0]!);
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-alpha"), bindingDirectory)).toEqual({ kind: "allow" });
    mkdirSync(join(run.runDirectory, "artifacts"), { recursive: true });
    writeFileSync(join(run.runDirectory, "artifacts", "attempt-backends"), "a file where the records go");
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await captureOrchestrationResult(stop("agent-alpha", handbackTranscript("alpha", prompt, payload)), []);
      expect(said.mock.calls.map(([text]) => String(text))).toContainEqual(expect.stringContaining("which model answered request:alpha:1 was not recorded: "));
    } finally {
      said.mockRestore();
    }

    expect(capturedText(run, run.requests[0]!)).toBe(payload);
  });

  it("captures a foreground spawn whose stop precedes its PostToolUse, then agrees with that PostToolUse", async () => {
    const run = await stagedRun("foreground", ["request:alpha:1"]);
    await bind(run);
    const prompt = `LOOM_REVIEW_CONTEXT: standalone\n${issuedPrompt(run.requests[0]!)}`;

    const result = await captureOrchestrationResult(stop("agent-fg", handbackTranscript("fg", prompt, payload)), []);

    expect(result).toEqual({ kind: "passthrough" });
    expect(correlator(run, "agent-fg")).toMatchObject({ requestId: "request:alpha:1", role: "code-reviewer", attempt: 1 });
    expect(capturedText(run, run.requests[0]!)).toBe(payload);
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-fg"), bindingDirectory)).toEqual({ kind: "allow" });
  });

  /** The transcript as Claude Code 2.1.353+ leaves it for the stop hook: an attachment first, the handback not yet answered. */
  const pendingRows = (prompt: string): string => [
    { type: "attachment", attachment: { type: "queued_command", prompt: "unrelated" } },
    { type: "user", sessionId: SESSION, message: { role: "user", content: prompt } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "SubagentHandback", input: { message: payload } }] } },
  ].map((row) => `${JSON.stringify(row)}\n`).join("");

  it("captures a handback still pending at the stop, from an agent whose prompt follows an attachment", async () => {
    const run = await stagedRun("pending", ["request:alpha:1"]);
    await bind(run);
    const path = join(base, "pending.jsonl");
    writeFileSync(path, pendingRows(issuedPrompt(run.requests[0]!)));

    expect(await captureOrchestrationResult(stop("agent-pending", path), [])).toEqual({ kind: "passthrough" });

    expect(correlator(run, "agent-pending")).toMatchObject({ requestId: "request:alpha:1" });
    expect(capturedText(run, run.requests[0]!)).toBe(payload);
  });

  it("waits for the report's row to be written whole before it captures", async () => {
    const run = await stagedRun("torn", ["request:alpha:1"]);
    await bind(run);
    const rows = pendingRows(issuedPrompt(run.requests[0]!));
    const path = join(base, "torn.jsonl");
    writeFileSync(path, rows.slice(0, -40));
    const rest = setTimeout(() => appendFileSync(path, rows.slice(-40)), 150);

    try {
      expect(await captureOrchestrationResult(stop("agent-torn", path), [])).toEqual({ kind: "passthrough" });
    } finally {
      clearTimeout(rest);
    }

    expect(capturedText(run, run.requests[0]!)).toBe(payload);
  });

  it("leaves an ad-hoc agent alone when the session has no binding", async () => {
    const result = await captureOrchestrationResult(stop("agent-adhoc", join(base, "never-read.jsonl")), []);

    expect(result).toEqual({ kind: "passthrough" });
  });

  it("leaves an uncorrelated, unmarked agent alone in a session with bound runs", async () => {
    const run = await stagedRun("bound", ["request:alpha:1"]);
    await bind(run);

    const result = await captureOrchestrationResult(
      stop("agent-adhoc", handbackTranscript("adhoc", "Summarise the README.", "summary")), []);

    expect(result).toEqual({ kind: "passthrough" });
    expect(correlator(run, "agent-adhoc")).toBeNull();
  });

  it("fails closed when an agent is correlated in several bound runs", async () => {
    const first = await stagedRun("first", ["request:alpha:1"]);
    const second = await stagedRun("second", ["request:beta:1"]);
    await bind(first);
    await bind(second);
    process.env[RUNS_ROOT_ENV] = first.runsRoot;
    process.env[RUN_DIR_ENV] = first.runDirectory;
    expect(await recordClaudeSpawnCorrelation(spawnPayload(issuedPrompt(first.requests[0]!, "Go."), "agent-dup"), bindingDirectory))
      .toEqual({ kind: "allow" });
    process.env[RUNS_ROOT_ENV] = second.runsRoot;
    process.env[RUN_DIR_ENV] = second.runDirectory;
    expect(await recordClaudeSpawnCorrelation(spawnPayload(issuedPrompt(second.requests[0]!, "Go."), "agent-dup"), bindingDirectory))
      .toEqual({ kind: "allow" });
    delete process.env[RUNS_ROOT_ENV];
    delete process.env[RUN_DIR_ENV];

    const result = await captureOrchestrationResult(stop("agent-dup", handbackTranscript("dup", "x", payload)), []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("correlated in multiple session-bound runs") });
  });

  it("fails closed on a stop whose spawn prompt names a request no binding issued", async () => {
    await bind(await stagedRun("bound", ["request:alpha:1"]));

    const result = await captureOrchestrationResult(
      stop("agent-x", handbackTranscript("stale", markedPrompt("request:stale:1", FOREIGN_DIGEST, "Go."), payload)), []);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining(`no Claude Code session run binding contains issued request/context authority request:stale:1@${FOREIGN_DIGEST}`),
    });
  });

  it("fails closed on a foreground stop whose spawn prompt names a mismatched context digest, capturing nothing", async () => {
    const run = await stagedRun("bound", ["request:alpha:1"]);
    await bind(run);

    const result = await captureOrchestrationResult(
      stop("agent-x", handbackTranscript("mismatch", markedPrompt("request:alpha:1", FOREIGN_DIGEST, "Go."), payload)), []);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining(`no Claude Code session run binding contains issued request/context authority request:alpha:1@${FOREIGN_DIGEST}`),
    });
    expect(correlator(run, "agent-x")).toBeNull();
  });

  it("fails closed on an unreadable binding registry", async () => {
    writeFileSync(join(bindingDirectory, `${SESSION}${ORCHESTRATION_RUNS_SUFFIX}`), "{not json");

    const result = await captureOrchestrationResult(stop("agent-x", join(base, "never-read.jsonl")), []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("invalid JSON") });
  });

  it("skips a bound run whose directory was removed", async () => {
    const removed = await stagedRun("removed", ["request:alpha:1"]);
    await bind(removed);
    rmSync(removed.runDirectory, { recursive: true });

    const result = await captureOrchestrationResult(
      stop("agent-adhoc", handbackTranscript("after-removal", "Plain task.", "done")), []);

    expect(result).toEqual({ kind: "passthrough" });
  });
});

describe("resolveClaudeStopRun", () => {
  it("never reads the spawn prompt once a bound run's correlator claims the agent", async () => {
    const run = await stagedRun("claimed", ["request:alpha:1"]);
    await bind(run);
    await recordClaudeSpawnCorrelation(spawnPayload(issuedPrompt(run.requests[0]!, "Go."), "agent-a"), bindingDirectory);
    let promptReads = 0;

    const resolved = resolveClaudeStopRun(context(), "agent-a", () => { promptReads += 1; return { ok: true, value: null }; });

    expect(resolved).toEqual({ ok: true, value: { kind: "bound", run: { runsRoot: run.runsRoot, runDirectory: run.runDirectory } } });
    expect(promptReads).toBe(0);
  });

  it("names the uncorrelated request a marked spawn prompt claims", async () => {
    const run = await stagedRun("pending", ["request:alpha:1"]);
    await bind(run);

    const resolved = resolveClaudeStopRun(context(), "agent-a", () => ({ ok: true, value: issuedPrompt(run.requests[0]!) }));

    expect(resolved).toEqual({ ok: true, value: {
      kind: "uncorrelated",
      run: { runsRoot: run.runsRoot, runDirectory: run.runDirectory },
      identity: { requestId: "request:alpha:1", contextDigest: run.requests[0]!.contextDigest },
    } });
  });

  it("refuses a spawn prompt whose request marker carries no context digest", async () => {
    await bind(await stagedRun("pending", ["request:alpha:1"]));

    expect(resolveClaudeStopRun(context(), "agent-a", () => ({ ok: true, value: "LOOM_REQUEST_ID: request:alpha:1" })))
      .toEqual({
        ok: false,
        message: "Claude orchestration prompt task issuance identity is incomplete or contradictory: " +
          "LOOM_REQUEST_ID marker names request:alpha:1; LOOM_CONTEXT_DIGEST marker is absent",
      });
  });

  it("refuses a spawn prompt naming its issued request under another context digest", async () => {
    await bind(await stagedRun("pending", ["request:alpha:1"]));

    expect(resolveClaudeStopRun(context(), "agent-a", () => ({ ok: true, value: markedPrompt("request:alpha:1", FOREIGN_DIGEST) })))
      .toEqual({
        ok: false,
        message: `no Claude Code session run binding contains issued request/context authority request:alpha:1@${FOREIGN_DIGEST}`,
      });
  });

  it("treats an unsafe session id as naming no registry", () => {
    expect(resolveClaudeStopRun(context({ sessionId: "../../escape" }), "agent-a", () => {
      throw new Error("must not read");
    })).toEqual({ ok: true, value: { kind: "unbound" } });
  });

  it("refuses half an explicit authority", () => {
    expect(resolveClaudeStopRun(context({ runsRoot: "/tmp/runs" }), "agent-a", () => ({ ok: true, value: null })))
      .toMatchObject({ ok: false, message: expect.stringContaining("requires both") });
  });

  it("fails closed when the session has bindings but the stop names no agent", async () => {
    await bind(await stagedRun("bound", ["request:alpha:1"]));

    expect(resolveClaudeStopRun(context(), "", () => ({ ok: true, value: null })))
      .toMatchObject({ ok: false, message: expect.stringContaining("names no agent_id") });
  });
});

describe("resolveClaudeSpawnRun", () => {
  it("requires a session id to resolve a marker without explicit authority", () => {
    expect(resolveClaudeSpawnRun(context({ sessionId: undefined }), canonicalTaskIdentity("request:alpha:1", FOREIGN_DIGEST)))
      .toMatchObject({ ok: false, message: expect.stringContaining("no session_id") });
  });

  it("returns the explicit run without consulting bindings", () => {
    expect(resolveClaudeSpawnRun(context({ runsRoot: "/r", runDirectory: "/r/run.x", sessionId: undefined }), canonicalTaskIdentity("request:alpha:1", FOREIGN_DIGEST)))
      .toEqual({ ok: true, value: { runsRoot: "/r", runDirectory: "/r/run.x" } });
  });
});

describe("establishClaudeStopRun foreground refusals", () => {
  /**
   * Point Claude's transcript/meta derivation at an empty hermetic config tree,
   * so nothing the real harness wrote for this session can answer for the agent.
   * Returns where the derived `agent-<id>.*` files for this session would live.
   */
  function hermeticClaudeConfig(): string {
    const configDir = join(base, "claude-config");
    const projectDir = join(base, "project");
    mkdirSync(projectDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    const subagents = join(configDir, "projects", projectSlug(projectDir), SESSION, "subagents");
    mkdirSync(subagents, { recursive: true });
    return subagents;
  }

  it("refuses a marked foreground stop whose transcript cannot be located, recording no correlator", async () => {
    const run = await stagedRun("no-transcript", ["request:alpha:1"]);
    await bind(run);
    hermeticClaudeConfig();

    const result = await establishClaudeStopRun({
      session_id: SESSION,
      agent_id: "agent-lost",
      agent_type: "loom:code-reviewer",
      agent_transcript_path: join(base, "missing.jsonl"),
    }, context());

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("no transcript can be located") });
    expect(correlator(run, "agent-lost")).toBeNull();
  });

  it("refuses a marked foreground stop whose role resolves empty, recording no correlator", async () => {
    const run = await stagedRun("no-role", ["request:alpha:1"]);
    await bind(run);
    hermeticClaudeConfig();

    const result = await establishClaudeStopRun({
      session_id: SESSION,
      agent_id: "agent-roleless",
      agent_transcript_path: handbackTranscript("roleless", issuedPrompt(run.requests[0]!), "{}"),
    }, context());

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("has no agent role to correlate") });
    expect(correlator(run, "agent-roleless")).toBeNull();
  });

  it("refuses a marked foreground stop whose role metadata is unreadable, recording no correlator", async () => {
    const run = await stagedRun("bad-role", ["request:alpha:1"]);
    await bind(run);
    writeFileSync(join(hermeticClaudeConfig(), "agent-agent-badmeta.meta.json"), "{not json");

    const result = await establishClaudeStopRun({
      session_id: SESSION,
      agent_id: "agent-badmeta",
      agent_transcript_path: handbackTranscript("badmeta", issuedPrompt(run.requests[0]!), "{}"),
    }, context());

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("cannot resolve the role of Claude agent agent-badmeta") });
    expect(correlator(run, "agent-badmeta")).toBeNull();
  });
});

/**
 * The duplicate-spawn refusal under Claude Code (loom#258). The issue's
 * evidence: one Wave reviewer request hand-spawned again in a later chunk
 * while its first child ran, and accepted. PreToolUse now refuses that spawn
 * before a second child exists, and the correlator write refuses to bind a
 * second child that got past it (a same-message parallel spawn).
 */
describe("a Claude spawn of an already spawned request", () => {
  const validateTaskExecution = createValidateTaskExecutionHandler([]);
  const preToolUse = (prompt: string) => JSON.stringify({
    session_id: SESSION,
    tool_name: "Agent",
    tool_input: { subagent_type: "loom:code-reviewer", prompt, description: "review" },
  });

  it("admits the first spawn, then refuses a second one at PreToolUse while the first child is live", async () => {
    const run = await stagedRun("duplicate", ["wave-request:91ed0068:1"]);
    await bind(run);
    const prompt = issuedPrompt(run.requests[0]!);

    expect(claudeDuplicateSpawnRefusal(context(), prompt)).toEqual({ ok: true, value: null });
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-44"), bindingDirectory)).toEqual({ kind: "allow" });

    const refusal = "duplicate spawn refused: issued request wave-request:91ed0068:1 attempt 1 already has a live attempt " +
      "(Claude Code child agent-44); wait for that child to finish — a request is spawned once";
    expect(claudeDuplicateSpawnRefusal(context(), prompt)).toEqual({ ok: true, value: refusal });
    expect(await validateTaskExecution(preToolUse(prompt), [])).toEqual({
      kind: "block",
      message: `validate-task-execution: BLOCKED: ${refusal}`,
    });
  });

  it("refuses to correlate a second child that got past PreToolUse, and re-observes the first", async () => {
    const run = await stagedRun("parallel", ["wave-request:91ed0068:1"]);
    await bind(run);
    const prompt = issuedPrompt(run.requests[0]!);
    await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-44"), bindingDirectory);

    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-45"), bindingDirectory)).toEqual({
      kind: "error",
      message: expect.stringContaining("duplicate spawn refused: issued request wave-request:91ed0068:1 attempt 1 already has a live attempt"),
    });
    expect(correlator(run, "agent-45")).toBeNull();
    // A foreground spawn's PostToolUse after its own SubagentStop recorded it.
    expect(await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-44"), bindingDirectory)).toEqual({ kind: "allow" });
  });

  it("refuses a spawn of an already captured request, naming the capture", async () => {
    const run = await stagedRun("captured", ["wave-request:91ed0068:1"]);
    await bind(run);
    const opened = openRunDirectory(run.runsRoot, run.runDirectory);
    if (!opened.ok) throw new Error(opened.error.message);
    expect((await opened.value.captureTranscript(run.requests[0]!, [...Buffer.from("RESULT")])).ok).toBe(true);

    expect(claudeDuplicateSpawnRefusal(context(), issuedPrompt(run.requests[0]!))).toMatchObject({
      ok: true,
      value: expect.stringContaining("is already captured (no recorded child)"),
    });
  });

  it("leaves unmarked prompts and markers no run issued to the boundaries that own them", async () => {
    await bind(await stagedRun("unowned", ["wave-request:91ed0068:1"]));

    expect(claudeDuplicateSpawnRefusal(context(), "Explain this repository.")).toEqual({ ok: true, value: null });
    expect(claudeDuplicateSpawnRefusal(context(), markedPrompt("request:stale:1", FOREIGN_DIGEST))).toEqual({ ok: true, value: null });
  });

  it("leaves a marker the explicit run did not issue to the correlator boundary", async () => {
    const run = await stagedRun("explicit-unowned", ["wave-request:91ed0068:1"]);
    const explicit = context({ runsRoot: run.runsRoot, runDirectory: run.runDirectory });

    expect(claudeDuplicateSpawnRefusal(explicit, markedPrompt("request:elsewhere:1", FOREIGN_DIGEST))).toEqual({ ok: true, value: null });
  });

  it("admits a re-spawn of an attempt whose child withdrew", async () => {
    const run = await stagedRun("withdrawn", ["wave-request:91ed0068:1"]);
    await bind(run);
    const prompt = issuedPrompt(run.requests[0]!);
    await recordClaudeSpawnCorrelation(spawnPayload(prompt, "agent-44"), bindingDirectory);
    const opened = openRunDirectory(run.runsRoot, run.runDirectory);
    if (!opened.ok) throw new Error(opened.error.message);
    const child = parseAttemptSpawn("claude", "agent-44");
    if (!child.ok) throw new Error(child.error);
    expect((await opened.value.withdrawAttemptClaim(run.requests[0]!, child.value)).ok).toBe(true);

    expect(claudeDuplicateSpawnRefusal(context(), prompt)).toEqual({ ok: true, value: null });
  });

  /**
   * Every way the duplicate question cannot be answered blocks the spawn: only
   * a spawn no run issued passes unjudged. Each arm names the request it could
   * not judge and why, and the PreToolUse gate blocks on it as on a refusal.
   */
  describe("fails closed when it cannot tell whether the request is spawned", () => {
    const unjudged = (requestId: string) =>
      new RegExp(`^cannot tell whether issued request ${requestId}( attempt 1)? is already spawned: `);

    async function expectBlocked(ctx: ClaudeRunContext, prompt: string, cause: string | RegExp): Promise<void> {
      const refusal = claudeDuplicateSpawnRefusal(ctx, prompt);
      expect(refusal.ok).toBe(false);
      if (refusal.ok) return;
      expect(refusal.message).toMatch(unjudged("wave-request:91ed0068:1"));
      expect(refusal.message).toMatch(cause);
      if (ctx.runsRoot === undefined && ctx.runDirectory === undefined) {
        expect(await validateTaskExecution(preToolUse(prompt), [])).toEqual({
          kind: "block",
          message: `validate-task-execution: BLOCKED: ${refusal.message}`,
        });
      }
    }

    it("when the attempt's claim is corrupt", async () => {
      const run = await stagedRun("corrupt-claim", ["wave-request:91ed0068:1"]);
      await bind(run);
      const request = run.requests[0]!;
      writeFileSync(join(run.runDirectory, "transcripts", request.slotId, "attempt-1.spawned"), "{not json");

      await expectBlocked(context(), issuedPrompt(request), `attempt claim for request ${request.requestId} cannot be read`);
    });

    it("when the slot holds both a transcript and a capture rejection", async () => {
      const run = await stagedRun("corrupt-slot", ["wave-request:91ed0068:1"]);
      await bind(run);
      const request = run.requests[0]!;
      const opened = openRunDirectory(run.runsRoot, run.runDirectory);
      if (!opened.ok) throw new Error(opened.error.message);
      expect((await opened.value.captureTranscript(request, [...Buffer.from("RESULT")])).ok).toBe(true);
      writeFileSync(join(run.runDirectory, "transcripts", request.slotId, "attempt-1.rejected"), "{}");

      await expectBlocked(context(), issuedPrompt(request), "holds both a captured transcript and a capture rejection; the slot is corrupt");
    });

    it("when the session's binding registry cannot be read", async () => {
      const run = await stagedRun("unreadable-registry", ["wave-request:91ed0068:1"]);
      await bind(run);
      writeFileSync(join(bindingDirectory, `${SESSION}${ORCHESTRATION_RUNS_SUFFIX}`), "{not json");

      await expectBlocked(context(), issuedPrompt(run.requests[0]!), /.+/);
    });

    it("when two bound runs issued the request under the same digest, so no run can be chosen", async () => {
      const first = await stagedRun("ambiguous-a", ["wave-request:91ed0068:1"]);
      const second = await stagedRun("ambiguous-b", ["wave-request:91ed0068:1"]);
      expect(first.requests[0]!.contextDigest).toBe(second.requests[0]!.contextDigest);
      await bind(first);
      await bind(second);

      await expectBlocked(context(), issuedPrompt(first.requests[0]!), "multiple Claude Code session run bindings contain issued request/context authority");
    });

    it("when the explicit run pair is half set", async () => {
      const run = await stagedRun("half-set", ["wave-request:91ed0068:1"]);

      await expectBlocked(context({ runsRoot: run.runsRoot }), issuedPrompt(run.requests[0]!), /.+/);
    });
  });
});
