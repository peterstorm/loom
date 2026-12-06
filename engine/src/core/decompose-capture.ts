/**
 * Decompose Capture: the engine's own record of what the decompose agent
 * answered, and the only payload population may install (ADR-0129, loom#328
 * B11).
 *
 * The orchestrator used to keep the agent's reply as prose in its own context
 * and pipe it to `populate-task-graph`, so a hand-edited or hand-written graph
 * was indistinguishable from the agent's. Now the decompose agent's
 * SubagentStop reads its final message from the harness, admits it at once
 * (the same admission population runs) and records the outcome in the
 * TaskGraph as `decompose_capture`:
 *
 * - **admitted**: the digest of the admitted reply. Population installs a
 *   payload only when its digest is this one.
 * - **refused**: every defect, bound to the digest of the plan the run
 *   recorded when the stop ran. While attempts remain and the agent can still
 *   be held open, the stop blocks and the same agent retries with the defects
 *   as its feedback; after that, a re-spawn must carry them verbatim
 *   (`decomposeRespawnRequirement`) for as long as the plan is that plan, so
 *   the refusal reaches the retry as data and a changed plan starts afresh.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { sha256Hex } from "./digest";
import { nonEmpty, parseArtifactDigest, type ArtifactDigest, type NonEmpty } from "./orchestration-contract/identity";
import { hasExactKeys, isRecord } from "./plain-record";
import { canonicalJson, parseJsonValue, type JsonValue } from "./review-packet";

/** How many answers one decompose agent gets before its stop settles refused. */
export const DECOMPOSE_CAPTURE_ATTEMPTS = 3;

declare const DECOMPOSITION_DIGEST: unique symbol;
/**
 * The content identity of a decompose reply: SHA-256 of its canonical JSON,
 * so whitespace and key order do not count. Branded apart from a plan's
 * `ArtifactDigest`, so the two are never transposed.
 */
export type DecompositionDigest = ArtifactDigest & { readonly [DECOMPOSITION_DIGEST]: true };

declare const DECOMPOSE_AGENT_ID: unique symbol;
/** The harness's identity of one decompose agent: a trimmed, non-empty id the attempt counter keys on. */
export type DecomposeAgentId = string & { readonly [DECOMPOSE_AGENT_ID]: true };

declare const DECOMPOSE_REPLY: unique symbol;
/**
 * The decompose agent's reply as the JSON value it is, with that value's
 * digest. `decomposeReplyOf` is the only constructor, so a digest is never
 * paired with another payload.
 */
export type DecomposeReply = Readonly<{ value: JsonValue; digest: DecompositionDigest }> & { readonly [DECOMPOSE_REPLY]: true };

type Parsed<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: string }>;

/** A harness's agent id as a decompose agent id, or why it is not one. */
export function parseDecomposeAgentId(raw: unknown): Parsed<DecomposeAgentId> {
  return typeof raw === "string" && raw.trim() !== "" && raw.trim() === raw
    ? { ok: true, value: raw as DecomposeAgentId }
    : { ok: false, error: `a decompose agent id must be a trimmed, non-empty string, got ${JSON.stringify(raw)}` };
}

function parseDecompositionDigest(raw: unknown): Parsed<DecompositionDigest> {
  const digest = parseArtifactDigest(raw);
  return digest.ok ? { ok: true, value: digest.value as DecompositionDigest } : { ok: false, error: digest.error.message };
}

/** A reply value with its digest: the one place a decomposition digest is computed. */
export function decomposeReplyOf(value: JsonValue): DecomposeReply {
  const digest = parseDecompositionDigest(sha256Hex(canonicalJson(value)));
  if (!digest.ok) throw new Error(`invariant: sha256Hex emitted a non-digest: ${digest.error}`);
  return Object.freeze({ value, digest: digest.value }) as DecomposeReply;
}

/** A parsed JSON document (stdin, a final message) as a decompose reply, or why it is not JSON data. */
export function decomposeReplyFrom(raw: unknown): Parsed<DecomposeReply> {
  const value = parseJsonValue(raw, "the decompose reply");
  return value.ok ? { ok: true, value: decomposeReplyOf(value.value) } : { ok: false, error: value.errors.join("; ") };
}

export type DecomposeCapture =
  | Readonly<{ kind: "admitted"; payloadSha256: DecompositionDigest; agentId: DecomposeAgentId; attempt: number }>
  | Readonly<{
      kind: "refused";
      agentId: DecomposeAgentId;
      attempt: number;
      defects: NonEmpty<string>;
      /** The digest of the plan the run recorded when the stop ran; null when it recorded none. */
      planSha256: ArtifactDigest | null;
    }>;

export type DecomposeCaptureParse = Parsed<DecomposeCapture>;

const isAttempt = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= DECOMPOSE_CAPTURE_ATTEMPTS;

const isDefect = (raw: unknown): raw is string => typeof raw === "string" && raw.trim() !== "";

/** Parse the stored `decompose_capture` record: one of two exact shapes. */
export function parseDecomposeCapture(raw: unknown): DecomposeCaptureParse {
  const refused = (error: string): DecomposeCaptureParse => ({ ok: false, error: `decompose_capture ${error}` });
  if (!isRecord(raw)) return refused("must be an object");
  const agentId = parseDecomposeAgentId(raw.agentId);
  const identity = `needs a trimmed agentId and an attempt in 1..${DECOMPOSE_CAPTURE_ATTEMPTS}`;
  if (raw.kind === "admitted") {
    if (!hasExactKeys(raw, ["kind", "payloadSha256", "agentId", "attempt"])) {
      return refused("admitted shape must be exactly {kind, payloadSha256, agentId, attempt}");
    }
    const digest = parseDecompositionDigest(raw.payloadSha256);
    if (!digest.ok) return refused(`payloadSha256: ${digest.error}`);
    if (!agentId.ok || !isAttempt(raw.attempt)) return refused(identity);
    return { ok: true, value: Object.freeze({ kind: "admitted", payloadSha256: digest.value, agentId: agentId.value, attempt: raw.attempt }) };
  }
  if (raw.kind === "refused") {
    if (!hasExactKeys(raw, ["kind", "agentId", "attempt", "defects", "planSha256"])) {
      return refused("refused shape must be exactly {kind, agentId, attempt, defects, planSha256}");
    }
    const defects = Array.isArray(raw.defects) && raw.defects.every(isDefect) ? nonEmpty(raw.defects.filter(isDefect)) : null;
    if (defects === null) return refused("defects must be a non-empty array of non-empty strings");
    const plan = raw.planSha256 === null ? null : parseArtifactDigest(raw.planSha256);
    if (plan !== null && !plan.ok) return refused(`planSha256 must be null or a digest: ${plan.error.message}`);
    if (!agentId.ok || !isAttempt(raw.attempt)) return refused(identity);
    return {
      ok: true,
      value: Object.freeze({
        kind: "refused",
        agentId: agentId.value,
        attempt: raw.attempt,
        defects,
        planSha256: plan === null ? null : plan.value,
      }),
    };
  }
  return refused("kind must be 'admitted' or 'refused'");
}

/**
 * The plan a decomposition binds to: the run's evidence first (the plan the
 * architecture agent wrote, then the recorded architecture artifact), null
 * when the run records none. Admission, the stop's refusal binding and the
 * re-spawn gate all read this one resolution.
 */
export const recordedPlanPath = (state: PlanRecord): string | null =>
  state.plan_file ?? state.phase_artifacts.architecture ?? null;

/**
 * The two TaskGraph fields a plan is recorded in, spelled here rather than
 * picked from `TaskGraph`: the TaskGraph type holds `DecomposeCapture`, so this
 * module must not import it back.
 */
export type PlanRecord = Readonly<{
  plan_file: string | null;
  phase_artifacts: Readonly<{ architecture?: string }>;
}>;

/** What admitting one answer found: its reply's digest, or every defect. */
export type CapturedAdmission =
  | Readonly<{ ok: true; digest: DecompositionDigest }>
  | Readonly<{ ok: false; defects: NonEmpty<string> }>;

/** Whether the agent is still running (its stop can hold it open) or already ended (a Claude handback, any Pi result). */
export type AgentLiveness = Readonly<{ kind: "live" }> | Readonly<{ kind: "handed-back" }>;

/** One decompose stop: who answered, whether it can still be held open, the plan it answered, and what admission found. */
export type DecomposeStop = Readonly<{
  agentId: DecomposeAgentId;
  liveness: AgentLiveness;
  planSha256: ArtifactDigest | null;
  admission: CapturedAdmission;
}>;

/**
 * What the stop does with one answer:
 * - `admitted`: record the digest and settle;
 * - `hold-open`: record the refusal and keep the same agent working, the
 *   message (every defect) its feedback;
 * - `refused`: record the refusal and settle with the remedy, because the
 *   attempts are spent or the agent already handed back.
 */
export type DecomposeCaptureDecision =
  | Readonly<{ kind: "admitted"; record: Extract<DecomposeCapture, { kind: "admitted" }> }>
  | Readonly<{ kind: "hold-open"; record: Extract<DecomposeCapture, { kind: "refused" }>; message: string }>
  | Readonly<{ kind: "refused"; record: Extract<DecomposeCapture, { kind: "refused" }>; message: string }>;

/**
 * The decompose agent's final message as the JSON value it must be. Nothing is
 * salvaged: prose around the JSON, or a code fence, is a defect the retry
 * names, never a payload read out of the text.
 */
export function parseDecomposeAnswer(text: string): Readonly<{ ok: true; value: DecomposeReply }> | Readonly<{ ok: false; defect: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      defect: `the final message is not one JSON value (${error instanceof Error ? error.message : String(error)}); ` +
        "reply with the task graph as pure JSON: no prose, no code fence",
    };
  }
  const reply = decomposeReplyFrom(raw);
  return reply.ok ? reply : { ok: false, defect: `the final message is not JSON data (${reply.error})` };
}

/** The block a refused decomposition's retry carries: every defect, one per line. */
export function renderDecomposeRetryBlock(defects: NonEmpty<string>): string {
  return [
    "## Refused decomposition: fix every defect below",
    "",
    "The engine refused the previous decomposition. Answer every field of every Task again, and fix each of these:",
    ...defects.map((defect) => `- ${defect}`),
  ].join("\n");
}

/** Decide one decompose stop from the earlier record and this stop. */
export function decideDecomposeCapture(previous: DecomposeCapture | undefined, stop: DecomposeStop): DecomposeCaptureDecision {
  const { agentId, admission } = stop;
  const attempt = previous?.kind === "refused" && previous.agentId === agentId
    ? Math.min(previous.attempt + 1, DECOMPOSE_CAPTURE_ATTEMPTS)
    : 1;
  if (admission.ok) {
    return { kind: "admitted", record: Object.freeze({ kind: "admitted", payloadSha256: admission.digest, agentId, attempt }) };
  }
  const record = Object.freeze({ kind: "refused" as const, agentId, attempt, defects: admission.defects, planSha256: stop.planSha256 });
  const block = renderDecomposeRetryBlock(admission.defects);
  const handedBack = stop.liveness.kind === "handed-back";
  if (!handedBack && attempt < DECOMPOSE_CAPTURE_ATTEMPTS) {
    return {
      kind: "hold-open",
      record,
      message: `${block}\n\nThis was attempt ${attempt} of ${DECOMPOSE_CAPTURE_ATTEMPTS}. Reply again with the whole corrected ` +
        "task graph as one line of pure JSON, and nothing else.",
    };
  }
  return {
    kind: "refused",
    record,
    message: `decompose-agent's decomposition was refused (attempt ${attempt} of ${DECOMPOSE_CAPTURE_ATTEMPTS}` +
      `${handedBack ? ", the agent already handed back" : ""}); nothing can be populated from it. Re-spawn decompose-agent ` +
      "with this block appended to its prompt verbatim (the spawn is refused without it while the plan is unchanged), or, " +
      `when a defect is the plan's, change the plan (loop back to the architecture phase):\n\n${block}`,
  };
}

/**
 * Why population refuses the piped payload, or null when it is exactly the
 * admitted capture. A payload is installed only when it is the decompose
 * agent's own admitted answer, so a hand-edited or hand-written graph never is.
 */
export function populationCaptureRefusal(capture: DecomposeCapture | undefined, piped: DecompositionDigest): string | null {
  if (capture === undefined) {
    return "populate-task-graph installs only the decompose agent's captured, admitted output, and this TaskGraph records " +
      "no captured decompose output: spawn decompose-agent (its SubagentStop captures and admits its reply), then pipe that " +
      "reply here unchanged";
  }
  return match(capture)
    .with({ kind: "refused" }, ({ defects }) =>
      "the decompose agent's last output was refused, so there is nothing to populate. Re-spawn decompose-agent with " +
      `this block appended to its prompt:\n\n${renderDecomposeRetryBlock(defects)}`)
    .with({ kind: "admitted" }, ({ payloadSha256 }) => payloadSha256 === piped
      ? null
      : `the piped payload is not the decompose agent's captured output (digest ${piped}, captured ${payloadSha256}); ` +
        "pipe the agent's reply unchanged. A hand-edited or hand-written payload is never populated: to change the graph, " +
        "re-spawn decompose-agent")
    .exhaustive();
}

/**
 * What a decompose-agent spawn must carry, or null when it may go as it is:
 * after a refused decomposition of the plan the run records now (`currentPlan`,
 * the digest of `recordedPlanPath`), the retry block, verbatim. A refusal of
 * another plan binds nothing: its defects describe a plan that has changed.
 */
export function decomposeRespawnRequirement(
  capture: DecomposeCapture | undefined,
  prompt: string,
  currentPlan: ArtifactDigest | null,
): string | null {
  if (capture?.kind !== "refused" || capture.planSha256 !== currentPlan) return null;
  const block = renderDecomposeRetryBlock(capture.defects);
  return prompt.includes(block)
    ? null
    : `The previous decomposition of this plan was refused. Append this block to the decompose-agent prompt verbatim, so ` +
      `the retry answers every defect (or change the plan, when a defect is the plan's):\n\n${block}`;
}
