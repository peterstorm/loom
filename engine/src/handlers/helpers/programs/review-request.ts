/**
 * Review Request expansion — a spawn whose whole task is
 * `LOOM_REVIEW_REQUEST: <request-id>` becomes the text the engine issued for
 * that request, recomposed from protected state (loom#258).
 *
 * The orchestrator never authors a run-issued request's prompt: the façade
 * prints the marker (`projectReviewRequestMarkers`), and the spawn boundary
 * calls this one expansion, which recomposes the text with the SAME function
 * that issued it (`renderExtractionOnlyTask` → `renderIssuedRequestTask`) from
 * the run's registration, the request's published authority, its immutable
 * context packet and the run's durable rejection records. No copy is trusted,
 * because no copy exists.
 *
 * The expansion answers for every harness that expands the marker, so each
 * refusal is decided once:
 *
 *  1. `malformed` — the task claims the marker but is not exactly one;
 *  2. `unknown` — no bound run issued the id (or the explicit run did not);
 *  3. `ambiguous` — several bound runs issued it; each is named;
 *  4. `unresolvable` — the session's bindings or the explicit run pair cannot
 *     be read, so no run can be chosen;
 *  5. `unsettled` — the request's run, authority, attempt, packet or rejection
 *     record cannot be read, or its text cannot be rendered from them;
 *  6. `duplicate` — the request already has a live, captured or terminally
 *     rejected attempt (the Request Attempt Claim, `judgeSpawn`);
 *  7. `agent-mismatch` — the spawn names an agent other than the request's
 *     role, or names none;
 *  8. `unlicensed` — a retry whose appendix words a spawn boundary cannot
 *     re-read (spec-check, security verifier), so its text never travels as a
 *     marker;
 *  9. `incoherent` — the recomposed text's own authority markers do not bind
 *     the named request and its context digest (`incoherentRecomposition`).
 *
 * Shell: it opens the run and reads it, and never writes. Each harness maps an
 * expansion to its own wire shape.
 */
import { match } from "ts-pattern";
import type { AgentRequestAuthority, DomainResult, RequestId } from "../../../core/orchestration-contract";
import { PROSPECTIVE_SPAWN, type DuplicateSpawn } from "../../../core/request-attempt";
import {
  parseReviewRequestMarker,
  reviewRequestMarkerLicense,
  type ReviewRequestExpandingHarness,
} from "../../../core/review-request-marker";
import { spawnableAgentName } from "../../../core/model-profiles";
import { parseIssuedTaskIdentity } from "../../../core/spawn-task-text";
import type { RetryAppendix } from "../../../core/issued-request-task";
import { judgeSpawn, openRegisteredRunDirectory, type RunDirHandle } from "../../../orchestration/run-directory-handle";
import {
  resolveRequestIssuingRun,
  type BindingResult,
  type RunLocation,
  type SessionRunBinding,
} from "../../../orchestration/session-run-bindings";
import { stripNamespace } from "../../../utils/strip-namespace";
import { observeRunRetryAppendix } from "./retry-appendix-observation";
import { renderExtractionOnlyTask } from "./spawn-task";

/** Why a marker spawn is refused (see the module header for each arm). */
export type ReviewRequestRefusal =
  | Readonly<{ kind: "malformed"; reason: string }>
  | Readonly<{ kind: "unknown"; requestId: RequestId; reason: string }>
  | Readonly<{ kind: "ambiguous"; requestId: RequestId; runs: readonly RunLocation[]; reason: string }>
  | Readonly<{ kind: "unresolvable"; requestId: RequestId; reason: string }>
  | Readonly<{ kind: "unsettled"; requestId: RequestId; reason: string }>
  | Readonly<{ kind: "duplicate"; requestId: RequestId; duplicate: DuplicateSpawn; reason: string }>
  | Readonly<{ kind: "agent-mismatch"; requestId: RequestId; role: string; agent: string | null; harness: ReviewRequestExpandingHarness }>
  | Readonly<{ kind: "unlicensed"; requestId: RequestId; reason: string }>
  | Readonly<{ kind: "incoherent"; requestId: RequestId; reason: string }>;

/**
 * One spawn's task, expanded: `none` (no marker — an ordinary prompt the
 * harness leaves alone), `expanded` (the recomposed text and the request and
 * run it binds), or `refused`.
 */
export type ReviewRequestExpansion =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "expanded"; run: RunLocation; authority: AgentRequestAuthority; task: string }>
  | Readonly<{ kind: "refused"; refusal: ReviewRequestRefusal }>;

/** Everything one expansion reads, gathered at the harness boundary. */
export type ReviewRequestExpansionInput = Readonly<{
  /** The spawn's whole task text. */
  task: string;
  /** The spawned agent, namespaced or not (`loom:code-reviewer`), or null
   *  when the spawn names none. */
  agent: string | null;
  /** The parent harness whose spawn boundary expands: only a harness the
   *  marker is printed to (`REVIEW_REQUEST_EXPANDING_HARNESSES`) can call this. */
  harness: ReviewRequestExpandingHarness;
  /** The explicit `LOOM_ORCHESTRATION_*` run, as `explicitRun` read it. */
  explicit: BindingResult<RunLocation | null>;
  /** This session's bindings, read only when no explicit run is set. */
  bindings: () => BindingResult<readonly SessionRunBinding[]>;
}>;

const NONE: ReviewRequestExpansion = Object.freeze({ kind: "none" as const });
const refused = (refusal: ReviewRequestRefusal): ReviewRequestExpansion => Object.freeze({ kind: "refused" as const, refusal });
const NO_APPENDIX: DomainResult<RetryAppendix, string> = Object.freeze({ ok: true as const, value: Object.freeze({ kind: "none" as const }) });

/** Expand one spawn's task (see `ReviewRequestExpansion`). Never throws: a
 *  render that throws is an `unsettled` request. */
export async function expandReviewRequest(input: ReviewRequestExpansionInput): Promise<ReviewRequestExpansion> {
  const parsed = parseReviewRequestMarker(input.task);
  if (parsed.kind === "none") return NONE;
  if (parsed.kind === "malformed") return refused({ kind: "malformed", reason: parsed.reason });
  const { requestId } = parsed;
  return match(resolveRequestIssuingRun(input.explicit, input.bindings, requestId, input.harness))
    .with({ kind: "resolved" }, ({ run }) => expandInRun(run, requestId, input.agent, input.harness))
    .with({ kind: "unknown" }, ({ message }) => refused({ kind: "unknown", requestId, reason: message }))
    .with({ kind: "ambiguous" }, ({ runs, message }) => refused({ kind: "ambiguous", requestId, runs, reason: message }))
    .with({ kind: "unreadable" }, ({ message }) => refused({ kind: "unresolvable", requestId, reason: message }))
    .exhaustive();
}

/** The expansion of `requestId` in the run that issued it: the request's
 *  authority, its attempt, its spawning agent and license, then its text. */
async function expandInRun(
  run: RunLocation, requestId: RequestId, rawAgent: string | null, harness: ReviewRequestExpandingHarness,
): Promise<ReviewRequestExpansion> {
  const unsettled = (reason: string): ReviewRequestExpansion => refused({ kind: "unsettled", requestId, reason });
  const opened = openRegisteredRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) return unsettled(opened.error.message);
  const handle = opened.value;
  const issued = handle.readIssuedRequests();
  if (!issued.ok) return unsettled(issued.error.message);
  const authority = issued.value.find((candidate) => candidate.requestId === requestId);
  if (authority === undefined) {
    return refused({ kind: "unknown", requestId, reason: `run ${run.runDirectory} issued no request ${requestId}` });
  }

  const judged = judgeSpawn(handle, authority, PROSPECTIVE_SPAWN);
  if (!judged.ok) return unsettled(judged.error);
  if (judged.value.kind === "refused") {
    return refused({ kind: "duplicate", requestId, duplicate: judged.value.duplicate, reason: judged.value.message });
  }

  const agent = rawAgent === null ? null : stripNamespace(rawAgent);
  if (agent !== authority.role) return refused({ kind: "agent-mismatch", requestId, role: authority.role, agent, harness });

  // The licence names the appendix to observe, and never a frame-only one, so
  // every licensed request's whole text is recomposable here.
  const license = reviewRequestMarkerLicense(authority);
  if (license.kind === "unlicensed") return refused({ kind: "unlicensed", requestId, reason: license.reason });
  const appendix = license.appendix === null
    ? NO_APPENDIX
    : await observeRunRetryAppendix(handle, authority, license.appendix, issued.value);
  if (!appendix.ok) return unsettled(appendix.error);
  return recomposed(run, handle, authority, appendix.value);
}

/** The request's text, rendered by the function that issued it, and refused
 *  unless its own authority markers bind exactly this request and digest. */
function recomposed(run: RunLocation, handle: RunDirHandle, authority: AgentRequestAuthority, appendix: RetryAppendix): ReviewRequestExpansion {
  const { requestId } = authority;
  let task: string;
  try {
    task = renderExtractionOnlyTask({ handle, authority, appendix }).task;
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return refused({ kind: "unsettled", requestId, reason: `its text cannot be recomposed: ${cause}` });
  }
  const incoherence = incoherentRecomposition(authority, task);
  if (incoherence !== null) return refused({ kind: "incoherent", requestId, reason: incoherence });
  return Object.freeze({ kind: "expanded" as const, run, authority, task });
}

/**
 * Why a recomposed `task` does not stand for `authority`, or null when its own
 * authority markers bind exactly that request and context digest. Pure: the
 * last check before a recomposed text replaces a marker, so a render that ever
 * named another request is refused, never dispatched.
 */
export function incoherentRecomposition(authority: AgentRequestAuthority, task: string): string | null {
  const identity = parseIssuedTaskIdentity(task);
  if (identity.kind === "bound" && identity.requestId === authority.requestId && identity.contextDigest === authority.contextDigest) {
    return null;
  }
  const found = identity.kind === "bound" ? `${identity.requestId}@${identity.contextDigest}` : identity.kind;
  return `the recomposed text binds ${found}, not ${authority.requestId}@${authority.contextDigest}`;
}

/** The operator-facing text of one refusal; each arm says its own way forward. */
export function describeReviewRequestRefusal(refusal: ReviewRequestRefusal): string {
  return match(refusal)
    .with({ kind: "malformed" }, ({ reason }) => `review request marker refused: ${reason}`)
    .with({ kind: "unknown" }, ({ requestId, reason }) =>
      `review request ${requestId} refused: unknown request (${reason}); spawn only an id the façade emitted in this session`)
    .with({ kind: "ambiguous" }, ({ requestId, reason }) =>
      `review request ${requestId} refused: ambiguous request (${reason}); pin the run with LOOM_ORCHESTRATION_RUNS_ROOT and LOOM_ORCHESTRATION_RUN_DIR`)
    .with({ kind: "unresolvable" }, ({ requestId, reason }) =>
      `review request ${requestId} refused: its run cannot be resolved (${reason})`)
    .with({ kind: "unsettled" }, ({ requestId, reason }) =>
      `review request ${requestId} refused: its text cannot be recomposed from the run (${reason})`)
    .with({ kind: "duplicate" }, ({ reason }) => reason)
    .with({ kind: "agent-mismatch" }, ({ requestId, role, agent, harness }) =>
      `review request ${requestId} refused: it was issued to ${role}, ` +
        `${agent === null ? "but the spawn names no agent" : `not ${agent}`}; spawn it as ${spawnableAgentName(role, harness)}`)
    .with({ kind: "unlicensed" }, ({ requestId, reason }) =>
      `review request ${requestId} refused: it may not travel as a marker (${reason}); spawn it with the task text the façade printed`)
    .with({ kind: "incoherent" }, ({ requestId, reason }) =>
      `review request ${requestId} refused: incoherent render (${reason})`)
    .exhaustive();
}
