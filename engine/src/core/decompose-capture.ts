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
 * - **admitted**: the digest of the admitted payload. Population installs a
 *   payload only when its digest is this one.
 * - **refused**: every defect. While attempts remain and the agent can still
 *   be held open, the stop blocks and the same agent retries with the
 *   defects as its feedback; after that, a re-spawn must carry them verbatim
 *   (`decomposeRespawnRequirement`), so the refusal reaches the retry as data.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { sha256Hex } from "./digest";
import { parseArtifactDigest, type ArtifactDigest, type NonEmpty } from "./orchestration-contract/identity";
import { hasExactKeys, isRecord } from "./plain-record";
import { canonicalJson, type JsonValue } from "./review-packet";

/** How many answers one decompose agent gets before its stop settles refused. */
export const DECOMPOSE_CAPTURE_ATTEMPTS = 3;

export type DecomposeCapture =
  | Readonly<{ kind: "admitted"; payloadSha256: ArtifactDigest; agentId: string; attempt: number }>
  | Readonly<{ kind: "refused"; agentId: string; attempt: number; defects: NonEmpty<string> }>;

/** The content identity of a decompose payload: SHA-256 of its canonical JSON, so whitespace and key order do not count. */
export function decompositionDigest(payload: unknown): ArtifactDigest {
  const digest = parseArtifactDigest(sha256Hex(canonicalJson(payload as JsonValue)));
  if (!digest.ok) throw new Error(`invariant: sha256Hex emitted a non-digest: ${digest.error.message}`);
  return digest.value;
}

export type DecomposeCaptureParse =
  | Readonly<{ ok: true; value: DecomposeCapture }>
  | Readonly<{ ok: false; error: string }>;

const isAttempt = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= DECOMPOSE_CAPTURE_ATTEMPTS;
const isAgentId = (raw: unknown): raw is string => typeof raw === "string" && raw.trim() !== "" && raw.trim() === raw;

const isDefect = (raw: unknown): raw is string => typeof raw === "string" && raw.trim() !== "";

/** Parse the stored `decompose_capture` record: one of two exact shapes. */
export function parseDecomposeCapture(raw: unknown): DecomposeCaptureParse {
  const refused = (error: string): DecomposeCaptureParse => ({ ok: false, error: `decompose_capture ${error}` });
  if (!isRecord(raw)) return refused("must be an object");
  if (raw.kind === "admitted") {
    if (!hasExactKeys(raw, ["kind", "payloadSha256", "agentId", "attempt"])) {
      return refused("admitted shape must be exactly {kind, payloadSha256, agentId, attempt}");
    }
    const digest = parseArtifactDigest(raw.payloadSha256);
    if (!digest.ok) return refused(`payloadSha256: ${digest.error.message}`);
    if (!isAgentId(raw.agentId) || !isAttempt(raw.attempt)) return refused(`needs a trimmed agentId and an attempt in 1..${DECOMPOSE_CAPTURE_ATTEMPTS}`);
    return { ok: true, value: Object.freeze({ kind: "admitted", payloadSha256: digest.value, agentId: raw.agentId, attempt: raw.attempt }) };
  }
  if (raw.kind === "refused") {
    if (!hasExactKeys(raw, ["kind", "agentId", "attempt", "defects"])) {
      return refused("refused shape must be exactly {kind, agentId, attempt, defects}");
    }
    const defects: unknown = raw.defects;
    if (!Array.isArray(defects) || !defects.every(isDefect)) return refused("defects must be a non-empty array of non-empty strings");
    const [first, ...rest] = defects as readonly string[];
    if (first === undefined) return refused("defects must be a non-empty array of non-empty strings");
    if (!isAgentId(raw.agentId) || !isAttempt(raw.attempt)) return refused(`needs a trimmed agentId and an attempt in 1..${DECOMPOSE_CAPTURE_ATTEMPTS}`);
    return {
      ok: true,
      value: Object.freeze({ kind: "refused", agentId: raw.agentId, attempt: raw.attempt, defects: Object.freeze([first, ...rest] as const) }),
    };
  }
  return refused("kind must be 'admitted' or 'refused'");
}

/** What admitting one answer found: its digest, or every defect. */
export type CapturedAdmission =
  | Readonly<{ ok: true; digest: ArtifactDigest }>
  | Readonly<{ ok: false; defects: NonEmpty<string> }>;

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
export function parseDecomposeAnswer(text: string): Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; defect: string }> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      ok: false,
      defect: `the final message is not one JSON value (${error instanceof Error ? error.message : String(error)}); ` +
        "reply with the task graph as pure JSON: no prose, no code fence",
    };
  }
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

/** Decide one decompose stop from the earlier record, this agent, and what admitting its answer found. */
export function decideDecomposeCapture(
  previous: DecomposeCapture | undefined,
  agentId: string,
  admission: CapturedAdmission,
  handedBack: boolean,
): DecomposeCaptureDecision {
  const attempt = previous !== undefined && previous.kind === "refused" && previous.agentId === agentId
    ? Math.min(previous.attempt + 1, DECOMPOSE_CAPTURE_ATTEMPTS)
    : 1;
  if (admission.ok) {
    return { kind: "admitted", record: Object.freeze({ kind: "admitted", payloadSha256: admission.digest, agentId, attempt }) };
  }
  const record = Object.freeze({ kind: "refused" as const, agentId, attempt, defects: admission.defects });
  const block = renderDecomposeRetryBlock(admission.defects);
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
      "with this block appended to its prompt verbatim (the spawn is refused without it), or, when a defect is the plan's, " +
      `loop back to the architecture phase:\n\n${block}`,
  };
}

/**
 * Why population refuses the piped payload, or null when it is exactly the
 * admitted capture. A payload is installed only when it is the decompose
 * agent's own admitted answer, so a hand-edited or hand-written graph never is.
 */
export function populationCaptureRefusal(capture: DecomposeCapture | undefined, pipedDigest: ArtifactDigest): string | null {
  if (capture === undefined) {
    return "populate-task-graph installs only the decompose agent's captured, admitted output, and this TaskGraph records " +
      "no captured decompose output: spawn decompose-agent (its SubagentStop captures and admits its reply), then pipe that " +
      "reply here unchanged";
  }
  return match(capture)
    .with({ kind: "refused" }, ({ defects }) =>
      "the decompose agent's last output was refused, so there is nothing to populate. Re-spawn decompose-agent with " +
      `this block appended to its prompt:\n\n${renderDecomposeRetryBlock(defects)}`)
    .with({ kind: "admitted" }, ({ payloadSha256 }) => payloadSha256 === pipedDigest
      ? null
      : `the piped payload is not the decompose agent's captured output (digest ${pipedDigest}, captured ${payloadSha256}); ` +
        "pipe the agent's reply unchanged. A hand-edited or hand-written payload is never populated: to change the graph, " +
        "re-spawn decompose-agent")
    .exhaustive();
}

/**
 * What a decompose-agent spawn must carry, or null when it may go as it is:
 * after a refused decomposition, the retry block, verbatim.
 */
export function decomposeRespawnRequirement(capture: DecomposeCapture | undefined, prompt: string): string | null {
  if (capture?.kind !== "refused") return null;
  const block = renderDecomposeRetryBlock(capture.defects);
  return prompt.includes(block)
    ? null
    : `The previous decomposition was refused. Append this block to the decompose-agent prompt verbatim, so the retry ` +
      `answers every defect:\n\n${block}`;
}
