/**
 * Shared orchestration-run authority resolution for fresh-process hook
 * harnesses (`claude-code` and `agy`, ADR-0233).
 *
 * Both Claude Code and Antigravity CLI run hooks in fresh processes that
 * inherit nothing from the façade invocation that issued requests. The façade
 * publishes durable session run bindings (`registerSessionRunBinding`) keyed
 * by the parent session id (`CLAUDE_CODE_SESSION_ID` /
 * `ANTIGRAVITY_ROOT_CONVERSATION_ID`), and every hook resolves its run through
 * the same fail-closed precedence rules here.
 */

import { match } from "ts-pattern";
import { subagentDir } from "../config";
import type { CaptureHarness } from "../core/harness-capture";
import type { RequestId } from "../core/orchestration-contract";
import { PROSPECTIVE_SPAWN } from "../core/request-attempt";
import { parseReviewRequestMarker } from "../core/review-request-marker";
import { parseIssuedTaskIdentity, type TaskIdentity } from "../core/spawn-task-text";
import { parseSessionId } from "../machine/evidence";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "./harness-capture-runtime";
import { inspectRunDirectoryEntry, judgeSpawn, openRegisteredRunDirectory } from "./run-directory-handle";
import {
  classifyIssuingRun,
  explicitRun,
  failed,
  ok,
  readIssuedIdentities,
  readSessionRunBindings,
  resolveIssuingRun,
  resolveRequestIssuingRun,
  type BindingResult,
  type RunLocation,
  type SessionRunBinding,
} from "./session-run-bindings";

export type HookRunHarnessSpec = Readonly<{
  harness: "claude-code" | "agy";
  captureHarness: Extract<CaptureHarness, "claude" | "agy">;
  label: string;
  sessionField: string;
  stopEventName: string;
  nativeIdField: string;
  childNoun: string;
}>;

export type HookRunAuthority =
  | Readonly<{ kind: "unbound" }>
  | Readonly<{ kind: "bound"; run: RunLocation }>;

export type HookStopAuthority =
  | HookRunAuthority
  | Readonly<{ kind: "uncorrelated"; run: RunLocation; identity: TaskIdentity }>;

export type HookRunContext = Readonly<{
  runsRoot: string | undefined;
  runDirectory: string | undefined;
  bindingDirectory: string;
  sessionId: string | undefined;
}>;

export type HookRequestRunSources = Readonly<{
  explicit: BindingResult<RunLocation | null>;
  bindings: () => BindingResult<readonly SessionRunBinding[]>;
}>;

const UNBOUND: HookRunAuthority = Object.freeze({ kind: "unbound" });
const bound = (run: RunLocation): HookRunAuthority => Object.freeze({ kind: "bound", run: Object.freeze({ ...run }) });

export function hookRunContext(
  sessionId: unknown,
  env: NodeJS.ProcessEnv = process.env,
  bindingDirectory: string = subagentDir(),
): HookRunContext {
  return Object.freeze({
    runsRoot: env[RUNS_ROOT_ENV],
    runDirectory: env[RUN_DIR_ENV],
    bindingDirectory,
    sessionId: typeof sessionId === "string" ? sessionId : undefined,
  });
}

function sessionBindings(
  spec: HookRunHarnessSpec,
  context: HookRunContext,
): BindingResult<readonly SessionRunBinding[]> {
  if (context.sessionId === undefined || context.sessionId === "") {
    return failed(`${spec.label} orchestration hook payload names no ${spec.sessionField}, so no session run binding can be read`);
  }
  return readSessionRunBindings(context.bindingDirectory, context.sessionId, spec.harness);
}

export function hookRequestRunSources(
  spec: HookRunHarnessSpec,
  context: HookRunContext,
): HookRequestRunSources {
  return Object.freeze({
    explicit: explicitRun(context, spec.harness),
    bindings: () => sessionBindings(spec, context),
  });
}

export function resolveHookMarkedRequest(
  spec: HookRunHarnessSpec,
  context: HookRunContext,
  requestId: RequestId,
): BindingResult<Readonly<{ run: RunLocation; identity: TaskIdentity }>> {
  const { explicit, bindings } = hookRequestRunSources(spec, context);
  const resolution = resolveRequestIssuingRun(explicit, bindings, requestId, spec.harness);
  if (resolution.kind !== "resolved") return failed(resolution.message);
  const issued = readIssuedIdentities(resolution.run);
  if (!issued.ok) return issued;
  const identity = issued.value.find((candidate) => candidate.requestId === requestId);
  return identity === undefined
    ? failed(`run ${resolution.run.runDirectory} issued no request ${requestId}`)
    : ok(Object.freeze({ run: resolution.run, identity: Object.freeze({ requestId, contextDigest: identity.contextDigest }) }));
}

export function resolveHookSpawnRun(
  spec: HookRunHarnessSpec,
  context: HookRunContext,
  identity: TaskIdentity,
): BindingResult<RunLocation> {
  const explicit = explicitRun(context, spec.harness);
  if (!explicit.ok) return explicit;
  return resolveIssuingRun(
    explicit.value,
    { bindings: () => sessionBindings(spec, context), issuedIdentities: readIssuedIdentities },
    [identity],
    spec.harness,
  );
}

const unjudged = (identity: TaskIdentity, cause: string): BindingResult<never> =>
  failed(`cannot tell whether issued request ${identity.requestId} is already spawned: ${cause}`);

function judgeProspectiveSpawn(run: RunLocation, identity: TaskIdentity): BindingResult<string | null> {
  const opened = openRegisteredRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) return unjudged(identity, opened.error.message);
  const issued = opened.value.readIssuedRequests();
  if (!issued.ok) return unjudged(identity, issued.error.message);
  const request = issued.value.find(({ requestId }) => requestId === identity.requestId);
  if (request === undefined) return ok(null);
  const judged = judgeSpawn(opened.value, request, PROSPECTIVE_SPAWN);
  if (!judged.ok) return failed(judged.error);
  return ok(judged.value.kind === "refused" ? judged.value.message : null);
}

export function hookDuplicateSpawnRefusal(
  spec: HookRunHarnessSpec,
  context: HookRunContext,
  prompt: string,
): BindingResult<string | null> {
  const identity = parseIssuedTaskIdentity(prompt);
  if (identity.kind === "malformed" && spec.harness === "agy") {
    return failed(`${spec.label} orchestration prompt ${identity.reason}`);
  }
  if (identity.kind !== "bound") return ok(null);
  const issuing = classifyIssuingRun(
    explicitRun(context, spec.harness),
    { bindings: () => sessionBindings(spec, context), issuedIdentities: readIssuedIdentities },
    [identity],
    spec.harness,
  );
  return match(issuing)
    .with({ kind: "unknown" }, () => ok(null))
    .with({ kind: "ambiguous" }, { kind: "unreadable" }, ({ message }) => unjudged(identity, message))
    .with({ kind: "resolved" }, ({ run }) => judgeProspectiveSpawn(run, identity))
    .exhaustive();
}

function correlatesAgent(
  spec: HookRunHarnessSpec,
  binding: SessionRunBinding,
  nativeId: string,
): BindingResult<boolean> {
  const entry = inspectRunDirectoryEntry(binding.runsRoot, binding.runDirectory);
  if (!entry.ok) return failed(entry.error.message);
  if (entry.value.kind === "absent") return ok(false);
  const opened = openRegisteredRunDirectory(binding.runsRoot, binding.runDirectory);
  if (!opened.ok) return failed(opened.error.message);
  const correlator = opened.value.readHarnessCorrelator(spec.captureHarness, nativeId);
  if (!correlator.ok) return failed(correlator.error.message);
  return ok(correlator.value !== null);
}

function resolveUncorrelatedStopPrompt(
  spec: HookRunHarnessSpec,
  bindings: BindingResult<readonly SessionRunBinding[]>,
  spawnPrompt: () => BindingResult<string | null>,
): BindingResult<HookStopAuthority> {
  const prompt = spawnPrompt();
  if (!prompt.ok) return prompt;
  if (prompt.value === null) return ok(UNBOUND);
  const identity = parseIssuedTaskIdentity(prompt.value);
  if (identity.kind === "malformed") return failed(`${spec.label} orchestration prompt ${identity.reason}`);
  if (identity.kind === "bound") {
    const claimed: TaskIdentity = Object.freeze({ requestId: identity.requestId, contextDigest: identity.contextDigest });
    const run = resolveIssuingRun(
      null,
      { bindings: () => bindings, issuedIdentities: readIssuedIdentities },
      [claimed],
      spec.harness,
    );
    return run.ok ? ok(Object.freeze({ kind: "uncorrelated" as const, run: run.value, identity: claimed })) : run;
  }

  // Fallback for an unexpanded Review Request Marker if Stop raced PostToolUse before correlation landed.
  const marker = parseReviewRequestMarker(prompt.value);
  if (marker.kind === "malformed") return failed(`${spec.label} orchestration prompt ${marker.reason}`);
  if (marker.kind !== "marker") return ok(UNBOUND);
  const resolution = resolveRequestIssuingRun(ok(null), () => bindings, marker.requestId, spec.harness);
  if (resolution.kind !== "resolved") return failed(resolution.message);
  const issued = readIssuedIdentities(resolution.run);
  if (!issued.ok) return issued;
  const matched = issued.value.find((candidate) => candidate.requestId === marker.requestId);
  if (matched === undefined) return failed(`run ${resolution.run.runDirectory} issued no request ${marker.requestId}`);
  const claimed: TaskIdentity = Object.freeze({ requestId: marker.requestId, contextDigest: matched.contextDigest });
  return ok(Object.freeze({ kind: "uncorrelated" as const, run: resolution.run, identity: claimed }));
}

export function resolveHookStopRun(
  spec: HookRunHarnessSpec,
  context: HookRunContext,
  nativeId: string,
  spawnPrompt: () => BindingResult<string | null>,
): BindingResult<HookStopAuthority> {
  const explicit = explicitRun(context, spec.harness);
  if (!explicit.ok) return explicit;
  if (explicit.value !== null) return ok(bound(explicit.value));
  if (parseSessionId(context.sessionId ?? "") === null) {
    if (spec.harness === "agy" && typeof context.sessionId === "string" && context.sessionId.length > 0) {
      return failed(`${spec.label} ${spec.stopEventName} carries an unsafe ${spec.sessionField} ${JSON.stringify(context.sessionId)}`);
    }
    return ok(UNBOUND);
  }
  const bindings = sessionBindings(spec, context);
  if (!bindings.ok) return bindings;
  if (bindings.value.length === 0) return ok(UNBOUND);
  if (nativeId.length === 0) {
    return failed(`${spec.label} ${spec.stopEventName} names no ${spec.nativeIdField}, so it cannot be proven outside this session's bound runs`);
  }

  const owners: SessionRunBinding[] = [];
  for (const binding of bindings.value) {
    const correlated = correlatesAgent(spec, binding, nativeId);
    if (!correlated.ok) return correlated;
    if (correlated.value) owners.push(binding);
  }
  if (owners.length > 1) {
    return failed(`${spec.label} ${spec.childNoun} ${nativeId} is correlated in multiple session-bound runs`);
  }
  if (owners.length === 1) {
    return ok(bound({ runsRoot: owners[0].runsRoot, runDirectory: owners[0].runDirectory }));
  }

  return resolveUncorrelatedStopPrompt(spec, bindings, spawnPrompt);
}

export async function recordHookSpawnCorrelator(
  spec: HookRunHarnessSpec,
  run: RunLocation,
  spawn: Readonly<{ identity: TaskIdentity; role: string; nativeId: string }>,
): Promise<BindingResult<null>> {
  const { identity } = spawn;
  const opened = openRegisteredRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) return failed(opened.error.message);
  const issued = opened.value.readIssuedRequests();
  if (!issued.ok) return failed(issued.error.message);
  const request = issued.value.find(({ requestId }) => requestId === identity.requestId);
  if (request === undefined) return failed(`${spec.label} spawn claims unissued request ${identity.requestId}`);
  if (request.contextDigest !== identity.contextDigest) {
    return failed(`${spec.label} spawn request ${request.requestId} names context ${identity.contextDigest}, not its issued context ${request.contextDigest}`);
  }
  if (request.role !== spawn.role) {
    return failed(`${spec.label} spawn request ${request.requestId} belongs to ${request.role}, not ${spawn.role}`);
  }
  const recorded = await opened.value.recordHarnessCorrelator({
    schemaVersion: 1,
    harness: spec.captureHarness,
    nativeId: spawn.nativeId,
    requestId: request.requestId,
    role: request.role,
    attempt: request.attempt,
  });
  return recorded.ok ? ok(null) : failed(recorded.error.message);
}
