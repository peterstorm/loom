/**
 * Request-bound review run authority under Pi.
 *
 * Everything that ties a Pi spawn or result to an exactly issued Run
 * Directory request: the task's request/context markers, the session's run
 * bindings, the one authentication of an issued review request against its
 * registered program and immutable publication (shared by the Spawn
 * Admission's emission port and result capture), recording native
 * correlators before dispatch, and authenticating and terminalising results
 * against their correlated request. The witnesses of captured transcripts
 * the review-authority bridge replays are a separate injected aggregate,
 * `pi/trusted-review-witness.ts`.
 */

import type { AdmittedSpawnItem, SpawnAdmissionPorts } from "../engine/src/core/spawn-admission";
import { createHash } from "node:crypto";
import {
  issuedReviewerPayloadClaim,
  qualifyIssuedSpawnEmissionRoute,
  type IssuedSpawnEmissionAuthority,
} from "../engine/src/core/issued-emission-capability";
import type { LoomAgentName } from "../engine/src/core/model-profiles";
import { hasStandaloneReviewContext } from "../engine/src/core/review-output";
import { subagentDir } from "../engine/src/config";
import {
  describeCaptureFailure,
  resolveCorrelatedRequest,
  RUN_DIR_ENV,
  RUNS_ROOT_ENV,
  terminalCaptureRefusal,
  terminalizeCaptureRejection,
  type CorrelatedRequestResolution,
} from "../engine/src/orchestration/harness-capture-runtime";
import { openRegisteredRunDirectory, type RunDirHandle } from "../engine/src/orchestration/run-directory-handle";
import {
  parseRegisteredFacadeProgram,
  publishedReviewerRequest,
  renderIssuedRequestHead,
} from "../engine/src/handlers/helpers/programs";
import {
  observeRefutationRetry,
  observeStandaloneRetry,
  observeWaveReviewerRetry,
} from "../engine/src/handlers/helpers/programs/retry-appendix-observation";
import { appendixText, licensedAppendixKind } from "../engine/src/core/issued-request-task";
import { securityVerifierRetryAppendixFrame, specCheckRetryAppendixFrame } from "../engine/src/core/reviewer-retry";
import {
  issuedTaskForDispatch,
  parseIssuedTaskIdentity,
  type LicensedAppendixTail,
  type TaskIdentity,
} from "../engine/src/core/spawn-task-text";
import {
  explicitRun,
  failed,
  ok,
  readSessionRunBindings,
  resolveIssuingSessionBinding,
  type BindingResult,
  type RunLocation,
  type SessionRunBinding,
} from "../engine/src/orchestration/session-run-bindings";
import { captureKey } from "../engine/src/core/harness-capture";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";
import type {
  AgentRequestAuthority,
  ContextDigest,
  RequestId,
} from "../engine/src/core/orchestration-contract";
import { piSpawnRosterId, replacePiSpawnTask } from "./tool-input";
import { describeChildLaunchRouteRefusal, routedChildLaunchRoute } from "../engine/src/utils/child-launch-route";

/**
 * The issued request identity a Pi task's authority markers name, or `null`
 * when it carries none. Pi's spawn and result boundaries fail by throwing, so
 * malformed markers throw here, naming the item.
 */
export function piTaskIdentity(task: string, item: string): TaskIdentity | null {
  const identity = parseIssuedTaskIdentity(task);
  if (identity.kind === "unbound") return null;
  if (identity.kind === "malformed") throw new Error(`${item} carries unusable authority markers: ${identity.reason}`);
  return Object.freeze({ requestId: identity.requestId, contextDigest: identity.contextDigest });
}

/** The explicit run the Pi process environment names, or `null`; half of one throws. */
function piExplicitRun(): RunLocation | null {
  const explicit = explicitRun({ runsRoot: process.env[RUNS_ROOT_ENV], runDirectory: process.env[RUN_DIR_ENV] }, "pi");
  if (!explicit.ok) throw new Error(explicit.message);
  return explicit.value;
}

/** An open Run Directory and the requests it issued, as read when it was opened. */
type PiOpenedRun = Readonly<{ handle: RunDirHandle; issued: readonly AgentRequestAuthority[] }>;

/**
 * The run that issued a Pi task's identities, opened once, with its binding:
 * the run identity Pi's reservations and review witnesses carry.
 */
export type PiIssuingRun = PiOpenedRun & Readonly<{ binding: SessionRunBinding }>;

/** Open a registered run and read its issued requests — Pi's one open-and-read. */
function openPiRun(run: RunLocation): BindingResult<PiOpenedRun> {
  const opened = openRegisteredRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) return failed(opened.error.message);
  const issued = opened.value.readIssuedRequests();
  return issued.ok ? ok(Object.freeze({ handle: opened.value, issued: issued.value })) : failed(issued.error.message);
}

const runKey = ({ runsRoot, runDirectory }: RunLocation): string => `${runsRoot}\0${runDirectory}`;

/** A short, stable digest of one task text, for a refusal that must name which
 *  side differs without pasting two prompts into a log line. */
const textDigest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

/**
 * The run that issued every one of `identities`, opened once: `explicit` when
 * set (its binding lists every request it issued), otherwise exactly one of
 * this Pi session's bindings through the shared `resolveIssuingSessionBinding`.
 * The session decision's issued-identities read is this same open-and-read,
 * kept per run, so the handle returned is the one whose issued requests
 * proved the identities — no second open can observe a different run.
 * Throws on any refusal (Pi's fail-spawn boundary).
 */
export function piIssuingRun(
  rawSessionId: string,
  explicit: RunLocation | null,
  identities: readonly TaskIdentity[],
): PiIssuingRun {
  const unwrap = <T>(result: BindingResult<T>): T => {
    if (!result.ok) throw new Error(result.message);
    return result.value;
  };
  if (explicit !== null) {
    const run = unwrap(openPiRun(explicit));
    return Object.freeze({
      ...run,
      binding: Object.freeze({
        ...run.handle.identity,
        requestIds: Object.freeze(run.issued.map(({ requestId }) => requestId)),
        resultDigest: null,
      }),
    });
  }
  // Every run the decision opens, by location: the winner is one of them.
  const opened = new Map<string, PiOpenedRun>();
  const binding = unwrap(resolveIssuingSessionBinding({
    bindings: () => readSessionRunBindings(subagentDir(), rawSessionId, "pi"),
    issuedIdentities: (run) => {
      const read = openPiRun(run);
      if (!read.ok) return read;
      opened.set(runKey(run), read.value);
      return ok(read.value.issued);
    },
  }, identities, "pi"));
  const run = opened.get(runKey(binding));
  if (run === undefined) throw new Error(`Pi issuing run ${binding.runId} was resolved without being opened`);
  return Object.freeze({ ...run, binding });
}

type PiRegisteredReviewProgram =
  | Readonly<{ kind: "standalone-review" | "wave-gate"; schemaVersion: 1 }>
  | Readonly<{
      kind: "standalone-review" | "wave-gate";
      schemaVersion: 2;
      reviewerProtocol: Readonly<{ version: 2 | 4; schemaDigest: string }>;
    }>
  | Readonly<{
      kind: "standalone-review";
      schemaVersion: 3;
      reviewerProtocol: Readonly<{ version: 3; schemaDigest: string }>;
    }>;

type PiIssuedReviewRequest = Readonly<{
  runId: string;
  requestId: RequestId;
  contextDigest: ContextDigest;
  program: string;
  role: string;
}>;

export type PiIssuedReviewRequestClass =
  | Readonly<{
      kind: "review-program-emission";
      claim: ReturnType<typeof issuedReviewerPayloadClaim>;
    }>
  | Readonly<{
      kind: "refutation-panel-extraction";
      claim: ReturnType<typeof issuedReviewerPayloadClaim>;
    }>
  /** A `security-verification` verifier request (ADR-0067): extraction-only,
   *  its result parsed by the program itself, never an emission tool. */
  | Readonly<{
      kind: "security-verification-extraction";
      claim: ReturnType<typeof issuedReviewerPayloadClaim>;
    }>;

/**
 * Classify one exactly reserved request against its enclosing registered
 * review program. A refutation panel is a child program of standalone-review
 * or wave-gate, not a second facade registration. Until that child request
 * carries its own issued emission descriptor, its authenticated capability is
 * deliberately represented by the archived no-schema claim: the parent gate
 * therefore preserves final-message extraction and cannot infer a tool from
 * the verifier Agent's broader catalog eligibility.
 */
export function classifyPiIssuedReviewRequest(
  registeredRunId: string,
  program: PiRegisteredReviewProgram,
  request: PiIssuedReviewRequest,
): DomainResult<PiIssuedReviewRequestClass, Readonly<{ message: string }>> {
  if (request.runId !== registeredRunId) {
    return failure({ message: `request ${request.requestId} belongs to another orchestration run` });
  }
  if (request.program === program.kind) {
    return success({
      kind: "review-program-emission",
      claim: issuedReviewerPayloadClaim(program, request),
    });
  }
  if (request.program === "refutation-panel" && request.role === "review-verifier-agent") {
    return success({
      kind: "refutation-panel-extraction",
      claim: issuedReviewerPayloadClaim({ schemaVersion: 1 }, request),
    });
  }
  return failure({ message: `request ${request.requestId} has no matching registered review program` });
}

/**
 * Classify a request of a registered `security-verification` run (ADR-0067):
 * only that run's own `security-verifier-agent` requests belong to it. Its
 * claim is the archived no-schema claim, so admission owes no emission tool
 * and capture keeps final-message extraction — the program admits the bytes.
 */
export function classifyPiSecurityVerificationRequest(
  registeredRunId: string,
  request: PiIssuedReviewRequest,
): DomainResult<PiIssuedReviewRequestClass, Readonly<{ message: string }>> {
  if (request.runId !== registeredRunId) {
    return failure({ message: `request ${request.requestId} belongs to another orchestration run` });
  }
  return request.program === "security-verification" && request.role === "security-verifier-agent"
    ? success({ kind: "security-verification-extraction", claim: issuedReviewerPayloadClaim({ schemaVersion: 1 }, request) })
    : failure({ message: `request ${request.requestId} is not a security-verification verifier request` });
}

type PublishedPiReviewRouteAuthority = Readonly<{
  role: LoomAgentName;
  harnessBinding: Readonly<{
    pi: Readonly<{ provider: string; model: string }>;
  }>;
}>;

/**
 * Qualify one classified request from its exact authenticated publication.
 * The request's frozen Pi provider/model binding and the shell-observed routed
 * child route are the only route inputs: task text, role eligibility, and the
 * parent's mutable model cannot upgrade extraction-only authority. A hard
 * qualification refusal, or a child route that cannot be resolved (a served
 * target whose model is unknown), remains a typed authority failure for the
 * spawn gate rather than a silent degradation.
 */
export function qualifyPiIssuedReviewRequest(
  classified: PiIssuedReviewRequestClass,
  published: PublishedPiReviewRouteAuthority,
): DomainResult<IssuedSpawnEmissionAuthority, Readonly<{ message: string }>> {
  const childRoute = routedChildLaunchRoute(published.role);
  if (!childRoute.ok) return failure({ message: describeChildLaunchRouteRefusal(published.role, childRoute) });
  const route = qualifyIssuedSpawnEmissionRoute(
    classified.claim,
    published,
    true,
    childRoute.value,
  );
  if (route.kind === "refused") {
    return failure({
      message: `emission route qualification refused for request ${classified.claim.requestId}: ${route.reason}`,
    });
  }
  return success({ role: published.role, claim: classified.claim, route });
}

/** Route qualification is the one substitutable pure adapter in this read:
 * RunDirectory reservation, registration, and publication authentication stay
 * fixed here. Production uses the frozen issued route; acceptance supplies the
 * explicit capable-route adapter already used by the T6 projection fixtures. */
export type PiIssuedReviewRouteQualifier = typeof qualifyPiIssuedReviewRequest;

type PublishedPiReviewRequest = Extract<ReturnType<typeof publishedReviewerRequest>, { ok: true }>["value"];

/**
 * What one reserved request means under its Run Directory's registered
 * program. `authenticated` is a review-program or refutation request whose
 * exact immutable publication independently authenticates the same
 * authority; every other arm names the one step that refused, so each shell
 * keeps its own rendering while both read the same facts.
 */
export type PiIssuedReviewRequestAuthentication =
  | Readonly<{
      kind: "authenticated";
      classified: PiIssuedReviewRequestClass;
      published: PublishedPiReviewRequest;
    }>
  | Readonly<{ kind: "registration-unreadable"; message: string }>
  | Readonly<{ kind: "registration-invalid"; message: string }>
  /** The Run Directory claims no program (`registration` is the raw read,
   *  `null` when the file is proven absent). */
  | Readonly<{ kind: "unclaimed-program"; registration: unknown }>
  /** A registered program that is not a review program. */
  | Readonly<{ kind: "other-program" }>
  | Readonly<{ kind: "unclassified"; message: string }>
  | Readonly<{ kind: "publication-unavailable"; message: string }>;

/**
 * The one issued-review-request authentication sequence: read and parse the
 * program registration, classify the request against it, then require its
 * exact immutable publication. Spawn admission (`readPiIssuedSpawnRequest`)
 * and result capture (`pi/review-capture.ts`) both cross this seam, so they
 * cannot drift on what an issued request means. The classified claim is
 * already exact: publication authenticates the same request id and context
 * digest it was derived from, and the program supplies the schema digest.
 */
export function authenticatePiIssuedReviewRequest(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  maximumBytes?: number,
): PiIssuedReviewRequestAuthentication {
  const stored = handle.readProgramRegistration(maximumBytes);
  if (!stored.ok) return Object.freeze({ kind: "registration-unreadable" as const, message: stored.error.message });
  const registration = parseRegisteredFacadeProgram(stored.value);
  if (registration.kind === "invalid") {
    return Object.freeze({ kind: "registration-invalid" as const, message: registration.message });
  }
  if (registration.kind === "unclaimed") {
    return Object.freeze({ kind: "unclaimed-program" as const, registration: stored.value });
  }
  const program = registration.program;
  if (program.kind !== "wave-gate" && program.kind !== "standalone-review" && program.kind !== "security-verification") {
    return Object.freeze({ kind: "other-program" as const });
  }
  const classified = program.kind === "security-verification"
    ? classifyPiSecurityVerificationRequest(handle.runId, request)
    : classifyPiIssuedReviewRequest(handle.runId, program, request);
  if (!classified.ok) return Object.freeze({ kind: "unclassified" as const, message: classified.error.message });
  // Reservation and registration do not issue a spawn. The exact immutable
  // publication receipt must independently authenticate this same authority.
  const published = publishedReviewerRequest(handle, request, maximumBytes);
  if (!published.ok) return Object.freeze({ kind: "publication-unavailable" as const, message: published.message });
  return Object.freeze({ kind: "authenticated" as const, classified: classified.value, published: published.value });
}

/** Authenticate a descriptor against this session's reserved Run Directory
 *  request before the pure admission may enable an emission capability. */
export function readPiIssuedSpawnRequest(
  sessionId: string | null,
  requestId: RequestId,
  contextDigest: ContextDigest,
  agent: LoomAgentName,
  qualifyRoute: PiIssuedReviewRouteQualifier = qualifyPiIssuedReviewRequest,
): ReturnType<SpawnAdmissionPorts["readIssuedRequest"]> {
  if (sessionId === null) return failure({ message: "Pi session identity is unavailable" });
  try {
    const { handle, issued } = piIssuingRun(sessionId, piExplicitRun(), [{ requestId, contextDigest }]);
    const matches = issued.filter((candidate) => candidate.requestId === requestId);
    if (matches.length !== 1 || matches[0].contextDigest !== contextDigest || matches[0].role !== agent) {
      return failure({ message: `no unique reserved ${agent} request ${requestId} binds context ${contextDigest}` });
    }
    const authenticated = authenticatePiIssuedReviewRequest(handle, matches[0]);
    return authenticated.kind === "authenticated"
      ? qualifyRoute(authenticated.classified, authenticated.published.authority)
      : failure({ message: piIssuedSpawnRequestRefusal(requestId, authenticated) });
  } catch (error) {
    return failure({ message: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * The spawn-admission diagnostic for every refusing authentication step.
 * Steps that already name their cause keep it verbatim; a request outside any
 * review program keeps the one generic refusal; a claimed-but-INVALID
 * registration keeps that generic refusal AND the parser's exact diagnostic,
 * so an operator with a corrupt registration learns why without re-reading
 * the file.
 */
export function piIssuedSpawnRequestRefusal(
  requestId: RequestId,
  refusal: Exclude<PiIssuedReviewRequestAuthentication, { kind: "authenticated" }>,
): string {
  const unmatched = `request ${requestId} has no matching registered review program`;
  switch (refusal.kind) {
    case "registration-unreadable":
    case "unclassified":
    case "publication-unavailable":
      return refusal.message;
    case "registration-invalid":
      return `${unmatched}: the program registration is invalid: ${refusal.message}`;
    case "unclaimed-program":
    case "other-program":
      return unmatched;
  }
}

/**
 * Record Pi spawn correlators into their reserved run-directory slots before dispatch.
 *
 * Pi's native correlator is `piSpawnRosterId(toolCallId, index, agent)` — the
 * same stable per-spawn identity the lifecycle registry already uses, and the
 * only thing available on both the spawn and result sides of a Pi batch. The
 * spawn side records it beside the reservation.
 *
 * What an ABSENT correlator means then depends on whether this result is bound
 * to a run at all. An unbound agent (no session run binding, no request markers)
 * belongs to nobody's run and is left alone — that is the ordinary ad-hoc case,
 * not a failure. A REQUEST-BOUND result whose correlator cannot be resolved is
 * the opposite: `piResultAuthorityProblem` names it, the result loop records it
 * as a processing error, and `persistCaptureRejection` terminalises the
 * reservation, because a run directory exists precisely to collect that result.
 *
 * This is a fail-spawn boundary and therefore throws when exact run/request
 * authority cannot be recorded. The tool-call guard catches the failure,
 * rolls back lifecycle reservations, and refuses dispatch.
 */
export async function recordPiSpawnCorrelators(
  itemAdmissions: readonly AdmittedSpawnItem[],
  rosterIds: readonly string[],
  rawSessionId: string,
  rawInput: unknown,
): Promise<SessionRunBinding | null> {
  if (itemAdmissions.length !== rosterIds.length) throw new Error("Pi correlator roster length does not match spawn batch");
  const parsedMarkers = itemAdmissions.map(({ item }, index) =>
    piTaskIdentity(item.task, `Pi spawn item ${index + 1}/${item.agent}`));
  const marked = parsedMarkers.filter((identity): identity is TaskIdentity => identity !== null);
  const explicit = piExplicitRun();
  if (marked.length === 0 && explicit === null) return null;
  if (marked.length !== itemAdmissions.length) {
    throw new Error("Pi orchestration spawn batch must not mix request-bound and unbound items");
  }
  const { binding: runBinding, handle, issued } = piIssuingRun(rawSessionId, explicit, marked);
  const captured = handle.readCapturedAttempts();
  if (!captured.ok) throw new Error(captured.error.message);
  const available = issued.filter(
    (request) => !captured.value.has(captureKey(request.slotId, request.attempt)),
  );
  const consumed = new Set<string>();
  const canonicalTasks: string[] = [];
  const resolved: { request: AgentRequestAuthority; expectation: AdmittedSpawnItem["emissionExpectation"] }[] = [];

  // PASS 1 — resolve and dispatch-check every item. Every refusal below throws
  // BEFORE any correlator is written, so a refused batch leaves no partial
  // admission evidence: a correlator names a child the tool call actually
  // dispatched, and the tool-call guard rolls the whole call back on any throw.
  for (const [index, admission] of itemAdmissions.entries()) {
    const { item } = admission;
    const markers = parsedMarkers[index];
    if (markers === null) throw new Error("Pi orchestration marker completeness invariant failed");
    const exactRequestId = markers.requestId;
    const request = available.find((candidate) => candidate.requestId === exactRequestId);
    if (request === undefined || consumed.has(request.requestId)) {
      throw new Error(`issued request ${exactRequestId} is unavailable for Pi spawn item ${index + 1}/${item.agent}`);
    }
    const captureRejection = handle.readCaptureRejection(request);
    if (!captureRejection.ok) throw new Error(captureRejection.error.message);
    if (captureRejection.value !== null) {
      const retryAuthority = request.attempt === 1
        ? "a new attempt-2 issuance is required"
        : "attempt 2 is terminal; no further issuance is permitted";
      throw new Error(
        `issued request ${exactRequestId} attempt ${request.attempt} is terminally rejected; ${retryAuthority}`,
      );
    }
    if (request.role !== item.agent) {
      throw new Error(`issued request ${exactRequestId} belongs to ${request.role}, not Pi spawn item role ${item.agent}`);
    }
    if (request.contextDigest !== markers.contextDigest) {
      throw new Error(`issued request ${exactRequestId} context digest does not match the Pi spawn marker`);
    }
    if (rosterIds[index] === undefined) throw new Error(`Pi spawn item ${index + 1} has no native correlator`);
    // Emission admission already authenticated this exact task's issuance
    // markers and descriptor. Re-rendering through the durable fallback here
    // could erase a descriptor selected by an explicit transport-route adapter;
    // extraction-only tasks retain the canonical re-render, and the engine's own
    // issued bytes are dispatched VERBATIM when the render reproduces their head
    // — publication's `Review Task T1.` binding (which the capture matcher
    // re-derives from the child's echo) sits inside that head, and an attempt-2
    // retry appendix follows it. A divergence is REFUSED here, never silently
    // substituted: dispatching the fresh render would prompt the child with text
    // the engine never reserved, surfacing later as an unattributable capture.
    const expectation = admission.emissionExpectation;
    const dispatched = expectation.kind === "emission-enabled"
      ? item.task
      : await extractionOnlyDispatch(handle, request, issued, item.task);
    resolved.push({ request, expectation });
    canonicalTasks.push(dispatched);
    consumed.add(request.requestId);
  }
  // PASS 2 — every dispatch decision held: record the admission decisions. The
  // correlator sits beside the reservation, so capture judges this child by the
  // route it was dispatched on, not by whatever the routing context resolves to
  // when the result arrives.
  for (const [index, { request, expectation }] of resolved.entries()) {
    const nativeId = rosterIds[index];
    if (nativeId === undefined) throw new Error(`Pi spawn item ${index + 1} has no native correlator`);
    const recorded = await handle.recordHarnessCorrelator({
      schemaVersion: 1,
      harness: "pi",
      nativeId,
      requestId: request.requestId,
      role: request.role,
      attempt: request.attempt,
      admittedEmission: expectation.kind === "emission-enabled"
        ? { kind: "enabled", route: { provider: expectation.route.provider, model: expectation.route.model } }
        : { kind: "not-enabled" },
    });
    if (!recorded.ok) throw new Error(recorded.error.message);
  }
  for (const [index, task] of canonicalTasks.entries()) replacePiSpawnTask(rawInput, index, task);
  return runBinding;
}

/** The task an extraction-only Pi child is dispatched with: the engine's issued
 *  bytes, once the fresh render and the run's own rejection record prove they
 *  are the engine's own.
 *
 *  The comparison render is the request's HEAD (`renderIssuedRequestHead`) —
 *  the render without its appendix — because the appendix is a composition of a
 *  rejection FACT rather than of the request's render facts: attempt 2 appends
 *  the words a durable record produces. So the head is proved by the render and
 *  the tail by the record (`licensedDispatchAppendix`), never by re-rendering
 *  attempt 2 and hoping both sides remembered the same reason.
 *
 *  `standalone` selects which render the issued head is compared against. It is
 *  read from the issued text's own marker because that is the fact publication
 *  composed the head from: a registration-derived value would compare the issued
 *  bytes against a DIFFERENT program's render and refuse a correct issuance (the
 *  fixture runs register a wave-gate program and publish on the standalone
 *  transport label). It narrows the comparison, never grants authority. Making
 *  the registration the one source is slice 1d: it needs the fixtures to
 *  register the program they publish as. The retry appendix's schema version has
 *  no such shortcut — it is a registration fact, so it is read from there. */
async function extractionOnlyDispatch(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  issued: readonly AgentRequestAuthority[],
  issuedTask: string,
): Promise<string> {
  const rendered = renderIssuedRequestHead({
    handle,
    authority: request,
    emissionAuthority: null,
    options: { standalone: hasStandaloneReviewContext(issuedTask) },
  });
  const licensed = await licensedDispatchAppendix(handle, request, issued, rendered.route);
  if (!licensed.ok) {
    throw new Error(`cannot dispatch issued request ${request.requestId} (${request.role}, attempt ${request.attempt}): ` +
      `${licensed.error} (issued task ${textDigest(issuedTask)})`);
  }
  const dispatch = issuedTaskForDispatch({ rendered: rendered.task, issuedTask, licensed: licensed.value });
  if (dispatch.kind === "refused") {
    throw new Error(
      `cannot dispatch issued request ${request.requestId} (${request.role}, attempt ${request.attempt}): ` +
      `${dispatch.reason} (fresh render ${textDigest(rendered.task)}, issued task ${textDigest(issuedTask)})`,
    );
  }
  return dispatch.task;
}

/**
 * The retry appendix an issued request licenses, observed from the run's own
 * durable records — the same reading the drive that re-issues the retry makes,
 * so dispatch equality is equality with the engine's record rather than with a
 * second render.
 *
 * A first attempt (and a program with no retry machinery) licenses nothing.
 * The three programs whose rejections are run-directory facts license their
 * WORDS: the standalone reviewer's journal event, the Wave reviewer's frozen
 * retry packet, the Refutation Panel's journal event. A spec-check rejection is
 * a decision under the Wave's epoch floor (the project state file) and a
 * security verifier's is a parse of its parent-supplied brief — neither is a
 * fact this spawn boundary may re-read — so those two license their FRAME, and
 * the check proves the frame around one line of facts it cannot name.
 *
 * Absence is a refusal, never a weaker check: a retry with no durable rejection
 * record was published by an engine that could not have named the defect, and
 * dispatching it anyway would prompt the child with text no record justifies.
 */
async function licensedDispatchAppendix(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  issued: readonly AgentRequestAuthority[],
  route: Parameters<typeof appendixText>[0],
): Promise<DomainResult<LicensedAppendixTail, string>> {
  if (request.attempt === 1) return success({ kind: "none" });
  const licensed = licensedAppendixKind(request);
  switch (licensed) {
    case null:
      return success({ kind: "none" });
    case "spec-check-retry":
      return success({ kind: "frame-only", frame: specCheckRetryAppendixFrame() });
    case "security-verifier-retry":
      return success({ kind: "frame-only", frame: securityVerifierRetryAppendixFrame() });
    case "wave-reviewer-retry": {
      const observed = observeWaveReviewerRetry(handle, request);
      return observed.ok ? composedAppendix(route, observed.value) : failure(observed.error);
    }
    case "refutation-retry": {
      const observed = await observeRefutationRetry({ handle, authority: request });
      return observed.ok ? composedAppendix(route, observed.value) : failure(observed.error);
    }
    case "standalone-retry": {
      const attemptOne = issued.find((candidate) =>
        candidate.slotId === request.slotId && candidate.attempt === 1);
      if (attemptOne === undefined) {
        return failure(`standalone attempt-1 request ${request.slotId} is not among the run's issued requests`);
      }
      const schemaVersion = registeredStandaloneSchemaVersion(handle);
      if (!schemaVersion.ok) return schemaVersion;
      const observed = await observeStandaloneRetry({ handle, authority: request, attemptOne, schemaVersion: schemaVersion.value });
      return observed.ok ? composedAppendix(route, observed.value) : failure(observed.error);
    }
    default: {
      // A new appendix kind is a compile error here, never a request that
      // silently dispatches without a tail check.
      const exhaustive: never = licensed;
      throw new Error(`unhandled retry appendix license ${String(exhaustive)}`);
    }
  }
}

/** The appendix's whole bytes, from the words the run's record produced: Pi
 *  passes the observed FACT and the core composes the text (`appendixText`), so
 *  this boundary cannot spell an appendix of its own. */
function composedAppendix(
  route: Parameters<typeof appendixText>[0],
  appendix: Parameters<typeof appendixText>[1],
): DomainResult<LicensedAppendixTail, string> {
  return success({ kind: "words", text: appendixText(route, appendix) });
}

/** The registered standalone program's schema version, which selects the retry
 *  appendix a v1 lineage restates and a current one states fresh. */
function registeredStandaloneSchemaVersion(handle: RunDirHandle): DomainResult<1 | 2 | 3, string> {
  const stored = handle.readProgramRegistration(16_777_216);
  if (!stored.ok) return failure(`the run's program registration is unreadable: ${stored.error.message}`);
  const parsed = parseRegisteredFacadeProgram(stored.value);
  if (parsed.kind === "invalid") return failure(`the run's program registration is invalid: ${parsed.message}`);
  return parsed.kind === "registered" && parsed.program.kind === "standalone-review"
    ? success(parsed.program.schemaVersion)
    : failure("the run's registration is not a standalone-review program, so its retry appendix has no registered schema version");
}

/** Resolve one Pi result through the shared harness correlation protocol. */
export function piRequestCorrelation(
  runBinding: SessionRunBinding,
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
): CorrelatedRequestResolution {
  return resolveCorrelatedRequest({
    harness: "pi",
    runsRoot: runBinding.runsRoot,
    runDirectory: runBinding.runDirectory,
    nativeId: piSpawnRosterId(toolCallId, resultIndex, agentType),
  });
}

/**
 * Terminalise one Pi-side capture refusal against its exact reservation.
 *
 * Only the CORRELATION step is Pi-specific here; the tombstone, the journal
 * record, and the audit outcome come from `terminalizeCaptureRejection`, so the
 * two harnesses cannot disagree about what a refusal durably means. Returns the
 * operator-facing failure text, or null when the refusal was recorded cleanly.
 */
export async function recordPiRequestCaptureRejection(
  runBinding: SessionRunBinding,
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
  diagnostic: string,
): Promise<string | null> {
  const correlation = piRequestCorrelation(runBinding, toolCallId, resultIndex, agentType);
  if (!correlation.ok) {
    const unresolved = correlation.outcome;
    if (unresolved.kind === "no-reservation") {
      return `cannot resolve correlator for ${agentType}[${resultIndex}]: no binding found`;
    }
    if (unresolved.kind === "not-an-orchestration-run") {
      return `cannot open run directory ${runBinding.runDirectory}: orchestration run authority was unavailable`;
    }
    if (unresolved.kind === "captured") {
      return `cannot resolve correlator for ${agentType}[${resultIndex}]: correlation returned a capture receipt`;
    }
    switch (unresolved.reason) {
      case "run-directory":
        return `cannot open run directory ${runBinding.runDirectory}: ${unresolved.message}`;
      case "correlator":
        return `cannot resolve correlator for ${agentType}[${resultIndex}]: ${unresolved.message}`;
      case "requests":
        return `cannot read issued requests: ${unresolved.message}`;
      case "unknown-request":
        return unresolved.message;
      default:
        return describeCaptureFailure(unresolved);
    }
  }

  const outcome = await terminalizeCaptureRejection(
    correlation.value.handle,
    correlation.value.request,
    terminalCaptureRefusal("capture-rejection", diagnostic),
  );
  return outcome.kind === "retriable-failure" ||
      (outcome.kind === "terminal-rejection" && outcome.reason === "rejection-audit-unsynchronized")
    ? `${agentType}[${resultIndex}] ${outcome.message}`
    : null;
}

export function piResultAuthorityProblem(
  runBinding: SessionRunBinding,
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
  markers: TaskIdentity,
): string | null {
  const correlation = piRequestCorrelation(runBinding, toolCallId, resultIndex, agentType);
  if (!correlation.ok) {
    const unresolved = correlation.outcome;
    if (unresolved.kind === "no-reservation") {
      return `no durable Pi correlator exists for result index ${resultIndex}`;
    }
    if (unresolved.kind === "not-an-orchestration-run") {
      return "orchestration run authority was unavailable";
    }
    return unresolved.kind === "captured"
      ? "correlation returned a capture receipt instead of request authority"
      : unresolved.message;
  }
  const { request } = correlation.value;
  if (request.requestId !== markers.requestId) {
    return `result marker ${markers.requestId} does not match correlated request ${request.requestId}`;
  }
  return request.contextDigest === markers.contextDigest
    ? null
    : `result context marker does not match correlated request ${request.requestId}`;
}
