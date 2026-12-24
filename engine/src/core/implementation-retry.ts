/**
 * Pure bounded implementation retry admission and prompt/context authority.
 *
 * Settlement history is the only semantic-attempt budget. Infrastructure
 * receipts never advance it; an exact attempt-1 retry receipt authorizes one
 * attempt 2; an attempt-2 escalation receipt is terminal for automatic
 * implementation dispatch until explicit remediation closes it. Environment
 * blocks are bounded too (ADR-0130): the block that reaches the Environment
 * Block Cap on one semantic attempt is terminal the same way.
 */

import { match } from "ts-pattern";
import { readDenseDataArray, readExactDataRecord } from "./orchestration-contract/bytes";
import { parseArtifactDigest, type ArtifactDigest } from "./orchestration-contract";
import {
  MAX_IMPLEMENTATION_FAILURE_KINDS,
  parseImplementationAttemptHistory,
  parseImplementationAuthorityDigest,
  parseImplementationSettlementReceiptId,
  parseSemanticAttempt,
  type ImplementationAttemptAuthority,
  type ImplementationAttemptSettlementReceipt,
  type ImplementationAuthorityDigest,
  type ImplementationSettlementReceiptId,
  type RetryRequiredSettlementReceipt,
  type SemanticAttempt,
} from "./implementation-completion";
import { CHANGED_FILE_LINT_FAILURE_KIND_PREFIX, parseChangedFileLintFailureKind } from "./changed-file-lint";
import { parseRedBaselineFailureKind, redBeforeOf, type RedBefore } from "./distill-baseline";
import { DISTILL_APPENDIX_LABEL, distillPromptAppendix, taskRolePolicy } from "./distill-task";
import {
  UNRECOGNIZED_AGENT_FAULT_GUIDANCE,
  agentFaultFailureKind,
  agentFaultGuidance,
  receiptFaultOf,
  type ReceiptFault,
} from "./attempt-fault";
import {
  ENVIRONMENT_BLOCK_CAP,
  stepEnvironmentBlocks,
  type EnvironmentBlocksBelowCap,
} from "./environment-block-cap";
import { compareStrings } from "./ordering";
import { canonicalJson, type JsonValue } from "./review-packet";
import { sha256Hex } from "./digest";
import { parseTaskId, type TaskId } from "./task-id";
import {
  CONTRACT_VIOLATED_FAILURE_KIND_PREFIX,
  parseContractViolatedFailureKind,
  parseTaskProof,
  type ContractViolatedReceiptEntry,
  type TaskProof,
  isAttestationDriftFailureKind,
} from "./proof-obligations";
import { taskVerificationPolicy } from "./verification-policy";
import { samePlanPath } from "./plan-path-match";
// The leaves only: `skeleton/types` and `skeleton/bindings` import the TaskGraph, which imports this module.
import { isBoundExportReason } from "./skeleton/conformance-verdict";
import type { ExportBinding } from "./skeleton/persisted";

const MAX_FAILURE_KIND_LENGTH = 4_096;
export const IMPLEMENTATION_RETRY_CONTEXT_LABEL = "LOOM_IMPLEMENTATION_RETRY_CONTEXT";
export const IMPLEMENTATION_ATTESTATION_CONTEXT_LABEL = "LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT";

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);

export type ImplementationRetryContext = Readonly<{
  schemaVersion: 1;
  kind: "implementation-retry-context";
  taskId: TaskId;
  semanticAttempt: 2;
  predecessorReceiptId: ImplementationSettlementReceiptId;
  failureKinds: readonly [string, ...string[]];
}>;

export type ImplementationAttemptContext = Readonly<{
  schemaVersion: 1;
  kind: "implementation-attempt-context";
  taskId: TaskId;
  semanticAttempt: SemanticAttempt;
  authorityDigest: ImplementationAuthorityDigest;
  promptDigest: ArtifactDigest;
  predecessorReceiptId: ImplementationSettlementReceiptId | null;
  retryContext: ImplementationRetryContext | null;
  contextDigest: ArtifactDigest;
}>;

export type RetryableImplementationTask = Readonly<{
  id: string;
  implementation_attempt_history?: readonly ImplementationAttemptSettlementReceipt[];
  implementation_retry_protocol?: 2;
  implementation_retry_history_start?: number;
  implementation_retry_predecessor_receipt_id?: ImplementationSettlementReceiptId;
  /** The Task's agent and protected file list: a Distill Task's bind its distill appendix. */
  agent?: string;
  file_list?: readonly string[];
  /** Attestation-mode fields; present only on a Task the attest program authored. */
  implementation_attestation?: true;
  proof?: TaskProof;
  verification_policy?: unknown;
  new_tests_required?: unknown;
}>;

export type ImplementationRetryDisposition =
  | Readonly<{ kind: "initial"; semanticAttempt: 1 }>
  | Readonly<{
      kind: "retry";
      semanticAttempt: 2;
      predecessor: RetryRequiredSettlementReceipt;
      context: ImplementationRetryContext;
      promptAppendix: string;
    }>
  | Readonly<{
      kind: "escalated";
      cause: ImplementationEscalationCause;
      receiptId: ImplementationSettlementReceiptId;
      failureKinds: readonly [string, ...string[]];
      /** The fault the terminal receipt records (ADR-0130): what its remedy names the fix for. */
      fault: ReceiptFault;
    }>
  | Readonly<{ kind: "invalid"; errors: readonly [string, ...string[]] }>;

/**
 * Why a lineage escalated: attempt 2 failed semantically, an attested attempt
 * drifted, or one semantic attempt reached the Environment Block Cap
 * (ADR-0130). Each is retired by the same `escalation-remediated` receipt.
 */
export type ImplementationEscalationCause =
  | "semantic-attempts-exhausted"
  | "attestation-drift"
  | "environment-blocks-exhausted";

/** An escalation cause as the clause that follows a Task's id. */
export const describeEscalationCause = (cause: ImplementationEscalationCause): string => match(cause)
  .with("semantic-attempts-exhausted", () => "exhausted semantic attempt 2")
  .with("attestation-drift", () => "has terminal attestation drift")
  .with("environment-blocks-exhausted", () =>
    `reached the Environment Block Cap (${ENVIRONMENT_BLOCK_CAP} consecutive environment blocks on one semantic attempt)`)
  .exhaustive();

export type ImplementationSpawnAdmission =
  | Readonly<{
      ok: true;
      kind: "initial";
      taskId: TaskId;
      semanticAttempt: SemanticAttempt & 1;
      promptDigest: ArtifactDigest;
      historyStart: number;
      lineagePredecessorReceiptId: ImplementationSettlementReceiptId | null;
      retryContext: null;
      predecessorReceiptId: null;
    }>
  | Readonly<{
      ok: true;
      kind: "retry";
      taskId: TaskId;
      semanticAttempt: SemanticAttempt & 2;
      promptDigest: ArtifactDigest;
      historyStart: number;
      lineagePredecessorReceiptId: ImplementationSettlementReceiptId | null;
      retryContext: ImplementationRetryContext;
      predecessorReceiptId: ImplementationSettlementReceiptId;
    }>
  | Readonly<{ ok: false; error: string }>;

type AdmittedImplementationSpawn = Extract<ImplementationSpawnAdmission, { readonly ok: true }>;

export type AttemptContextParseResult =
  | Readonly<{ ok: true; value: ImplementationAttemptContext }>
  | Readonly<{ ok: false; errors: readonly [string, ...string[]] }>;

function nonEmptyErrors(errors: readonly string[]): readonly [string, ...string[]] {
  const [head, ...tail] = errors;
  return Object.freeze([head ?? "implementation retry input is invalid", ...tail]);
}

function sha256(text: string): ArtifactDigest {
  const digest = parseArtifactDigest(sha256Hex(text));
  if (!digest.ok) throw new Error("internal implementation context digest is invalid");
  return digest.value;
}

function failureKinds(raw: unknown, path: string):
  | Readonly<{ ok: true; value: readonly [string, ...string[]] }>
  | Readonly<{ ok: false; errors: readonly string[] }> {
  const array = readDenseDataArray(raw, path, MAX_IMPLEMENTATION_FAILURE_KINDS);
  if (!array.ok) return { ok: false, errors: [array.error.message] };
  const errors: string[] = [];
  const values: string[] = [];
  for (const [index, value] of array.value.entries()) {
    if (typeof value !== "string" || value.trim() === "" || value.length > MAX_FAILURE_KIND_LENGTH) {
      errors.push(`${path}[${index}] must be non-empty and at most ${MAX_FAILURE_KIND_LENGTH} characters`);
    } else {
      values.push(value);
    }
  }
  if (values.length === 0) errors.push(`${path} must be non-empty`);
  const sorted = [...values].sort(compareStrings);
  if (new Set(values).size !== values.length || values.some((value, index) => value !== sorted[index])) {
    errors.push(`${path} must be sorted and unique`);
  }
  const [head, ...tail] = values;
  return errors.length > 0 || head === undefined
    ? { ok: false, errors }
    : { ok: true, value: Object.freeze([head, ...tail]) };
}

export function parseImplementationRetryContext(raw: unknown, path = "implementationRetryContext"):
  | Readonly<{ ok: true; value: ImplementationRetryContext }>
  | Readonly<{ ok: false; errors: readonly [string, ...string[]] }> {
  const record = readExactDataRecord(raw, [
    "schemaVersion",
    "kind",
    "taskId",
    "semanticAttempt",
    "predecessorReceiptId",
    "failureKinds",
  ], path);
  if (!record.ok) return { ok: false, errors: nonEmptyErrors([record.error.message]) };
  const taskId = parseTaskId(record.value.taskId, `${path}.taskId`);
  const predecessor = parseImplementationSettlementReceiptId(
    record.value.predecessorReceiptId,
    `${path}.predecessorReceiptId`,
  );
  const failures = failureKinds(record.value.failureKinds, `${path}.failureKinds`);
  const errors = [
    ...(record.value.schemaVersion === 1 ? [] : [`${path}.schemaVersion must equal 1`]),
    ...(record.value.kind === "implementation-retry-context" ? [] : [`${path}.kind must equal implementation-retry-context`]),
    ...(record.value.semanticAttempt === 2 ? [] : [`${path}.semanticAttempt must equal 2`]),
    ...(taskId.ok ? [] : taskId.error.errors),
    ...(predecessor.ok ? [] : predecessor.error.errors),
    ...(failures.ok ? [] : failures.errors),
  ];
  if (errors.length > 0 || !taskId.ok || !predecessor.ok || !failures.ok) {
    return { ok: false, errors: nonEmptyErrors(errors) };
  }
  return {
    ok: true,
    value: freeze({
      schemaVersion: 1,
      kind: "implementation-retry-context",
      taskId: taskId.value,
      semanticAttempt: 2,
      predecessorReceiptId: predecessor.value,
      failureKinds: failures.value,
    }),
  };
}

function retryContextFor(receipt: RetryRequiredSettlementReceipt): ImplementationRetryContext {
  return freeze({
    schemaVersion: 1,
    kind: "implementation-retry-context",
    taskId: receipt.taskId,
    semanticAttempt: 2,
    predecessorReceiptId: receipt.receiptId,
    failureKinds: receipt.failureKinds,
  });
}

/** The one labeled line that carries attempt-2 admission authority. */
const renderRetryContextLine = (context: ImplementationRetryContext): string =>
  `${IMPLEMENTATION_RETRY_CONTEXT_LABEL}: ${canonicalJson(context as unknown as JsonValue)}`;

const CONTRACT_VIOLATIONS_HEADING =
  "Declared-artifact contract violations (declared-artifact-contract-violated) the previous attempt left; " +
  "fix every one before completing:";

/** Receipt text is data: a line break inside it must never open a new prompt line. */
const oneLine = (text: string): string => text.replace(/[\r\n]+/gu, " ");

const WITHDRAWN_VIOLATIONS_HEADING =
  "Contract violations the previous attempt left that an amended export binding no longer owes " +
  "(helper orchestration amend-export-binding); do not fix them, follow the Frozen Signatures section instead:";

/**
 * The export bindings a retry appendix measures its predecessor's contract
 * violations against (ADR-0105): the TaskGraph's `export_bindings` now. A
 * violation of a bound export (deleted, renamed, retyped or still
 * unimplemented) whose name the stamp no longer binds at its file is
 * withdrawn: listed apart, never demanded. A frozen-ADT violation is never
 * withdrawn. Undefined withdraws nothing: a graph populated before bindings
 * were stamped judged no contract, and a reader of the lineage alone (the
 * State File load boundary, comparing a stored retry context with the
 * receipt) renders the receipt as it is. The brief, status and the spawn
 * gate all pass the stamp, so the bytes they compare are equal. Every caller
 * names the value it passes: the parameter is required, so no reader of the
 * appendix can forget the stamp by omission.
 */
export type RetryAppendixBindings = readonly ExportBinding[] | undefined;

type ReceiptViolation = ContractViolatedReceiptEntry["shown"][number];

const violationLine = ({ subject, reason, remedy }: ReceiptViolation): string =>
  `  - ${oneLine(subject)}: ${reason}${remedy === null ? "" : ` — ${oneLine(remedy)}`}`;

/** Whether `stamp` binds an export named `name` at `path`. */
const bindsExport = (stamp: readonly ExportBinding[], path: string, name: string): boolean =>
  stamp.some((binding) => samePlanPath(binding.path, path) && binding.exports.some((bound) => bound.name === name));

/** Whether the stamp withdrew `violation` of `artifact` (`RetryAppendixBindings`). */
const isWithdrawn = (bindings: RetryAppendixBindings, artifact: string, violation: ReceiptViolation): boolean =>
  bindings !== undefined && isBoundExportReason(violation.reason) && !bindsExport(bindings, artifact, violation.subject);

/** One receipt entry split into what it still owes and what the stamp withdrew; a file shows only where it has lines. */
function contractViolationEntryLines(
  { artifact, shown, omitted }: ContractViolatedReceiptEntry,
  bindings: RetryAppendixBindings,
): Readonly<{ owed: readonly string[]; withdrawn: readonly string[] }> {
  const withdrawn = shown.filter((violation) => isWithdrawn(bindings, artifact, violation));
  const owed = [
    ...shown.filter((violation) => !isWithdrawn(bindings, artifact, violation)).map(violationLine),
    ...(omitted === 0 ? [] : [`  - and ${omitted} more violation${omitted === 1 ? "" : "s"} not shown`]),
  ];
  const file = (lines: readonly string[]): readonly string[] => (lines.length === 0 ? [] : [`${oneLine(artifact)}:`, ...lines]);
  return { owed: file(owed), withdrawn: file(withdrawn.map(violationLine)) };
}

/**
 * The retry appendix's violation sections (FR-021): every
 * `declared-artifact-contract-violated` failure kind of the predecessor
 * receipt, rendered as its file, then each violation's subject, reason and
 * remedy, under the heading that demands them, except those `bindings`
 * withdrew, which follow under their own heading. A kind that does not parse
 * is shown verbatim among the owed ones, never dropped.
 */
function contractViolationLines(failureKinds: readonly string[], bindings: RetryAppendixBindings): readonly string[] {
  const entries = failureKinds
    .filter((kind) => kind.startsWith(CONTRACT_VIOLATED_FAILURE_KIND_PREFIX))
    .map((kind) => {
      const parsed = parseContractViolatedFailureKind(kind);
      return parsed.ok
        ? contractViolationEntryLines(parsed.value, bindings)
        : { owed: [`unreadable receipt entry: ${JSON.stringify(kind)}`], withdrawn: [] };
    });
  const owed = entries.flatMap((entry) => entry.owed);
  const withdrawn = entries.flatMap((entry) => entry.withdrawn);
  return [
    ...(owed.length === 0 ? [] : [CONTRACT_VIOLATIONS_HEADING, ...owed]),
    ...(withdrawn.length === 0 ? [] : [WITHDRAWN_VIOLATIONS_HEADING, ...withdrawn]),
  ];
}

const LINT_HEADING =
  "Full-lint findings the previous attempt left in the files it changed (ADR-0164); fix every one before completing:";

/** The retry appendix's lint section: each finding the predecessor's receipt kept. An unreadable entry is shown verbatim, never dropped. */
function lintFindingLines(failureKinds: readonly string[]): readonly string[] {
  const lines = failureKinds
    .filter((kind) => kind.startsWith(CHANGED_FILE_LINT_FAILURE_KIND_PREFIX))
    .flatMap((kind) => {
      const parsed = parseChangedFileLintFailureKind(kind);
      if (!parsed.ok) return [`  - unreadable receipt entry: ${JSON.stringify(kind)}`];
      const { shown, omitted, skew } = parsed.value;
      return [
        ...(skew === null ? [] : [`  ⚠ ${skew}`]),
        ...shown.map((finding) => `  - ${finding}`),
        ...(omitted === 0 ? [] : [`  - and ${omitted} more finding${omitted === 1 ? "" : "s"} not shown`]),
      ];
    });
  return lines.length === 0 ? [] : [LINT_HEADING, ...lines];
}

const RED_BASELINE_HEADING =
  "Red distill baseline (ADR-0177): before the previous attempt's first edit, its own runs showed these test files failing:";

const RED_BASELINE_DUTY =
  "Run them before any edit. This attempt fails without a run over the starting code, and when no such run includes a listed file that " +
  "a Task of this Wave still declares. If one still fails, edit nothing, report it and stop: another Task's code is wrong, and this pass cannot fix it.";

const FAILED_BASELINE_RUN_LINE =
  "Failed baseline run (ADR-0177): the previous attempt's last test run before its first edit exited non-zero and reported no test results. " +
  "Run the tests that cover your files before any edit: this attempt fails without a run over the starting code that reports its results. " +
  "If it fails the same way, edit nothing, report it and stop.";

/**
 * The retry appendix's red-baseline sections (ADR-0177): the test files that
 * failed over the starting code, or the run that failed and reported none, and
 * what the retry owes because of them. An unreadable entry is shown verbatim,
 * never dropped.
 */
function redBaselineLines(failureKinds: readonly string[]): readonly string[] {
  return failureKinds.flatMap((kind) => match(parseRedBaselineFailureKind(kind))
    .returnType<readonly string[]>()
    .with(null, () => [])
    .with({ kind: "run-failed" }, () => [FAILED_BASELINE_RUN_LINE])
    .with({ kind: "unreadable" }, () =>
      [RED_BASELINE_HEADING, `  - unreadable receipt entry: ${JSON.stringify(kind)}`, RED_BASELINE_DUTY])
    .with({ kind: "red-files" }, ({ entry: { shown, omitted } }) => [
      RED_BASELINE_HEADING,
      ...shown.map((file) => `  - ${oneLine(file)}`),
      ...(omitted === 0 ? [] : [`  - and ${omitted} more file${omitted === 1 ? "" : "s"} not shown`]),
      RED_BASELINE_DUTY,
    ])
    .exhaustive());
}

const AGENT_FAULTS_HEADING =
  "Agent faults that ended the previous attempt and consumed it (ADR-0130); do not repeat them:";

/**
 * The retry appendix's agent-fault section (ADR-0130): each fault the
 * predecessor's own tool calls, paths or payload caused, with its recorded
 * detail and what to do instead, so the retry names the exact defect. The
 * context is a retry-required receipt's, so it is read as one; an entry this
 * engine does not recognize is named verbatim, never dropped.
 */
function agentFaultLines(failureKinds: readonly string[]): readonly string[] {
  const fault = receiptFaultOf({ transition: "retry-required", failureKinds });
  if (fault.party !== "agent") return [];
  const line = (recorded: (typeof fault.faults)[number]): string => recorded.kind === "recognized"
    ? `  - ${agentFaultFailureKind(recorded.fault)} — ${agentFaultGuidance(recorded.fault.kind)}`
    : `  - ${oneLine(recorded.entry)} — ${UNRECOGNIZED_AGENT_FAULT_GUIDANCE}`;
  return [AGENT_FAULTS_HEADING, ...fault.faults.map(line)];
}

/**
 * The exact attempt-2 retry appendix: the authority line, then — when the
 * predecessor was refused for contract violations — every violation to fix,
 * and those an amended binding withdrew (`RetryAppendixBindings`), then every
 * lint finding it left (ADR-0164), what a distill pass found red before it
 * edited (ADR-0177) and every agent fault that consumed it. All
 * derive from the retry context and the stamp alone, so status, the spawn gate
 * and the brief render the same bytes.
 */
export function renderImplementationRetryContext(context: ImplementationRetryContext, bindings: RetryAppendixBindings): string {
  return [
    renderRetryContextLine(context),
    ...contractViolationLines(context.failureKinds, bindings),
    ...lintFindingLines(context.failureKinds),
    ...redBaselineLines(context.failureKinds),
    ...agentFaultLines(context.failureKinds),
  ].join("\n");
}

type PromptContextParse<T> =
  | Readonly<{ ok: true; value: T | null; sourceLine: string | null }>
  | Readonly<{ ok: false; error: string }>;

type ContextPayloadParser<T> = (raw: unknown) =>
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; errors: readonly string[] }>;

const promptLines = (prompt: string): readonly string[] => prompt.split(/\r?\n/u);

/** Whether a prompt line claims to be the engine-issued context `label` names. */
const carriesLabel = (label: string) => (line: string): boolean => line.startsWith(`${label}:`);

function parsePromptContext<T>(
  prompt: string,
  label: string,
  name: string,
  parse: ContextPayloadParser<T>,
): PromptContextParse<T> {
  const lines = promptLines(prompt).filter(carriesLabel(label));
  if (lines.length === 0) return { ok: true, value: null, sourceLine: null };
  if (lines.length !== 1) return { ok: false, error: `implementation prompt must contain at most one ${name} context` };
  const prefix = `${label}: `;
  const line = lines[0];
  if (!line.startsWith(prefix)) return { ok: false, error: `implementation ${name} context must use the canonical label separator` };
  let raw: unknown;
  try {
    raw = JSON.parse(line.slice(prefix.length));
  } catch (cause) {
    return { ok: false, error: `implementation ${name} context is not JSON: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  const parsed = parse(raw);
  return parsed.ok
    ? { ok: true, value: parsed.value, sourceLine: line }
    : { ok: false, error: parsed.errors.join("; ") };
}

const parsePromptRetryContext = (prompt: string): PromptContextParse<ImplementationRetryContext> =>
  parsePromptContext(prompt, IMPLEMENTATION_RETRY_CONTEXT_LABEL, "retry", parseImplementationRetryContext);

/** The engine-derived authority a dispatched child needs to prove EXISTING
 * work. The digest binds the exact attested obligation set and verification
 * policy the attest program authored, so a prompt carrying this line cannot
 * have been written for any other proof state. */
export type ImplementationAttestationContext = Readonly<{
  schemaVersion: 1;
  kind: "implementation-attestation-context";
  taskId: TaskId;
  attestationProofDigest: ArtifactDigest;
}>;

export type AttestationContextSource = Readonly<{
  id: string;
  implementation_attestation?: true;
  proof?: TaskProof;
  verification_policy?: unknown;
  new_tests_required?: unknown;
}>;

export type AttestationContextDerivation =
  | Readonly<{ ok: true; context: ImplementationAttestationContext; promptAppendix: string }>
  | Readonly<{ ok: false; error: string }>;

export function parseImplementationAttestationContext(raw: unknown, path = "implementationAttestationContext"):
  | Readonly<{ ok: true; value: ImplementationAttestationContext }>
  | Readonly<{ ok: false; errors: readonly [string, ...string[]] }> {
  const record = readExactDataRecord(raw, [
    "schemaVersion",
    "kind",
    "taskId",
    "attestationProofDigest",
  ], path);
  if (!record.ok) return { ok: false, errors: nonEmptyErrors([record.error.message]) };
  const taskId = parseTaskId(record.value.taskId, `${path}.taskId`);
  const digest = parseArtifactDigest(record.value.attestationProofDigest);
  const errors = [
    ...(record.value.schemaVersion === 1 ? [] : [`${path}.schemaVersion must equal 1`]),
    ...(record.value.kind === "implementation-attestation-context"
      ? []
      : [`${path}.kind must equal implementation-attestation-context`]),
    ...(taskId.ok ? [] : taskId.error.errors),
    ...(digest.ok ? [] : [`${path}.attestationProofDigest: ${digest.error.message}`]),
  ];
  if (errors.length > 0 || !taskId.ok || !digest.ok) {
    return { ok: false, errors: nonEmptyErrors(errors) };
  }
  return {
    ok: true,
    value: freeze({
      schemaVersion: 1,
      kind: "implementation-attestation-context",
      taskId: taskId.value,
      attestationProofDigest: digest.value,
    }),
  };
}

/** Derive the attestation context from a Task's stored attestation proof and
 * verification policy. Refuses anything that is not exactly attestation mode
 * with a parser-proven, attested-arm-only proof — the same invariants the
 * load boundary proves for persisted Tasks, re-proven at the binding boundary
 * so an in-memory graph cannot bind authority its own loader would refuse. */
export function deriveImplementationAttestationContext(
  task: AttestationContextSource,
): AttestationContextDerivation {
  if (task.implementation_attestation !== true) {
    return { ok: false, error: `Task ${task.id} is not in attestation mode` };
  }
  const taskId = parseTaskId(task.id, "attestation task id");
  if (!taskId.ok) return { ok: false, error: taskId.error.errors.join("; ") };
  if (task.proof === undefined) {
    return { ok: false, error: `Task ${task.id} carries no attestation proof` };
  }
  const proof = parseTaskProof(task.proof);
  if (!proof.ok) {
    return { ok: false, error: `Task ${task.id} carries malformed proof: ${proof.errors.join("; ")}` };
  }
  if (proof.value.obligations.some((obligation) => obligation.kind === "declared-artifact-changed")) {
    return {
      ok: false,
      error: `Task ${task.id} attestation proof carries declared-artifact-changed obligations; attestation requires the attested arm`,
    };
  }
  let policy: ReturnType<typeof taskVerificationPolicy>;
  try {
    policy = taskVerificationPolicy(task);
  } catch (cause) {
    return {
      ok: false,
      error: `Task ${task.id} carries malformed verification policy: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const attestationProofDigest = sha256Hex(canonicalJson({
    obligations: proof.value.obligations as unknown as JsonValue,
    verificationPolicy: policy as unknown as JsonValue,
  }));
  const digest = parseArtifactDigest(attestationProofDigest);
  if (!digest.ok) throw new Error("internal attestation context digest is invalid");
  const context = freeze({
    schemaVersion: 1 as const,
    kind: "implementation-attestation-context" as const,
    taskId: taskId.value,
    attestationProofDigest: digest.value,
  });
  return {
    ok: true,
    context,
    promptAppendix: `${IMPLEMENTATION_ATTESTATION_CONTEXT_LABEL}: ${canonicalJson(context as unknown as JsonValue)}`,
  };
}

const parsePromptAttestationContext = (prompt: string): PromptContextParse<ImplementationAttestationContext> =>
  parsePromptContext(prompt, IMPLEMENTATION_ATTESTATION_CONTEXT_LABEL, "attestation", parseImplementationAttestationContext);

/**
 * Bind the distill appendix (ADR-0068): every dispatched prompt of a Distill
 * Task carries the exact appendix its protected file list derives, once, as
 * whole lines; no other Task's prompt may carry a line claiming to be one.
 * Found by its label like the retry and attestation contexts; its body is
 * prose, so it is compared as lines rather than parsed. Null when the prompt
 * is bound.
 */
function distillAppendixRefusal(task: RetryableImplementationTask, prompt: string): string | null {
  const lines = promptLines(prompt);
  const claimsAppendix = carriesLabel(DISTILL_APPENDIX_LABEL);
  const claims = lines.flatMap((line, index) => (claimsAppendix(line) ? [index] : []));
  if (taskRolePolicy(task).dispatchAppendix === "none") {
    return claims.length === 0
      ? null
      : `Task ${task.id} is not a Distill Task; refusing a caller-supplied distill appendix`;
  }
  const [start, ...others] = claims;
  if (start === undefined) {
    return `Task ${task.id} is its Wave's distill pass and requires the exact distill appendix from orchestration status`;
  }
  if (others.length > 0) return "implementation prompt must contain at most one distill appendix";
  const expected = distillPromptAppendix(task).split("\n");
  return expected.every((line, offset) => lines[start + offset] === line)
    ? null
    : `Task ${task.id} distill appendix bytes do not match its protected file list`;
}

/**
 * The attempt-lineage state machine. A live semantic attempt (`initial` or
 * `retry`) carries the environment blocks it has counted, always below the
 * cap: the block that reaches it moves the lineage to `escalated`.
 */
type ImplementationRetryLineage =
  | Readonly<{ kind: "initial"; environmentBlocks: EnvironmentBlocksBelowCap }>
  | Readonly<{ kind: "retry"; predecessor: RetryRequiredSettlementReceipt; environmentBlocks: EnvironmentBlocksBelowCap }>
  | Readonly<{
      kind: "escalated";
      cause: ImplementationEscalationCause;
      receiptId: ImplementationSettlementReceiptId;
      authorityDigest: ImplementationAuthorityDigest;
      failureKinds: readonly [string, ...string[]];
      fault: ReceiptFault;
    }>;

/** A fresh semantic attempt 1 with no block counted. */
const FRESH_LINEAGE: ImplementationRetryLineage = freeze({ kind: "initial", environmentBlocks: 0 });

/** The terminal lineage a receipt escalates for `cause`, with the fault that receipt records. */
const escalatedBy = (
  receipt: ImplementationAttemptSettlementReceipt & Readonly<{ failureKinds: readonly [string, ...string[]] }>,
  cause: ImplementationEscalationCause,
): ImplementationRetryLineage => freeze({
  kind: "escalated",
  cause,
  receiptId: receipt.receiptId,
  authorityDigest: receipt.authorityDigest,
  failureKinds: receipt.failureKinds,
  fault: receiptFaultOf(receipt),
});

function invalidLineage(
  index: number,
  receipt: ImplementationAttemptSettlementReceipt,
  error: string,
): ImplementationRetryDisposition {
  return freeze({
    kind: "invalid",
    errors: [`implementation_attempt_history[${index}] (${receipt.receiptId}): ${error}`],
  });
}

/** One refusal for one invariant: a Task whose lineage walks back to a fresh
 *  attempt 1 (empty history, or a compatibility prefix ending in `initial`)
 *  cannot carry a retry predecessor seed. Sharing the string between the
 *  empty-history branch and the walked-prefix branch keeps the load-boundary
 *  diagnostics identical whichever path proves it. */
const INITIAL_PREFIX_SEED_ERROR = "initial compatibility prefix cannot carry a retry predecessor";

function projectedDisposition(lineage: ImplementationRetryLineage, bindings: RetryAppendixBindings): ImplementationRetryDisposition {
  if (lineage.kind === "escalated") {
    return freeze({
      kind: "escalated",
      cause: lineage.cause,
      receiptId: lineage.receiptId,
      failureKinds: lineage.failureKinds,
      fault: lineage.fault,
    });
  }
  if (lineage.kind === "retry") {
    const context = retryContextFor(lineage.predecessor);
    return freeze({
      kind: "retry",
      semanticAttempt: 2,
      predecessor: lineage.predecessor,
      context,
      promptAppendix: renderImplementationRetryContext(context, bindings),
    });
  }
  return freeze({ kind: "initial", semanticAttempt: 1 });
}

/**
 * Project one wire-order history slice onto the attempt-lineage state machine.
 *
 * Returns the final lineage, or the rejection reason for the first
 * contradictory receipt. The remediation receipt is the ONE legal successor of
 * a terminal escalation: it closes the escalated lineage so the walk can reset
 * to a fresh attempt 1. Every other receipt after a terminal escalation is a
 * contradiction. A remediation receipt always records semantic attempt 2,
 * whatever attempt escalated (attestation drift and the Environment Block Cap
 * can escalate attempt 1).
 *
 * An `infrastructure-blocked` receipt is counted by `stepEnvironmentBlocks`
 * (ADR-0130): the one that reaches the cap escalates, and one minted before
 * the rule records no environment fault and counts nothing. Every other
 * receipt starts the count again.
 */
function projectLineage(
  start: ImplementationRetryLineage,
  history: readonly ImplementationAttemptSettlementReceipt[],
): ImplementationRetryLineage | string {
  let lineage = start;
  for (const [index, receipt] of history.entries()) {
    const expectedAttempt = lineage.kind === "initial" ? 1 : 2;
    // A receipt after a terminal escalation is refused below as exactly that.
    const afterTerminal = lineage.kind === "escalated" && receipt.transition !== "escalation-remediated";
    if (!afterTerminal && receipt.semanticAttempt !== expectedAttempt) {
      return `implementation_attempt_history[${index}] (${receipt.receiptId}): semantic attempt ${receipt.semanticAttempt} is not the current attempt ${expectedAttempt}`;
    }
    if (receipt.transition === "escalation-remediated") {
      if (lineage.kind !== "escalated") {
        return `implementation_attempt_history[${index}] (${receipt.receiptId}): escalation remediation requires a terminal escalation`;
      }
      const terminal = lineage;
      const sameFailures = receipt.failureKinds.length === terminal.failureKinds.length &&
        receipt.failureKinds.every((kind, failureIndex) => kind === terminal.failureKinds[failureIndex]);
      if (receipt.authorityDigest !== terminal.authorityDigest || !sameFailures) {
        return `implementation_attempt_history[${index}] (${receipt.receiptId}): escalation remediation does not bind the exact terminal authority and failure set`;
      }
      lineage = FRESH_LINEAGE;
      continue;
    }
    if (lineage.kind === "escalated") {
      return `implementation_attempt_history[${index}] (${receipt.receiptId}): receipt appears after terminal escalation ${lineage.receiptId}`;
    }
    if (receipt.transition === "infrastructure-blocked") {
      const standing = stepEnvironmentBlocks({ kind: "below-cap", blocks: lineage.environmentBlocks }, receipt);
      lineage = standing.kind === "cap-reached"
        ? escalatedBy(receipt, "environment-blocks-exhausted")
        : freeze({ ...lineage, environmentBlocks: standing.blocks });
      continue;
    }
    if (receipt.transition === "implemented") {
      lineage = FRESH_LINEAGE;
      continue;
    }
    if (receipt.transition === "retry-required") {
      if (lineage.kind !== "initial") {
        return `implementation_attempt_history[${index}] (${receipt.receiptId}): retry authorization requires semantic attempt 1`;
      }
      // A drift failure is minted only by an attested obligation, so the receipt
      // alone proves the attempt was attested; terminality never reads the
      // Task's current flag, which a reopening clears (task-revalidation).
      lineage = receipt.failureKinds.some(isAttestationDriftFailureKind)
        ? escalatedBy(receipt, "attestation-drift")
        : freeze({ kind: "retry", predecessor: receipt, environmentBlocks: 0 });
      continue;
    }
    if (lineage.kind !== "retry") {
      return `implementation_attempt_history[${index}] (${receipt.receiptId}): escalation requires a preceding retry authorization`;
    }
    lineage = escalatedBy(receipt, "semantic-attempts-exhausted");
  }
  return lineage;
}

/**
 * Derive the only legal next semantic attempt from settlement history plus the
 * persisted protocol-2 lineage fields.
 *
 * A Task with NO settlement history is a fresh lineage: the first modern
 * registration writes the protocol-2 fields. Attempt history WITHOUT them is
 * refused at the StateManager load boundary, before a modern dispatch can run;
 * recovery requires TaskGraph re-population or an explicit offline migration.
 *
 * `bindings` is what a retry's appendix measures its predecessor's contract
 * violations against (`RetryAppendixBindings`); only the appendix reads it.
 */
export function deriveImplementationRetryDisposition(
  task: RetryableImplementationTask,
  bindings: RetryAppendixBindings,
): ImplementationRetryDisposition {
  const parsedTaskId = parseTaskId(task.id, "retry task id");
  const parsedHistory = parseImplementationAttemptHistory(task.implementation_attempt_history ?? []);
  const parseErrors = [
    ...(parsedTaskId.ok ? [] : parsedTaskId.error.errors),
    ...(parsedHistory.ok ? [] : parsedHistory.error.errors),
  ];
  if (parseErrors.length > 0 || !parsedTaskId.ok || !parsedHistory.ok) {
    return freeze({ kind: "invalid", errors: nonEmptyErrors(parseErrors) });
  }

  const history = parsedHistory.value;
  for (const [index, receipt] of history.entries()) {
    if (receipt.taskId !== parsedTaskId.value) {
      return invalidLineage(index, receipt, `receipt task ${receipt.taskId} does not match ${parsedTaskId.value}`);
    }
  }
  if (history.length === 0) {
    // The load boundary accepts any non-invalid disposition, so a payload that
    // seeds a predecessor without a retry prefix would otherwise be admitted
    // here and only brick the graph AFTER its first settlement — the same
    // invariant the non-empty walk proves below, proven up front instead.
    if (task.implementation_retry_predecessor_receipt_id !== undefined) {
      return freeze({ kind: "invalid", errors: nonEmptyErrors([INITIAL_PREFIX_SEED_ERROR]) });
    }
    return freeze({ kind: "initial", semanticAttempt: 1 });
  }
  if (task.implementation_retry_protocol !== 2) {
    return freeze({
      kind: "invalid",
      errors: nonEmptyErrors([
        "attempt history requires protocol-2 retry lineage; re-register the Task through a modern implementation dispatch",
      ]),
    });
  }
  const historyStart = task.implementation_retry_history_start;
  if (historyStart === undefined || !Number.isSafeInteger(historyStart) ||
      historyStart < 0 || historyStart > history.length) {
    return freeze({
      kind: "invalid",
      errors: nonEmptyErrors(["implementation retry protocol 2 requires a valid history start index"]),
    });
  }
  const prefix = projectLineage(FRESH_LINEAGE, history.slice(0, historyStart));
  if (typeof prefix === "string") {
    return freeze({
      kind: "invalid",
      errors: nonEmptyErrors([`implementation retry history start skips an invalid lineage: ${prefix}`]),
    });
  }
  if (prefix.kind === "escalated") {
    return freeze({
      kind: "invalid",
      errors: nonEmptyErrors(["implementation retry history start cannot skip terminal authority"]),
    });
  }
  const seedId = task.implementation_retry_predecessor_receipt_id;
  if (prefix.kind === "retry") {
    if (seedId !== prefix.predecessor.receiptId) {
      return freeze({
        kind: "invalid",
        errors: nonEmptyErrors(["implementation retry predecessor must match the compatibility prefix disposition"]),
      });
    }
  } else if (seedId !== undefined) {
    return freeze({
      kind: "invalid",
      errors: nonEmptyErrors([INITIAL_PREFIX_SEED_ERROR]),
    });
  }
  const walked = projectLineage(prefix, history.slice(historyStart));
  if (typeof walked === "string") {
    return freeze({ kind: "invalid", errors: nonEmptyErrors([walked]) });
  }
  return projectedDisposition(walked, bindings);
}

/**
 * The refused baseline a Distill Task's attempt must run again (ADR-0177):
 * what attempt 1 of its lineage recorded of the code it started from, or null
 * when it recorded none. A remediated escalation starts a fresh lineage, which
 * owes no run.
 */
export function redBaselineBefore(task: RetryableImplementationTask): RedBefore | null {
  // The bindings shape only the appendix, which is not read here.
  const disposition = deriveImplementationRetryDisposition(task, undefined);
  return disposition.kind === "retry" ? redBeforeOf(disposition.predecessor.failureKinds) : null;
}

/** Require the exact engine-derived retry appendix before attempt-2 authority can be minted. */
export function authorizeImplementationSpawn(
  task: RetryableImplementationTask,
  prompt: string,
  bindings: RetryAppendixBindings,
): ImplementationSpawnAdmission {
  const disposition = deriveImplementationRetryDisposition(task, bindings);
  switch (disposition.kind) {
    case "invalid":
      return { ok: false, error: disposition.errors.join("; ") };
    case "escalated":
      return {
        ok: false,
        error: `Task ${task.id} ${describeEscalationCause(disposition.cause)} and requires escalation ` +
          `(${disposition.failureKinds.join(", ")})`,
      };
    case "initial":
    case "retry":
      break;
    default: {
      const unreachable: never = disposition;
      return unreachable;
    }
  }
  const parsedTaskId = parseTaskId(task.id, "implementation spawn task id");
  if (!parsedTaskId.ok) return { ok: false, error: parsedTaskId.error.errors.join("; ") };
  const history = task.implementation_attempt_history ?? [];
  const historyStart = task.implementation_retry_protocol === 2
    ? task.implementation_retry_history_start
    : history.length;
  if (historyStart === undefined) {
    return { ok: false, error: `Task ${task.id} uses retry protocol 2 but records no retry history start` };
  }
  const lineagePredecessorReceiptId: ImplementationSettlementReceiptId | null =
    task.implementation_retry_protocol === 2
      ? task.implementation_retry_predecessor_receipt_id ?? null
      : null;
  const promptDigest = sha256(prompt);
  const supplied = parsePromptRetryContext(prompt);
  if (!supplied.ok) return supplied;
  // Attestation binding is orthogonal to the retry budget: EVERY dispatched
  // prompt for an attestation Task (attempt 1 or attempt 2) must carry the
  // exact engine-derived attestation context, and no other prompt may carry
  // one. The context digest binds the stored attested obligation set and
  // verification policy, so a drifted proof cannot ride an old appendix.
  const suppliedAttestation = parsePromptAttestationContext(prompt);
  if (!suppliedAttestation.ok) return suppliedAttestation;
  const expectedAttestation = task.implementation_attestation === true
    ? deriveImplementationAttestationContext(task)
    : null;
  if (expectedAttestation !== null) {
    if (!expectedAttestation.ok) return { ok: false, error: expectedAttestation.error };
    if (suppliedAttestation.value === null) {
      return {
        ok: false,
        error: `Task ${task.id} is in attestation mode and requires the exact attestation context from orchestration status`,
      };
    }
    if (suppliedAttestation.sourceLine !== expectedAttestation.promptAppendix) {
      return {
        ok: false,
        error: `Task ${task.id} attestation context bytes do not match the stored attestation proof`,
      };
    }
  } else if (suppliedAttestation.value !== null) {
    return { ok: false, error: `Task ${task.id} is not in attestation mode; refusing a caller-supplied attestation context` };
  }
  const distillRefusal = distillAppendixRefusal(task, prompt);
  if (distillRefusal !== null) return { ok: false, error: distillRefusal };
  if (disposition.kind === "initial") {
    return supplied.value === null
      ? {
          ok: true,
          kind: "initial",
          taskId: parsedTaskId.value,
          semanticAttempt: 1 as SemanticAttempt & 1,
          promptDigest,
          historyStart,
          lineagePredecessorReceiptId,
          retryContext: null,
          predecessorReceiptId: null,
        }
      : { ok: false, error: `Task ${task.id} has no current retry authority; refusing a caller-supplied retry context` };
  }
  if (supplied.value === null) {
    return {
      ok: false,
      error: `Task ${task.id} requires the exact attempt-2 retry context from orchestration status`,
    };
  }
  if (supplied.sourceLine !== renderRetryContextLine(disposition.context)) {
    return {
      ok: false,
      error: `Task ${task.id} retry context bytes do not match current receipt ${disposition.predecessor.receiptId}`,
    };
  }
  if (!prompt.includes(disposition.promptAppendix)) {
    return {
      ok: false,
      error: `Task ${task.id} retry appendix must carry the exact contract violations of receipt ${disposition.predecessor.receiptId}`,
    };
  }
  return {
    ok: true,
    kind: "retry",
    taskId: parsedTaskId.value,
    semanticAttempt: 2 as SemanticAttempt & 2,
    promptDigest,
    historyStart,
    lineagePredecessorReceiptId,
    retryContext: disposition.context,
    predecessorReceiptId: disposition.predecessor.receiptId,
  };
}

type AttemptContextIdentity = Readonly<Pick<
  ImplementationAttemptAuthority,
  "taskId" | "semanticAttempt" | "authorityDigest"
>>;

function attemptContextBody(args: Readonly<{
  authority: AttemptContextIdentity;
  promptDigest: ArtifactDigest;
  predecessorReceiptId: ImplementationSettlementReceiptId | null;
  retryContext: ImplementationRetryContext | null;
}>): Omit<ImplementationAttemptContext, "contextDigest"> {
  return freeze({
    schemaVersion: 1,
    kind: "implementation-attempt-context",
    taskId: args.authority.taskId,
    semanticAttempt: args.authority.semanticAttempt,
    authorityDigest: args.authority.authorityDigest,
    promptDigest: args.promptDigest,
    predecessorReceiptId: args.predecessorReceiptId,
    retryContext: args.retryContext,
  });
}

export function createImplementationAttemptContext(args: Readonly<{
  authority: ImplementationAttemptAuthority;
  prompt: string;
  admission: AdmittedImplementationSpawn;
}>): ImplementationAttemptContext {
  if (args.authority.taskId !== args.admission.taskId) {
    throw new Error(
      `implementation attempt authority ${args.authority.authorityDigest} belongs to Task ${args.authority.taskId}, ` +
      `but spawn admission belongs to ${args.admission.taskId}`,
    );
  }
  if (args.authority.semanticAttempt !== args.admission.semanticAttempt) {
    throw new Error(
      `implementation attempt authority ${args.authority.authorityDigest} uses semantic attempt ` +
      `${args.authority.semanticAttempt}, but spawn admission authorizes ${args.admission.semanticAttempt}`,
    );
  }
  const promptDigest = sha256(args.prompt);
  if (promptDigest !== args.admission.promptDigest) {
    throw new Error(`implementation attempt prompt does not match admitted prompt bytes for Task ${args.authority.taskId}`);
  }
  if (args.admission.kind === "retry" && (
    args.admission.retryContext.taskId !== args.admission.taskId ||
    args.admission.retryContext.predecessorReceiptId !== args.admission.predecessorReceiptId
  )) {
    throw new Error(`implementation retry admission carries contradictory nested authority for Task ${args.admission.taskId}`);
  }
  const body = attemptContextBody({
    authority: args.authority,
    promptDigest,
    predecessorReceiptId: args.admission.predecessorReceiptId,
    retryContext: args.admission.retryContext,
  });
  return freeze({ ...body, contextDigest: sha256(canonicalJson(body as unknown as JsonValue)) });
}

export function parseImplementationAttemptContext(
  raw: unknown,
  path = "implementationAttemptContext",
): AttemptContextParseResult {
  const record = readExactDataRecord(raw, [
    "schemaVersion",
    "kind",
    "taskId",
    "semanticAttempt",
    "authorityDigest",
    "promptDigest",
    "predecessorReceiptId",
    "retryContext",
    "contextDigest",
  ], path);
  if (!record.ok) return { ok: false, errors: nonEmptyErrors([record.error.message]) };
  const taskId = parseTaskId(record.value.taskId, `${path}.taskId`);
  const attempt = parseSemanticAttempt(record.value.semanticAttempt, `${path}.semanticAttempt`);
  const authorityDigest = parseImplementationAuthorityDigest(record.value.authorityDigest, `${path}.authorityDigest`);
  const predecessor = record.value.predecessorReceiptId === null
    ? null
    : parseImplementationSettlementReceiptId(record.value.predecessorReceiptId, `${path}.predecessorReceiptId`);
  const retry = record.value.retryContext === null
    ? null
    : parseImplementationRetryContext(record.value.retryContext, `${path}.retryContext`);
  const promptDigest = parseArtifactDigest(record.value.promptDigest);
  const contextDigest = parseArtifactDigest(record.value.contextDigest);
  const errors = [
    ...(record.value.schemaVersion === 1 ? [] : [`${path}.schemaVersion must equal 1`]),
    ...(record.value.kind === "implementation-attempt-context" ? [] : [`${path}.kind must equal implementation-attempt-context`]),
    ...(taskId.ok ? [] : taskId.error.errors),
    ...(attempt.ok ? [] : attempt.error.errors),
    ...(authorityDigest.ok ? [] : authorityDigest.error.errors),
    ...(predecessor === null || predecessor.ok ? [] : predecessor.error.errors),
    ...(retry === null || retry.ok ? [] : retry.errors),
    ...(promptDigest.ok ? [] : [`${path}.promptDigest: ${promptDigest.error.message}`]),
    ...(contextDigest.ok ? [] : [`${path}.contextDigest: ${contextDigest.error.message}`]),
  ];
  if (errors.length > 0 || !taskId.ok || !attempt.ok || !authorityDigest.ok || !promptDigest.ok ||
      !contextDigest.ok || (predecessor !== null && !predecessor.ok) || (retry !== null && !retry.ok)) {
    return { ok: false, errors: nonEmptyErrors(errors) };
  }
  const predecessorValue = predecessor === null ? null : predecessor.value;
  const retryValue = retry === null ? null : retry.value;
  if (attempt.value === 1 && (predecessorValue !== null || retryValue !== null)) {
    return { ok: false, errors: [`${path}: semantic attempt 1 cannot carry retry authority`] };
  }
  if (attempt.value === 2 && (predecessorValue === null || retryValue === null ||
      retryValue.predecessorReceiptId !== predecessorValue || retryValue.taskId !== taskId.value)) {
    return { ok: false, errors: [`${path}: semantic attempt 2 requires one matching retry context`] };
  }
  const body = attemptContextBody({
    authority: {
      taskId: taskId.value,
      semanticAttempt: attempt.value,
      authorityDigest: authorityDigest.value,
    },
    promptDigest: promptDigest.value,
    predecessorReceiptId: predecessorValue,
    retryContext: retryValue,
  });
  const expectedDigest = sha256(canonicalJson(body as unknown as JsonValue));
  return expectedDigest === contextDigest.value
    ? { ok: true, value: freeze({ ...body, contextDigest: contextDigest.value }) }
    : { ok: false, errors: [`${path}.contextDigest does not match its canonical context`] };
}

export function implementationAttemptContextMatchesAuthority(
  context: ImplementationAttemptContext,
  authority: ImplementationAttemptAuthority,
): boolean {
  return context.taskId === authority.taskId &&
    context.semanticAttempt === authority.semanticAttempt &&
    context.authorityDigest === authority.authorityDigest;
}
