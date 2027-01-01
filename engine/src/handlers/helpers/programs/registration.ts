/**
 * Facade program registrations: the start inputs and durable registrations of
 * the standalone-review, remediation, wave-gate, standalone-disposition and
 * security-verification programs, parsed from untrusted stored bytes into frozen typed programs.
 * Pure — no Run Directory or Git access; callers read the bytes and hand them
 * here. The Wave Gate program ADT itself lives in core/wave-gate-program.
 */
import { z } from 'zod';
import { parseStandaloneSuccessorRegistration, parseStandaloneSuccessorStartInput, type RegisteredStandaloneSuccessorProgram } from './standalone-successor-registration';
import type { FrozenStandaloneReviewAuthority, PreparedStandaloneSuccessor } from '../../../core/standalone-review-model';
import { parseRegisteredStandaloneDispositionProgram, type RegisteredStandaloneDispositionProgram } from '../../../core/standalone-disposition-machine';
import { canonicalStructuralEquals, boundedThrownCause, nonEmptyOf, type DomainResult, type NonEmpty } from '../../../core/orchestration-contract';
import { parseArtifactDigest, type ArtifactDigest } from '../../../core/orchestration-contract/identity';
import { serializeStandaloneReviewAuthority } from '../../../core/standalone-review-records';
import { parseStandaloneReviewAuthority } from '../../../core/standalone-review-preparation';
import type { RegisteredStandaloneAuthority } from '../../../core/standalone-run-authority';
import { FIX_REVIEW_SOURCE_LIMIT } from '../../../core/fix-review';
import { standalonePublicationReferenceSchema, type StandalonePublicationReference } from '../../../core/standalone-lineage-contract';
import { changedPathUnion } from '../../../core/scope-classification';
import { CONTRACT_REVIEW_KIND, FIX_REVIEW_KIND } from '../../../core/standalone-review-kinds';
import { parseStandaloneReviewKind, standaloneReviewProfile, type StandaloneReviewKind } from '../../../core/standalone-review-scope';
import {
  parseStandaloneReviewerProtocolDescriptor, parseWaveReviewerProtocolDescriptor,
  type ReviewerProtocolDescriptor, type ReviewerProtocolFailure, type StandaloneReviewerProtocolDescriptor,
} from '../../../core/reviewer-contract';
import { parseStandaloneReadCoverage, type StandaloneReadCoveragePolicy } from '../../../core/standalone-read-coverage';
import type {
  OrphanedWaveGateRecoveryAudit, RegisteredReviewerProtocol, RegisteredWaveGateProgram, WaveGateOriginAudit, WaveGateRestartAudit,
  WaveReviewNarrowingAudit,
} from '../../../core/wave-gate-program';
import { parseNarrowedReviews, parseWaveGateSuccessionAudit, parseWaveReviewCarryAudit } from '../../../core/wave-review-carry-audit';
import { parseRunDirectoryReference } from '../../../orchestration/run-directory-handle';
import {
  parseRegisteredRemediationProgram,
  parseRemediationStartRequest,
  type RegisteredRemediationProgram,
  type RemediationStartRequest,
} from './remediation-registration';
import type { ProgramParse } from './program-result';
import { parseOrchestrationStartProgram, type OrchestrationStartProgram } from '../orchestration-operations';
import { parseRegisteredPanelJudgingProgram, type RegisteredPanelJudgingProgram } from '../../../core/panel-judging';
import { parseRegisteredSecurityVerificationProgram, type RegisteredSecurityVerificationProgram } from '../../../core/security-verification';

/**
 * A fresh standalone review's read obligation (ADR-0022, "Reviewer Protocol
 * v4"): the run's payload descriptor plus the exact read-coverage
 * policy. Only a schema-2 registration can carry it; a registration without
 * it is a run whose admission reads no coverage.
 */
type StandaloneReadObligation =
  | Readonly<{ schemaVersion: 1; readCoverage?: never }>
  | Readonly<{ schemaVersion: 2; readCoverage?: StandaloneReadCoveragePolicy }>;

export type RegisteredStandaloneProgram = RegisteredStandaloneSuccessorProgram | (RegisteredReviewerProtocol<StandaloneReviewerProtocolDescriptor> & StandaloneReadObligation & Readonly<{
  kind: "standalone-review";
  input: FreshReviewStartInput;
  authority: unknown;
  /** The digest of the plan whose lifecycles a contract review's lens put to its reviewers (ADR-0222). Only a contract review's registration carries it, and only when the lens did. */
  lifecyclePlan?: ArtifactDigest;
}>);

/** The kinds whose start input has a shape, and a parser, of its own. */
const OWN_INPUT_KINDS = [FIX_REVIEW_KIND, CONTRACT_REVIEW_KIND] as const;
type OwnInputKind = (typeof OWN_INPUT_KINDS)[number];
const hasOwnInput = (kind: StandaloneReviewKind): kind is OwnInputKind => OWN_INPUT_KINDS.some((own) => own === kind);

/** A review of what the branch changed, or of named files. */
export type BranchReviewStartInput = Readonly<{
  kind: Exclude<StandaloneReviewKind, OwnInputKind>; files: readonly string[] | null; dryRun: boolean;
}>;

/** A review of one Acceptance Contract before its freeze (ADR-0170). `files` are that contract's, never what the branch changed. */
export type ContractReviewStartInput = Readonly<{
  kind: typeof CONTRACT_REVIEW_KIND; files: NonEmpty<string>; dryRun: boolean;
}>;

/** A review of what changed since the completed reviews `since` names (loom#425). The engine derives its files. */
export type FixReviewStartInput = Readonly<{
  kind: typeof FIX_REVIEW_KIND; files: null; dryRun: boolean; since: NonEmpty<StandalonePublicationReference>;
}>;

/** What starts a review that continues no other. */
export type FreshReviewStartInput = BranchReviewStartInput | ContractReviewStartInput | FixReviewStartInput;

/**
 * Whether the Run was registered with the read obligation (ADR-0022). Only a
 * schema-2 registration carrying the read-coverage policy obliges it; a v1
 * Run, a v2 Run without the policy and a successor (v3) Run do not.
 */
export const readObligated = (registration: RegisteredStandaloneProgram): boolean =>
  registration.schemaVersion === 2 && registration.readCoverage !== undefined;

export type RegisteredFacadeProgram = RegisteredStandaloneProgram | RegisteredRemediationProgram | RegisteredWaveGateProgram |
  RegisteredStandaloneDispositionProgram | RegisteredSecurityVerificationProgram | RegisteredPanelJudgingProgram;

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type AssertTrue<T extends true> = T;

/**
 * Compile-time proof that the start-program vocabulary and the registered
 * façade program kinds are the same set: a kind added to or renamed on either
 * side fails typecheck here rather than compiling into a start or registration
 * parser that silently refuses it.
 */
export type RegisteredFacadeProgramsAreStartPrograms = AssertTrue<Equal<RegisteredFacadeProgram["kind"], OrchestrationStartProgram>>;

/**
 * The registered review program whose ISSUED protocol descriptor names a
 * spawn task's emission eligibility (AD-6/AD-7): the standalone-review and
 * wave-gate facade programs. The request programs hold exactly this value in
 * scope wherever they build issued tasks, so the descriptor claim's
 * (schemaVersion, reviewerProtocol digest) flow through the program path as
 * explicit inputs to the projection seam instead of a second ambient read
 * inside the render. Review-program callers cross the required
 * `renderIssuedRequestTask`/`publishReviewInitialBatch` interfaces;
 * durable compatibility replay remains the separate authority-free render.
 */
export type RegisteredReviewProgram = RegisteredStandaloneProgram | RegisteredWaveGateProgram;

export function exactObject(raw: unknown, keys: readonly string[]): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) &&
    Reflect.ownKeys(raw).length === keys.length && keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      return descriptor !== undefined && "value" in descriptor && descriptor.enumerable === true;
    });
}

function parseFixReviewStartInput(raw: object): ProgramParse<FixReviewStartInput> {
  if (!exactObject(raw, ["kind", "files", "dryRun", "since"]) || raw.files !== null || typeof raw.dryRun !== "boolean") {
    return { ok: false, message: "a Fix Review's input is exactly kind \"fix\", files null (the engine derives them), dryRun, and since: "
      + "the completed reviews whose fixes it reviews" };
  }
  const since = z.array(standalonePublicationReferenceSchema).min(1).max(FIX_REVIEW_SOURCE_LIMIT).safeParse(raw.since);
  const [first, ...rest] = since.success ? since.data : [];
  if (first === undefined) {
    return { ok: false, message: `a Fix Review's since names 1 to ${FIX_REVIEW_SOURCE_LIMIT} reviews, each by exact locator, runId and resultDigest` };
  }
  if (new Set([first, ...rest].map(({ locator }) => locator)).size !== rest.length + 1) return { ok: false, message: "a Fix Review's since names a review twice" };
  return { ok: true, value: Object.freeze({ kind: FIX_REVIEW_KIND, files: null, dryRun: raw.dryRun, since: nonEmptyOf(first, ...rest) }) };
}

const contractReviewStartSchema = z.strictObject({
  kind: z.literal(CONTRACT_REVIEW_KIND),
  files: z.tuple([z.string().min(1)]).rest(z.string().min(1)).readonly(),
  dryRun: z.boolean(),
}).readonly();

function parseContractReviewStartInput(raw: object): ProgramParse<ContractReviewStartInput> {
  const input = contractReviewStartSchema.safeParse(raw);
  return input.success ? { ok: true, value: input.data }
    : { ok: false, message: "a contract review's input is exactly kind \"contract\", files naming one Acceptance Contract's files, and dryRun" };
}

/** The kind a raw start input states, read as own data. */
const statedKind = (raw: object): unknown => Object.getOwnPropertyDescriptor(raw, "kind")?.value;

export function parseStandaloneStartInput(raw: unknown): ProgramParse<RegisteredStandaloneProgram["input"]> {
  if (typeof raw === "object" && raw !== null && Object.hasOwn(raw, "schemaVersion")) return parseStandaloneSuccessorStartInput(raw);
  if (typeof raw === "object" && raw !== null && statedKind(raw) === FIX_REVIEW_KIND) return parseFixReviewStartInput(raw);
  if (typeof raw === "object" && raw !== null && statedKind(raw) === CONTRACT_REVIEW_KIND) return parseContractReviewStartInput(raw);
  if (!exactObject(raw, ["kind", "files", "dryRun"])) {
    return { ok: false, message: "standalone-review input must contain exactly kind, files, and dryRun" };
  }
  const kind = parseStandaloneReviewKind(raw.kind);
  if (kind === null || hasOwnInput(kind)) return { ok: false, message: "standalone-review kind is invalid" };
  if (raw.files !== null && (!Array.isArray(raw.files) || raw.files.length === 0 ||
      raw.files.some((path) => typeof path !== "string" || path.length === 0))) {
    return { ok: false, message: "standalone-review files must be null or a non-empty string array" };
  }
  // A kind that reviews one named document never takes the changed-path union.
  const { scope } = standaloneReviewProfile([kind]);
  if (scope.kind === "exactly-one-file" && raw.files?.length !== 1) {
    return { ok: false, message: `standalone-review kind ${kind} requires files to name exactly ${scope.names}` };
  }
  if (typeof raw.dryRun !== "boolean") return { ok: false, message: "standalone-review dryRun must be boolean" };
  return { ok: true, value: Object.freeze({
    kind,
    files: raw.files === null ? null : Object.freeze([...(raw.files as string[])]),
    dryRun: raw.dryRun,
  }) };
}

/** Whether the frozen scope is the one `input` asks for. A Fix Review's is the engine's own: the whole change, and the files its criticals are in. */
function scopeFollowsInput(input: FreshReviewStartInput, { scopeSource, scope, changedPaths }: FrozenStandaloneReviewAuthority): boolean {
  if (input.kind === FIX_REVIEW_KIND) return scopeSource === "explicit" && changedPathUnion(changedPaths).every((path) => scope.some((scoped) => scoped === path));
  return input.files === null ? scopeSource === "changed-path-union" : scopeSource === "explicit" && canonicalStructuralEquals(input.files, scope);
}

/** The registration's protocol arm under the program's own descriptor parse:
 *  the Wave Gate admits v2, v4, v5 or v6, a standalone review v2 or v6. */
function registrationProtocol<Descriptor extends ReviewerProtocolDescriptor>(
  raw: unknown,
  parseDescriptor: (descriptor: unknown) => DomainResult<Descriptor, ReviewerProtocolFailure>,
): ProgramParse<RegisteredReviewerProtocol<Descriptor>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "reviewer registration must be an object" };
  }
  const version = Object.getOwnPropertyDescriptor(raw, "schemaVersion");
  if (version === undefined || !("value" in version)) {
    return { ok: false, message: "reviewer registration version must be own data" };
  }
  if (version.value === 1 && !Object.hasOwn(raw, "reviewerProtocol")) {
    return { ok: true, value: Object.freeze({ schemaVersion: 1 }) };
  }
  if (version.value === 2) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, "reviewerProtocol");
    const parsed = parseDescriptor(descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined);
    return parsed.ok
      ? { ok: true, value: Object.freeze({ schemaVersion: 2, reviewerProtocol: parsed.value }) }
      : { ok: false, message: parsed.error.message };
  }
  return { ok: false, message: "reviewer registration version or descriptor is invalid" };
}

export function parseRegistration(raw: unknown): ProgramParse<RegisteredStandaloneProgram> {
  try {
    if (typeof raw === "object" && raw !== null && Object.getOwnPropertyDescriptor(raw, "schemaVersion")?.value === 3) return parseStandaloneSuccessorRegistration(raw);
    const protocol = registrationProtocol(raw, parseStandaloneReviewerProtocolDescriptor);
    if (!protocol.ok) return protocol;
    const keys = ["schemaVersion", "kind", "input", "authority"];
    if (protocol.value.schemaVersion === 2) keys.push("reviewerProtocol");
    const coverageClaimed = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "readCoverage");
    if (coverageClaimed) {
      if (protocol.value.schemaVersion !== 2) return { ok: false, message: "only a schema-2 standalone-review registration may carry read coverage" };
      keys.push("readCoverage");
    }
    const lifecyclesClaimed = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "lifecyclePlan");
    if (lifecyclesClaimed) keys.push("lifecyclePlan");
    if (!exactObject(raw, keys) || raw.kind !== "standalone-review") {
      return { ok: false, message: "standalone-review registration fields or kind are invalid" };
    }
    const readCoverage = coverageClaimed ? parseStandaloneReadCoverage(raw.readCoverage) : null;
    if (readCoverage !== null && !readCoverage.ok) return { ok: false, message: readCoverage.error };
    const input = parseStandaloneStartInput(raw.input);
    if (!input.ok) return input;
    if ("schemaVersion" in input.value) return { ok: false, message: "successor input requires version 3 registration" };
    const lifecyclePlan = lifecyclesClaimed ? parseArtifactDigest(raw.lifecyclePlan) : null;
    if (lifecyclePlan !== null && (!lifecyclePlan.ok || input.value.kind !== CONTRACT_REVIEW_KIND)) {
      return { ok: false, message: "a standalone-review registration's lifecyclePlan is the digest of the plan a contract review showed" };
    }
    const shown = lifecyclePlan === null ? {} : { lifecyclePlan: lifecyclePlan.value };
    const authority = parseStandaloneReviewAuthority(raw.authority);
    if (!authority.ok) return { ok: false, message: authority.errors.join("; ") };
    if (authority.value.schemaVersion !== protocol.value.schemaVersion ||
        !canonicalStructuralEquals(authority.value.reviewerProtocol, protocol.value.reviewerProtocol)) {
      return { ok: false, message: "standalone-review registration protocol differs from frozen authority" };
    }
    if (!canonicalStructuralEquals(authority.value.reviewMetadata.requestedKinds, [input.value.kind]) || !scopeFollowsInput(input.value, authority.value)) {
      return { ok: false, message: "standalone-review registration input differs from its frozen kind or complete scope" };
    }
    const frozenAuthority = freezeRegistrationAuthority(JSON.parse(serializeStandaloneReviewAuthority(authority.value)));
    if (protocol.value.schemaVersion === 2 && readCoverage !== null) {
      return { ok: true, value: Object.freeze({
        ...protocol.value, readCoverage: readCoverage.value, kind: "standalone-review" as const, input: input.value, authority: frozenAuthority, ...shown,
      }) };
    }
    return { ok: true, value: Object.freeze({
      ...protocol.value, kind: "standalone-review", input: input.value, authority: frozenAuthority, ...shown,
    }) };
  } catch (thrown) {
    const cause = boundedThrownCause(thrown, "successor standalone-registration");
    return { ok: false, message: `standalone-review registration cannot be inspected safely (${cause.name}: ${cause.message})` };
  }
}

function freezeRegistrationAuthority(value: unknown): unknown {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(freezeRegistrationAuthority);
    Object.freeze(value);
  }
  return value;
}

export function parseWaveGateStartInput(raw: unknown): ProgramParse<RegisteredWaveGateProgram["input"]> {
  if (!exactObject(raw, ["wave"]) || (raw.wave !== null &&
      (typeof raw.wave !== "number" || !Number.isSafeInteger(raw.wave) || raw.wave < 1))) {
    return { ok: false, message: "wave-gate input must contain exactly wave (null or a positive integer)" };
  }
  return { ok: true, value: Object.freeze({ wave: raw.wave as number | null }) };
}

export function parseRemediationStartInput(raw: unknown): ProgramParse<RemediationStartRequest> {
  const parsed = parseRemediationStartRequest(raw);
  if (!parsed.ok) return { ok: false, message: parsed.error.message };
  // Refuse a malformed source relation before preflight does any I/O.
  const source = parseRunDirectoryReference(parsed.value.input.sourceRunsRoot, parsed.value.input.sourceRun);
  return source.ok
    ? { ok: true, value: parsed.value }
    : { ok: false, message: `remediation input sourceRun: ${source.error.message}` };
}

/**
 * How a stored program registration parses against the facade programs.
 *
 * "unclaimed" — the record does not name a facade program at all (its `kind`
 * is absent or foreign); no registered program reads it.
 * "invalid" — the record CLAIMS a facade kind but fails that variant's
 * validation; the message is the exact defect. Collapsing this case to null
 * used to launder "wave.wave must be a positive integer" into "registered
 * orchestration program is malformed" — or worse, into a sibling caller's
 * "restart currently requires a registered Wave Gate run" for a run that IS a
 * wave-gate run.
 */
export type FacadeRegistrationParse =
  | Readonly<{ kind: "registered"; program: RegisteredFacadeProgram }>
  | Readonly<{ kind: "unclaimed" }>
  | Readonly<{ kind: "invalid"; message: string }>;

const invalidRegistration = (message: string): FacadeRegistrationParse => Object.freeze({ kind: "invalid", message });
const registeredProgram = (program: RegisteredFacadeProgram): FacadeRegistrationParse => Object.freeze({ kind: "registered", program });

export function parseRegisteredFacadeProgram(raw: unknown): FacadeRegistrationParse {
  try {
    return parseFacadeRegistration(raw);
  } catch (thrown) {
    const cause = boundedThrownCause(thrown, "successor facade-registration");
    return invalidRegistration(`program registration cannot be inspected safely (${cause.name}: ${cause.message})`);
  }
}

/**
 * A facade program a parent's CLI slot write (`submit`, `correlate`) may bind a
 * request under: every registered facade program EXCEPT security-verification.
 * A verifier slot is filled only by native capture (ADR-0067), so the type a
 * CLI write binds cannot name that program.
 */
export type CliBindableFacadeProgram = Exclude<RegisteredFacadeProgram, Readonly<{ kind: "security-verification" }>>;

/**
 * How a stored registration parses for a CLI slot write: the facade parse with
 * the registered arm narrowed to `CliBindableFacadeProgram`, and a
 * security-verification registration named as `native-capture-only` — never a
 * registered program the caller must remember to refuse.
 */
export type CliBindableRegistrationParse =
  | Readonly<{ kind: "registered"; program: CliBindableFacadeProgram }>
  | Readonly<{ kind: "unclaimed" }>
  | Readonly<{ kind: "invalid"; message: string }>
  | Readonly<{ kind: "native-capture-only" }>;

const NATIVE_CAPTURE_ONLY: CliBindableRegistrationParse = Object.freeze({ kind: "native-capture-only" });

export function parseCliBindableFacadeProgram(raw: unknown): CliBindableRegistrationParse {
  const parsed = parseRegisteredFacadeProgram(raw);
  if (parsed.kind !== "registered") return parsed;
  return parsed.program.kind === "security-verification" ? NATIVE_CAPTURE_ONLY : Object.freeze({ kind: "registered", program: parsed.program });
}

/**
 * The one origin audit a registration records (`WaveGateOriginAudit`): the
 * caller has already proven that at most one of the three keys is present.
 */
function parseWaveRegistrationAudit(raw: Readonly<Record<string, unknown>>): ProgramParse<WaveGateOriginAudit> {
  if (Object.hasOwn(raw, "restart")) {
    // A restart that carried accepted review evidence also records its carry
    // plan (ADR-0089); one that carried nothing keeps the original two fields.
    const carried = typeof raw.restart === "object" && raw.restart !== null && Object.hasOwn(raw.restart, "carry");
    if (!exactObject(raw.restart, ["previousRunId", "exhaustedSlots", ...(carried ? ["carry"] : [])]) ||
        typeof raw.restart.previousRunId !== "string" || !Array.isArray(raw.restart.exhaustedSlots) ||
        raw.restart.exhaustedSlots.length === 0 || raw.restart.exhaustedSlots.some((slot) => typeof slot !== "string" || slot.length === 0)) {
      return { ok: false, message: "wave-gate registration restart audit must contain previousRunId and non-empty exhaustedSlots" };
    }
    const carry = carried ? parseWaveReviewCarryAudit(raw.restart.carry) : null;
    if (carry !== null && !carry.ok) return { ok: false, message: carry.error };
    const restart: WaveGateRestartAudit = Object.freeze({ previousRunId: raw.restart.previousRunId,
      exhaustedSlots: Object.freeze([...(raw.restart.exhaustedSlots as string[])]),
      ...(carry === null ? {} : { carry: carry.value }) });
    return { ok: true, value: Object.freeze({ restart }) };
  }
  if (Object.hasOwn(raw, "orphanRecovery")) {
    if (!exactObject(raw.orphanRecovery, ["previousRunId", "previousAuthorityDigest"]) ||
        typeof raw.orphanRecovery.previousRunId !== "string" || typeof raw.orphanRecovery.previousAuthorityDigest !== "string") {
      return { ok: false, message: "wave-gate registration orphanRecovery audit must contain previousRunId and previousAuthorityDigest" };
    }
    const orphanRecovery: OrphanedWaveGateRecoveryAudit = Object.freeze({ previousRunId: raw.orphanRecovery.previousRunId,
      previousAuthorityDigest: raw.orphanRecovery.previousAuthorityDigest });
    return { ok: true, value: Object.freeze({ orphanRecovery }) };
  }
  // A fresh start that carried accepted reviews from the run it succeeded
  // (ADR-0091); one that carried nothing records no succession at all.
  if (Object.hasOwn(raw, "succession")) {
    const succession = parseWaveGateSuccessionAudit(raw.succession);
    return succession.ok ? { ok: true, value: Object.freeze({ succession: succession.value }) } : { ok: false, message: succession.error };
  }
  return { ok: true, value: Object.freeze({}) };
}

function parseFacadeRegistration(raw: unknown): FacadeRegistrationParse {
  const record = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? raw as Readonly<Record<string, unknown>>
    : null;
  const kindDescriptor = record === null ? undefined : Object.getOwnPropertyDescriptor(record, "kind");
  if (kindDescriptor !== undefined && !("value" in kindDescriptor)) return invalidRegistration("program kind must be own data");
  const kind: unknown = kindDescriptor?.value;
  const program = typeof kind === "string" ? parseOrchestrationStartProgram(kind) : null;
  if (program === null) return Object.freeze({ kind: "unclaimed" });

  if (program === "security-verification") {
    const verification = parseRegisteredSecurityVerificationProgram(raw);
    return verification.ok ? registeredProgram(verification.value) : invalidRegistration(verification.error);
  }

  if (program === "architecture-panel") {
    const judging = parseRegisteredPanelJudgingProgram(raw);
    return judging.ok ? registeredProgram(judging.value) : invalidRegistration(judging.error);
  }

  if (program === "standalone-disposition") {
    const disposition = parseRegisteredStandaloneDispositionProgram(raw);
    return disposition.ok ? registeredProgram(disposition.value) : invalidRegistration(disposition.error.message);
  }

  if (program === "standalone-review") {
    const standalone = parseRegistration(raw);
    return standalone.ok ? registeredProgram(standalone.value) : invalidRegistration(standalone.message);
  }

  if (program === "remediation") {
    const remediation = parseRegisteredRemediationProgram(raw);
    return remediation.ok
      ? registeredProgram(remediation.value)
      : invalidRegistration(remediation.error.message);
  }

  if (program === "wave-gate") return parseRegisteredWaveGateProgram(raw);
  const unhandled: never = program;
  return invalidRegistration(`unhandled facade program kind: ${String(unhandled)}`);
}

function parseRegisteredWaveGateProgram(raw: unknown): FacadeRegistrationParse {
  const protocol = registrationProtocol(raw, parseWaveReviewerProtocolDescriptor);
  if (!protocol.ok) return invalidRegistration(protocol.message);
  const waveBaseKeys = ["schemaVersion", "kind", "input", "taskIds", "authorityDigest",
    ...(protocol.value.schemaVersion === 2 ? ["reviewerProtocol"] : [])];
  let waveKeys: readonly string[] = waveBaseKeys;
  // A registration records at most one way it came to be: a restart, an
  // orphan recovery or a fresh start's succession.
  if (Object.hasOwn(raw as object, "restart")) {
    waveKeys = [...waveBaseKeys, "restart"];
  } else if (Object.hasOwn(raw as object, "orphanRecovery")) {
    waveKeys = [...waveBaseKeys, "orphanRecovery"];
  } else if (Object.hasOwn(raw as object, "succession")) {
    waveKeys = [...waveBaseKeys, "succession"];
  }
  // Narrowed reviews (ADR-0094) compose with any origin; absent, the key set is as before.
  const narrowedKey = Object.hasOwn(raw as object, "narrowedReviews");
  if (narrowedKey) waveKeys = [...waveKeys, "narrowedReviews"];
  if (!exactObject(raw, waveKeys)) {
    return invalidRegistration(`wave-gate registration must contain exactly ${waveKeys.join(", ")}`);
  }
  if (!Array.isArray(raw.taskIds) || raw.taskIds.some((id) => typeof id !== "string")) {
    return invalidRegistration("wave-gate registration taskIds must be a string array");
  }
  if (typeof raw.authorityDigest !== "string") {
    return invalidRegistration("wave-gate registration authorityDigest must be a string");
  }
  if (protocol.value.schemaVersion === 2 && (!/^[0-9a-f]{64}$/.test(raw.authorityDigest) ||
      raw.taskIds.length === 0 || new Set(raw.taskIds).size !== raw.taskIds.length ||
      raw.taskIds.some((id) => id.trim() === ""))) {
    return invalidRegistration("current wave-gate registration requires a SHA-256 authorityDigest and distinct non-empty Task IDs");
  }
  const audit = parseWaveRegistrationAudit(raw);
  if (!audit.ok) return invalidRegistration(audit.message);
  const input = parseWaveGateStartInput(raw.input);
  if (!input.ok) return invalidRegistration(input.message);
  // A Successor Carry is admitted only against a retired run of an exact Wave (ADR-0091).
  if (audit.value.succession !== undefined && input.value.wave === null) {
    return invalidRegistration("wave-gate registration succession requires an exact Wave");
  }
  const narrowed = narrowedKey ? parseRegisteredNarrowing(raw.narrowedReviews, protocol.value.schemaVersion, raw.taskIds as string[]) : null;
  if (narrowed !== null && !narrowed.ok) return invalidRegistration(narrowed.message);
  return registeredProgram(Object.freeze({
    ...protocol.value, kind: "wave-gate", input: input.value,
    taskIds: Object.freeze([...(raw.taskIds as string[])]), authorityDigest: raw.authorityDigest,
    ...audit.value,
    ...(narrowed === null ? {} : { narrowedReviews: narrowed.value }),
  }));
}

/** A registration's narrowed reviews (ADR-0094): only on a current registration, naming only its own Tasks. */
function parseRegisteredNarrowing(
  raw: unknown,
  schemaVersion: 1 | 2,
  taskIds: readonly string[],
): ProgramParse<NonNullable<WaveReviewNarrowingAudit["narrowedReviews"]>> {
  const narrowed = parseNarrowedReviews(raw);
  if (!narrowed.ok) return { ok: false, message: narrowed.error };
  return schemaVersion === 2 && narrowed.value.every(({ taskId }) => taskIds.includes(taskId))
    ? { ok: true, value: narrowed.value }
    : { ok: false, message: "wave-gate registration narrowedReviews requires a current registration naming only its own Tasks" };
}

/** The authority `registration` froze. What its run is under now also depends on the restarts it records (`readStandaloneRunAuthority`). */
export function parsedAuthority(registration: RegisteredStandaloneProgram, successor?: PreparedStandaloneSuccessor): ProgramParse<RegisteredStandaloneAuthority> {
  const parsed = parseRegistration(registration);
  if (!parsed.ok) return parsed;
  const result = parseStandaloneReviewAuthority(parsed.value.authority, successor);
  if (result.ok && result.value.schemaVersion !== parsed.value.schemaVersion) return { ok: false, message: "registered standalone version differs from frozen authority" };
  return result.ok ? { ok: true, value: Object.freeze({ registered: result.value }) } : { ok: false, message: result.errors.join("; ") };
}

/** Inputs must be parsed registrations: exact section hashes already cover their immutable bytes. */
export function sameRegisteredStandalonePrograms(left: RegisteredStandaloneProgram, right: RegisteredStandaloneProgram): boolean {
  const identity = (registration: RegisteredStandaloneProgram) => {
    if (registration.schemaVersion !== 3) return registration;
    const section = ({ label, digest, byteLength }: RegisteredStandaloneSuccessorProgram["currentSource"]) => ({ label, digest, byteLength });
    return { ...registration, currentSource: section(registration.currentSource), previousContexts: registration.previousContexts.map(section) };
  };
  return canonicalStructuralEquals(identity(left), identity(right));
}
