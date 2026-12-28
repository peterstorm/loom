/**
 * The one composition of an issued request's task text: the instruction its
 * program, role and attempt select, the Task/Wave binding line the capture
 * matcher re-derives from the child's echoed task, and the appendix a rejected
 * attempt earns.
 *
 * `renderSpawnTaskText` (spawn-task-text.ts) writes the authority markers, the
 * packet path and the delivery bootstrap, and takes the instruction from its
 * caller. That made the instruction a fact of whichever code path happened to
 * emit the request, and the paths disagreed: an attempt-1 Wave request read
 * "complete the exact Wave review request" from collection and "emit only the
 * required reviewer result" from initial publication, and only publication
 * appended the Task binding. A re-emitted request therefore lost the binding
 * its capture matcher requires (`pi/reserved-results.ts`) — the fugue-dags
 * wave-gate failure the echo-binding suite records.
 *
 * Here every sentence is a function of the request authority and its durable
 * context: `renderIssuedRequestTask` (the programs volume) supplies the render
 * with `issuedRequestInstruction` and appends `withTaskBinding` and
 * `appendixText`, so no render through it — issuance and re-render alike — can
 * disagree about them, and no caller can spell one. A caller that composed its
 * own sentence would be composing outside this module; the composition-equality
 * suite (`tests/core/issuance-text-composition.test.ts`) fails the build if such
 * a sentence appears anywhere in `engine/src` or `pi/`.
 *
 * ONE OBSERVATION, ONE COMPOSITION. The appendix's facts are observations of
 * durable records, never remembered sentences (`retry-appendix-observation.ts`:
 * the run journal's rejection event, the frozen retry packet, the protected
 * spec-check record), and this module only writes the words those facts select.
 * That is what makes Pi's dispatch check an equality rather than a guess for the
 * words-licensed programs: the tail Pi proves is composed from the same record
 * the engine composed it from. The three frame-only licenses (spec-check, security
 * verifier, architecture judge) are the deliberate exception — their rejection is a decision under
 * state a spawn boundary may not re-read, so Pi proves the licensed frame around
 * one line of facts instead of the record's words.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import { slotRestarts, type AgentRequestAuthority } from "./orchestration-contract";
import type { IssuedSpawnEmissionRoute } from "./issued-emission-capability";
import {
  frameText,
  refutationRetryAppendixFrame,
  panelJudgeRetryAppendixFrame,
  securityVerifierRetryAppendixFrame,
  specCheckRetryAppendixFrame,
  standaloneRestartAppendixFrame,
  standaloneRetryAppendixFrame,
  waveReviewerRetryAppendixFrame,
  type DiagnosticFrame,
  type StandaloneRetryProtocolVersion,
} from "./reviewer-retry";
import { REVIEWER_RESULT_INSTRUCTION } from "./spawn-task-text";
import { ANSWER_FORMATS } from "./answer-formats";
import { VERIFICATION_BRIEF_SECTION } from "./security-verification";

/** The attempt-2 Wave reviewer instruction: the packet is re-read, and the child
 *  is told which slot it retries rather than that it starts fresh. */
const WAVE_RETRY_INSTRUCTION =
  "Read the immutable context packet at LOOM_CONTEXT_PATH, then retry the exact current Wave Review Packet slot.";

/** The attempt-2 Wave spec-check instruction; the spec-check slot is not a Task review. */
const SPEC_CHECK_RETRY_INSTRUCTION =
  "Read the immutable context packet at LOOM_CONTEXT_PATH, then retry the exact current Wave spec-check slot.";

/** The Refutation Panel instruction: the verifier completes the pending lens request. */
const REFUTATION_INSTRUCTION =
  "Read the immutable context packet at LOOM_CONTEXT_PATH, then complete the exact pending Refutation Panel request.";

/** The security verifier's instruction: its authority sections are read whole
 *  (ADR-0067). */
const SECURITY_VERIFIER_INSTRUCTION =
  `Read your brief with LOOM_CONTEXT_SECTION_COMMAND --section ${VERIFICATION_BRIEF_SECTION}, and try to refute every candidate in it.`;

/** The architecture judge's instruction: every candidate is a section of its packet (ADR-0213). */
const PANEL_JUDGE_INSTRUCTION =
  "Read the immutable context packet at LOOM_CONTEXT_PATH, then rank every candidate in it by the one criterion its brief names.";

const SPEC_CHECK_ROLE = "spec-check-invoker" as const;

/**
 * The instruction an issued request's child reads: what its program asks, then
 * the format of the answer when the role's entry in `ANSWER_FORMATS` says the
 * request states it (ADR-0214). That record is the one authority, so a role
 * declared `issued` is told in whatever program asks it. A spec-check retry
 * alone leaves the format to its appendix, which closes on it.
 */
export function issuedRequestInstruction(authority: AgentRequestAuthority): string {
  const asked = programInstruction(authority);
  const answer = ANSWER_FORMATS[authority.role];
  const statedHere = answer.kind === "issued" && licensedAppendixKind(authority) !== "spec-check-retry";
  return statedHere ? `${asked}\n${answer.format}` : asked;
}

/**
 * What the request's program asks, selected only by facts the request authority
 * already carries. Total over the program vocabulary: a new program is a
 * compile error here, not a request that silently inherits the reviewer sentence.
 */
function programInstruction(authority: AgentRequestAuthority): string {
  return match(authority)
    .with({ program: "security-verification" }, () => SECURITY_VERIFIER_INSTRUCTION)
    .with({ program: "refutation-panel" }, () => REFUTATION_INSTRUCTION)
    .with({ program: "wave-gate", role: SPEC_CHECK_ROLE, attempt: 2 }, () => SPEC_CHECK_RETRY_INSTRUCTION)
    .with({ program: "wave-gate", attempt: 2 }, () => WAVE_RETRY_INSTRUCTION)
    .with({ program: "wave-gate" }, () => REVIEWER_RESULT_INSTRUCTION)
    .with({ program: "standalone-review" }, () => REVIEWER_RESULT_INSTRUCTION)
    .with({ program: "architecture-panel" }, () => PANEL_JUDGE_INSTRUCTION)
    .exhaustive();
}

/**
 * Which subject an issued Wave request reviews, as the child must echo it: the
 * Task it reviews, or — for the spec-check slot, which reviews no Task — the
 * Wave whose documents it checks. Every other program reviews a scope, not a
 * bound subject, and carries no binding.
 */
export type IssuedTaskBinding =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "task"; taskId: string }>
  | Readonly<{ kind: "spec-check"; wave: number }>;

/** The one writer of the binding line. `extractTaskId` (`utils/extract-task-id.ts`)
 *  reads `Task T1` back out of the child's echo, and the capture matcher refuses
 *  a reviewer result whose task names no Task, so the line is load-bearing. */
export function taskBindingLine(binding: IssuedTaskBinding): string {
  return match(binding)
    .with({ kind: "none" }, () => "")
    .with({ kind: "task" }, ({ taskId }) => `\nReview Task ${taskId}.`)
    .with({ kind: "spec-check" }, ({ wave }) => `\nSpec-check Wave ${wave}.`)
    .exhaustive();
}

/** The complete task text: the render, then the subject binding it reviews. */
export function withTaskBinding(rendered: string, binding: IssuedTaskBinding): string {
  return rendered + taskBindingLine(binding);
}

/**
 * What a request tells its child about the refused attempts before it, as
 * facts: the rejections the engine read, and nothing about how to phrase them. Every field is data the
 * program observed — a reason, a persisted diagnostic, a protocol version — so
 * a program cannot pass a sentence, a suffix, or a half-composed block. A
 * diagnostic-bearing arm requires the diagnostic: a request with no durable
 * rejection record is refused at observation (`retry-appendix-observation.ts`),
 * never rendered with a generic notice standing in for a cause it does not know.
 */
export type RetryAppendix =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "wave-reviewer-retry"; reason: string; protocolVersion: 1 | 2 }>
  | Readonly<{ kind: "spec-check-retry"; reason: string }>
  | Readonly<{ kind: "refutation-retry"; diagnostic: string }>
  | Readonly<{ kind: "security-verifier-retry"; diagnostic: string }>
  | Readonly<{ kind: "panel-judge-retry"; diagnostic: string }>
  | Readonly<{
    kind: "standalone-retry";
    diagnostic: string;
    protocolVersion: StandaloneRetryProtocolVersion;
  }>
  /** What a restarted slot's first request says of the refused attempts before it (ADR-0204). */
  | Readonly<{ kind: "standalone-restart"; diagnostic: string; protocolVersion: StandaloneRetryProtocolVersion }>;

/**
 * The retry appendices whose words are a run-directory fact (a durable
 * rejection record), so a spawn boundary can observe them from the run alone
 * (`observeRunRetryAppendix`) and recompose the whole retry text.
 */
export type RunObservedRetryAppendixKind = "wave-reviewer-retry" | "refutation-retry" | "standalone-retry" | "standalone-restart";

/**
 * Every other retry appendix: its diagnostic is a decision under state a
 * spawn boundary may not re-read (the State File's spec-check reconciliation,
 * what a security verifier's or a judge's program made of its answer), so only its licensed frame is knowable there.
 * Derived, so the two sets partition the licensed appendices by construction.
 */
export type FrameOnlyRetryAppendixKind = Exclude<RetryAppendix["kind"], "none" | RunObservedRetryAppendixKind>;

/**
 * Which retry appendix one render may carry: the request's attempt and its own
 * program decide it, with one more fact for two of them (for a Wave gate the
 * slot's role, for a standalone review whether the slot was restarted). A render cannot
 * hand a reviewer another program's rejection block, and an attempt-2 retry
 * cannot be rendered without the rejection fact that justifies it — the state
 * those callers would otherwise mint exists only to be refused at dispatch
 * (`issuedTaskForDispatch`). Total over the program
 * vocabulary: a new program is a compile error here, not a request that
 * silently inherits another program's rejection block.
 */
export function refuseInconsistentAppendix(authority: AgentRequestAuthority, appendix: RetryAppendix): void {
  const licensed = licensedAppendixKind(authority);
  if (authority.attempt === 1 && licensed === null) {
    if (appendix.kind !== "none") {
      throw new Error(`request ${authority.requestId} is attempt 1: a retry appendix has no representation on a first spawn`);
    }
    return;
  }
  if (licensed === null || appendix.kind !== licensed) {
    const licensedText = licensed === null ? "no retry appendix" : `only the ${licensed} appendix`;
    throw new Error(`request ${authority.requestId} (attempt ${authority.attempt}, ${authority.program}) cannot carry the ${appendix.kind} appendix: its program licenses ${licensedText}`);
  }
}

/** The ONE retry appendix kind the request's program, slot and attempt license,
 *  or null when they license none. Every request licenses at most one, so a set
 *  here would be a state the license cannot have, and `none` is never a license
 *  — it is the absence of one. A first attempt licenses one only for a restarted
 *  standalone reviewer, whose earlier attempts were refused (ADR-0204). */
export function licensedAppendixKind(authority: AgentRequestAuthority): Exclude<RetryAppendix["kind"], "none"> | null {
  return match(authority)
    .with({ program: "standalone-review", attempt: 1 }, ({ slotId }) => slotRestarts(slotId) === 0 ? null : "standalone-restart" as const)
    .with({ attempt: 1 }, () => null)
    .with({ program: "standalone-review" }, () => "standalone-retry" as const)
    .with({ program: "wave-gate", role: SPEC_CHECK_ROLE }, () => "spec-check-retry" as const)
    .with({ program: "wave-gate" }, () => "wave-reviewer-retry" as const)
    .with({ program: "refutation-panel" }, () => "refutation-retry" as const)
    .with({ program: "security-verification" }, () => "security-verifier-retry" as const)
    .with({ program: "architecture-panel" }, () => "panel-judge-retry" as const)
    .exhaustive();
}

/**
 * One retry appendix's words: the fixed frame that is the same for every child
 * of this license, and the single variable fact the frame holds. `null` for
 * `none`, which adds no bytes at all. Module-private: the words path is the
 * only consumer — `appendixText` composes through it, and a frame-only reader
 * takes its frame straight from the frame constructors — so the export was a
 * seam with one adapter. A diagnostic-bearing arm with an empty fact refuses
 * here: the generic-notice shape this module exists to prevent is then
 * unrenderable, not merely unobserved.
 */
function appendixWords(
  route: IssuedSpawnEmissionRoute,
  appendix: RetryAppendix,
): Readonly<{ frame: DiagnosticFrame; diagnostic: string }> | null {
  return match(appendix)
    .with({ kind: "none" }, () => null)
    .with({ kind: "wave-reviewer-retry" }, ({ reason, protocolVersion }) =>
      ({ frame: waveReviewerRetryAppendixFrame(route, protocolVersion), diagnostic: reason }))
    .with({ kind: "spec-check-retry" }, ({ reason }) =>
      ({ frame: specCheckRetryAppendixFrame(), diagnostic: reason }))
    .with({ kind: "refutation-retry" }, ({ diagnostic }) =>
      ({ frame: refutationRetryAppendixFrame(route), diagnostic }))
    .with({ kind: "security-verifier-retry" }, ({ diagnostic }) =>
      ({ frame: securityVerifierRetryAppendixFrame(), diagnostic }))
    .with({ kind: "panel-judge-retry" }, ({ diagnostic }) =>
      ({ frame: panelJudgeRetryAppendixFrame(route), diagnostic }))
    .with({ kind: "standalone-retry" }, ({ diagnostic, protocolVersion }) =>
      ({ frame: standaloneRetryAppendixFrame(route, protocolVersion), diagnostic }))
    .with({ kind: "standalone-restart" }, ({ diagnostic, protocolVersion }) =>
      ({ frame: standaloneRestartAppendixFrame(protocolVersion), diagnostic }))
    .exhaustive();
}

/** The licensed frame of a retry whose diagnostic a spawn boundary may not re-read. */
export const frameOnlyAppendixFrame = (license: FrameOnlyRetryAppendixKind, route: IssuedSpawnEmissionRoute): DiagnosticFrame => match(license)
  .with("spec-check-retry", () => specCheckRetryAppendixFrame())
  .with("security-verifier-retry", () => securityVerifierRetryAppendixFrame())
  .with("panel-judge-retry", () => panelJudgeRetryAppendixFrame(route))
  .exhaustive();

/**
 * The words one retry appendix adds after the issued task: empty for `none`,
 * otherwise the block a render appends after exactly one newline. The writers
 * live in `reviewer-retry.ts`, and this is their only production caller, so a
 * program that passes a rejection fact cannot choose the shape of the text
 * about it.
 */
export function appendixText(route: IssuedSpawnEmissionRoute, appendix: RetryAppendix): string {
  const words = appendixWords(route, appendix);
  if (words === null) return "";
  if (words.diagnostic.trim() === "") {
    throw new Error(`a ${appendix.kind} appendix may not render an empty diagnostic`);
  }
  return frameText(words.frame, words.diagnostic);
}
