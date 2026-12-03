/**
 * Which orchestration run a Claude Code hook speaks for.
 *
 * Claude's hooks run in fresh processes that inherit nothing from the façade
 * invocation that issued the requests, so they cannot learn their run from the
 * environment the way a supervisor-driven harness can. The façade therefore
 * publishes a durable SESSION RUN BINDING (`registerSessionRunBinding`, harness
 * `claude-code`) keyed by the main agent's `CLAUDE_CODE_SESSION_ID`, and every
 * Claude hook — whose payload `session_id` is that same parent session, for the
 * main agent and its subagents alike — reads it back here. It is the SAME
 * mechanism Pi uses (`pi/review-run-authority` resolves its runs from the same registry),
 * not a parallel copy.
 *
 * The explicit `LOOM_ORCHESTRATION_*` variables keep their precedence and their
 * semantics: when either is set it alone is the authority, and half of one is a
 * fault. Only when neither is set does the session binding decide. Both rules
 * are the harness-neutral `explicitRun` / `resolveIssuingRun`
 * (session-run-bindings.ts), and the prompt's markers are read by the one
 * parser beside their writer (`parseIssuedTaskIdentity`, core/spawn-task-text);
 * this module keeps only Claude's correlator I/O.
 *
 * Every function here answers one question for every Claude call site — the
 * PreToolUse duplicate-spawn pre-check, the PostToolUse spawn correlator,
 * SubagentStop capture, and the SubagentStop dispatcher — so they cannot
 * disagree about which run a hook belongs to.
 * Decisions are reads only; the one write (recording a spawn correlator) is a
 * separate, explicitly named step its callers perform.
 *
 * Fail-closed discipline: an unreadable registry, a correlator that cannot be
 * read, malformed markers, or an identity no binding (or more than one) issued
 * are errors, never a silent "unrelated agent". Only the absence of any claim —
 * no binding for the session, no correlator and no authority marker for this
 * agent — is `unbound`.
 */

import { match } from "ts-pattern";
import { subagentDir } from "../config";
import { parseIssuedTaskIdentity, type TaskIdentity } from "../core/spawn-task-text";
import { parseSessionId } from "../machine/evidence";
import { PROSPECTIVE_SPAWN } from "../core/request-attempt";
import type { RequestId } from "../core/orchestration-contract";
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

/**
 * `unbound`: the hook belongs to nobody's orchestration run (the ordinary
 * ad-hoc agent) and its caller must leave it alone. `bound`: the hook speaks
 * for exactly this run.
 */
export type ClaudeRunAuthority =
  | Readonly<{ kind: "unbound" }>
  | Readonly<{ kind: "bound"; run: RunLocation }>;

/**
 * A SubagentStop additionally distinguishes a request-bound agent whose
 * correlator is not yet recorded. Claude Code runs a FOREGROUND Agent call to
 * completion before the Agent tool returns, so that agent's SubagentStop fires
 * BEFORE the PostToolUse that would have recorded its correlator. The stop
 * therefore names the exact issued request its own spawn prompt carries, and
 * the caller records the correlator (`recordClaudeSpawnCorrelator`, the same
 * write PostToolUse performs) before capturing.
 */
export type ClaudeStopAuthority =
  | ClaudeRunAuthority
  | Readonly<{ kind: "uncorrelated"; run: RunLocation; identity: TaskIdentity }>;

/** Everything run resolution reads, gathered at the hook boundary. */
export type ClaudeRunContext = Readonly<{
  /** `LOOM_ORCHESTRATION_RUNS_ROOT`, when set. */
  runsRoot: string | undefined;
  /** `LOOM_ORCHESTRATION_RUN_DIR`, when set. */
  runDirectory: string | undefined;
  /** Where session run bindings live (`subagentDir()`). */
  bindingDirectory: string;
  /** The hook payload's `session_id` — the parent Claude Code session. */
  sessionId: string | undefined;
}>;

/**
 * Gather a hook's run-resolution inputs at its boundary: the explicit
 * environment authority, the binding registry location, and the payload's
 * `session_id` — the PARENT session that published its bindings, for the main
 * agent's PostToolUse and a subagent's SubagentStop alike (a subagent's own
 * transcript lines carry that same id). A non-string id is no id.
 */
export function claudeRunContext(
  sessionId: unknown,
  env: NodeJS.ProcessEnv = process.env,
  bindingDirectory: string = subagentDir(),
): ClaudeRunContext {
  return Object.freeze({
    runsRoot: env[RUNS_ROOT_ENV],
    runDirectory: env[RUN_DIR_ENV],
    bindingDirectory,
    sessionId: typeof sessionId === "string" ? sessionId : undefined,
  });
}

const UNBOUND: ClaudeRunAuthority = Object.freeze({ kind: "unbound" });
const bound = (run: RunLocation): ClaudeRunAuthority => Object.freeze({ kind: "bound", run: Object.freeze({ ...run }) });

function sessionBindings(context: ClaudeRunContext): BindingResult<readonly SessionRunBinding[]> {
  if (context.sessionId === undefined || context.sessionId === "") {
    return failed("Claude orchestration hook payload names no session_id, so no session run binding can be read");
  }
  return readSessionRunBindings(context.bindingDirectory, context.sessionId, "claude-code");
}

/**
 * What a Review Request Marker's id-only resolution reads for a Claude hook:
 * the explicit `LOOM_ORCHESTRATION_*` run, and this session's bindings, read
 * only when asked (never under an explicit run). These are the sources a
 * marked prompt's identity resolves through, so a marker and its recomposed
 * text name one run.
 */
export type ClaudeRequestRunSources = Readonly<{
  explicit: BindingResult<RunLocation | null>;
  bindings: () => BindingResult<readonly SessionRunBinding[]>;
}>;

export function claudeRequestRunSources(context: ClaudeRunContext): ClaudeRequestRunSources {
  return Object.freeze({ explicit: explicitRun(context, "claude-code"), bindings: () => sessionBindings(context) });
}

/**
 * The run and issued identity a spawn's Review Request Marker names, for a
 * boundary that sees the marker rather than its recomposed text (Claude's
 * PostToolUse, should its payload carry the call as the parent wrote it): the
 * id-only arm of the Issuing Run rule (`resolveRequestIssuingRun`), then the
 * request's issued context digest. None, several or an unreadable run fails
 * closed, as a marked prompt's resolution does.
 */
export function resolveClaudeMarkedRequest(
  context: ClaudeRunContext,
  requestId: RequestId,
): BindingResult<Readonly<{ run: RunLocation; identity: TaskIdentity }>> {
  const { explicit, bindings } = claudeRequestRunSources(context);
  const resolution = resolveRequestIssuingRun(explicit, bindings, requestId, "claude-code");
  if (resolution.kind !== "resolved") return failed(resolution.message);
  const issued = readIssuedIdentities(resolution.run);
  if (!issued.ok) return issued;
  const identity = issued.value.find((candidate) => candidate.requestId === requestId);
  return identity === undefined
    ? failed(`run ${resolution.run.runDirectory} issued no request ${requestId}`)
    : ok(Object.freeze({ run: resolution.run, identity: Object.freeze({ requestId, contextDigest: identity.contextDigest }) }));
}

/**
 * Resolve the run that issued `identity`, the request identity a spawn
 * prompt's authority markers name. Markers are a claim of engine authority:
 * the explicit run when one is set, otherwise exactly one session binding
 * must have issued that request under that context digest, or the claim fails
 * closed. (A spawn with no markers claims nothing and never reaches this
 * question.)
 */
export function resolveClaudeSpawnRun(
  context: ClaudeRunContext,
  identity: TaskIdentity,
): BindingResult<RunLocation> {
  const explicit = explicitRun(context, "claude-code");
  if (!explicit.ok) return explicit;
  return resolveIssuingRun(
    explicit.value,
    { bindings: () => sessionBindings(context), issuedIdentities: readIssuedIdentities },
    [identity],
    "claude-code",
  );
}

/**
 * The duplicate-spawn pre-check of a Claude spawn (loom#258): the refusal when
 * the issued request its prompt names already has a live, captured or
 * terminally rejected attempt, or null when the spawn may proceed.
 *
 * Claude names its child only after the spawn returns, so the binding claim is
 * the PostToolUse/SubagentStop correlator write (`recordHarnessCorrelator`).
 * This read refuses the duplicate BEFORE a second child exists, where that
 * claim could only refuse to correlate a child already running. It judges a
 * prospective spawn, which is never a re-observation.
 *
 * Only the duplicate question is asked here, and only a spawn no run issued
 * proceeds unjudged: a prompt with no bound markers, markers no session
 * binding issued, or an explicit run that issued no such request. Every other
 * way the question cannot be answered — a half-set explicit pair, an
 * unreadable binding registry or run, two bindings that both issued it — is a
 * failure, which the PreToolUse gate turns into a block: whether the request
 * is already spawned is then unknown, and admitting it would let the second
 * child start before the correlator claim could refuse it.
 */
export function claudeDuplicateSpawnRefusal(
  context: ClaudeRunContext,
  prompt: string,
): BindingResult<string | null> {
  const identity = parseIssuedTaskIdentity(prompt);
  if (identity.kind !== "bound") return ok(null);
  const issuing = classifyIssuingRun(
    explicitRun(context, "claude-code"),
    { bindings: () => sessionBindings(context), issuedIdentities: readIssuedIdentities },
    [identity],
    "claude-code",
  );
  return match(issuing)
    .with({ kind: "unknown" }, () => ok(null))
    .with({ kind: "ambiguous" }, { kind: "unreadable" }, ({ message }) => unjudged(identity, message))
    .with({ kind: "resolved" }, ({ run }) => judgeClaudeSpawn(run, identity))
    .exhaustive();
}

/** The one failure of a spawn whose duplicate question cannot be answered. */
const unjudged = (identity: TaskIdentity, cause: string): BindingResult<never> =>
  failed(`cannot tell whether issued request ${identity.requestId} is already spawned: ${cause}`);

/** The duplicate refusal of `identity`'s prospective spawn in `run`, or null
 *  when the run did not issue it or the spawn is admitted. */
function judgeClaudeSpawn(run: RunLocation, identity: TaskIdentity): BindingResult<string | null> {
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

/** Does this bound run hold a Claude correlator for `nativeId`? Absent runs hold nothing. */
function correlatesAgent(binding: SessionRunBinding, nativeId: string): BindingResult<boolean> {
  // A run directory removed after its binding was published (a finished run
  // cleaned up, a test fixture) can hold no reservation to capture into, so it
  // cannot claim this agent. Anything else that is not a readable run is a
  // fault: it may well hold the reservation this stop answers.
  const entry = inspectRunDirectoryEntry(binding.runsRoot, binding.runDirectory);
  if (!entry.ok) return failed(entry.error.message);
  if (entry.value.kind === "absent") return ok(false);
  const opened = openRegisteredRunDirectory(binding.runsRoot, binding.runDirectory);
  if (!opened.ok) return failed(opened.error.message);
  const correlator = opened.value.readHarnessCorrelator("claude", nativeId);
  if (!correlator.ok) return failed(correlator.error.message);
  return ok(correlator.value !== null);
}

/**
 * Resolve the run a SubagentStop belongs to.
 *
 * Explicit authority wins unchanged. Otherwise the bound run whose correlator
 * records this native `agent_id` owns the stop; a correlator in several bound
 * runs is ambiguous and fails closed. With no correlator anywhere, the agent's
 * own spawn prompt (`spawnPrompt`, read lazily and only then) decides: no
 * authority marker means an ordinary ad-hoc agent, malformed markers fail
 * closed, and a bound identity names the request (and its digest) whose
 * correlator the caller must record before capturing (see ClaudeStopAuthority).
 */
export function resolveClaudeStopRun(
  context: ClaudeRunContext,
  nativeId: string,
  spawnPrompt: () => BindingResult<string | null>,
): BindingResult<ClaudeStopAuthority> {
  const explicit = explicitRun(context, "claude-code");
  if (!explicit.ok) return explicit;
  if (explicit.value !== null) return ok(bound(explicit.value));
  // A session with no published binding has no run for any of its agents, and
  // a session id that is absent or unsafe as a file name can name no registry
  // at all. (The spawn side refuses that case: there a marker claims a run.)
  if (parseSessionId(context.sessionId ?? "") === null) return ok(UNBOUND);
  const bindings = sessionBindings(context);
  if (!bindings.ok) return bindings;
  if (bindings.value.length === 0) return ok(UNBOUND);
  if (nativeId.length === 0) {
    return failed("Claude SubagentStop names no agent_id, so it cannot be proven outside this session's bound runs");
  }

  const owners: SessionRunBinding[] = [];
  for (const binding of bindings.value) {
    const correlated = correlatesAgent(binding, nativeId);
    if (!correlated.ok) return correlated;
    if (correlated.value) owners.push(binding);
  }
  if (owners.length > 1) {
    return failed(`Claude agent ${nativeId} is correlated in multiple session-bound runs`);
  }
  if (owners.length === 1) {
    return ok(bound({ runsRoot: owners[0].runsRoot, runDirectory: owners[0].runDirectory }));
  }

  const prompt = spawnPrompt();
  if (!prompt.ok) return prompt;
  if (prompt.value === null) return ok(UNBOUND);
  const identity = parseIssuedTaskIdentity(prompt.value);
  if (identity.kind === "unbound") return ok(UNBOUND);
  if (identity.kind === "malformed") return failed(`Claude orchestration prompt ${identity.reason}`);
  const claimed: TaskIdentity = Object.freeze({ requestId: identity.requestId, contextDigest: identity.contextDigest });
  // The explicit run was ruled out above, so only the bindings already read decide.
  const run = resolveIssuingRun(
    null,
    { bindings: () => bindings, issuedIdentities: readIssuedIdentities },
    [claimed],
    "claude-code",
  );
  return run.ok ? ok(Object.freeze({ kind: "uncorrelated" as const, run: run.value, identity: claimed })) : run;
}

/**
 * Record that Claude agent `nativeId` answers the issued request its prompt's
 * authority markers name.
 *
 * The one correlator write both Claude boundaries share: PostToolUse after a
 * spawn returns, and SubagentStop when a foreground spawn finished first. The
 * named request must be issued in this run for this role under the exact
 * context digest the prompt carries, so an explicit run (which resolution
 * does not open) is held to the same identity as a session-bound one. The
 * underlying write is idempotent for identical authority and refuses a
 * conflicting one, so whichever boundary runs second either agrees or fails.
 */
export async function recordClaudeSpawnCorrelator(
  run: RunLocation,
  spawn: Readonly<{ identity: TaskIdentity; role: string; nativeId: string }>,
): Promise<BindingResult<null>> {
  const { identity } = spawn;
  const opened = openRegisteredRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) return failed(opened.error.message);
  const issued = opened.value.readIssuedRequests();
  if (!issued.ok) return failed(issued.error.message);
  const request = issued.value.find(({ requestId }) => requestId === identity.requestId);
  if (request === undefined) return failed(`Claude spawn claims unissued request ${identity.requestId}`);
  if (request.contextDigest !== identity.contextDigest) {
    return failed(`Claude spawn request ${request.requestId} names context ${identity.contextDigest}, not its issued context ${request.contextDigest}`);
  }
  if (request.role !== spawn.role) {
    return failed(`Claude spawn request ${request.requestId} belongs to ${request.role}, not ${spawn.role}`);
  }
  const recorded = await opened.value.recordHarnessCorrelator({
    schemaVersion: 1,
    harness: "claude",
    nativeId: spawn.nativeId,
    requestId: request.requestId,
    role: request.role,
    attempt: request.attempt,
  });
  return recorded.ok ? ok(null) : failed(recorded.error.message);
}
