/**
 * Engine-issued spawn task rendering — the imperative shell. It gathers and
 * verifies every fact one render depends on in a single observation step (the
 * parsed durable registration, the published request and Context Packet, the
 * reader and archive presence, the frozen diff, the Pi parent flag and the
 * issued emission route), converts every refusal into a thrown bounded error,
 * reports an extraction-only route on stderr, and hands the facts to the pure
 * `renderSpawnTaskText` (core/spawn-task-text) plus the request's own
 * instruction and binding (core/issued-request-task). The Wave subject the
 * child must echo is read separately, from the request's own Context Packet,
 * by `observeTaskBinding` — a second read that can still throw after the route
 * has been projected.
 *
 * NO CALLER SUPPLIES TEXT OR CLASSIFICATION. The instruction is the request
 * authority's (`issuedRequestInstruction`), the Task/Wave binding is the Context
 * Packet's, the retry appendix is a union of rejection facts (`appendixText`),
 * and the emission authority is joined against the durable registration — the
 * four facts a code path used to author for itself. The task's standalone
 * classification is likewise read from the run's own program registration, so
 * the `LOOM_REVIEW_CONTEXT: standalone` marker is a projection of durable
 * program authority rather than a caller's claim.
 */
import { LOOM_PACKAGE_ROOT } from "../../../utils/loom-package-root";
import { describeChildLaunchRouteRefusal, routedChildLaunchRoute } from "../../../utils/child-launch-route";
import { verifyStandalonePanelView } from '../../../orchestration/standalone-panel-context';
import { canonicalRecord, canonicalStructuralEquals, type AgentRequestAuthority } from '../../../core/orchestration-contract';
import { STANDALONE_REVIEWER_PROTOCOL_V3 } from '../../../core/standalone-lineage-contract';
import { readRunBytesNoFollow } from '../../../utils/no-follow-fs';
import { CONTEXT_PACKET_MAX_BYTES } from '../../../orchestration/stored-context-packets';
import type { ReviewerProtocolDescriptor } from '../../../core/reviewer-contract';
import { projectEmissionTaskText, type IssuedSpawnEmissionRoute } from '../../../core/issued-emission-capability';
import { issuedReviewerEmissionRoute, reviewerEmissionEligible } from '../../../core/reviewer-emission-route';
import {
  archivedReviewerInstructionPaths,
  contextPacketReaderPath,
  renderSpawnTaskText,
  type ReviewerDelivery,
  type SpawnTaskFacts,
} from '../../../core/spawn-task-text';
import { appendixText, issuedRequestInstruction, refuseInconsistentAppendix, withTaskBinding, type IssuedTaskBinding, type RetryAppendix } from '../../../core/issued-request-task';
import { readWaveReviewContext } from '../../../core/wave-review-authority';
import type { RunDirHandle } from '../../../orchestration/run-directory-handle';
import { parseRegisteredFacadeProgram, readObligated, type RegisteredFacadeProgram, type RegisteredReviewProgram } from './registration';
import { publishedReviewerRequest } from './durable-requests';
import { reviewerProtocolResolver } from './reviewer-protocol-resolution';
import { requestFrozenDiff } from '../../../orchestration/standalone-read-coverage-evidence';

/** The parent Pi flag: the one ambient read the emission route consumes. */
const piParentExists = (): boolean => process.env.PI_CODING_AGENT === 'true';

/**
 * The protocol projection a registered review program carries — exactly the
 * descriptor-eligibility inputs (schemaVersion, reviewer protocol descriptor)
 * an issued emission claim reads (AD-7). It is the JOIN VALUE of the
 * program-path emission seam: the request programs supply their registration
 * through the program path, and the render admits a descriptor only when the
 * supply equals the durable registration's projection — the emission
 * projection's own issuance join, retained regardless of emission-tool
 * availability (FR-012).
 */
type RegisteredReviewProtocolProjection =
  | Readonly<{ schemaVersion: 1 }>
  | Readonly<{ schemaVersion: 2; reviewerProtocol: ReviewerProtocolDescriptor }>
  | Readonly<{ schemaVersion: 3; reviewerProtocol: typeof STANDALONE_REVIEWER_PROTOCOL_V3 }>;

function registeredReviewProtocolProjection(
  registration: RegisteredReviewProgram,
): RegisteredReviewProtocolProjection {
  if (registration.schemaVersion === 1) return canonicalRecord({ schemaVersion: 1 as const });
  if (registration.schemaVersion === 2) {
    return canonicalRecord({ schemaVersion: 2 as const, reviewerProtocol: registration.reviewerProtocol });
  }
  return canonicalRecord({ schemaVersion: 3 as const, reviewerProtocol: registration.reviewerProtocol });
}

const describeProtocolProjection = (projection: RegisteredReviewProtocolProjection): string =>
  projection.schemaVersion === 1
    ? "the archived schema-1 contract (no issued emission schema)"
    : `schema version ${projection.schemaVersion} with issued digest ${projection.reviewerProtocol.schemaDigest}`;

/** The route of a request that is not emission-eligible: it carries no issued
 *  reviewer-payload contract, so it is extraction-only by construction and is
 *  neither rendered with a descriptor nor reported (FR-001). */
const INELIGIBLE_ROUTE: IssuedSpawnEmissionRoute = Object.freeze({
  kind: "extraction-only",
  reason: "the request is not emission-eligible: only reviewer roles on standalone-review and wave-gate requests carry the issued reviewer-payload contract",
});

type EmissionRouteObservation = Readonly<{
  kind: "extraction-only";
  requestId: string;
  reason: string;
}>;

const reportEmissionRoute = (observation: EmissionRouteObservation): void => {
  process.stderr.write(`${JSON.stringify({ event: "loom-emission-route", ...observation })}\n`);
};

/**
 * The run's registered program, read once per render — the ONE source of the
 * spawn task's standalone classification. Every produced task is rendered by a
 * program's drive, so a run that claims no program (or whose registration cannot
 * be read or parsed) is refused before any text exists: a marker no registration
 * backs would be a classification the child's harness gates must not trust.
 *
 * The refusal wording is the reviewer bootstrap's own: an emission-eligible
 * request already failed closed on exactly these reads, and an ineligible one
 * (a refutation verifier, a spec-check slot, a security verifier) now fails the
 * same way instead of guessing its program.
 */
function observeRunProgram(handle: RunDirHandle): RegisteredFacadeProgram {
  const stored = handle.readProgramRegistration(16_777_216);
  if (!stored.ok) throw new Error(`reviewer bootstrap registration is unavailable: ${stored.error.message}`);
  const parsed = parseRegisteredFacadeProgram(stored.value);
  if (parsed.kind === "invalid") throw new Error(`reviewer bootstrap registration is invalid: ${parsed.message}`);
  if (parsed.kind !== "registered") throw new Error("reviewer bootstrap requires parsed program registration");
  return parsed.program;
}

type ReviewerObservation = Readonly<{
  descriptor: string;
  instruction: string;
  delivery: ReviewerDelivery;
  /** The issued route the descriptor and instruction were projected from. */
  route: IssuedSpawnEmissionRoute;
}>;

/**
 * One eligible reviewer request's observed delivery facts (AD-6/AD-7). The
 * supplied emission authority is joined against the run program's protocol
 * projection BEFORE any delivery I/O, and only then are the per-version
 * delivery inputs verified — its throws stay the exact registration/publication
 * refusals callers already fail closed on. The run program (and with it the
 * spawn task's classification) is read once by the caller and handed in, so the
 * classification and the delivery cannot be derived from two different reads.
 *
 * The ISSUED protocol descriptor names the claim — sourced from the required
 * program-path emission authority for active review programs, or from durable
 * registration on the compatibility path (legacy schema-1 batches and Pi's
 * extraction-only canonical re-render) — and the core's ONE reviewer-route
 * derivation, the same function the capture runtime selects against, turns it
 * plus the Pi parent observation into the route. A refused route fails CLOSED:
 * the observation throws the bounded refusal so the drive reports it — no
 * silent degradation, no fallback to a tool the surface cannot provide (US4).
 */
function observeReviewerDelivery(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  baseInstruction: string,
  emissionAuthority: RegisteredReviewProgram | undefined,
  program: RegisteredFacadeProgram,
): ReviewerObservation {
  if (program.kind !== "standalone-review" && program.kind !== "wave-gate") {
    throw new Error("reviewer bootstrap requires parsed program registration");
  }
  if (emissionAuthority !== undefined) {
    const supplied = registeredReviewProtocolProjection(emissionAuthority);
    const durable = registeredReviewProtocolProjection(program);
    if (!canonicalStructuralEquals(supplied, durable)) {
      throw new Error(`the supplied ${emissionAuthority.kind} emission authority carries ${describeProtocolProjection(supplied)}, not the durable registration's ${describeProtocolProjection(durable)}; a descriptor names only the joined issued contract`);
    }
  }
  const delivery = observeDeliveryInputs(handle, authority, program);
  // A child route that cannot be resolved (a served target whose model is
  // unknown) fails the render closed, like every other refusal here.
  const childRoute = routedChildLaunchRoute(authority.role);
  if (!childRoute.ok) throw new Error(describeChildLaunchRouteRefusal(authority.role, childRoute));
  const route = issuedReviewerEmissionRoute(
    emissionAuthority ?? program,
    authority,
    piParentExists(),
    childRoute.value,
  );
  if (route.kind === "refused") {
    throw new Error(`emission route refused for request ${authority.requestId}: ${route.reason}`);
  }
  const projected = projectEmissionTaskText(route, baseInstruction);
  if (projected.decision.kind === "extraction-only") {
    reportEmissionRoute(Object.freeze({
      kind: "extraction-only",
      requestId: authority.requestId,
      reason: projected.decision.reason,
    }));
  }
  return Object.freeze({ descriptor: projected.descriptor, instruction: projected.instruction, delivery, route: projected.decision });
}

/** Verify the per-version delivery inputs of the parsed durable program and return them as data. */
function observeDeliveryInputs(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  program: RegisteredReviewProgram,
): ReviewerDelivery {
  if (program.schemaVersion === 3) {
    const published = publishedReviewerRequest(handle, request, 16_777_216);
    const packet = handle.readStandaloneSuccessorContext(request.contextDigest);
    if (!published.ok || !packet.ok || packet.value.requestId !== request.requestId || packet.value.role !== request.role) {
      throw new Error("successor delivery requires exact published request and Context Packet");
    }
  } else {
    const protocol = reviewerProtocolResolver(handle, program)(request);
    if (!protocol.ok) throw new Error(protocol.error.message);
  }
  if (readRunBytesNoFollow(contextPacketReaderPath(LOOM_PACKAGE_ROOT), 64 * 1024).length === 0) {
    throw new Error("Context Packet reader is unavailable");
  }
  if (program.schemaVersion === 3) return Object.freeze({ version: 3 });
  if (program.schemaVersion === 2) {
    if (program.reviewerProtocol.version === 4) return Object.freeze({ version: 4 });
    if (program.kind !== "standalone-review" || !readObligated(program)) {
      return Object.freeze({ version: 2, readObligation: null });
    }
    const diff = requestFrozenDiff(handle, request);
    if (!diff.ok) throw new Error(`read-coverage delivery requires the request's frozen diff: ${diff.error}`);
    return Object.freeze({ version: 2, readObligation: diff.value });
  }
  const archived = archivedReviewerInstructionPaths(LOOM_PACKAGE_ROOT, request.role);
  if (readRunBytesNoFollow(archived.rolePath).length === 0 || readRunBytesNoFollow(archived.wirePath).length === 0) {
    throw new Error("historical reviewer instructions are unavailable; refusing current-contract fallback");
  }
  return Object.freeze({ version: 1, ...archived });
}

/** The verified derived view of a standalone successor Refutation Panel verifier, or null for any other request. */
function observePanelView(handle: RunDirHandle, request: AgentRequestAuthority, program: RegisteredFacadeProgram): string | null {
  if (request.program !== "refutation-panel" || request.role !== "review-verifier-agent") return null;
  if (program.kind !== "standalone-review" || program.schemaVersion !== 3) return null;
  const published = publishedReviewerRequest(handle, request, 16_777_216);
  const packet = handle.readContext(request.contextDigest, CONTEXT_PACKET_MAX_BYTES);
  if (!published.ok || !packet.ok) throw Error("current panel requires exact published request and packet");
  const view = verifyStandalonePanelView(handle, packet.value);
  if (!view.ok) throw Error(view.error);
  return view.value;
}

/**
 * Every engine-issued spawn task shares one shape (rendered by the pure
 * `renderSpawnTaskText`): an optional `LOOM_REVIEW_CONTEXT: standalone` marker
 * (when the run's registered program is a standalone review), the authority
 * markers, the packet path, the required-Skill marker, the issued emission
 * descriptor when the route is emission-enabled (absent otherwise, so
 * extraction-only requests advertise no tool — FR-001), the per-version
 * delivery, then the instruction.
 *
 * That instruction is never a caller's sentence: `renderIssuedRequestTask`
 * derives it from the request authority (`issuedRequestInstruction`, total over
 * the program vocabulary), appends the durable Task/Wave binding, then the
 * attempt-2 appendix — a closed union of rejection facts (`RetryAppendix`)
 * whose words `appendixText` writes. The emission authority is a separate,
 * explicitly required parameter, so a caller decides the route and cannot leave
 * it to a default. Nothing else is caller-supplied: the task's standalone
 * classification is the run's program's, read inside the render.
 */
type IssuedTaskRenderInput = Readonly<{
  handle: RunDirHandle;
  authority: AgentRequestAuthority;
  /** The joined emission authority; null is the archived/durable-compatibility route. */
  emissionAuthority: RegisteredReviewProgram | null;
  /** What attempt 1 was rejected for; absent is `none` (an attempt-1 spawn). */
  appendix?: RetryAppendix;
}>;

/** The extraction-only render the curated public surface admits: the emission
 *  authority is unrepresentable, so a parent caller cannot select or supply the
 *  route (the descriptor decision stays inside the programs volume —
 *  FR-001/FR-020). */
type ExtractionOnlyRenderInput = Omit<IssuedTaskRenderInput, "emissionAuthority">;

/** One rendered review-program spawn: the task text and the issued route it
 *  was rendered from, so a retry closes on the route as data rather than
 *  re-parsing it out of the task. */
type ReviewProgramSpawn = Readonly<{ task: string; route: IssuedSpawnEmissionRoute }>;

/** What the one observation step yields: the pure render's facts plus the
 *  issued route those facts were projected from. */
type ObservedSpawnTask = Readonly<{ facts: SpawnTaskFacts; route: IssuedSpawnEmissionRoute }>;

/** The one observation step: every fact the pure render reads, gathered and verified here.
 *
 *  The run's program is read FIRST and once: it is the source of the task's
 *  standalone classification. The one storage-independent refusal stays ahead of
 *  that read — a supplied emission authority naming another program can only be
 *  a caller error, and an unreadable registration must not mask it (AD-7). */
function observeSpawnTaskFacts(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  emissionAuthority: RegisteredReviewProgram | undefined,
): ObservedSpawnTask {
  const instruction = issuedRequestInstruction(authority);
  const eligible = reviewerEmissionEligible(authority);
  if (eligible && emissionAuthority !== undefined && emissionAuthority.kind !== authority.program) {
    throw new Error(`the supplied emission authority is the ${emissionAuthority.kind} program, not the request's ${authority.program} program; a descriptor binds only its own program's issued contract`);
  }
  const program = observeRunProgram(handle);
  const reviewer = eligible
    ? observeReviewerDelivery(handle, authority, instruction, emissionAuthority, program)
    : null;
  const facts: SpawnTaskFacts = Object.freeze({
    authority,
    runDirectory: handle.runDirectory,
    packageRoot: LOOM_PACKAGE_ROOT,
    standalone: program.kind === "standalone-review",
    descriptor: reviewer?.descriptor ?? "",
    instruction: reviewer?.instruction ?? instruction,
    reviewer: reviewer?.delivery ?? null,
    panelViewPath: observePanelView(handle, authority, program),
  });
  return Object.freeze({ facts, route: reviewer?.route ?? INELIGIBLE_ROUTE });
}

/**
 * The subject an issued Wave request reviews, read from its own immutable
 * Context Packet: the Task it reviews, or — for the spec-check slot — the Wave
 * whose documents it checks. Every other program reviews a scope, so it carries
 * no binding. The packet is the one source, so a re-emission cannot lose the
 * binding the capture matcher re-derives from the child's echo.
 */
function observeTaskBinding(handle: RunDirHandle, authority: AgentRequestAuthority): IssuedTaskBinding {
  if (authority.program !== 'wave-gate') return Object.freeze({ kind: 'none' as const });
  const packet = handle.readContext(authority.contextDigest, CONTEXT_PACKET_MAX_BYTES);
  if (!packet.ok) {
    throw new Error(`request ${authority.requestId} (context ${authority.contextDigest}) has an unavailable Context Packet: ${packet.error.message}`);
  }
  const context = readWaveReviewContext([packet.value], authority.contextDigest);
  if (context.kind !== 'loaded') {
    const detail = context.kind === 'corrupt' ? context.message : `the context read as ${context.kind}`;
    throw new Error(`request ${authority.requestId} (context ${authority.contextDigest}) carries no usable Wave review subject: ${detail}`);
  }
  return context.value.task === null
    ? Object.freeze({ kind: 'spec-check' as const, wave: context.value.wave })
    : Object.freeze({ kind: 'task' as const, taskId: context.value.task.id });
}

/**
 * The one render of an issued request: its program's instruction, its durable
 * Wave binding, and the verified delivery — so no caller supplies either fact.
 * A caller that composed its own instruction or appended its own binding made
 * the text a property of the code path rather than of the request, and the
 * paths disagreed: an attempt-1 Wave request read "complete the exact Wave
 * review request" from one site and "emit only the required reviewer result"
 * from another, and only one appended the Task binding, so a re-emitted request
 * lost the binding its capture matcher requires. `emissionAuthority` is null
 * for the archived extraction-only route, matching the publication core's
 * convention.
 *
 * Composition order: the render's facts, then the binding line, then the
 * attempt-2 appendix. The appendix is last because it is the retry's own tail,
 * not part of the request's text — so the head of an issued task stays
 * prefix-comparable against a re-render (`issuedTaskForDispatch`).
 */
export function renderIssuedRequestTask(input: IssuedTaskRenderInput): ReviewProgramSpawn {
  const { handle, authority, emissionAuthority, appendix } = input;
  const chosen = appendix ?? { kind: 'none' as const };
  refuseInconsistentAppendix(authority, chosen);
  return composeIssuedTask(handle, authority, emissionAuthority ?? undefined, chosen);
}

/** The one composition, after every guard has run.
 *
 *  SPACING RULE: the joiner adds exactly one newline, and an appendix owns any
 *  separation beyond it. That is why the standalone, refutation and security
 *  appendices open with a blank line while the Wave and spec-check ones (whose
 *  preamble opens an instruction block) do not: the difference is deliberate
 *  bytes, pinned per arm by the reviewer-retry goldens, and unifying it would
 *  change the retry prompt every live child reads. The rule therefore lives
 *  here, where the join happens, not in each writer.
 */
function composeIssuedTask(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
  emissionAuthority: RegisteredReviewProgram | undefined,
  appendix: RetryAppendix,
): ReviewProgramSpawn {
  const { facts, route } = observeSpawnTaskFacts(handle, authority, emissionAuthority);
  const bound = withTaskBinding(renderSpawnTaskText(facts), observeTaskBinding(handle, authority));
  const retry = appendixText(route, appendix);
  return Object.freeze({
    task: retry === '' ? bound : `${bound}\n${retry}`,
    route,
  });
}

/**
 * The head of an issued attempt-2 task: the request's render WITHOUT its retry
 * appendix — the comparison value of Pi's extraction-only dispatch check. That
 * check requires the issued task to be this render followed by the ONE tail the
 * request licenses (`issuedTaskForDispatch`): the words a durable rejection
 * record produces, or — where that record is not the spawn boundary's to
 * re-read — the licensed frame around one line of facts. A head is never a
 * dispatchable attempt-2 task, so the appendix-less render of one exists only
 * through this named door, never as a silent omission. The publication core
 * renders the same head for a retry batch, whose facade replaces it with the
 * appendix render before dispatch. For an attempt-1 request the head IS the
 * complete issued task.
 */
export function renderIssuedRequestHead(input: Omit<IssuedTaskRenderInput, "appendix">): ReviewProgramSpawn {
  const { handle, authority, emissionAuthority } = input;
  return composeIssuedTask(handle, authority, emissionAuthority ?? undefined, { kind: 'none' });
}

/**
 * The extraction-only render: an emission-eligible request derives its issued
 * claim from the durable registration alone, and an ineligible one carries no
 * descriptor at all. Production callers: Pi's extraction-only dispatch check
 * (pi/review-run-authority.ts, through `renderIssuedRequestHead`) and the
 * engine's ineligible panel, spec-check-retry and security-verifier paths
 * (refutation-requests.ts, wave-review-retries.ts, security-verification.ts) —
 * all through this wrapper.
 */
export function renderExtractionOnlyTask(input: ExtractionOnlyRenderInput): ReviewProgramSpawn {
  return renderIssuedRequestTask({ ...input, emissionAuthority: null });
}
