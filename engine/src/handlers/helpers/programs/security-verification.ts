/**
 * The `security-verification` facade program (ADR-0067): the security audit's
 * verifier spawns, issued per brief, captured through the native capture path,
 * admitted, retried once, and published as a digest-bound ballot set.
 *
 * This is a SHELL over `core/security-verification`. Each drive reads the
 * audit (re-authenticated every time: a run whose audit moved stops), hands its
 * briefs to the shared drive of a two-attempt program, and writes `result.json`
 * when every brief is answered. Every decision is recomputed from durable
 * evidence, so `verify --from` can replay a finished run from the same evidence
 * and refuse a `result.json` that differs.
 */
import { buildContextPacket, encodeByteSection, type ContextPacket } from "../../../core/context-packets";
import { parseRequestId } from "../../../core/orchestration-contract";
import { match } from "ts-pattern";
import {
  authenticateAudit,
  bindBallots,
  buildVerificationResult,
  decideVerificationSlot,
  deriveVerificationBriefs,
  registerSecurityVerification,
  serializeVerificationResult,
  verificationBriefText,
  verifierSlotIdentities,
  VERIFICATION_BRIEF_SECTION,
  VERIFICATION_RESULT_KIND,
  type AuditBinding,
  type RegisteredSecurityVerificationProgram,
  type SecurityVerificationResult,
  type SecurityVerificationStart,
  type VerificationBrief,
} from "../../../core/security-verification";
import { SECURITY_VERIFIER_ROLE, type VerificationVerdict, type VerifierVote } from "../../../core/security-adjudication";
import { slotRequestIds } from "../../../core/two-attempt-slots";
import { parseRunDirectoryReference, type RunDirHandle } from "../../../orchestration/run-directory-handle";
import { readAuditSnapshot, SECURITY_VERIFICATION_RESULT_FILE, verificationRunsRoot, type AuditSnapshot } from "../security-audit-run";
import { registerSecurityAuditRun } from "../../../orchestration/security-audit-run-registry";
import { describeCause } from "../../../utils/describe-cause";
import { failed, type FacadeDriveResult, type ProgramParse } from "./program-result";
import { blockedRun, deriveSlotsOutcome, driveSlots, publishRunResult, type AnsweredSlot, type SlotPlan, type TwoAttemptProgram } from "./two-attempt-program";

/** The durable effect label every verification batch is published under. */
const LABEL = "security-verification";
const BLOCKED = "security-verification-blocked" as const;

const OUTPUT_CONTRACT =
  `Try to refute every candidate in the ${VERIFICATION_BRIEF_SECTION} section and return exactly one ` +
  `${VERIFICATION_RESULT_KIND} JSON object: one verdict per fingerprint in the brief, each with exactly ` +
  "fingerprint, vote (critical | advisory), reason and missingFact (null when none). No agent, profile or wave.";


// --- Start ---

/**
 * Prepare a fresh run: the destination must be the audit's own
 * `verification-runs` root, the audit as it stands must be the one the input
 * names (locator, run id, ledger and findings digests), an unpublished audit,
 * and the run name the one its briefs derive.
 *
 * Its ONE write: the audit run is registered (idempotently) with the subagent
 * write guard's registry (`guardAuditRun`). It happens here, before the caller
 * claims the run directory, so a run the guard cannot know is refused with
 * nothing on disk, rather than leaving a claimed run directory behind.
 */
export function prepareSecurityVerificationFacadeStart(
  input: SecurityVerificationStart,
  runsRoot: string,
  run: string,
): ProgramParse<RegisteredSecurityVerificationProgram> {
  const destination = parseRunDirectoryReference(runsRoot, run);
  if (!destination.ok) return { ok: false, message: destination.error.message };
  if (destination.value.runsRoot !== verificationRunsRoot(input.audit.locator)) {
    return { ok: false, message: `a verification run lives under ${verificationRunsRoot(input.audit.locator)}, not ${destination.value.runsRoot}` };
  }
  const snapshot = authenticatedAudit(input);
  if (!snapshot.ok) return snapshot;
  if (snapshot.value.run.published) return { ok: false, message: `audit ${input.audit.runId} is published; a published audit takes no more ballots` };
  const guarded = guardAuditRun(input);
  if (!guarded.ok) return guarded;
  const briefs = deriveVerificationBriefs({
    issue: input, findings: snapshot.value.findings, verdicts: snapshot.value.verdicts,
  });
  const registration = registerSecurityVerification(destination.value.runId, input, briefs);
  return registration.ok ? { ok: true, value: registration.value } : { ok: false, message: registration.error };
}

/** How a drive or a replay holds the audit to the run's issuance: the core's
 *  policy (`core/security-verification`), re-exported for the program's callers. */
export type { AuditBinding };

/** The audit as it stands, proven to be the audit `input` names under
 *  `binding` — the rule is the core's `authenticateAudit`; this only reads. */
function authenticatedAudit(input: SecurityVerificationStart, binding: AuditBinding = "current"): ProgramParse<AuditSnapshot> {
  const snapshot = readAuditSnapshot(input.audit.locator);
  if (!snapshot.ok) return { ok: false, message: snapshot.error };
  const authentic = authenticateAudit(input.audit, snapshot.value.reference, binding);
  return authentic.ok ? { ok: true, value: snapshot.value } : { ok: false, message: authentic.error };
}

/**
 * Register (or refresh) the audit run with the subagent write guard's
 * registry before the program writes anything (ADR-0067, amended). While a
 * verification run is live its verifier spawns run beside the audit, so the
 * guard must know the audit's directory even when its registry was wiped
 * since the audit's last write. Idempotent; a run the guard cannot know is
 * not driven.
 */
function guardAuditRun(input: SecurityVerificationStart): ProgramParse<void> {
  const registered = registerSecurityAuditRun(input.audit.locator);
  return registered.ok
    ? { ok: true, value: undefined }
    : { ok: false, message: `cannot register audit run ${input.audit.locator} with the subagent write guard: ${registered.error}` };
}

export async function startSecurityVerificationFacade(
  handle: RunDirHandle,
  registration: RegisteredSecurityVerificationProgram,
): Promise<FacadeDriveResult> {
  const stored = await handle.registerProgram(registration);
  return stored.ok ? resumeSecurityVerificationFacade(handle, registration) : failed(stored.error.message);
}

// --- The program: each brief's slot, and how its answer is read ---

function briefPacket(
  registration: RegisteredSecurityVerificationProgram,
  snapshot: AuditSnapshot,
  brief: VerificationBrief,
  attempt: 1 | 2,
): ProgramParse<ContextPacket> {
  const requestId = parseRequestId(slotRequestIds(brief.slotId)[attempt - 1]);
  if (!requestId.ok) return { ok: false, message: requestId.error.message };
  const text = verificationBriefText({ registration, brief, findings: snapshot.findings,
    audit: { target: snapshot.run.target, commit: snapshot.run.sourceRef.commit }, requestId: requestId.value, attempt });
  if (!text.ok) return { ok: false, message: text.error };
  const section = encodeByteSection(VERIFICATION_BRIEF_SECTION, text.value);
  if (!section.ok) return { ok: false, message: section.error.message };
  const packet = buildContextPacket({ requestId: requestId.value, role: SECURITY_VERIFIER_ROLE, requiredSkill: "none",
    outputContract: OUTPUT_CONTRACT, fixedContext: [section.value], variableContext: [] });
  return packet.ok ? { ok: true, value: packet.value } : { ok: false, message: packet.error.message };
}

type VerificationProgram = TwoAttemptProgram<VerificationBrief, readonly VerifierVote[]>;

function briefPlan(handle: RunDirHandle, registration: RegisteredSecurityVerificationProgram, snapshot: AuditSnapshot, brief: VerificationBrief): ProgramParse<SlotPlan<VerificationBrief>> {
  const first = briefPacket(registration, snapshot, brief, 1);
  if (!first.ok) return first;
  const retry = briefPacket(registration, snapshot, brief, 2);
  if (!retry.ok) return retry;
  return { ok: true, value: { slot: brief, packets: [first.value, retry.value],
    identities: verifierSlotIdentities(handle.runId, brief, [first.value.digest, retry.value.digest]) } };
}

function verificationProgram(handle: RunDirHandle, registration: RegisteredSecurityVerificationProgram, snapshot: AuditSnapshot): ProgramParse<VerificationProgram> {
  const plans: SlotPlan<VerificationBrief>[] = [];
  for (const brief of registration.briefs) {
    const plan = briefPlan(handle, registration, snapshot, brief);
    if (!plan.ok) return plan;
    plans.push(plan.value);
  }
  return { ok: true, value: { label: LABEL, plans, decide: decideVerificationSlot, blockedAs: BLOCKED,
    retryAppendix: (diagnostic) => ({ kind: "security-verifier-retry", diagnostic }) } };
}

/** Bind every admitted brief's votes to the request that answered it, and build the result. */
function completedResult(
  registration: RegisteredSecurityVerificationProgram,
  answers: readonly AnsweredSlot<VerificationBrief, readonly VerifierVote[]>[],
): ProgramParse<SecurityVerificationResult> {
  const ballots: VerificationVerdict[] = [];
  for (const { authority, answer, digest } of answers) {
    const bound = bindBallots({ votes: answer, authority, captureDigest: digest, wave: registration.input.wave });
    if (!bound.ok) return { ok: false, message: bound.error };
    ballots.push(...bound.value);
  }
  const result = buildVerificationResult(registration, ballots);
  return result.ok ? { ok: true, value: result.value } : { ok: false, message: result.error };
}

// --- The driver ---

export async function resumeSecurityVerificationFacade(
  handle: RunDirHandle,
  registration: RegisteredSecurityVerificationProgram,
): Promise<FacadeDriveResult> {
  try {
    const guarded = guardAuditRun(registration.input);
    if (!guarded.ok) return failed(guarded.message);
    const snapshot = authenticatedAudit(registration.input);
    if (!snapshot.ok) return blockedRun(handle, BLOCKED, [snapshot.message]);
    const program = verificationProgram(handle, registration, snapshot.value);
    if (!program.ok) return program;
    const outcome = await deriveSlotsOutcome(handle, program.value);
    if (!outcome.ok) return outcome;
    return await driveSlots(handle, program.value, outcome.value, (answers) => {
      const result = completedResult(registration, answers);
      return result.ok ? publishRunResult(handle, SECURITY_VERIFICATION_RESULT_FILE, serializeVerificationResult(result.value)) : result;
    });
  } catch (error) {
    return failed(describeCause(error));
  }
}

/** Where a run stands when replayed from its durable evidence, writing nothing. */
export type VerificationReplay =
  | Readonly<{ kind: "complete"; result: SecurityVerificationResult }>
  /** Still owes spawns (or its first batch): a live run. */
  | Readonly<{ kind: "in-flight"; message: string }>
  /** Terminally blocked: this run can never finish. */
  | Readonly<{ kind: "blocked"; message: string }>;

/** Replay a run's outcome from its durable evidence (no effect). A run whose
 *  evidence cannot be read is a refusal, never a guess. */
export async function replayVerificationOutcome(
  handle: RunDirHandle,
  registration: RegisteredSecurityVerificationProgram,
  binding: AuditBinding = "current",
): Promise<ProgramParse<VerificationReplay>> {
  try {
    const snapshot = authenticatedAudit(registration.input, binding);
    if (!snapshot.ok) return { ok: true, value: { kind: "blocked", message: snapshot.message } };
    const program = verificationProgram(handle, registration, snapshot.value);
    if (!program.ok) return program;
    const outcome = await deriveSlotsOutcome(handle, program.value);
    if (!outcome.ok) return outcome;
    return match(outcome.value)
      .returnType<ProgramParse<VerificationReplay>>()
      .with({ kind: "complete" }, ({ answers }) => {
        const result = completedResult(registration, answers);
        return result.ok ? { ok: true, value: { kind: "complete", result: result.value } } : result;
      })
      .with({ kind: "blocked" }, ({ messages }) => ({ ok: true, value: { kind: "blocked", message: messages.join("; ") } }))
      .with({ kind: "unpublished" }, () => ({ ok: true, value: { kind: "in-flight", message: "its verifier batch is not yet published" } }))
      .with({ kind: "awaiting" }, ({ slots }) => ({ ok: true, value: { kind: "in-flight", message: `${slots.length} verifier spawn(s) are still owed` } }))
      .exhaustive();
  } catch (error) {
    return { ok: false, message: describeCause(error) };
  }
}

/** The bytes a finished run's `result.json` must hold, replayed from durable
 *  evidence; a run that is not finished has none. */
export async function replayVerificationResult(
  handle: RunDirHandle,
  registration: RegisteredSecurityVerificationProgram,
): Promise<ProgramParse<string>> {
  const replayed = await replayVerificationOutcome(handle, registration);
  if (!replayed.ok) return replayed;
  return replayed.value.kind === "complete"
    ? { ok: true, value: serializeVerificationResult(replayed.value.result) }
    : { ok: false, message: `verification run ${handle.runId} is not complete (${replayed.value.kind}: ${replayed.value.message})` };
}
