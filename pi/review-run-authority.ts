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
import { match } from "ts-pattern";
import {
  issuedJudgeVerdictClaim,
  issuedRefutationVerdictClaim,
  issuedReviewerPayloadClaim,
  qualifyIssuedSpawnEmissionRoute,
  type IssuedProducerClaim,
  type IssuedSpawnEmissionAuthority,
} from "../engine/src/core/issued-emission-capability";
import type { LoomAgentName } from "../engine/src/core/model-profiles";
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
import { judgeSpawn, openRegisteredRunDirectory, type RunDirHandle } from "../engine/src/orchestration/run-directory-handle";
import {
  expandReviewRequest,
  observeIssuedRetryAppendix,
  parseRegisteredFacadeProgram,
  publishedReviewerRequest,
  renderIssuedRequestHead,
  type ReviewRequestExpansion,
} from "../engine/src/handlers/helpers/programs";
import { appendixText, frameOnlyAppendixFrame } from "../engine/src/core/issued-request-task";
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
import { ATTEMPT_TWO_IS_FINAL, observedSpawn, parseAttemptSpawn, type AttemptSpawn } from "../engine/src/core/request-attempt";
import type { PiAttemptClaim } from "./spawn-claims";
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

/** The explicit run the Pi process environment names, `null` for none, or the refusal of half of one. */
const piExplicitRunRead = (): BindingResult<RunLocation | null> =>
  explicitRun({ runsRoot: process.env[RUNS_ROOT_ENV], runDirectory: process.env[RUN_DIR_ENV] }, "pi");

/** The explicit run the Pi process environment names, or `null`; half of one throws. */
function piExplicitRun(): RunLocation | null {
  const explicit = piExplicitRunRead();
  if (!explicit.ok) throw new Error(explicit.message);
  return explicit.value;
}

/** This Pi session's run bindings, as every Pi spawn and result reads them. */
const piSessionBindings = (rawSessionId: string): BindingResult<readonly SessionRunBinding[]> =>
  readSessionRunBindings(subagentDir(), rawSessionId, "pi");

/**
 * Expand one Pi spawn item's `LOOM_REVIEW_REQUEST` marker (loom#258) from the
 * run that issued it, through the engine's one expansion: the explicit run
 * the Pi process environment names, else the one binding of this session that
 * lists the id — the same two reads `piIssuingRun` resolves a bound task by.
 * Never throws: a refusal is a value the spawn preparation blocks the batch on.
 */
export function expandPiReviewRequest(rawSessionId: string, task: string, agent: string | null): Promise<ReviewRequestExpansion> {
  return expandReviewRequest({
    task,
    agent,
    harness: "pi",
    explicit: piExplicitRunRead(),
    bindings: () => piSessionBindings(rawSessionId),
  });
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
    bindings: () => piSessionBindings(rawSessionId),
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
      reviewerProtocol: Readonly<{ version: 2 | 4 | 5 | 6; schemaDigest: string }>;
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
      kind: "refutation-panel-emission";
      claim: IssuedProducerClaim;
    }>
  /** An `architecture-panel` judge request (ADR-0213). */
  | Readonly<{
      kind: "architecture-panel-emission";
      claim: IssuedProducerClaim;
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
 * or wave-gate, not a second facade registration: its verifier owes the panel's
 * own verdict, whatever reviewer protocol the review was registered under
 * (ADR-0212).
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
      kind: "refutation-panel-emission",
      claim: issuedRefutationVerdictClaim(request),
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

/** Classify a request of a registered `architecture-panel` run (ADR-0213): only
 *  that run's own judges belong to it, and each owes the panel's verdict. */
export function classifyPiPanelJudgeRequest(
  registeredRunId: string,
  request: PiIssuedReviewRequest,
): DomainResult<PiIssuedReviewRequestClass, Readonly<{ message: string }>> {
  if (request.runId !== registeredRunId) {
    return failure({ message: `request ${request.requestId} belongs to another orchestration run` });
  }
  return request.program === "architecture-panel" && request.role === "arch-judge-agent"
    ? success({ kind: "architecture-panel-emission", claim: issuedJudgeVerdictClaim(request) })
    : failure({ message: `request ${request.requestId} is not an architecture-panel judge request` });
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
  const classified = match(program)
    .returnType<ReturnType<typeof classifyPiIssuedReviewRequest> | null>()
    .with({ kind: "wave-gate" }, { kind: "standalone-review" }, (review) => classifyPiIssuedReviewRequest(handle.runId, review, request))
    .with({ kind: "security-verification" }, () => classifyPiSecurityVerificationRequest(handle.runId, request))
    .with({ kind: "architecture-panel" }, () => classifyPiPanelJudgeRequest(handle.runId, request))
    .with({ kind: "remediation" }, { kind: "standalone-disposition" }, () => null)
    .exhaustive();
  if (classified === null) return Object.freeze({ kind: "other-program" as const });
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
 * Recording a correlator claims its request attempt (loom#258): a request that
 * already has a live, captured or rejected attempt is refused as a duplicate
 * spawn, in PASS 1 before anything is written and again, atomically, by the
 * run directory in PASS 2. Each claim taken is handed to `onAttemptClaimed`,
 * so the batch's spawn ledger can withdraw it if admission later rolls back
 * before dispatch.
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
  onAttemptClaimed: (claim: PiAttemptClaim) => Promise<void>,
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
  const resolved: {
    request: AgentRequestAuthority;
    expectation: AdmittedSpawnItem["emissionExpectation"];
    spawn: AttemptSpawn;
  }[] = [];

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
        : ATTEMPT_TWO_IS_FINAL;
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
    const child = parseAttemptSpawn("pi", rosterIds[index]);
    if (!child.ok) throw new Error(`Pi spawn item ${index + 1} has no native correlator: ${child.error}`);
    const spawn = child.value;
    // A live attempt of this request (another tool call's child, or a Claude
    // child) is a duplicate spawn, refused before any correlator is written;
    // an attempt whose state cannot be read is refused the same way.
    const judged = judgeSpawn(handle, request, observedSpawn(spawn));
    if (!judged.ok) throw new Error(judged.error);
    if (judged.value.kind === "refused") throw new Error(judged.value.message);
    // Emission admission authenticated this task's markers and descriptor, not
    // its words, so every request passes the canonical re-render. The engine's own
    // issued bytes are dispatched VERBATIM when the render reproduces their head
    // — publication's `Review Task T1.` binding (which the capture matcher
    // re-derives from the child's echo) sits inside that head, and an attempt-2
    // retry appendix follows it. A divergence is REFUSED here, never silently
    // substituted: dispatching the fresh render would prompt the child with text
    // the engine never reserved, surfacing later as an unattributable capture.
    resolved.push({ request, expectation: admission.emissionExpectation, spawn });
    canonicalTasks.push(await provenDispatch(handle, request, issued, item.task));
    consumed.add(request.requestId);
  }
  // PASS 2 — every dispatch decision held: record the admission decisions. The
  // correlator sits beside the reservation, so capture judges this child by the
  // route it was dispatched on, not by whatever the routing context resolves to
  // when the result arrives.
  for (const { request, expectation, spawn } of resolved) {
    const recorded = await handle.recordHarnessCorrelator({
      schemaVersion: 1,
      harness: spawn.harness,
      nativeId: spawn.nativeId,
      requestId: request.requestId,
      role: request.role,
      attempt: request.attempt,
      admittedEmission: expectation.kind === "emission-enabled"
        ? { kind: "enabled", route: { provider: expectation.route.provider, model: expectation.route.model } }
        : { kind: "not-enabled" },
    });
    if (!recorded.ok) throw new Error(recorded.error.message);
    await onAttemptClaimed(Object.freeze({ binding: runBinding, request, spawn }));
  }
  for (const [index, task] of canonicalTasks.entries()) replacePiSpawnTask(rawInput, index, task);
  return runBinding;
}

/** The task a request-bound Pi child is dispatched with: the engine's issued
 *  bytes, once the fresh render and the licensed tail proof establish they are
 *  the engine's own.
 *
 *  The comparison render is the request's HEAD (`renderIssuedRequestHead`) —
 *  the render without its appendix — because the appendix is a composition of a
 *  rejection FACT rather than of the request's render facts: attempt 2 appends
 *  the words a durable record produces. So the head is proved by the render and
 *  the tail by `licensedDispatchAppendix`, never by re-rendering attempt 2 and
 *  hoping both sides remembered the same reason. The tail proof differs by
 *  license: the journal-backed and packet-backed programs prove the record's
 *  WORDS; the frame-only licenses (spec-check, security verifier, judge) prove the
 *  licensed frame around one line instead, because their rejection is a
 *  decision under state this boundary may not re-read.
 *
 *  The render's route is the RUN's, not the issued text's: it is read from the
 *  run directory's program registration (spawn-task.ts), which is immutable once
 *  written, so issuance and dispatch read one durable fact instead of the
 *  engine's bytes and a claim about them. A task whose `LOOM_REVIEW_CONTEXT`
 *  marker was added or removed in flight is therefore refused here — the fresh
 *  render no longer begins it — instead of being adopted as canonical under a
 *  classification the registration does not grant. The retry appendix's schema
 *  version is read from that same registration, for the same reason. */
async function provenDispatch(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  issued: readonly AgentRequestAuthority[],
  issuedTask: string,
): Promise<string> {
  const rendered = renderIssuedRequestHead({
    handle,
    authority: request,
    emissionAuthority: null,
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
 * fact this spawn boundary may re-read — so those two license their FRAME, as an
 * architecture judge's does (a parse against the panel run's own files), and
 * the check proves the frame around one line of facts it cannot name.
 *
 * Absence is a refusal, never a weaker check: a retry with no durable rejection
 * record was published by an engine that could not have named the defect, and
 * dispatching it anyway would prompt the child with text no record justifies.
 * The observation is the engine's `observeIssuedRetryAppendix`, the one the
 * review-request marker expansion makes too; this boundary only turns it into
 * the tail `issuedTaskForDispatch` proves.
 */
async function licensedDispatchAppendix(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  issued: readonly AgentRequestAuthority[],
  route: Parameters<typeof appendixText>[0],
): Promise<DomainResult<LicensedAppendixTail, string>> {
  const observed = await observeIssuedRetryAppendix(handle, request, issued);
  if (!observed.ok) return failure(observed.error);
  const { value } = observed;
  if (value.kind === "frame-only") {
    return success({
      kind: "frame-only",
      frame: frameOnlyAppendixFrame(value.license, route),
    });
  }
  // The observed rejection FACT becomes the licensed words through the core's
  // one composition, so this boundary cannot spell an appendix itself.
  return success(value.appendix.kind === "none"
    ? { kind: "none" }
    : { kind: "words", text: appendixText(route, value.appendix) });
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

/**
 * Withdraw the attempt claim of one Pi child that never received its task — a
 * launcher that proved it refused before the Task prompt — so the same issued
 * request can be spawned again by a new tool call (loom#258: a claimed attempt
 * refuses every other child). Returns the operator-facing failure text, or null
 * when the claim is withdrawn or was never taken.
 */
export async function withdrawPiUndispatchedAttempt(
  runBinding: SessionRunBinding,
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
): Promise<string | null> {
  const correlation = piRequestCorrelation(runBinding, toolCallId, resultIndex, agentType);
  if (!correlation.ok) {
    return `cannot withdraw the attempt claim of ${agentType}[${resultIndex}]: ${describeCaptureFailure(correlation.outcome)}`;
  }
  const { handle, request, child } = correlation.value;
  const withdrawn = await handle.withdrawAttemptClaim(request, child);
  return withdrawn.ok ? null : `${agentType}[${resultIndex}] ${withdrawn.error.message}`;
}

/**
 * The spawn ledger's release of one attempt claim a refused admission took
 * before dispatch (`withdraw-attempt-claim`). Throws, as every release port
 * does, when the run cannot be opened or refuses the withdrawal; the ledger
 * then reports the step as a cleanup failure.
 */
export async function withdrawPiAttemptClaim(claim: PiAttemptClaim): Promise<void> {
  const opened = openRegisteredRunDirectory(claim.binding.runsRoot, claim.binding.runDirectory);
  if (!opened.ok) throw new Error(opened.error.message);
  const withdrawn = await opened.value.withdrawAttemptClaim(claim.request, claim.spawn);
  if (!withdrawn.ok) throw new Error(withdrawn.error.message);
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
