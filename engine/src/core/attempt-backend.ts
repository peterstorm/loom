/**
 * The Attempt Backend: which model answered one issued request attempt, as the
 * harness that ran it reported (ADR-0195).
 *
 * An issued request names the model Loom asked for. Which one answered is known
 * only when the answer comes back: an operator chooses backends per kind of work,
 * and a launcher goes to the next one when the first is unavailable. It is
 * recorded so that reviews can be compared by who did them, and it decides
 * nothing: no gate, admission or retry reads it.
 *
 * The record belongs to the child that answered, not to the attempt alone. A
 * child that withdrew leaves its attempt to a re-spawn, which may run elsewhere.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { sha256Hex } from "./digest";
import { safeArray } from "./exact-data";
import { isRoutedPiThinkingLevel, type ModelRef } from "./model-reference";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { AgentRequestAuthority } from "./orchestration-contract";
import { isExactRecord, isRecord } from "./plain-record";
import { parseAttemptSpawn, sameSpawn, type AttemptSpawn } from "./request-attempt";

/** The model that answered, or why nobody can tell. */
export type AttemptBackend =
  | Readonly<{ kind: "known"; model: ModelRef }>
  | Readonly<{ kind: "unknown"; reason: string }>;

const known = (provider: string, model: string): AttemptBackend =>
  Object.freeze({ kind: "known", model: Object.freeze({ provider, model }) });
export const unknownBackend = (reason: string): AttemptBackend => Object.freeze({ kind: "unknown", reason });

/** A name as it may be recorded and printed: one short line of printable text without spaces. */
const isModelName = (value: unknown): value is string =>
  typeof value === "string" && /^[^\s\p{C}]{1,200}$/u.test(value);

/** The provider and model of a launch, less the thinking level it names after them, or null for a bare or malformed name. */
function launchedModel(launched: unknown): AttemptBackend | null {
  if (!isModelName(launched)) return null;
  const level = launched.lastIndexOf(":");
  const exact = level > 0 && isRoutedPiThinkingLevel(launched.slice(level + 1)) ? launched.slice(0, level) : launched;
  const slash = exact.indexOf("/");
  return slash > 0 && slash < exact.length - 1 ? known(exact.slice(0, slash), exact.slice(slash + 1)) : null;
}

/** The last element of `values` that `read` can read, if any. */
const lastRead = <T>(values: readonly unknown[], read: (value: unknown) => T | null): T | undefined =>
  values.flatMap((value) => read(value) ?? []).at(-1);

/** The provider and model of one Pi message, or null when it names none. */
function answeredBy(message: unknown): AttemptBackend | null {
  // Read before the capture has judged the transcript, so nothing in it may run: a getter is no name.
  const own = (field: string): unknown => isRecord(message) ? Object.getOwnPropertyDescriptor(message, field)?.value : undefined;
  const [provider, model] = [own("provider"), own("model")];
  return own("role") === "assistant" && isModelName(provider) && isModelName(model) ? known(provider, model) : null;
}

/**
 * The backend of a worker Pi launched. Its last answer names the model when Pi's
 * own child wrote it. The transcript of a CLI program names none, so there it is
 * the one it was `launched` with, and so it is for a child that ended before it
 * said anything; the rejection of that attempt tells such a child apart.
 */
export function piAttemptBackend(launched: unknown, messages: unknown): AttemptBackend {
  const answered = lastRead(safeArray(messages) ?? [], answeredBy);
  return answered ?? launchedModel(launched) ?? unknownBackend("the launcher named no model");
}

/** The backend of a Claude Code subagent: the model of its last answer, among those its transcript names in order. */
export const claudeAttemptBackend = (models: readonly unknown[]): AttemptBackend =>
  // Claude Code writes `<synthetic>` where it answered in the model's place.
  lastRead(models, (model) => isModelName(model) && !model.startsWith("<") ? known("anthropic", model) : null) ??
    unknownBackend("the transcript names no model");

/** The backend of an Antigravity CLI subagent: the canonical model id of its last answer in `transcript_full.jsonl`. */
export const agyAttemptBackend = (models: readonly unknown[]): AttemptBackend =>
  lastRead(models, (model) => isModelName(model) ? known("agy", model) : null) ??
    unknownBackend("the transcript names no model");

export const backendLabel = (backend: AttemptBackend): string => match(backend)
  .with({ kind: "known" }, ({ model: { provider, model } }) => `${provider}/${model}`)
  .with({ kind: "unknown" }, ({ reason }) => `unknown (${reason})`)
  .exhaustive();

// ─── The record ───────────────────────────────────────────────────────────

const RECORD_KIND = "attempt-backend";
const RECORD_FIELDS = ["schemaVersion", "kind", "requestId", "harness", "nativeId", "backend"] as const;

type Request = Pick<AgentRequestAuthority, "requestId">;

/** Where a run keeps the record of the child `spawn` that answered `request`, among its artifacts. */
export const attemptBackendPath = ({ requestId }: Request, { harness, nativeId }: AttemptSpawn): string =>
  `attempt-backends/${requestId}/${sha256Hex(JSON.stringify([harness, nativeId]))}.json`;

export const serializeAttemptBackend = ({ requestId }: Request, { harness, nativeId }: AttemptSpawn, backend: AttemptBackend): string =>
  `${JSON.stringify({ schemaVersion: 1, kind: RECORD_KIND, requestId, harness, nativeId, backend })}\n`;

function parseBackend(raw: unknown): AttemptBackend | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === "unknown") return typeof raw.reason === "string" ? unknownBackend(raw.reason) : null;
  const { kind, model } = raw;
  return kind === "known" && isRecord(model) && isModelName(model.provider) && isModelName(model.model) ? known(model.provider, model.model) : null;
}

/** The backend a stored record names, when it is the record of `spawn`'s answer to `request`. */
export function parseAttemptBackend(raw: unknown, { requestId }: Request, spawn: AttemptSpawn): DomainResult<AttemptBackend, string> {
  if (!isExactRecord(raw, RECORD_FIELDS) || raw.schemaVersion !== 1 || raw.kind !== RECORD_KIND) return failure("the record of its backend is malformed");
  const recorded = parseAttemptSpawn(raw.harness, raw.nativeId);
  if (raw.requestId !== requestId || !recorded.ok || !sameSpawn(recorded.value, spawn)) return failure("the record of its backend is another attempt's");
  const backend = parseBackend(raw.backend);
  return backend === null ? failure("the record of its backend is malformed") : success(backend);
}
