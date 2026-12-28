/**
 * Claude Code expansion of the `LOOM_REVIEW_REQUEST` marker (loom#258 slice 4).
 *
 * The orchestrator spawns a run-issued review request with the one-line
 * marker the façade printed; every PreToolUse spawn hook expands it through
 * the one shared spawn-marker composition (`expandSpawnMarkers`), so every
 * veto, the duplicate-spawn check and the reservation judge the recomposed
 * text, and `validate-task-execution` rewrites the call so the child receives
 * it. These suites drive the real hooks against real run directories and
 * session bindings: each refusal kind, the rewrite, a licensed retry, every
 * `SPAWN_VETOES` entry, the PostToolUse correlator, the shim, and one end to
 * end path from emission to the capture matcher.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANSWER_FORMATS, withAnswerFormat } from "../../../src/core/answer-formats";
import type { AgentRequestAuthority, RequestId } from "../../../src/core/orchestration-contract";
import { expectedSpawnModel } from "../../../src/core/model-profiles";
import {
  renderReviewRequestMarker,
  REVIEW_REQUEST_EXPANDING_HARNESSES,
  REVIEW_REQUEST_MARKER,
} from "../../../src/core/review-request-marker";
import {
  describeReviewRequestRefusal,
  expandReviewRequest,
  renderExtractionOnlyTask,
  type ReviewRequestExpansion,
  type ReviewRequestRefusal,
} from "../../../src/handlers/helpers/programs";
import { appendRefutationRejection } from "../../../src/handlers/helpers/programs/refutation-requests";
import { publishReviewInitialBatch } from "../../../src/handlers/helpers/programs/request-publication";
import { emitRunAction, type Emission } from "../../../src/handlers/helpers/orchestration";
import type { FacadeAction } from "../../../src/handlers/helpers/programs/program-result";
import { recordClaudeSpawnCorrelation } from "../../../src/handlers/post-tool-use/record-orchestration-spawn";
import type { SpawnVetoEntry } from "../../../src/handlers/pre-tool-use/spawn-veto-entry";
import {
  expandSpawnMarkers,
  SPAWN_MARKER_EXPANDERS,
  spawnVetoRoute,
  type SpawnMarkerExpanders,
} from "../../../src/handlers/pre-tool-use/spawn-markers";
import validateTaskExecution, { createValidateTaskExecutionHandler } from "../../../src/handlers/pre-tool-use/validate-task-execution";
import { establishClaudeStopRun } from "../../../src/handlers/subagent-stop/capture-orchestration-result";
import { claudeRequestRunSources, claudeRunContext } from "../../../src/orchestration/claude-run-authority";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../../src/orchestration/harness-capture-runtime";
import { openRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import {
  ORCHESTRATION_RUNS_SUFFIX,
  registerSessionRunBinding,
  type RunLocation,
} from "../../../src/orchestration/session-run-bindings";
import { resolveEmissionEnvironment } from "../../../src/utils/emission-environment";
import { extractTaskId } from "../../../src/utils/extract-task-id";
import { preToolUseRewriteResult, type HookHandler, type HookResult, type PreToolUseInput, type SubagentStopInput } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { catalogAuthority } from "../../fixtures/reviewer-request";
import { EMPTY_TREE, parentAnnouncement } from "../../fixtures/facade-parent";
import { stageReviewRequestRun, wiredSpawnVetoRoutes, writeWaveTwoGraph } from "../../fixtures/spawn-marker-fixtures";
import { whileOrchestrating } from "../../fixtures/orchestration-armed";
import {
  issueWaveBatchFixture,
  packetOf,
  reviewedTaskFixture,
  reviewGraphFixture,
  waveRegistrationFixture,
} from "../../fixtures/wave-review-issuance";

const SESSION = "5f0c3a1e-2b4d-4c6e-8f10-123456789abc";
const RUN = "run.claude-review-request";
const VERIFIER = "review-verifier-agent";
const ENV_KEYS = [RUNS_ROOT_ENV, RUN_DIR_ENV, "LOOM_SUBAGENT_DIR", "LOOM_STATE_PATH", "CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR"] as const;

let base: string;
let bindingDirectory: string;
let previousEnv: readonly (readonly [string, string | undefined])[];

beforeEach(() => {
  base = canonicalTempDir("loom-claude-review-request-");
  bindingDirectory = join(base, "subagents");
  mkdirSync(bindingDirectory);
  previousEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  delete process.env[RUNS_ROOT_ENV];
  delete process.env[RUN_DIR_ENV];
  process.env.LOOM_SUBAGENT_DIR = bindingDirectory;
  // No TaskGraph unless a case writes one: a standalone review spawns outside orchestration.
  process.env.LOOM_STATE_PATH = join(base, "no-graph", "active_task_graph.json");
});

afterEach(() => {
  for (const [key, prior] of previousEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  rmSync(base, { recursive: true, force: true });
});

/** A Refutation Panel verifier request: its render reads no packet, so a run
 *  needs only its registration and the reservation. */
const verifier = (requestId = "request:panel-verifier:1"): AgentRequestAuthority =>
  catalogAuthority({ role: VERIFIER, program: "refutation-panel", requestId, runId: RUN });

type StagedRun = Readonly<{ run: RunLocation; handle: RunDirHandle }>;

/** A registered run in its own runs root, reserving `requests`. */
async function stagedRun(name: string, ...requests: readonly AgentRequestAuthority[]): Promise<StagedRun> {
  const runsRoot = join(base, `runs-${name}`);
  mkdirSync(runsRoot);
  return stageReviewRequestRun(runsRoot, RUN, requests);
}

/** Publish this session's binding of `run`, listing `requestIds`, as the façade does at emission. */
async function bind(run: RunLocation, requestIds: readonly string[], runId = RUN): Promise<void> {
  const registered = await registerSessionRunBinding(bindingDirectory, SESSION, {
    runId, runsRoot: run.runsRoot, runDirectory: run.runDirectory, requestIds, resultDigest: null,
  }, "claude-code");
  if (!registered.ok) throw new Error(registered.message);
}

/** A run bound to this session, reserving and listing `requests`. */
async function boundRun(name: string, ...requests: readonly AgentRequestAuthority[]): Promise<StagedRun> {
  const staged = await stagedRun(name, ...requests);
  await bind(staged.run, requests.map(({ requestId }) => requestId));
  return staged;
}

/** The model the agent's LLM Profile binds on Claude Code, which `validate-agent-model` requires. */
const claudeModel = (agent: string): string => {
  const model = expectedSpawnModel(agent, "claude-code");
  if (!model.ok) throw new Error(`no Claude Code model for ${agent}`);
  return model.value;
};

const spawnInput = (prompt: string, agent = VERIFIER): PreToolUseInput => ({
  session_id: SESSION,
  tool_name: "Agent",
  tool_input: { subagent_type: `loom:${agent}`, model: claudeModel(agent), description: "verify", prompt },
});
const stdinOf = (prompt: string, agent = VERIFIER): string => JSON.stringify(spawnInput(prompt, agent));

/** A veto that records the payload it judged and admits it. */
function recordingVeto(): Readonly<{ seen: string[]; veto: SpawnVetoEntry }> {
  const seen: string[] = [];
  const handler: HookHandler = async (stdin) => { seen.push(stdin); return { kind: "allow" }; };
  return { seen, veto: { name: "record", judges: "expanded-prompt", handler } };
}
const promptOf = (stdin: string): unknown => (JSON.parse(stdin) as PreToolUseInput).tool_input.prompt;

/** The text the engine issued for `request` in `staged`'s run, recomposed exactly as the issuing function does. */
const issuedText = ({ handle }: StagedRun, request: AgentRequestAuthority): string =>
  renderExtractionOnlyTask({ handle, authority: request }).task;

/** The refusal `expandReviewRequest` gives `prompt` under this session, as the hook sees it. */
async function refusalOf(prompt: string, agent = VERIFIER): Promise<ReviewRequestRefusal> {
  const expansion = await expandReviewRequest({
    task: prompt, agent: `loom:${agent}`, harness: "claude-code", ...claudeRequestRunSources(claudeRunContext(SESSION)),
  });
  if (expansion.kind !== "refused") throw new Error(`expected a refusal, got ${expansion.kind}`);
  return expansion.refusal;
}

describe("validate-task-execution expands a review request marker", () => {
  it("runs every veto on the recomposed text and rewrites the admitted call to carry it", async () => {
    const request = verifier();
    const staged = await boundRun("rewrite", request);
    const { seen, veto } = recordingVeto();

    const result = await createValidateTaskExecutionHandler([veto])(stdinOf(renderReviewRequestMarker(request.requestId)), []);

    const text = issuedText(staged, request);
    expect(result).toEqual(preToolUseRewriteResult({ ...spawnInput(text).tool_input }));
    expect(seen.map(promptOf)).toEqual([text]);
  });

  it("hands the template veto the request as the parent wrote it, and every other veto the recomposed text", async () => {
    const request = verifier();
    const staged = await boundRun("payloads", request);
    const marker = renderReviewRequestMarker(request.requestId);
    const seen: (readonly [string, unknown])[] = [];
    const veto = (judges: SpawnVetoEntry["judges"]): SpawnVetoEntry => ({
      name: judges, judges, handler: async (stdin) => { seen.push([judges, promptOf(stdin)]); return { kind: "allow" }; },
    });

    await createValidateTaskExecutionHandler([veto("spawn-request"), veto("expanded-prompt")])(stdinOf(marker), []);

    expect(seen).toEqual([["spawn-request", marker], ["expanded-prompt", issuedText(staged, request)]]);
  });

  it("expands a licensed attempt-2 retry with the appendix its durable rejection record words", async () => {
    const retry = { ...verifier(), attempt: 2 as const };
    const staged = await boundRun("retry", retry);
    const diagnostic = "REFUTATION_VERDICT payload could not be parsed";
    await appendRefutationRejection(staged.handle, retry, diagnostic);

    const result = await createValidateTaskExecutionHandler([])(stdinOf(renderReviewRequestMarker(retry.requestId)), []);

    expect(result).toMatchObject({ kind: "pre-tool-use-rewrite" });
    if (result.kind !== "pre-tool-use-rewrite") return;
    const expected = renderExtractionOnlyTask({ handle: staged.handle, authority: retry, appendix: { kind: "refutation-retry", diagnostic } }).task;
    expect(result.updatedInput.prompt).toBe(expected);
    expect(expected).toContain(diagnostic);
  });

  it("refuses a duplicate spawn after expansion: the recomposed text names a request whose child is live", async () => {
    const request = verifier();
    const staged = await boundRun("duplicate", request);
    await staged.handle.recordHarnessCorrelator({
      schemaVersion: 1, harness: "claude", nativeId: "agent-1", requestId: request.requestId, role: request.role, attempt: 1,
    });

    expect(await createValidateTaskExecutionHandler([])(stdinOf(renderReviewRequestMarker(request.requestId)), [])).toEqual({
      kind: "block",
      message: `validate-task-execution: BLOCKED: duplicate spawn refused: issued request ${request.requestId} attempt 1 already has a live attempt ` +
        "(Claude Code child agent-1); wait for that child to finish — a request is spawned once",
    });
  });

  it("leaves an ordinary prompt alone: judged as sent and never rewritten", async () => {
    await boundRun("ordinary", verifier());
    const { seen, veto } = recordingVeto();
    const result = await createValidateTaskExecutionHandler([veto])(stdinOf("Verify the findings."), []);
    expect(result.kind).not.toBe("pre-tool-use-rewrite");
    expect(seen.map(promptOf)).toEqual(["Verify the findings."]);
  });
});

/**
 * Each refusal blocks the spawn before any veto or reservation runs, with the
 * expansion's own operator text (`describeReviewRequestRefusal`), so the child
 * never receives a bare marker.
 */
describe("every refusal kind blocks through the Claude PreToolUse path", () => {
  const unreached: SpawnVetoEntry = {
    name: "unreached", judges: "expanded-prompt", handler: async () => { throw new Error("a refused marker must reach no veto"); },
  };
  const gate = createValidateTaskExecutionHandler([unreached]);
  const blocked = (refusal: ReviewRequestRefusal): HookResult => ({
    kind: "block", message: `validate-task-execution: BLOCKED: ${describeReviewRequestRefusal(refusal)}`,
  });

  it("malformed: the marker is not the whole task", async () => {
    await boundRun("malformed", verifier());
    const prompt = `${renderReviewRequestMarker(verifier().requestId)}\nplease hurry`;
    expect(await gate(stdinOf(prompt), [])).toEqual(blocked(await refusalOf(prompt)));
    expect(await gate(stdinOf(prompt), [])).toMatchObject({ message: expect.stringContaining("review request marker refused: ") });
  });

  it("unknown: no binding of this session issued the id", async () => {
    await boundRun("unknown", verifier());
    const prompt = renderReviewRequestMarker("request:elsewhere:1" as RequestId);
    expect(await gate(stdinOf(prompt), [])).toEqual(blocked({
      kind: "unknown", requestId: "request:elsewhere:1" as RequestId, reason: "no Claude Code session run binding issued request request:elsewhere:1",
    }));
  });

  it("ambiguous: two bound runs issued the id, and both are named", async () => {
    const request = verifier();
    const first = await boundRun("ambiguous-a", request);
    const second = await boundRun("ambiguous-b", request);
    const result = await gate(stdinOf(renderReviewRequestMarker(request.requestId)), []);
    expect(result).toEqual(blocked({
      kind: "ambiguous", requestId: request.requestId, runs: [first.run, second.run],
      reason: `2 Claude Code session run bindings issued request ${request.requestId}: ${first.run.runDirectory}, ${second.run.runDirectory}`,
    }));
  });

  it("unresolvable: the session's binding registry cannot be read", async () => {
    await boundRun("unresolvable", verifier());
    writeFileSync(join(bindingDirectory, `${SESSION}${ORCHESTRATION_RUNS_SUFFIX}`), "{not json");
    expect(await gate(stdinOf(renderReviewRequestMarker(verifier().requestId)), [])).toMatchObject({
      kind: "block",
      message: expect.stringMatching(/^validate-task-execution: BLOCKED: review request request:panel-verifier:1 refused: its run cannot be resolved \(/),
    });
  });

  it("unsettled: a retry whose rejection record is absent cannot be recomposed", async () => {
    const retry = { ...verifier(), attempt: 2 as const };
    await boundRun("unsettled", retry);
    const prompt = renderReviewRequestMarker(retry.requestId);
    const refusal = await refusalOf(prompt);
    expect(refusal).toMatchObject({ kind: "unsettled", reason: expect.stringContaining("has no durable rejection record") });
    expect(await gate(stdinOf(prompt), [])).toEqual(blocked(refusal));
  });

  it("settled: a captured request is never spawned again", async () => {
    const request = verifier();
    const staged = await boundRun("settled", request);
    expect((await staged.handle.captureTranscript(request, [...Buffer.from("RESULT")])).ok).toBe(true);
    const prompt = renderReviewRequestMarker(request.requestId);
    const refusal = await refusalOf(prompt);
    expect(refusal).toMatchObject({ kind: "duplicate", duplicate: { kind: "captured" } });
    expect(await gate(stdinOf(prompt), [])).toEqual(blocked(refusal));
  });

  it("agent mismatch: the spawn names another agent than the request's role", async () => {
    const request = verifier();
    await boundRun("mismatch", request);
    expect(await gate(stdinOf(renderReviewRequestMarker(request.requestId), "code-reviewer"), [])).toEqual(blocked({
      kind: "agent-mismatch", requestId: request.requestId, role: VERIFIER, agent: "code-reviewer",
    }));
  });

  it("unlicensed: a spec-check retry's text never travels as a marker", async () => {
    const retry = { ...catalogAuthority({ role: "spec-check-invoker", program: "wave-gate", requestId: "request:spec-check:2", runId: RUN }), attempt: 2 as const };
    await boundRun("unlicensed", retry);
    expect(await gate(stdinOf(renderReviewRequestMarker(retry.requestId), "spec-check-invoker"), [])).toEqual(blocked({
      kind: "unlicensed", requestId: retry.requestId,
      reason: "request request:spec-check:2 (attempt 2) carries a spec-check-retry appendix whose diagnostic a spawn boundary cannot re-read",
    }));
  });

  it("incoherent: a recomposition that binds another request is refused, never dispatched", async () => {
    // No real run reaches this arm (the issuing render binds its own request),
    // so the expansion port answers it here, through the same hook path.
    const refusal: ReviewRequestRefusal = { kind: "incoherent", requestId: "request:panel-verifier:1" as RequestId, reason: "binds request:other:1" };
    const expanders: SpawnMarkerExpanders = { ...SPAWN_MARKER_EXPANDERS, reviewRequest: async () => ({ kind: "refused", refusal }) };
    const result = await createValidateTaskExecutionHandler([unreached], expanders)(stdinOf(renderReviewRequestMarker(refusal.requestId)), []);
    expect(result).toEqual(blocked(refusal));
  });
});

/** The Wave 2 graph that arms every spawn veto. */
const activeGraph = (): string => writeWaveTwoGraph(join(base, "project"));

const WAVE_RUN = "run.wave-review-fixture";

type PublishedWaveRequest = Readonly<{
  run: RunLocation;
  handle: RunDirHandle;
  authority: AgentRequestAuthority;
  action: Extract<FacadeAction, { kind: "spawn-batch" }>;
}>;

/**
 * A Wave run whose initial publication issued `role`'s request on `taskId` (null: the Wave):
 * the production preparation's packet (fixtures/wave-review-issuance.ts),
 * published as the façade publishes it, with the catalog's real profile and
 * required Skill. `action` is the spawn batch before emission projects it.
 */
async function publishedWaveRequest(name: string, role: AgentRequestAuthority["role"], taskId: string | null = "T1"): Promise<PublishedWaveRequest> {
  const root = join(base, `wave-${name}`);
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "plan.md"), "# Plan\n");
  const batch = issueWaveBatchFixture(root, reviewGraphFixture(join(root, "plan", "plan.md"), [reviewedTaskFixture("T1", ["src/one.ts"])]), 2);
  const runsRoot = join(base, `runs-wave-${name}`);
  mkdirSync(runsRoot);
  const registration = waveRegistrationFixture(2, ["T1"]);
  const { run, handle } = await stageReviewRequestRun(runsRoot, WAVE_RUN, [], registration);
  const packet = packetOf(batch, role, taskId);
  const authority = catalogAuthority({
    role, program: "wave-gate", requestId: packet.requestId, contextDigest: packet.digest, runId: WAVE_RUN, slotId: `standalone-slot:1:${role}`,
  });
  const published = await publishReviewInitialBatch(handle, [
    { authority, context: { digest: packet.digest, slot: { kind: "fixed-artifact-slot", path: `contexts/${packet.digest}.json` } } },
  ], [packet], "wave-gate-current", registration);
  if (!published.ok) throw new Error(published.message);
  return { run, handle, authority, action: published.action };
}

/** Each spawn veto's wired hook route, as the CLI runs it. */
const VETO_ROUTES = await wiredSpawnVetoRoutes();

describe("every spawn veto's hook route judges the expanded review request", () => {
  it.each(VETO_ROUTES)(
    "%s refuses a review request marker it cannot expand, naming itself (a route that skips spawnVetoRoute fails here)",
    async (name, handler) => {
      activeGraph();
      await boundRun("unexpandable", verifier());
      expect(await handler(stdinOf(renderReviewRequestMarker("request:elsewhere:1" as RequestId)), [])).toEqual({
        kind: "block",
        message: `${name}: BLOCKED: review request request:elsewhere:1 refused: unknown request ` +
          "(no Claude Code session run binding issued request request:elsewhere:1); spawn only an id the façade emitted in this session",
      });
    },
  );

  it.each(VETO_ROUTES)(
    "%s admits an expandable marker while armed by an active TaskGraph",
    async (_name, handler) => {
      activeGraph();
      const { run, authority } = await publishedWaveRequest("expandable", "spec-check-invoker", null);
      await bind(run, [authority.requestId], WAVE_RUN);
      expect(await whileOrchestrating(handler)(stdinOf(renderReviewRequestMarker(authority.requestId), "spec-check-invoker"), [])).not.toMatchObject({ kind: "block" });
    },
  );

  it("the skill veto admits the marker only because the recomposed text, not the marker, names the required Skill", async () => {
    activeGraph();
    const { run, authority } = await publishedWaveRequest("skill", "spec-check-invoker", null);
    await bind(run, [authority.requestId], WAVE_RUN);
    expect(authority.requiredSkill).toBe("spec-check");
    const skill = whileOrchestrating(VETO_ROUTES.find(([name]) => name === "validate-agent-skill")![1]);
    expect(await skill(stdinOf(renderReviewRequestMarker(authority.requestId), "spec-check-invoker"), [])).toEqual({ kind: "allow" });
    // Control: a one-line prompt that is not a marker names no Skill and is refused.
    expect(await skill(stdinOf(`Check the Wave against ${authority.requestId}`, "spec-check-invoker"), [])).toMatchObject({
      kind: "block", message: expect.stringContaining("doesn't reference required skill"),
    });
  });
});

describe("expandSpawnMarkers: one composition for both markers", () => {
  const input = (prompt: string): PreToolUseInput => spawnInput(prompt);

  it("expands the review request first, then any brief marker the result carries", async () => {
    const order: string[] = [];
    const expanders: SpawnMarkerExpanders = {
      reviewRequest: async ({ task }) => {
        order.push(`review:${task}`);
        return { kind: "expanded", run: { runsRoot: "/r", runDirectory: "/r/run" }, authority: verifier(), task: "LOOM_IMPLEMENTATION_BRIEF: T2" };
      },
      brief: (request) => {
        order.push(`brief:${request.taskId}`);
        return { ok: true, value: { taskId: "T2", agent: VERIFIER, dispatch: { kind: "initial-implementation", taskId: "T2", semanticAttempt: 1, promptAppendix: null }, prompt: "the brief" } };
      },
    };
    const expansion = await expandSpawnMarkers(input(renderReviewRequestMarker(verifier().requestId)), expanders);
    expect(order).toEqual([`review:${renderReviewRequestMarker(verifier().requestId)}`, "brief:T2"]);
    expect(expansion).toMatchObject({ kind: "expanded", input: { tool_input: { prompt: "the brief" } } });
  });

  it("stops at a review request refusal: the brief expander is never reached", async () => {
    const refusal: ReviewRequestRefusal = { kind: "unknown", requestId: verifier().requestId, reason: "no binding" };
    const expanders: SpawnMarkerExpanders = {
      reviewRequest: async () => ({ kind: "refused", refusal }),
      brief: () => { throw new Error("a refused review request must reach no brief"); },
    };
    expect(await expandSpawnMarkers(input(renderReviewRequestMarker(verifier().requestId)), expanders)).toEqual({
      kind: "refused", message: `BLOCKED: ${describeReviewRequestRefusal(refusal)}`,
    });
  });

  it("refuses when the review request expands to a brief marker whose brief cannot render", async () => {
    const expanders: SpawnMarkerExpanders = {
      reviewRequest: async () => ({ kind: "expanded", run: { runsRoot: "/r", runDirectory: "/r/run" }, authority: verifier(), task: "LOOM_IMPLEMENTATION_BRIEF: T2" }),
      brief: () => ({ ok: false, error: "no TaskGraph" }),
    };
    expect(await expandSpawnMarkers(input(renderReviewRequestMarker(verifier().requestId)), expanders)).toEqual({
      kind: "refused", message: "BLOCKED: the implementation brief marker for T2 cannot expand: no TaskGraph",
    });
  });

  it("refuses a marker spawn that names no agent, saying so", async () => {
    const request = verifier();
    await boundRun("no-agent", request);
    const { subagent_type: _omitted, ...toolInput } = spawnInput(renderReviewRequestMarker(request.requestId)).tool_input;
    const refusal: ReviewRequestRefusal = { kind: "agent-mismatch", requestId: request.requestId, role: VERIFIER, agent: null };
    expect(await expandSpawnMarkers({ session_id: SESSION, tool_name: "Agent", tool_input: toolInput })).toEqual({
      kind: "refused", message: `BLOCKED: ${describeReviewRequestRefusal(refusal)}`,
    });
    expect(describeReviewRequestRefusal(refusal)).toContain(`it was issued to ${VERIFIER}, but the spawn names no agent`);
  });

  it("reports no marker, and renders nothing, for an ordinary prompt", async () => {
    const expanders: SpawnMarkerExpanders = {
      reviewRequest: async (): Promise<ReviewRequestExpansion> => ({ kind: "none" }),
      brief: () => { throw new Error("must not render"); },
    };
    expect(await expandSpawnMarkers(input("Verify the findings."), expanders)).toEqual({ kind: "no-marker" });
  });

  it("expands to the call with only its prompt replaced, every other field kept", async () => {
    const request = verifier();
    const staged = await boundRun("payload", request);
    const original = input(renderReviewRequestMarker(request.requestId));
    const expansion = await expandSpawnMarkers(original);
    expect(expansion).toEqual({ kind: "expanded", input: { ...original, tool_input: { ...original.tool_input, prompt: issuedText(staged, request) } } });
    expect(Object.isFrozen(expansion)).toBe(true);
  });
});

describe("spawnVetoRoute: a veto's hook route expands once and hands it the payload it judges", () => {
  it("hands an expanded-prompt veto the recomposed text and blocks, naming the veto, when it cannot expand", async () => {
    const request = verifier();
    const staged = await boundRun("route", request);
    const { seen, veto } = recordingVeto();
    const route = spawnVetoRoute({ ...veto, name: "validate-agent-model" });
    expect(await route(stdinOf(renderReviewRequestMarker(request.requestId)), [])).toEqual({ kind: "allow" });
    expect(seen.map(promptOf)).toEqual([issuedText(staged, request)]);
    expect(await route(stdinOf(`${REVIEW_REQUEST_MARKER}: not-an-id!`), [])).toMatchObject({
      kind: "block", message: expect.stringMatching(/^validate-agent-model: BLOCKED: review request marker refused: /),
    });
    expect(seen).toHaveLength(1);
  });

  it("hands a spawn-request veto the marker as the parent wrote it, once it is proved to expand", async () => {
    const request = verifier();
    await boundRun("route-request", request);
    const { seen, veto } = recordingVeto();
    const route = spawnVetoRoute({ ...veto, judges: "spawn-request" });
    const marker = renderReviewRequestMarker(request.requestId);
    expect(await route(stdinOf(marker), [])).toEqual({ kind: "allow" });
    expect(seen).toEqual([stdinOf(marker)]);
  });
});

describe("Claude PostToolUse correlates a marker spawn with the request it names", () => {
  const postToolUse = (prompt: string, agentId: string) => ({
    session_id: SESSION,
    tool_name: "Agent",
    tool_input: { subagent_type: `loom:${VERIFIER}`, prompt },
    tool_response: { status: "async_launched", agentId },
  });
  const correlatorOf = ({ run }: StagedRun, nativeId: string) => {
    const opened = openRunDirectory(run.runsRoot, run.runDirectory);
    if (!opened.ok) throw new Error(opened.error.message);
    const read = opened.value.readHarnessCorrelator("claude", nativeId);
    if (!read.ok) throw new Error(read.error.message);
    return read.value;
  };

  it("records the correlator whether the payload carries the marker or the recomposed text", async () => {
    const request = verifier();
    const staged = await boundRun("post", request);
    const second = verifier("request:panel-verifier:2");
    await staged.handle.reserveRequest(second);
    await bind(staged.run, [request.requestId, second.requestId]);

    expect(await recordClaudeSpawnCorrelation(postToolUse(renderReviewRequestMarker(request.requestId), "agent-marker"), bindingDirectory))
      .toEqual({ kind: "allow" });
    expect(correlatorOf(staged, "agent-marker")).toMatchObject({ requestId: request.requestId, role: VERIFIER, attempt: 1 });

    expect(await recordClaudeSpawnCorrelation(postToolUse(issuedText(staged, second), "agent-text"), bindingDirectory))
      .toEqual({ kind: "allow" });
    expect(correlatorOf(staged, "agent-text")).toMatchObject({ requestId: second.requestId });
  });

  it("refuses to correlate a marker no binding issued, recording nothing", async () => {
    const staged = await boundRun("post-unknown", verifier());
    expect(await recordClaudeSpawnCorrelation(postToolUse(renderReviewRequestMarker("request:elsewhere:1" as RequestId), "agent-x"), bindingDirectory))
      .toEqual({ kind: "error", message: "no Claude Code session run binding issued request request:elsewhere:1" });
    expect(correlatorOf(staged, "agent-x")).toBeNull();
  });

  it("refuses to correlate a malformed marker, recording nothing", async () => {
    const request = verifier();
    const staged = await boundRun("post-malformed", request);
    const result = await recordClaudeSpawnCorrelation(postToolUse(`${renderReviewRequestMarker(request.requestId)}\nextra`, "agent-m"), bindingDirectory);
    expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(/^Claude orchestration prompt: /) });
    expect(correlatorOf(staged, "agent-m")).toBeNull();
  });

  it("refuses to correlate a marker its bound run lists but never issued, recording nothing", async () => {
    const staged = await stagedRun("post-unissued");
    await bind(staged.run, ["request:panel-verifier:1"]);
    expect(await recordClaudeSpawnCorrelation(postToolUse(renderReviewRequestMarker("request:panel-verifier:1" as RequestId), "agent-u"), bindingDirectory))
      .toEqual({ kind: "error", message: `run ${staged.run.runDirectory} issued no request request:panel-verifier:1` });
    expect(correlatorOf(staged, "agent-u")).toBeNull();
  });

  it("correlates a marker through the explicit run pair, with no session binding", async () => {
    const request = verifier();
    const staged = await stagedRun("post-explicit", request);
    process.env[RUNS_ROOT_ENV] = staged.run.runsRoot;
    process.env[RUN_DIR_ENV] = staged.run.runDirectory;
    expect(await recordClaudeSpawnCorrelation(postToolUse(renderReviewRequestMarker(request.requestId), "agent-e"), bindingDirectory))
      .toEqual({ kind: "allow" });
    expect(correlatorOf(staged, "agent-e")).toMatchObject({ requestId: request.requestId, role: VERIFIER, attempt: 1 });
  });
});

/**
 * ADR-0211: the engine states the answer format in the request. A run may have
 * printed a request before the engine that states it was adopted.
 */
describe("a request printed before the engine stated its format", () => {
  const format = (): string => {
    const answer = ANSWER_FORMATS[VERIFIER];
    if (answer.kind !== "issued") throw new Error("the verifier's format is issued");
    return answer.format;
  };

  it("expands its marker to the text of the engine that runs now: same request, same packet, format included", async () => {
    const request = verifier();
    const staged = await boundRun("adopted-marker", request);
    const result = await createValidateTaskExecutionHandler([])(stdinOf(renderReviewRequestMarker(request.requestId)), []);
    if (result.kind !== "pre-tool-use-rewrite") throw new Error(`expected a rewrite, got ${result.kind}`);
    const prompt = String(result.updatedInput.prompt);
    expect(prompt).toContain(format());
    expect(prompt).toContain(`LOOM_REQUEST_ID: ${request.requestId}`);
    expect(prompt).toContain(`LOOM_CONTEXT_DIGEST: ${request.contextDigest}`);
    expect(prompt).toBe(issuedText(staged, request));
  });

  it("spawns a full text printed earlier as it was given, and still correlates its child", async () => {
    const request = verifier();
    const staged = await boundRun("adopted-text", request);
    const earlier = issuedText(staged, request).replace(`\n${format()}`, "");
    expect(earlier).not.toBe(issuedText(staged, request));
    expect(await createValidateTaskExecutionHandler([])(stdinOf(earlier), [])).toEqual({ kind: "allow" });
    expect(await recordClaudeSpawnCorrelation({
      session_id: SESSION, tool_name: "Agent",
      tool_input: { subagent_type: `loom:${VERIFIER}`, prompt: earlier }, tool_response: { status: "async_launched", agentId: "agent-earlier" },
    }, bindingDirectory)).toEqual({ kind: "allow" });
    expect(staged.handle.readHarnessCorrelator("claude", "agent-earlier")).toMatchObject({ ok: true, value: { requestId: request.requestId } });
  });
});

describe("a role the parent spawns itself is told its answer format", () => {
  it("rewrites the call with the format appended, whatever TaskGraph there is", async () => {
    const { seen, veto } = recordingVeto();
    const told = withAnswerFormat("security-hunter-agent", "Hunt this unit.");
    expect(told).not.toBe("Hunt this unit.");
    const result = await createValidateTaskExecutionHandler([veto])(stdinOf("Hunt this unit.", "security-hunter-agent"), []);
    expect(result).toEqual(preToolUseRewriteResult({ ...spawnInput(told, "security-hunter-agent").tool_input }));
    expect(seen.map(promptOf)).toEqual([told]);
  });

  it("leaves the call as sent when it already states the format, or carries no prompt", async () => {
    const told = withAnswerFormat("arch-judge-agent", "Judge.");
    expect(await expandSpawnMarkers(spawnInput(told, "arch-judge-agent"))).toEqual({ kind: "no-marker" });
    const { prompt: _omitted, ...toolInput } = spawnInput("", "arch-judge-agent").tool_input;
    expect(await expandSpawnMarkers({ session_id: SESSION, tool_name: "Agent", tool_input: toolInput })).toEqual({ kind: "no-marker" });
  });
});

/**
 * End to end on Claude Code: the façade prints the marker to an announced
 * Claude Code parent and publishes its session binding; the real
 * `validate-task-execution` hook expands the marker the orchestrator sends and
 * rewrites the call; the child's echoed task (its transcript's opening message)
 * binds the request at SubagentStop and names the Task the capture matcher
 * attributes; and the request, once claimed, refuses a second spawn.
 */
describe("emission → PreToolUse expansion → capture matcher", () => {
  it("the child receives exactly the issued text, and its echo binds the request and its Task", async () => {
    const { run, handle, authority, action } = await publishedWaveRequest("e2e", "code-reviewer");
    const issued = action.requests[0]!.task;

    // Emission under an announced Claude Code parent, with the production expanders.
    const stdout: string[] = [];
    const emission: Emission = {
      environment: resolveEmissionEnvironment({ env: parentAnnouncement("claude-code", SESSION), bindingDir: bindingDirectory }),
      routeGateFacts: () => { throw new Error("a Claude Code parent's batch is ungated"); },
      probe: async () => { throw new Error("a Claude Code parent's batch is never probed"); },
      output: { stdout: (text) => { stdout.push(text); }, stderr: () => undefined },
      reviewRequestExpanders: REVIEW_REQUEST_EXPANDING_HARNESSES,
      observeTree: EMPTY_TREE,
    };
    expect(await emitRunAction(handle, action, emission)).toEqual({ kind: "allow" });
    const printed = (JSON.parse(stdout.join("")) as { requests: { task: string }[] }).requests.map(({ task }) => task);
    expect(printed).toEqual([renderReviewRequestMarker(authority.requestId)]);

    // The orchestrator's one-line Agent call, through the real hook.
    const call = stdinOf(printed[0]!, "code-reviewer");
    const result = await validateTaskExecution(call, []);
    expect(result).toMatchObject({ kind: "pre-tool-use-rewrite" });
    if (result.kind !== "pre-tool-use-rewrite") return;
    expect(result.updatedInput.prompt).toBe(issued);
    expect(result.updatedInput).toMatchObject({ subagent_type: "loom:code-reviewer", model: claudeModel("code-reviewer") });

    // The child's transcript opens with what the hook handed it.
    const transcript = join(base, "child.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: SESSION, message: { role: "user", content: result.updatedInput.prompt } })}\n`);
    const stop = {
      session_id: SESSION, agent_id: "agent-e2e", agent_type: "loom:code-reviewer", agent_transcript_path: transcript,
    } as SubagentStopInput;
    expect(await establishClaudeStopRun(stop, claudeRunContext(SESSION))).toEqual({ ok: true, value: { kind: "bound", run } });
    expect(handle.readHarnessCorrelator("claude", "agent-e2e"))
      .toMatchObject({ ok: true, value: { requestId: authority.requestId, role: "code-reviewer", attempt: 1 } });
    expect(extractTaskId(result.updatedInput.prompt as string)).toBe("T1");

    // Spawned once: the same marker is now a duplicate.
    expect(await validateTaskExecution(call, [])).toMatchObject({
      kind: "block", message: expect.stringContaining(`duplicate spawn refused: issued request ${authority.requestId} attempt 1 already has a live attempt`),
    });
  }, 30_000);
});

describe("validate-task-execution.sh without a TaskGraph", () => {
  const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  const SHIM = join(PACKAGE_ROOT, "hooks", "scripts", "validate-task-execution.sh");

  const runShim = (name: string, stdin: string) => {
    const project = join(base, name);
    mkdirSync(project, { recursive: true });
    return spawnSync("bash", [SHIM], {
      input: stdin,
      encoding: "utf-8",
      cwd: project,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: PACKAGE_ROOT,
        LOOM_STATE_PATH: join(project, ".claude", "state", "active_task_graph.json"), LOOM_SUBAGENT_DIR: bindingDirectory,
      },
    });
  };

  it("hands a review request marker to the engine, which refuses one it cannot expand", () => {
    for (const stdin of [stdinOf(renderReviewRequestMarker("request:elsewhere:1" as RequestId)), JSON.stringify(spawnInput(` ${renderReviewRequestMarker("request:elsewhere:1" as RequestId)}`), null, 2)]) {
      const result = runShim("shim-project", stdin);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("review request request:elsewhere:1 refused: unknown request");
    }
  });

  it("tells a security hunter its answer format, and lets every other spawn through unread", () => {
    const hunter = runShim("shim-hunter", stdinOf("Hunt this unit.", "security-hunter-agent"));
    expect(hunter.status, hunter.stderr).toBe(0);
    const output = JSON.parse(hunter.stdout) as { hookSpecificOutput: { updatedInput: { prompt: string } } };
    expect(output.hookSpecificOutput.updatedInput.prompt).toBe(withAnswerFormat("security-hunter-agent", "Hunt this unit."));
    expect(runShim("shim-other", stdinOf("Look around.", "deepen-agent"))).toMatchObject({ status: 0, stdout: "" });
  });
});
