import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchAgyHook } from "../../src/agy/dispatch";
import { composeAgyEditPostResult } from "../../src/agy/parent";
import { parseAgyHookPayload } from "../../src/agy/payload";
import { withAnswerFormat } from "../../src/core/answer-formats";
import { REVIEW_REQUEST_EXPANDING_HARNESSES, renderReviewRequestMarker } from "../../src/core/review-request-marker";
import { renderAgyAgentMarkdown } from "../../src/core/agy-plugin";
import { recordAgySpawnCorrelator } from "../../src/orchestration/agy-run-authority";
import { readAgySpawnSidecar, recordAgyStartError, writeAgySpawnSidecar } from "../../src/orchestration/agy-spawn-sidecar";
import { readAttemptBackend } from "../../src/orchestration/attempt-backend-store";
import { buildContextPacket, encodeByteSection } from "../../src/orchestration/context-packets";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { ORCHESTRATION_RUNS_SUFFIX, readSessionRunBindings } from "../../src/orchestration/session-run-bindings";
import { publishStopCheckNote } from "../../src/stop-check-note-sidecar";
import { loadAgySourceAgent } from "../../src/handlers/helpers/agy-install";
import modelProfilesHandler from "../../src/handlers/helpers/model-profiles";
import { emitRunAction, type Emission } from "../../src/handlers/helpers/orchestration";
import { renderExtractionOnlyTask } from "../../src/handlers/helpers/programs";
import { snapshotImplementationAttemptSidecar } from "../../src/implementation-attempt-sidecar";
import { runUpdateTaskStatus } from "../../src/handlers/subagent-stop/update-task-status";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { catalogAuthority } from "../fixtures/reviewer-request";
import { stageReviewRequestRun } from "../fixtures/spawn-marker-fixtures";
import { graphFixture, protectedGraphFixture, taskFixture } from "../fixtures/task-lifecycle";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const AGY_HOOK_SH = join(PACKAGE_ROOT, "hooks", "scripts", "agy-hook.sh");
const AGY_HOOK_TS = join(PACKAGE_ROOT, "engine", "src", "agy-hook.ts");

const PARENT_ID = "11111111-2222-4333-8444-555555555555";
const CHILD_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ENV_KEYS = [
  RUNS_ROOT_ENV,
  RUN_DIR_ENV,
  "LOOM_SUBAGENT_DIR",
  "LOOM_STATE_PATH",
  "LOOM_AGY_MODEL_ROUTING",
  "LOOM_GATE",
  "CORTEX_EXTRACTING",
  "ANTIGRAVITY_APP_DATA_DIR",
  "HOME",
] as const;

let root: string;
let savedEnv: readonly (readonly [string, string | undefined])[];
let savedCwd: string;

beforeEach(() => {
  savedCwd = process.cwd();
  root = canonicalTempDir("loom-agy-hooks-");
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  mkdirSync(join(root, "subagents"), { recursive: true });
  mkdirSync(join(root, "workspace"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  process.env.LOOM_STATE_PATH = join(root, "no-graph", "active_task_graph.json");
  process.env.HOME = join(root, "home");
  delete process.env[RUNS_ROOT_ENV];
  delete process.env[RUN_DIR_ENV];
  delete process.env.LOOM_AGY_MODEL_ROUTING;
  delete process.env.LOOM_GATE;
  delete process.env.CORTEX_EXTRACTING;
  process.env.ANTIGRAVITY_APP_DATA_DIR = join(root, "appdata");
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, prior] of savedEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  rmSync(root, { recursive: true, force: true });
});

const payloadJson = (fields: Record<string, unknown>): string =>
  JSON.stringify({
    conversationId: PARENT_ID,
    rootConversationId: PARENT_ID,
    cwd: join(root, "workspace"),
    workspacePaths: [join(root, "workspace")],
    ...fields,
  });

function resolveExecutable(name: string): string | null {
  const out = spawnSync("which", [name], { encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : null;
}

describe("parseAgyHookPayload & fail-closed dispatch", () => {
  it("fails closed on malformed PreToolUse and PreInvocation JSON, and never lets CORTEX_EXTRACTING bypass security gates", async () => {
    expect(parseAgyHookPayload("").ok).toBe(false);
    expect(parseAgyHookPayload("{bad").ok).toBe(false);

    const denied = await dispatchAgyHook("pre-tool-use", "{bad");
    expect(denied).toMatchObject({ decision: "deny", reason: expect.stringContaining("BLOCKED") });

    const terminated = await dispatchAgyHook("pre-invocation", "{bad");
    expect(terminated).toEqual({
      injectSteps: [{ errorMessage: { userMessage: expect.stringContaining("BLOCKED") } }],
      terminationBehavior: "terminate",
    });

    process.env.CORTEX_EXTRACTING = "1";
    // Security gates remain fail-closed even under CORTEX_EXTRACTING=1.
    expect(await dispatchAgyHook("pre-tool-use", "{bad")).toMatchObject({ decision: "deny" });
    expect(await dispatchAgyHook("pre-invocation", "{bad")).toMatchObject({ terminationBehavior: "terminate" });
    // Non-gate lifecycle events short-circuit cleanly.
    expect(await dispatchAgyHook("session-start", "{bad")).toEqual({});
    expect(await dispatchAgyHook("post-tool-use", "{bad")).toEqual({});
    expect(await dispatchAgyHook("stop", "{bad")).toEqual({});

    delete process.env.CORTEX_EXTRACTING;
    // Unreachable payload.cwd fails closed with error.message (no double "Error: " prefix).
    const missingCwd = join(root, "no-such-workspace-dir");
    const badCwd = await dispatchAgyHook("pre-tool-use", payloadJson({
      cwd: missingCwd,
      toolCall: { name: "read_file", args: { Path: "/repo/a.ts" } },
    }));
    expect(badCwd).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining(`cannot enter workspace ${missingCwd}:`),
    });
    expect((badCwd as { reason: string }).reason).not.toContain("Error: ENOENT");

    // Valid payload.cwd different from process.cwd() updates process.cwd().
    const otherWs = join(root, "other-workspace");
    mkdirSync(otherWs, { recursive: true });
    process.chdir(join(root, "workspace"));
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      cwd: otherWs,
      toolCall: { name: "read_file", args: { Path: join(otherWs, "a.ts") } },
    }))).toEqual({});
    expect(process.cwd()).toBe(otherWs);
  });
});

async function stageVerifierRequest(
  runsDir: string,
  runId: string,
  requestId: string,
  findingText: string,
) {
  mkdirSync(runsDir, { recursive: true });
  const section = encodeByteSection("test", findingText);
  if (!section.ok) throw new Error(section.error.message);
  const packet = buildContextPacket({
    requestId: requestId as ReturnType<typeof catalogAuthority>["requestId"],
    role: "review-verifier-agent",
    requiredSkill: "none",
    outputContract: "refutation verdict JSON",
    fixedContext: [section.value],
    variableContext: [],
  });
  if (!packet.ok) throw new Error(packet.error.message);

  const authority = catalogAuthority({
    role: "review-verifier-agent",
    program: "refutation-panel",
    requestId,
    contextDigest: packet.value.digest,
    runId,
  });
  const { run, handle } = await stageReviewRequestRun(runsDir, runId, [authority]);
  const published = await handle.publishContext(packet.value);
  if (!published.ok) throw new Error(published.error.message);
  return { run, handle, authority, published: published.value };
}

describe("Parent spawn gates: define_subagent, invoke_subagent, marker expansion, correlation & capture", () => {
  it("blocks redefining Loom agents via define_subagent and passes custom names", async () => {
    const blocked = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "define_subagent", args: { Name: "code-reviewer" } },
    }));
    expect(blocked).toMatchObject({ decision: "deny", reason: expect.stringContaining("Loom-owned") });

    const namespaced = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "define_subagent", args: { Name: "loom:custom" } },
    }));
    expect(namespaced).toMatchObject({ decision: "deny" });

    const custom = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "define_subagent", args: { Name: "my-helper" } },
    }));
    expect(custom).toEqual({});
  });

  it("refuses loom: prefix, missing Model, wrong Model, and tampered installed agent digest; passes built-in research", async () => {
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "research", Role: "Search", Prompt: "find x" } },
    }))).toEqual({});

    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "loom:code-reviewer", Model: "Gemini Carbon (High)", Prompt: "hi" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining('"code-reviewer"') });

    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "code-reviewer", Prompt: "hi" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("missing an explicit agy Model") });

    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "code-reviewer", Model: "Gemini Neon (High)", Prompt: "hi" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("Model mismatch") });

    const agentDir = join(root, "workspace", ".agents", "plugins", "loom", "agents");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "code-reviewer.md"), "---\nname: code-reviewer\n---\ntampered\n", "utf8");
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "code-reviewer", Model: "Gemini Carbon (High)", Prompt: "hi" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("does not match the active Loom package") });

    // Valid source-rendered installed agent passes integrity check, and withAnswerFormat injects format on security-hunter-agent.
    const renderedReviewer = renderAgyAgentMarkdown(loadAgySourceAgent(PACKAGE_ROOT, "code-reviewer"), PACKAGE_ROOT);
    if (!renderedReviewer.ok) throw new Error(renderedReviewer.error);
    writeFileSync(join(agentDir, "code-reviewer.md"), renderedReviewer.value, "utf8");
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "code-reviewer", Model: "Gemini Carbon (High)", Prompt: "review this" } },
    }))).toEqual({});

    // Missing agent inside an existing plugin dir fails closed; once present, withAnswerFormat injects format.
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "security-hunter-agent", Model: "Gemini Neon (High)", Prompt: "hunt vulns" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("missing, symlinked, or unreadable") });

    const renderedHunter = renderAgyAgentMarkdown(loadAgySourceAgent(PACKAGE_ROOT, "security-hunter-agent"), PACKAGE_ROOT);
    if (!renderedHunter.ok) throw new Error(renderedHunter.error);
    writeFileSync(join(agentDir, "security-hunter-agent.md"), renderedHunter.value, "utf8");
    const hunterPre = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "security-hunter-agent", Model: "Gemini Carbon (High)", Prompt: "hunt vulns" } },
    }));
    expect(hunterPre).toEqual({
      decision: "allow",
      overwrite: { Prompt: withAnswerFormat("security-hunter-agent", "hunt vulns") },
    });

    // Standalone .agents/agents/<name>.md shadow override is refused.
    const shadowDir = join(root, "workspace", ".agents", "agents");
    mkdirSync(shadowDir, { recursive: true });
    writeFileSync(join(shadowDir, "code-reviewer.md"), renderedReviewer.value, "utf8");
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "invoke_subagent", args: { TypeName: "code-reviewer", Model: "Gemini Carbon (High)", Prompt: "review this" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("unverified shadow agent definition") });
  });

  it("expands LOOM_REVIEW_REQUEST via overwrite, records correlator on PostToolUse, and captures child result at Child Stop", async () => {
    const { run, handle, authority } = await stageVerifierRequest(
      join(root, "runs"),
      "run.agy-e2e",
      "request:agy-e2e-verifier:1",
      "finding F-1",
    );

    process.env[RUNS_ROOT_ENV] = run.runsRoot;
    process.env[RUN_DIR_ENV] = run.runDirectory;

    const marker = renderReviewRequestMarker(authority.requestId);
    const issued = renderExtractionOnlyTask({ handle, authority }).task;

    // 1. Parent PreToolUse expands marker and returns decision:"allow" + overwrite.Prompt.
    const pre = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "review-verifier-agent",
          Role: "Refutation Verifier",
          Model: "Gemini Neon (High)",
          Prompt: marker,
        },
      },
    }));
    expect(pre).toEqual({ decision: "allow", overwrite: { Prompt: issued } });

    // 2. Parent PostToolUse writes spawn sidecar and records harness:"agy" correlator.
    await dispatchAgyHook("post-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "review-verifier-agent",
          Role: "Refutation Verifier",
          Model: "Gemini Neon (High)",
          Prompt: issued,
        },
      },
      result: JSON.stringify({ conversationId: CHILD_ID }),
    }));

    const sidecar = readAgySpawnSidecar(PARENT_ID, CHILD_ID);
    expect(sidecar.kind).toBe("found");
    if (sidecar.kind === "found") expect(sidecar.sidecar.startState).toBe("pending");
    const correlator = handle.readHarnessCorrelator("agy", CHILD_ID);
    expect(correlator.ok && correlator.value?.requestId).toBe(authority.requestId);

    // Child SessionStart initializes the sidecar to startState: "ready".
    expect(await dispatchAgyHook("session-start", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }))).toEqual({});
    const readySidecar = readAgySpawnSidecar(PARENT_ID, CHILD_ID);
    expect(readySidecar.kind === "found" && readySidecar.sidecar.startState).toBe("ready");

    // 3. Duplicate spawn of the now-live request is refused at Parent PreToolUse.
    const dup = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "review-verifier-agent",
          Role: "Duplicate",
          Model: "Gemini Neon (High)",
          Prompt: marker,
        },
      },
    }));
    expect(dup).toMatchObject({ decision: "deny", reason: expect.stringContaining("duplicate spawn refused") });

    // 4. Child Stop with fullyIdle:false does not prematurely capture or delete sidecar.
    const childTranscript = join(root, "child-transcript.jsonl");
    const answerJson = JSON.stringify({
      finding_id: "F-1",
      lens: "reproduction",
      verdict: "confirmed",
      confidence: "high",
      reasoning: "Verified on disk",
    });
    writeFileSync(childTranscript, `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-high",
      content: answerJson,
    })}\n`, "utf8");

    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: childTranscript,
      fullyIdle: false,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("found");

    // 5. Child Stop with fullyIdle:true captures payload into Run Directory and cleans up sidecar.
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: childTranscript,
      fullyIdle: true,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("absent");

    const captured = handle.readTranscriptBytes(authority);
    expect(captured.ok).toBe(true);
    if (captured.ok) {
      expect(Buffer.from(captured.value).toString("utf8")).toBe(answerJson);
    }
    const backend = readAttemptBackend(handle, authority);
    expect(backend).toEqual({
      kind: "known",
      model: { provider: "agy", model: "gemini-4-neon-high" },
    });
  });

  it("publishes agy session run bindings and spawn hints via emitRunAction without env overrides, correlates from transcript fallback, and captures on Stop", async () => {
    const { handle, authority, published } = await stageVerifierRequest(
      join(root, "session-runs"),
      "run.agy-session",
      "request:agy-session-bound:1",
      "finding S-1",
    );

    const issued = renderExtractionOnlyTask({ handle, authority }).task;
    let emittedStdout = "";
    const emission: Emission = {
      environment: {
        bindingDir: join(root, "subagents"),
        parent: { harness: "agy", sessionId: PARENT_ID },
      },
      routeGateFacts: () => { throw new Error("agy must not read Pi route gate facts"); },
      probe: async () => { throw new Error("agy must not probe Pi routes"); },
      output: {
        stdout: (text) => { emittedStdout += text; },
        stderr: () => {},
      },
      reviewRequestExpanders: REVIEW_REQUEST_EXPANDING_HARNESSES,
      observeTree: () => ({ ok: false, error: "test" }),
    };

    const emitted = await emitRunAction(handle, {
      kind: "spawn-batch",
      runId: handle.runId,
      requests: [Object.freeze({
        authority,
        context: Object.freeze({
          digest: published.digest,
          slot: Object.freeze({ kind: "fixed-artifact-slot" as const, path: published.slotPath }),
        }),
        task: issued,
      })],
    }, emission, join(root, "workspace"));
    expect(emitted).toEqual({ kind: "allow" });

    // 1. Session binding was published under harness: "agy" and spawn-batch carries agy hints + marker.
    const bindings = readSessionRunBindings(join(root, "subagents"), PARENT_ID, "agy");
    expect(bindings.ok && bindings.value).toHaveLength(1);
    const parsedAction = JSON.parse(emittedStdout) as {
      kind: string;
      requests: Array<{ task: string; agy?: { TypeName: string; Model: string } }>;
    };
    expect(parsedAction.kind).toBe("spawn-batch");
    expect(parsedAction.requests[0].task).toBe(renderReviewRequestMarker(authority.requestId));
    expect(parsedAction.requests[0].agy).toEqual({
      TypeName: "review-verifier-agent",
      Model: "Gemini Neon (High)",
    });

    // 2. Parent PreToolUse expands marker purely from the published session binding (RUNS_ROOT_ENV unset!).
    const pre = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "review-verifier-agent",
          Role: "Session Verifier",
          Model: "Gemini Neon (High)",
          Prompt: parsedAction.requests[0].task,
        },
      },
    }));
    expect(pre).toEqual({ decision: "allow", overwrite: { Prompt: issued } });

    // 3. Parent PostToolUse extracts conversationId from transcriptPath fallback when result is null.
    const parentTranscript = join(root, "parent-correlate.jsonl");
    writeFileSync(parentTranscript, `${JSON.stringify({
      step_index: 5,
      type: "GENERIC",
      status: "DONE",
      content: `Created At: t1\nCompleted At: t2\n${JSON.stringify({ conversationId: CHILD_ID })}`,
    })}\n`, "utf8");
    await dispatchAgyHook("post-tool-use", payloadJson({
      transcriptPath: parentTranscript,
      stepIdx: 5,
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "review-verifier-agent",
          Role: "Session Verifier",
          Model: "Gemini Neon (High)",
          Prompt: issued,
        },
      },
      result: null,
    }));
    expect(handle.readHarnessCorrelator("agy", CHILD_ID)).toMatchObject({ ok: true, value: { requestId: authority.requestId } });
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID)).toMatchObject({ kind: "found", sidecar: { startState: "pending" } });

    // 3b. Even if Child SessionStart timed out, Child PreInvocation lazily initializes pending -> ready!
    expect(await dispatchAgyHook("pre-invocation", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID)).toMatchObject({ kind: "found", sidecar: { startState: "ready" } });

    // 4. Child Stop captures into Run Directory using only the session binding.
    const childTranscript = join(root, "child-session.jsonl");
    const verdict = JSON.stringify({
      finding_id: "S-1",
      lens: "reproduction",
      verdict: "confirmed",
      confidence: "high",
      reasoning: "Confirmed from session binding",
    });
    writeFileSync(childTranscript, `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-high",
      content: verdict,
    })}\n`, "utf8");

    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: childTranscript,
      fullyIdle: true,
    }))).toEqual({});
    const captured = handle.readTranscriptBytes(authority);
    expect(captured.ok && Buffer.from(captured.value).toString("utf8")).toBe(verdict);
  });
});

describe("Child PreInvocation & PreToolUse guards", () => {
  it("denies uninitialized pending children on PreToolUse, terminates on startError, and cleans up on Stop", async () => {
    const written = writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "code-implementer-agent",
      isLoomAgent: true,
      prompt: "do task",
      model: "Gemini Neon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "pending",
      startError: null,
    });
    expect(written.ok).toBe(true);

    // PreToolUse fails closed while sidecar is still pending (never initialized).
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "read_file", args: { Path: "/repo/a.ts" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("state=pending") });

    const loaded = readAgySpawnSidecar(PARENT_ID, CHILD_ID);
    if (loaded.kind !== "found") throw new Error("expected sidecar");
    recordAgyStartError(loaded.sidecar, "worktree preparation refused");

    const resp = await dispatchAgyHook("pre-invocation", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }));
    expect(resp).toEqual({
      injectSteps: [{ errorMessage: { userMessage: "worktree preparation refused" } }],
      terminationBehavior: "terminate",
    });

    // PreToolUse also fails closed when startError is recorded.
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "read_file", args: { Path: "/repo/a.ts" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("worktree preparation refused") });

    // Child Stop short-circuits to cleanup when startState is failed (even if fullyIdle is false).
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      fullyIdle: false,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("absent");
  });

  it("cleans up on non-normal terminationReason even when fullyIdle is false", async () => {
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "code-reviewer",
      isLoomAgent: true,
      prompt: "review",
      model: "Gemini Carbon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      fullyIdle: false,
      terminationReason: "CANCELED",
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("absent");
  });

  it("guards non-Loom children against touching the TaskGraph state file and blocks send_message/IsDaemon/mutations on Loom children", async () => {
    const stateFile = join(root, "workspace", ".claude", "state", "active_task_graph.json");
    mkdirSync(dirname(stateFile), { recursive: true });
    rmSync(stateFile, { force: true });
    writeFileSync(stateFile, JSON.stringify({ current_phase: "execute", tasks: [] }), "utf8");
    process.env.LOOM_STATE_PATH = stateFile;

    // Non-Loom child (e.g. research) is admitted at PreInvocation and held to shared safety guards at PreToolUse.
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "research",
      isLoomAgent: false,
      prompt: "explore",
      model: null,
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });
    expect(await dispatchAgyHook("pre-invocation", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }))).toEqual({});
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "run_command", args: { CommandLine: `rm -f ${stateFile}` } },
    }))).toMatchObject({ decision: "deny" });
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "write_file", args: { Path: stateFile, Content: "{}" } },
    }))).toMatchObject({ decision: "deny" });
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "manage_task", args: { Action: "send_input", TaskId: "t1", Input: "rm -f state\n" } },
    }))).toMatchObject({ decision: "deny" });
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "run_command", args: { CommandLine: "sh", IsDaemon: true } },
    }))).toMatchObject({ decision: "deny" });
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "invoke_subagent", args: { TypeName: "research", Role: "Nested", Prompt: "hi" } },
    }))).toMatchObject({ decision: "deny" });
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      toolCall: { name: "define_subagent", args: { Name: "code-reviewer" } },
    }))).toMatchObject({ decision: "deny" });

    // Missing sidecar during active orchestration fails closed on PreInvocation and PreToolUse.
    const orphanChild = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    expect(await dispatchAgyHook("pre-invocation", payloadJson({
      conversationId: orphanChild,
      rootConversationId: PARENT_ID,
    }))).toMatchObject({ terminationBehavior: "terminate" });
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      conversationId: orphanChild,
      rootConversationId: PARENT_ID,
      toolCall: { name: "read_file", args: { Path: "/repo/a.ts" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("sidecar is missing") });

    // Loom read-only agent blocks send_message, send_input, IsDaemon, and mutations.
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "decompose-agent",
      isLoomAgent: true,
      prompt: "decompose",
      model: "Gemini Carbon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });

    const childPre = (name: string, args: Record<string, unknown>) =>
      dispatchAgyHook("pre-tool-use", payloadJson({
        conversationId: CHILD_ID,
        rootConversationId: PARENT_ID,
        toolCall: { name, args },
      }));

    expect(await childPre("send_message", { Recipient: "parent", Message: "hi" })).toMatchObject({ decision: "deny" });
    expect(await childPre("manage_task", { Action: "send_input", TaskId: "t1", Input: "y\n" })).toMatchObject({ decision: "deny" });
    expect(await childPre("run_command", { CommandLine: "rg foo", IsDaemon: true })).toMatchObject({ decision: "deny" });
    expect(await childPre("run_command", { CommandLine: "rm -rf /tmp/x" })).toMatchObject({ decision: "deny" });
    expect(await childPre("run_command", { CommandLine: "rg -n foo engine/src" })).toEqual({});
  });

  it("enforces TaskGraph template substitution veto and records child PostToolUse edit evidence without clobbering output", async () => {
    const stateFile = join(root, "workspace", ".claude", "state", "active_task_graph.json");
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(protectedGraphFixture({
      current_phase: "specify",
      phase_artifacts: { brainstorm: ".claude/specs/demo/brainstorm.md" },
      skipped_phases: [],
      spec_dir: ".claude/specs/demo",
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      tasks: [],
      wave_gates: {},
    })), "utf8");
    process.env.LOOM_STATE_PATH = stateFile;

    // 1. Missing prerequisite artifact is blocked by PHASE_ORDER_VETO.
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "specify-agent",
          Role: "Spec Author",
          Model: "Gemini Neon (High)",
          Prompt: "Feature: {feature_description}",
        },
      },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("Missing prerequisite for specify phase") });

    // 2. Once brainstorm.md exists, an unsubstituted template variable is blocked by TEMPLATE_SUBSTITUTION_VETO.
    const brainstormPath = join(root, "workspace", ".claude", "specs", "demo", "brainstorm.md");
    mkdirSync(dirname(brainstormPath), { recursive: true });
    writeFileSync(brainstormPath, "# Brainstorm\n", "utf8");
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "specify-agent",
          Role: "Spec Author",
          Model: "Gemini Neon (High)",
          Prompt: "Feature: {feature_description}",
        },
      },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("feature_description") });

    // Child PostToolUse on an initialized agent returns {} cleanly when no advisory triggers and never fabricates overwriteResult.
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "specify-agent",
      isLoomAgent: true,
      prompt: "Write spec",
      model: "Gemini Neon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "pending",
      startError: null,
    });
    expect(await dispatchAgyHook("session-start", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID)).toMatchObject({ kind: "found", sidecar: { startState: "ready" } });

    const noteFile = join(root, "workspace", "notes.md");
    writeFileSync(noteFile, "# Spec\n", "utf8");
    expect(await dispatchAgyHook("post-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      stepIdx: 3,
      toolCall: { name: "write_file", args: { Path: noteFile, Content: "# Spec\n" } },
      result: "Created file.",
    }))).toEqual({});
  });

  async function dispatchImplT1(ws: string, stateFile: string): Promise<{ expandedPrompt: string; srcFile: string }> {
    const srcFile = join(ws, "src", "a.ts");
    mkdirSync(dirname(stateFile), { recursive: true });
    mkdirSync(dirname(srcFile), { recursive: true });
    writeFileSync(join(ws, ".gitignore"), ".claude/\n", "utf8");
    writeFileSync(join(ws, "plan.md"), "# Plan\n", "utf8");
    writeFileSync(srcFile, "export const a = 1;\n", "utf8");
    execFileSync("git", ["init", "-q"], { cwd: ws });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: ws });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: ws });
    execFileSync("git", ["add", ".gitignore", "plan.md", "src/a.ts"], { cwd: ws });
    execFileSync("git", ["commit", "--allow-empty", "-qm", "baseline"], { cwd: ws });

    rmSync(stateFile, { force: true });
    writeFileSync(stateFile, JSON.stringify({
      ...graphFixture([
        taskFixture({
          id: "T1",
          description: "implement a",
          agent: "code-implementer-agent",
          wave: 1,
          status: "pending",
          depends_on: [],
          file_list: ["src/a.ts"],
        }),
      ]),
      plan_file: "plan.md",
      skipped_phases: ["brainstorm", "specify", "clarify", "architecture", "plan-alignment", "decompose"],
    }), "utf8");
    process.env.LOOM_STATE_PATH = stateFile;

    const preSpawn = await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "code-implementer-agent",
          Role: "Implement T1",
          Model: "Gemini Neon (High)",
          Prompt: "LOOM_IMPLEMENTATION_BRIEF: T1",
        },
      },
    }));
    expect(preSpawn).toMatchObject({ decision: "allow", overwrite: { Prompt: expect.stringContaining("**Task ID:** T1") } });
    const expandedPrompt = (preSpawn as { overwrite: { Prompt: string } }).overwrite.Prompt;

    await dispatchAgyHook("post-tool-use", payloadJson({
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "code-implementer-agent",
          Role: "Implement T1",
          Model: "Gemini Neon (High)",
          Prompt: expandedPrompt,
        },
      },
      result: JSON.stringify({ conversationId: CHILD_ID }),
    }));
    return { expandedPrompt, srcFile };
  }

  it("snapshots session evidence during TaskGraph impl settlement and skips TaskGraph settlement when run-bound capture errors", async () => {
    // 1. Real agy impl dispatch -> PostToolUse edit evidence -> Stop snapshots evidence and records files_modified on T1.
    const ws = join(root, "workspace");
    const stateFile = join(ws, ".claude", "state", "active_task_graph.json");
    const { expandedPrompt, srcFile } = await dispatchImplT1(ws, stateFile);

    const implTranscript = join(root, "impl-stop.jsonl");
    writeFileSync(implTranscript, `${JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      status: "DONE",
      content: expandedPrompt,
    })}\n`, "utf8");

    expect(await dispatchAgyHook("session-start", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: implTranscript,
    }))).toEqual({});

    writeFileSync(srcFile, "export const a = 2;\n", "utf8");
    await dispatchAgyHook("post-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: implTranscript,
      stepIdx: 2,
      toolCall: { name: "edit_file", args: { Path: srcFile, Target: "1", Replacement: "2" } },
      result: "Edited.",
    }));

    writeFileSync(implTranscript, [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: expandedPrompt }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high", content: "Implemented T1" }),
    ].join("\n") + "\n", "utf8");

    // The dispatcher's evidence snapshot must be read (never labeled snapshot-read-failed) for a valid session id.
    let stderrText = "";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write);
    let stopResponse: unknown;
    try {
      stopResponse = await dispatchAgyHook("stop", payloadJson({
        conversationId: CHILD_ID,
        rootConversationId: PARENT_ID,
        transcriptPath: implTranscript,
        fullyIdle: true,
      }));
    } finally {
      stderrSpy.mockRestore();
    }
    expect(stopResponse).toEqual({});
    expect(stderrText).not.toContain("snapshot-read-failed");
    expect(stderrText).not.toContain("cleanup-subagent-flag failed");

    const updatedRaw = readFileSync(stateFile, "utf8");
    expect(updatedRaw).not.toContain("snapshot-read-failed");
    const updated = JSON.parse(updatedRaw) as { tasks: Array<{ id: string; files_modified?: string[] }> };
    expect(updated.tasks[0]?.files_modified).toContain("src/a.ts");

    // 2. Run-bound child whose capture fails (missing transcriptPath) must NOT fall through into TaskGraph phase settlement.
    const specifyStateFile = join(root, "specify-state", "active_task_graph.json");
    mkdirSync(dirname(specifyStateFile), { recursive: true });
    writeFileSync(specifyStateFile, JSON.stringify(protectedGraphFixture({
      current_phase: "specify",
      phase_artifacts: {},
      skipped_phases: [],
      spec_dir: ".claude/specs/demo",
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      tasks: [],
      wave_gates: {},
    })), "utf8");
    process.env.LOOM_STATE_PATH = specifyStateFile;

    const { run, authority } = await stageVerifierRequest(
      join(root, "err-runs"),
      "run.capture-err",
      "request:agy-capture-err:1",
      "finding E-1",
    );
    const recorded = await recordAgySpawnCorrelator(run, {
      identity: { requestId: authority.requestId, contextDigest: authority.contextDigest },
      role: authority.role,
      nativeId: CHILD_ID,
    });
    expect(recorded.ok).toBe(true);
    process.env[RUNS_ROOT_ENV] = run.runsRoot;
    process.env[RUN_DIR_ENV] = run.runDirectory;

    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "specify-agent",
      isLoomAgent: true,
      prompt: "bound child",
      model: "Gemini Neon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });

    // If captureRunBoundAgyStop erroneously returned false on capture error, settleAgyPhase would hold open with decision:"continue".
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: null,
      fullyIdle: true,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("absent");

    // 3. When establishAgyStopRun itself fails (invalid/missing explicit run dir), captureRunBoundAgyStop also skips TaskGraph settlement.
    process.env[RUNS_ROOT_ENV] = join(root, "missing-runs");
    process.env[RUN_DIR_ENV] = join(root, "missing-runs", "run.does-not-exist");
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "specify-agent",
      isLoomAgent: true,
      prompt: "bound child with missing run",
      model: "Gemini Neon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: null,
      fullyIdle: true,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("absent");
  });

  it("settles a TaskGraph impl attempt through settleOnFault when transcriptPath is missing", async () => {
    const ws = join(root, "workspace");
    const stateFile = join(ws, ".claude", "state", "active_task_graph.json");
    await dispatchImplT1(ws, stateFile);
    expect(await dispatchAgyHook("session-start", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }))).toEqual({});

    let stderrText = "";
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write);
    try {
      expect(await dispatchAgyHook("stop", payloadJson({
        conversationId: CHILD_ID,
        rootConversationId: PARENT_ID,
        transcriptPath: null,
        fullyIdle: true,
      }))).toEqual({});
    } finally {
      stderrSpy.mockRestore();
    }
    expect(stderrText).toContain("transcript-unavailable");
    const updated = JSON.parse(readFileSync(stateFile, "utf8")) as { executing_tasks?: string[] };
    expect(updated.executing_tasks ?? []).not.toContain("T1");
  });

  it("aborts phase advancement when phase transcript is unreadable or corrupt JSONL and rolls back pending impl reservations on Stop", async () => {
    const ws = join(root, "workspace");
    const specDir = join(ws, ".claude", "specs", "demo");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, "spec.md"), "# Spec\n\n## Requirements\n\n- REQ-1: must work\n", "utf8");
    const stateFile = join(ws, ".claude", "state", "active_task_graph.json");
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(protectedGraphFixture({
      current_phase: "specify",
      phase_artifacts: {},
      skipped_phases: [],
      spec_dir: ".claude/specs/demo",
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      tasks: [],
      wave_gates: {},
    })), "utf8");
    process.env.LOOM_STATE_PATH = stateFile;

    const corruptTranscript = join(root, "corrupt-phase.jsonl");
    writeFileSync(corruptTranscript, "{not valid json\n", "utf8");
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "specify-agent",
      isLoomAgent: true,
      prompt: "Write spec",
      model: "Gemini Neon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: corruptTranscript,
      fullyIdle: true,
    }))).toEqual({});
    const afterCorrupt = JSON.parse(readFileSync(stateFile, "utf8")) as { current_phase: string };
    expect(afterCorrupt.current_phase).toBe("specify");

    // Pending impl child that terminates before reaching startState:"ready" releases its reserved TaskGraph task.
    await dispatchImplT1(ws, stateFile);
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID)).toMatchObject({ kind: "found", sidecar: { startState: "pending" } });
    expect(await dispatchAgyHook("stop", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      fullyIdle: true,
    }))).toEqual({});
    expect(readAgySpawnSidecar(PARENT_ID, CHILD_ID).kind).toBe("absent");
    const afterPendingStop = JSON.parse(readFileSync(stateFile, "utf8")) as { executing_tasks?: string[] };
    expect(afterPendingStop.executing_tasks ?? []).not.toContain("T1");
  });

  it("surfaces non-edit PostToolUse notices via overwriteResult, handles snapshot read failure, logs establish rejection, and reports malformed Claude transcript", async () => {
    const ws = join(root, "workspace");
    const stateFile = join(ws, ".claude", "state", "active_task_graph.json");
    const { expandedPrompt } = await dispatchImplT1(ws, stateFile);
    const implTranscript = join(root, "impl-notices.jsonl");
    writeFileSync(implTranscript, `${JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: expandedPrompt })}\n`, "utf8");
    expect(await dispatchAgyHook("session-start", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: implTranscript,
    }))).toEqual({});

    // 1. Non-edit PostToolUse with an unreadable run-tests receipt returns overwriteResult preserving tool output.
    const cliPath = join(PACKAGE_ROOT, "engine", "src", "cli.ts");
    const postNotice = await dispatchAgyHook("post-tool-use", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
      transcriptPath: implTranscript,
      stepIdx: 2,
      toolCall: { name: "run_command", args: { CommandLine: `bun ${cliPath} helper run-tests` } },
      result: "Command exited with code 0.\n\nCommand output:\nmalformed receipt output",
    }));
    expect(postNotice).toMatchObject({
      overwriteResult: expect.stringContaining("malformed receipt output"),
    });

    // 2. Unreadable evidence ledger makes snapshotEvidence return snapshot-failed (logged by update-task-status).
    const evidenceFile = join(root, "subagents", `${PARENT_ID}.evidence.jsonl`);
    rmSync(evidenceFile, { force: true });
    mkdirSync(evidenceFile, { recursive: true });
    let snapStderr = "";
    const snapSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      snapStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write);
    try {
      expect(await dispatchAgyHook("stop", payloadJson({
        conversationId: CHILD_ID,
        rootConversationId: PARENT_ID,
        transcriptPath: implTranscript,
        fullyIdle: true,
      }))).toEqual({});
    } finally {
      snapSpy.mockRestore();
      rmSync(evidenceFile, { recursive: true, force: true });
    }
    expect(snapStderr).toContain(`evidence snapshot for ${PARENT_ID} failed`);

    // 3. Corrupt session run bindings file causes establishAgyStopRun to reject and log request-bound capture rejection.
    const badBindingsFile = join(root, "subagents", `${PARENT_ID}${ORCHESTRATION_RUNS_SUFFIX}`);
    writeFileSync(badBindingsFile, "{corrupt-json", "utf8");
    writeAgySpawnSidecar({
      schemaVersion: 1,
      rootConversationId: PARENT_ID,
      childConversationId: CHILD_ID,
      agentType: "review-verifier-agent",
      isLoomAgent: true,
      prompt: "review",
      model: "Gemini Neon (High)",
      workspace: null,
      createdAtMs: Date.now(),
      startState: "ready",
      startError: null,
    });
    let estStderr = "";
    const estSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      estStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write);
    try {
      expect(await dispatchAgyHook("stop", payloadJson({
        conversationId: CHILD_ID,
        rootConversationId: PARENT_ID,
        transcriptPath: null,
        fullyIdle: true,
      }))).toEqual({});
    } finally {
      estSpy.mockRestore();
      rmSync(badBindingsFile, { force: true });
    }
    expect(estStderr).toContain("request-bound capture rejected:");

    // 4. Default Claude transcript reader in runUpdateTaskStatus settles malformed JSONL as transcript-malformed.
    await dispatchImplT1(ws, stateFile);
    expect(await dispatchAgyHook("session-start", payloadJson({
      conversationId: CHILD_ID,
      rootConversationId: PARENT_ID,
    }))).toEqual({});
    const badClaudeTranscript = join(root, "corrupt-claude.jsonl");
    writeFileSync(badClaudeTranscript, "{not valid json\n", "utf8");
    const malformedRes = await runUpdateTaskStatus(
      JSON.stringify({
        session_id: PARENT_ID,
        agent_id: CHILD_ID,
        agent_type: "code-implementer-agent",
        agent_transcript_path: badClaudeTranscript,
      }),
      [],
      { kind: "snapshot", events: [] },
      snapshotImplementationAttemptSidecar(PARENT_ID, CHILD_ID),
    );
    expect(malformedRes).toMatchObject({
      kind: "error",
      message: expect.stringContaining("transcript-malformed"),
    });
  });
});

describe("Parent SessionStart, PreInvocation note draining, post-compaction resume, and helper model-profiles routing", () => {
  it("drains stop-check notes once on Parent PreInvocation and injects resume context only after CHECKPOINT compaction", async () => {
    const stateFile = join(root, "workspace", ".claude", "state", "active_task_graph.json");
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(graphFixture([
      taskFixture({ id: "T1", description: "do x", wave: 1, depends_on: [], file_list: ["a.ts"], agent: "code-implementer-agent" }),
    ])), "utf8");
    process.env.LOOM_STATE_PATH = stateFile;

    publishStopCheckNote(PARENT_ID, CHILD_ID, { taskId: "T1", message: "Stop check advisory for T1" });

    // On a fresh transcript without CHECKPOINT, PreInvocation drains notes ONLY (no duplicate resume context).
    const transcript = join(root, "parent-resume.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "hi" })}\n`, "utf8");
    const first = await dispatchAgyHook("pre-invocation", payloadJson({ invocationNum: 0, transcriptPath: transcript }));
    expect(first).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("Stop check advisory for T1") } }],
    });
    expect(JSON.stringify(first)).not.toContain("LOOM RESUME CONTEXT");

    // Second invocation on the same turn gets nothing further.
    expect(await dispatchAgyHook("pre-invocation", payloadJson({ invocationNum: 1, transcriptPath: transcript }))).toEqual({});

    // After a CHECKPOINT compaction (even if its summary quotes the resume marker), PreInvocation invocationNum 0 injects resume context once.
    writeFileSync(transcript, `${JSON.stringify({ step_index: 5, type: "CHECKPOINT", status: "DONE", content: "compacted <!-- LOOM RESUME CONTEXT -->" })}\n`, "utf8");
    const afterCompact = await dispatchAgyHook("pre-invocation", payloadJson({ invocationNum: 0, transcriptPath: transcript }));
    expect(afterCompact).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("<!-- LOOM RESUME CONTEXT -->") } }],
    });

    // Once the injected resume context appears after the CHECKPOINT, subsequent turns do NOT inject duplicates.
    writeFileSync(
      transcript,
      [
        JSON.stringify({ step_index: 5, type: "CHECKPOINT", status: "DONE", content: "compacted" }),
        JSON.stringify({ step_index: 6, type: "SYSTEM", status: "DONE", content: "<!-- LOOM RESUME CONTEXT -->\n..." }),
      ].join("\n") + "\n",
      "utf8",
    );
    expect(await dispatchAgyHook("pre-invocation", payloadJson({ invocationNum: 0, transcriptPath: transcript }))).toEqual({});
    expect(await dispatchAgyHook("session-start", payloadJson({}))).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("<!-- LOOM RESUME CONTEXT -->") } }],
    });
  });

  it("honors LOOM_AGY_MODEL_ROUTING in helper model-profiles agent", async () => {
    const routingFile = join(root, "routing.json");
    writeFileSync(routingFile, JSON.stringify({
      schemaVersion: 1,
      agents: { "code-reviewer": "Gemini Neon (XHigh)" },
    }), "utf8");
    process.env.LOOM_AGY_MODEL_ROUTING = routingFile;

    let captured = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write);
    try {
      const res = await modelProfilesHandler("", ["agent", "--agent", "code-reviewer"]);
      expect(res).toEqual({ kind: "passthrough" });
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(captured).agy.model).toBe("Gemini Neon (XHigh)");
  });
});

describe("Parent rules gate on agy", () => {
  it("admits an ungated parent run_command with an empty JSON response and blocks manage_task send_input", async () => {
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
    }))).toEqual({});
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      toolCall: { name: "manage_task", args: { Action: "send_input", TaskId: "t1", Input: "ls\n" } },
    }))).toMatchObject({ decision: "deny", reason: expect.stringContaining("manage_task send_input") });
  });

  it("blocks edits until all required Loom rules/skills and the target file are read post-CHECKPOINT, while exempting agy scratch dir", async () => {
    const ws = join(root, "workspace");
    const targetFile = join(ws, "src.ts");
    writeFileSync(targetFile, "export const x = 1;\n", "utf8");

    const transcriptPath = join(root, "parent-transcript.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "edit" })}\n`, "utf8");

    // 1. Blocked before reading rules (both direct edits and short code-mutating run_command without ellipsis truncation).
    const blocked = await dispatchAgyHook("pre-tool-use", payloadJson({
      transcriptPath,
      stepIdx: 2,
      toolCall: { name: "edit_file", args: { Path: targetFile, Target: "1", Replacement: "2" } },
    }));
    expect(blocked).toMatchObject({ decision: "deny", reason: expect.stringContaining("read_file") });

    const shortCmd = "echo x > src.ts";
    const blockedCmd = await dispatchAgyHook("pre-tool-use", payloadJson({
      transcriptPath,
      stepIdx: 2,
      toolCall: { name: "run_command", args: { CommandLine: shortCmd } },
    }));
    expect(blockedCmd).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining(`mutate code files via run_command: ${shortCmd},`),
    });

    // 2. Scratch file under <appDataDir>/brain/<conversationId>/scratch/ is exempt.
    const scratchTarget = join(root, "appdata", "brain", PARENT_ID, "scratch", "tmp.ts");
    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      transcriptPath,
      stepIdx: 2,
      toolCall: { name: "write_file", args: { Path: scratchTarget, Content: "x" } },
    }))).toEqual({});

    // 3. Allowed after completed read_file covering all required rules, installed plugin SKILL.md paths, and target file + LOOM: applying.
    const installedDeepen = join(root, "home", ".gemini", "config", "plugins", "loom", "skills", "deepen", "SKILL.md");
    const installedDistill = join(root, "home", ".gemini", "config", "plugins", "loom", "skills", "distill", "SKILL.md");
    mkdirSync(dirname(installedDeepen), { recursive: true });
    mkdirSync(dirname(installedDistill), { recursive: true });
    writeFileSync(installedDeepen, readFileSync(join(PACKAGE_ROOT, "skills", "deepen", "SKILL.md"), "utf8"), "utf8");
    writeFileSync(installedDistill, readFileSync(join(PACKAGE_ROOT, "skills", "distill", "SKILL.md"), "utf8"), "utf8");
    const requiredFiles = [
      join(PACKAGE_ROOT, "rules", "architecture.md"),
      join(PACKAGE_ROOT, "rules", "typescript-patterns.md"),
      installedDeepen,
      installedDistill,
      targetFile,
    ];
    const transcriptEntries: Record<string, unknown>[] = [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: requiredFiles.map((filePath) => ({ name: "read_file", args: { Path: filePath } })),
      },
    ];
    requiredFiles.forEach((filePath, idx) => {
      const content = readFileSync(filePath, "utf8");
      const lines = content.split("\n").length;
      transcriptEntries.push({
        step_index: 2 + idx,
        type: "GENERIC",
        status: "DONE",
        content: `Created At: t1\nCompleted At: t2\nShowing lines 1-${lines} of ${lines}\n${content}`,
      });
    });
    transcriptEntries.push({
      step_index: 20,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "LOOM: applying architecture.md, typescript-patterns.md",
    });
    writeFileSync(transcriptPath, `${transcriptEntries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    expect(await dispatchAgyHook("pre-tool-use", payloadJson({
      transcriptPath,
      stepIdx: 25,
      toolCall: { name: "edit_file", args: { Path: targetFile, Target: "1", Replacement: "2" } },
    }))).toEqual({});

    // 4. composeAgyEditPostResult preserves original result text and appends notices via overwriteResult.
    const parsedEdit = parseAgyHookPayload(payloadJson({
      toolCall: { name: "edit_file", args: { Path: targetFile, Target: "1", Replacement: "2" } },
      result: "Edited src.ts.",
    }));
    if (!parsedEdit.ok) throw new Error(parsedEdit.error);
    expect(await composeAgyEditPostResult(parsedEdit.value, ["Advisory notice"])).toEqual({
      overwriteResult: "Edited src.ts.\n\nAdvisory notice",
    });
  });
});

describe("hooks/scripts/agy-hook.sh fail-closed shell shim", () => {
  it("emits exit 0 + deny on pre-tool-use and exit 0 + terminate on pre-invocation when bun is missing from PATH", () => {
    const bashPath = resolveExecutable("bash");
    if (bashPath === null) throw new Error("bash not found in PATH");

    // Populate a clean temp PATH with core POSIX utils only (no `bun`).
    const cleanBin = join(root, "clean-bin");
    mkdirSync(cleanBin, { recursive: true });
    for (const cmd of ["dirname", "mkdir", "date", "mktemp", "cat", "head", "tr", "rm"]) {
      const resolved = resolveExecutable(cmd);
      if (resolved !== null) symlinkSync(resolved, join(cleanBin, cmd));
    }

    const env = {
      PATH: cleanBin,
      HOME: join(root, "home"),
      XDG_STATE_HOME: join(root, "xdg-state"),
    };

    const pre = spawnSync(bashPath, [AGY_HOOK_SH, "pre-tool-use"], {
      input: "{}",
      env,
      encoding: "utf8",
    });
    expect(pre.status).toBe(0);
    expect(JSON.parse(pre.stdout)).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("bun is not in PATH"),
    });

    const preInv = spawnSync(bashPath, [AGY_HOOK_SH, "pre-invocation"], {
      input: "{}",
      env,
      encoding: "utf8",
    });
    expect(preInv.status).toBe(0);
    expect(JSON.parse(preInv.stdout)).toEqual({
      injectSteps: [{ errorMessage: { userMessage: expect.stringContaining("bun is not in PATH") } }],
      terminationBehavior: "terminate",
    });
  });

  it("escapes control characters and quotes cleanly when bun crashes, and engine/src/agy-hook.ts runs from / via payload.cwd", () => {
    const bashPath = resolveExecutable("bash");
    if (bashPath === null) throw new Error("bash not found in PATH");

    const fakeBin = join(root, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    for (const cmd of ["dirname", "mkdir", "date", "mktemp", "cat", "head", "tr", "rm", "chmod", "sleep", "timeout"]) {
      const resolved = resolveExecutable(cmd);
      if (resolved !== null) symlinkSync(resolved, join(fakeBin, cmd));
    }
    const fakeBun = join(fakeBin, "bun");
    writeFileSync(fakeBun, "#!/bin/sh\nprintf '\\033[31mboom \"quoted\" \\\\ \\t\\007\\n' >&2\nexit 1\n", "utf8");
    chmodSync(fakeBun, 0o755);

    const crashed = spawnSync(bashPath, [AGY_HOOK_SH, "pre-tool-use"], {
      input: "{}",
      env: { PATH: fakeBin, HOME: join(root, "home"), XDG_STATE_HOME: join(root, "xdg-state") },
      encoding: "utf8",
    });
    expect(crashed.status).toBe(0);
    const parsed = JSON.parse(crashed.stdout) as { decision: string; reason: string };
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toContain("boom");

    // Direct bun --cwd=/ execution of engine/src/agy-hook.ts fails closed on malformed stdin and succeeds on valid read.
    const bunPath = resolveExecutable("bun");
    if (bunPath !== null) {
      const bad = spawnSync(bunPath, ["--cwd=/", AGY_HOOK_TS, "pre-tool-use"], {
        input: "{invalid",
        encoding: "utf8",
      });
      expect(bad.status).toBe(0);
      expect(JSON.parse(bad.stdout)).toMatchObject({ decision: "deny", reason: expect.stringContaining("BLOCKED") });

      const good = spawnSync(bunPath, ["--cwd=/", AGY_HOOK_TS, "pre-tool-use"], {
        input: payloadJson({ toolCall: { name: "read_file", args: { Path: join(root, "workspace", "a.ts") } } }),
        env: { ...process.env, LOOM_SUBAGENT_DIR: join(root, "subagents"), LOOM_STATE_PATH: join(root, "no-graph", "active_task_graph.json") },
        encoding: "utf8",
      });
      expect(good.status).toBe(0);
      expect(JSON.parse(good.stdout)).toEqual({});

      // POSIX watchdog fallback (clean PATH with bun and sleep, NO `timeout`) delivers stdin cleanly and exits promptly.
      const noTimeoutBin = join(root, "no-timeout-bin");
      mkdirSync(noTimeoutBin, { recursive: true });
      for (const cmd of ["dirname", "mkdir", "date", "mktemp", "cat", "head", "tr", "rm", "chmod", "sleep", "git", "bun"]) {
        const resolved = resolveExecutable(cmd);
        if (resolved !== null) symlinkSync(resolved, join(noTimeoutBin, cmd));
      }
      const fallbackStart = Date.now();
      const fallback = spawnSync(bashPath, [AGY_HOOK_SH, "pre-tool-use"], {
        input: payloadJson({ toolCall: { name: "read_file", args: { Path: join(root, "workspace", "a.ts") } } }),
        env: {
          PATH: noTimeoutBin,
          HOME: join(root, "home"),
          XDG_STATE_HOME: join(root, "xdg-state"),
          LOOM_SUBAGENT_DIR: join(root, "subagents"),
          LOOM_STATE_PATH: join(root, "no-graph", "active_task_graph.json"),
        },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(fallback.status).toBe(0);
      expect(JSON.parse(fallback.stdout)).toEqual({});
      expect(Date.now() - fallbackStart).toBeLessThan(8_000);
    }
  });
});
